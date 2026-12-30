import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  hisOperationCatalog,
} from '@clinmesh/contracts/his-operations'
import {
  INBOUND_PIPELINE_PORT_KEYS,
  inboundBackfillTriggerResponseSchema,
  inboundDeadLetterDiscardResponseSchema,
  inboundDeadLetterRetryResponseSchema,
  inboundDeadLettersListResponseSchema,
  inboundSourcesListResponseSchema,
} from '@clinmesh/contracts/inbound-reliability'
import { capabilityMatrixResponseSchema } from '@clinmesh/contracts/runtime-assembly'
import { LocalFsBlobStore } from '@clinmesh/data-foundation/storage'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  createReferenceNarrowPortAdapterSuite,
} from '../src/adapters/index.ts'
import {
  NON_AUTHORITATIVE_STATE_TABLES,
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  CRITICAL_ALERT_STATUS_PORT,
  DIAGNOSTIC_REPORT_FEED_PORT,
  INBOUND_DEAD_LETTER_BLOB_PREFIX,
  InboundMessageProcessingError,
  InboundReliabilityError,
  PATIENT_ENCOUNTER_FEED_PORT,
  TELEMETRY_ATTRIBUTES,
  TELEMETRY_SPAN_NAMES,
  WorkspaceRepository,
  assertInboundPipelinePortKey,
  buildDeadLetterBlobKey,
  createClinMeshTelemetry,
  getTableOwner,
  getTablesByOwner,
  resolveInboundSystemPrincipal,
  type InboundReliabilityTelemetryEvent,
} from '../src/kernel/index.ts'
import {
  BACKGROUND_SYSTEM_PRINCIPAL,
  IdentityError,
  SYSTEM_BACKGROUND_ACTOR_ID,
  WORKSPACE_SYSTEM_PRINCIPALS,
  provisionWorkspaceSystemActors,
} from '../src/modules/identity/index.ts'
import type { ClinMeshSliceRuntime } from '../src/runtime.ts'
import { createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime } from './fixtures/request-role.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'Synthetic-w2-11-password-2026!'
const TARGET_MIGRATION = '0141_inbound-reliability-and-system-background.sql'

const temporaryDirectories: string[] = []
const closeFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (closeFns.length > 0) {
    const fn = closeFns.pop()!
    await fn()
  }
  while (temporaryDirectories.length > 0) {
    const dir = temporaryDirectories.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  temporaryDirectories.push(dir)
  return dir
}

async function signIn(
  runtime: ClinMeshSliceRuntime,
  email: string = 'admin@demo.clinmesh.local',
): Promise<string> {
  const res = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
    },
    body: JSON.stringify({ email, password: TEST_PASSWORD }),
  })
  expect(res.status).toBe(200)
  const setCookie = res.headers.get('set-cookie')
  expect(setCookie).toBeTruthy()
  return setCookie!.split(';', 1)[0]!
}

it('resolves an implicit inbound run from the active workspace and rejects completed runs', async () => {
  const dir = await makeTempDir('clinmesh-active-inbound-run-')
  const now = () => new Date('2026-12-09T11:00:00.000Z')
  const { runtimePromise } = createSliceRuntimeWithReferenceAdapters({ dir, now })
  const runtime = await runtimePromise
  closeFns.push(() => runtime.close())
  const database = runtime.database.driver
  database.prepare("UPDATE scenario_run SET status = 'completed' WHERE workspace_id = 'workspace-demo'").run()
  database.prepare(`
    INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
    VALUES ('workspace-demo', 'epoch-1', 'replacement-run', 'synthetic-run', 'active', '2026-12-09T10:00:00.000Z')
  `).run()
  const actorRuns: string[] = []
  runtime.inboundReliability.registerMessageHandler('diagnostic-report-feed', context => {
    actorRuns.push(context.systemActor.scenarioRunId)
    return { outcome: 'accepted' }
  })
  const input = {
    workspaceId: 'workspace-demo',
    epoch: 'epoch-1',
    portKey: 'diagnostic-report-feed' as const,
    sourceSystem: 'source-active-run',
    rawPayload: JSON.stringify({
      sourceSystem: 'source-active-run', fillerReportNo: 'RPT-1', externalPatientId: 'EXT-P1',
      category: 'laboratory', reportStatus: 'final', issuedAt: now().toISOString(), observations: [],
    }),
  }
  expect(await runtime.inboundReliability.ingestRawMessage(input)).toMatchObject({ outcome: 'accepted' })
  expect(actorRuns).toEqual(['replacement-run'])
  database.prepare("UPDATE scenario_run SET status = 'completed' WHERE scenario_run_id = 'replacement-run'").run()
  await expect(runtime.inboundReliability.ingestRawMessage(input)).rejects.toMatchObject({
    code: 'INBOUND_ACTIVE_SCENARIO_RUN_REQUIRED',
    status: 409,
  })
  expect(actorRuns).toEqual(['replacement-run'])
})

function createSliceRuntimeWithReferenceAdapters(options: {
  readonly dir: string
  readonly now: () => Date
  readonly retentionDays?: number | undefined
}) {
  const suite = createReferenceNarrowPortAdapterSuite({ now: options.now })
  const dbPath = join(options.dir, 'his.sqlite')
  const dataDir = join(options.dir, 'data')
  const runtimePromise = createClinMeshRuntime({
    authBaseUrl: ORIGIN,
    authSecret: 'synthetic-w2-11-inbound-reliability-secret-0123456789',
    cursorSecret: 'synthetic-w2-11-cursor-secret-0123456789',
    dataGovernance: {
      blobRootDir: join(dataDir, 'blobs'),
      catalogDatabasePath: join(dataDir, 'catalog.sqlite'),
      packsRootDir: join(dataDir, 'packs'),
      remoteCredentialsPath: join(dataDir, 'remote-credentials.json'),
      runtimeAssemblyPath: join(dataDir, 'runtime-assembly.json'),
      syncOnBoot: false,
    },
    databasePath: dbPath,
    demoPassword: TEST_PASSWORD,
    ...(options.retentionDays === undefined
      ? {}
      : { inboundReliability: { deadLetterRetentionDays: options.retentionDays } }),
    migrationMode: 'apply',
    now: options.now,
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    trustedOrigins: [ORIGIN],
    assembly: {
      capabilityScope: 'specialist-lite',
      enabledModules: [
        'identity',
        'hospital-catalog',
        'clinical-evidence',
        'cds',
        'outpatient',
        'agent-runtime',
      ],
      externalPorts: suite.bindings,
    },
  })
  return { suite, dbPath, dataDir, runtimePromise }
}

describe('Preview W2-11 (#753): Kernel Inbound Reliability, Dead-Letter Storage, Backfill & system-background', () => {
  it('verifies 0141 DDL constraints, 4 partial indexes (EXPLAIN QUERY PLAN), kernel ownership, system-background backfill, and 3-path canonicalStateHash determinism', async () => {
    // 1. Table ownership & non-authoritative exclusion
    expect(getTableOwner('inbound_feed_cursor')).toBe('kernel')
    expect(getTableOwner('inbound_dead_letter')).toBe('kernel')
    expect(getTableOwner('inbound_processed_message')).toBe('kernel')
    expect(getTableOwner('inbound_status_watermark')).toBe('kernel')
    expect(getTablesByOwner('kernel')).toContain('inbound_feed_cursor')
    expect(getTablesByOwner('kernel')).toContain('inbound_dead_letter')
    expect(getTablesByOwner('kernel')).toContain('inbound_processed_message')
    expect(getTablesByOwner('kernel')).toContain('inbound_status_watermark')
    expect(NON_AUTHORITATIVE_STATE_TABLES.has('inbound_feed_cursor')).toBe(true)
    expect(NON_AUTHORITATIVE_STATE_TABLES.has('inbound_dead_letter')).toBe(true)
    expect(NON_AUTHORITATIVE_STATE_TABLES.has('inbound_processed_message')).toBe(true)
    expect(NON_AUTHORITATIVE_STATE_TABLES.has('inbound_status_watermark')).toBe(true)

    const dir = await makeTempDir('clinmesh-w2-11-migration-0141-')
    const preDir = join(dir, 'pre-0141')
    await mkdir(preDir)
    const preFiles = (await readdir(DRIZZLE_DIR))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < TARGET_MIGRATION)
      .toSorted()
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(preDir, file))))

    const tsA = '2026-12-08T08:00:00.000Z'
    const tsB = '2026-12-08T09:00:00.000Z'

    const seedWorkspaces = (
      db: ReturnType<typeof openClinMeshDatabase>,
      provisionAllSystemActors: boolean,
    ) => {
      db.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000141' WHERE singleton = 1",
      ).run()
      const repo = new WorkspaceRepository(db)
      repo.install({
        createdAt: tsA,
        epoch: 'epoch-a',
        scenarioId: 'inbound-0141-a',
        scenarioRunId: 'run-a',
        workspaceId: 'ws-alpha',
        workspaceName: '入站可靠性工作区甲',
      })
      repo.install({
        createdAt: tsB,
        epoch: 'epoch-b',
        scenarioId: 'inbound-0141-b',
        scenarioRunId: 'run-b',
        workspaceId: 'ws-beta',
        workspaceName: '入站可靠性工作区乙',
      })
      if (provisionAllSystemActors) {
        provisionWorkspaceSystemActors(db, { workspaceId: 'ws-alpha' })
        provisionWorkspaceSystemActors(db, { workspaceId: 'ws-beta' })
      } else {
        // Simulate pre-0141 state where only the 3 diagnostic system principals existed.
        for (const [wsId, createdAt] of [['ws-alpha', tsA], ['ws-beta', tsB]] as const) {
          for (const actorId of ['actor-lis-system', 'actor-ris-system', 'actor-pathology-system']) {
            db.driver.prepare(`
              INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
              VALUES (?, ?, 'system', 'active', ?)
              ON CONFLICT (workspace_id, actor_id) DO NOTHING
            `).run(wsId, actorId, createdAt)
          }
        }
      }
    }

    const readBackgroundActors = (db: ReturnType<typeof openClinMeshDatabase>) =>
      z.array(z.object({
        workspace_id: z.string(),
        actor_id: z.string(),
        kind: z.string(),
        status: z.string(),
        created_at: z.string(),
      })).parse(db.driver.prepare(`
        SELECT workspace_id, actor_id, kind, status, created_at
        FROM workspace_actor
        WHERE actor_id = ?
        ORDER BY workspace_id ASC
      `).all(SYSTEM_BACKGROUND_ACTOR_ID))

    const expectedBackgroundActors = [
      { workspace_id: 'ws-alpha', actor_id: SYSTEM_BACKGROUND_ACTOR_ID, kind: 'system', status: 'active', created_at: tsA },
      { workspace_id: 'ws-beta', actor_id: SYSTEM_BACKGROUND_ACTOR_ID, kind: 'system', status: 'active', created_at: tsB },
    ]

    // Path 1: Fresh database
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
    closeFns.push(() => { if (freshDb.driver.open) freshDb.close() })
    const freshMig = applyMigrations(freshDb)
    expect(freshMig.applied).toContain(TARGET_MIGRATION)
    expect(freshMig.schemaVersion).toBe(expectedSchemaVersion())
    seedWorkspaces(freshDb, true)
    expect(readBackgroundActors(freshDb)).toEqual(expectedBackgroundActors)
    const freshHash = canonicalStateHash(freshDb)

    // Re-running provisioning is idempotent and preserves canonicalStateHash
    provisionWorkspaceSystemActors(freshDb, { workspaceId: 'ws-alpha' })
    expect(canonicalStateHash(freshDb)).toBe(freshHash)

    // Verify all 6 port_key values (including 'external-clinical-write') and CHECK constraints on inbound_feed_cursor
    for (const portKey of INBOUND_PIPELINE_PORT_KEYS) {
      freshDb.driver.prepare(`
        INSERT INTO inbound_feed_cursor (
          workspace_id, epoch, port_key, source_system, subscription_status,
          last_sequence, backfill_status, updated_at
        ) VALUES ('ws-alpha', 'epoch-a', ?, 'src-check', 'active', 1, 'idle', ?)
      `).run(portKey, tsA)
    }
    // Sync query port rejected by CHECK
    expect(() => freshDb.driver.prepare(`
      INSERT INTO inbound_feed_cursor (
        workspace_id, epoch, port_key, source_system, subscription_status, backfill_status, updated_at
      ) VALUES ('ws-alpha', 'epoch-a', 'medication-list', 'src-bad', 'active', 'idle', ?)
    `).run(tsA)).toThrow(/CHECK constraint failed/)
    // Gap pair asymmetry rejected
    expect(() => freshDb.driver.prepare(`
      INSERT INTO inbound_feed_cursor (
        workspace_id, epoch, port_key, source_system, subscription_status, backfill_status, gap_from_sequence, gap_to_sequence, updated_at
      ) VALUES ('ws-alpha', 'epoch-a', 'service-request-feed', 'src-gap-asym', 'active', 'idle', 2, NULL, ?)
    `).run(tsA)).toThrow(/CHECK constraint failed/)
    // Gap inverted order rejected
    expect(() => freshDb.driver.prepare(`
      INSERT INTO inbound_feed_cursor (
        workspace_id, epoch, port_key, source_system, subscription_status, backfill_status, gap_from_sequence, gap_to_sequence, updated_at
      ) VALUES ('ws-alpha', 'epoch-a', 'service-request-feed', 'src-gap-inv', 'active', 'idle', 5, 3, ?)
    `).run(tsA)).toThrow(/CHECK constraint failed/)
    // backfill_status = 'running' without backfill_started_at rejected
    expect(() => freshDb.driver.prepare(`
      INSERT INTO inbound_feed_cursor (
        workspace_id, epoch, port_key, source_system, subscription_status, backfill_status, backfill_started_at, updated_at
      ) VALUES ('ws-alpha', 'epoch-a', 'service-request-feed', 'src-run-null', 'active', 'running', NULL, ?)
    `).run(tsA)).toThrow(/CHECK constraint failed/)
    // backfill_status = 'failed' preserving backfill_started_at accepted
    expect(() => freshDb.driver.prepare(`
      INSERT INTO inbound_feed_cursor (
        workspace_id, epoch, port_key, source_system, subscription_status, backfill_status, backfill_started_at, last_error_summary, updated_at
      ) VALUES ('ws-alpha', 'epoch-a', 'service-request-feed', 'src-failed-ok', 'active', 'failed', ?, '超时', ?)
    `).run(tsA, tsA)).not.toThrow()

    // Verify inbound_dead_letter CHECK constraints & all 6 port_key values (including 'external-clinical-write')
    const validSha = 'a'.repeat(64)
    const retainUntil = '2027-01-07T08:00:00.000Z'
    for (const [idx, portKey] of INBOUND_PIPELINE_PORT_KEYS.entries()) {
      freshDb.driver.prepare(`
        INSERT INTO inbound_dead_letter (
          workspace_id, epoch, dead_letter_id, port_key, source_system, source_message_id,
          source_sequence, failure_kind, failure_summary, payload_sha256, payload_blob_ref,
          retain_until, status, attempt_count, first_failed_at, last_failed_at
        ) VALUES ('ws-alpha', 'epoch-a', ?, ?, 'src-no-cursor', ?, ?, 'schema-invalid', '校验失败', ?, ?, ?, 'open', 1, ?, ?)
      `).run(`dl-check-${idx}`, portKey, `msg-${idx}`, idx + 1, validSha, `inbound-dead-letters/dl-check-${idx}.bin`, retainUntil, tsA, tsA)
    }
    // Duplicate active (open/retrying) for same (workspace_id, epoch, port_key, source_system, source_message_id) rejected by partial UNIQUE index
    expect(() => freshDb.driver.prepare(`
      INSERT INTO inbound_dead_letter (
        workspace_id, epoch, dead_letter_id, port_key, source_system, source_message_id,
        failure_kind, failure_summary, payload_sha256, retain_until, status, attempt_count,
        first_failed_at, last_failed_at
      ) VALUES ('ws-alpha', 'epoch-a', 'dl-dup-active', 'external-clinical-write', 'src-no-cursor', 'msg-4',
        'handler-error', '重复活跃', ?, ?, 'retrying', 1, ?, ?)
    `).run(validSha, retainUntil, tsA, tsA)).toThrow(/UNIQUE constraint failed/)
    // Discarded without resolved_by_actor_id rejected
    expect(() => freshDb.driver.prepare(`
      INSERT INTO inbound_dead_letter (
        workspace_id, epoch, dead_letter_id, port_key, source_system,
        failure_kind, failure_summary, payload_sha256, retain_until, status, attempt_count,
        first_failed_at, last_failed_at, resolved_at, resolved_by_actor_id
      ) VALUES ('ws-alpha', 'epoch-a', 'dl-bad-discard', 'external-clinical-write', 'src-no-cursor',
        'handler-error', '缺少确认人', ?, ?, 'discarded', 1, ?, ?, ?, NULL)
    `).run(validSha, retainUntil, tsA, tsA, tsA)).toThrow(/CHECK constraint failed/)
    // Resolved without resolved_at rejected
    expect(() => freshDb.driver.prepare(`
      INSERT INTO inbound_dead_letter (
        workspace_id, epoch, dead_letter_id, port_key, source_system,
        failure_kind, failure_summary, payload_sha256, retain_until, status, attempt_count,
        first_failed_at, last_failed_at, resolved_at
      ) VALUES ('ws-alpha', 'epoch-a', 'dl-bad-resolved', 'external-clinical-write', 'src-no-cursor',
        'handler-error', '缺少解决时间', ?, ?, 'resolved', 1, ?, ?, NULL)
    `).run(validSha, retainUntil, tsA, tsA)).toThrow(/CHECK constraint failed/)
    // Open with resolved_at IS NOT NULL rejected
    expect(() => freshDb.driver.prepare(`
      INSERT INTO inbound_dead_letter (
        workspace_id, epoch, dead_letter_id, port_key, source_system,
        failure_kind, failure_summary, payload_sha256, retain_until, status, attempt_count,
        first_failed_at, last_failed_at, resolved_at
      ) VALUES ('ws-alpha', 'epoch-a', 'dl-bad-open', 'external-clinical-write', 'src-no-cursor',
        'handler-error', '未决却有解决时间', ?, ?, 'open', 1, ?, ?, ?)
    `).run(validSha, retainUntil, tsA, tsA, tsA)).toThrow(/CHECK constraint failed/)

    // Verify all 4 partial indexes exist and EXPLAIN QUERY PLAN picks each one
    const planDetailSchema = z.array(z.object({ detail: z.string() }))
    const explain = (sql: string, ...params: unknown[]) =>
      planDetailSchema.parse(freshDb.driver.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params))
        .map(row => row.detail)
        .join(' | ')

    expect(explain(`
      SELECT dead_letter_id FROM inbound_dead_letter
      WHERE workspace_id = ? AND epoch = ? AND port_key = ? AND source_system = ?
        AND payload_sha256 = ? AND status IN ('open', 'retrying')
    `, 'ws-alpha', 'epoch-a', 'external-clinical-write', 'src-no-cursor', validSha))
      .toContain('inbound_dead_letter_active_dedup_idx')

    expect(explain(`
      SELECT dead_letter_id FROM inbound_dead_letter
      WHERE workspace_id = ? AND epoch = ? AND status IN ('open', 'retrying')
      ORDER BY first_failed_at ASC
    `, 'ws-alpha', 'epoch-a'))
      .toContain('inbound_dead_letter_open_queue_idx')

    expect(explain(`
      SELECT dead_letter_id FROM inbound_dead_letter
      WHERE workspace_id = ? AND epoch = ? AND port_key = ? AND source_system = ?
        AND status IN ('open', 'retrying')
      ORDER BY first_failed_at ASC
    `, 'ws-alpha', 'epoch-a', 'external-clinical-write', 'src-no-cursor'))
      .toContain('inbound_dead_letter_source_queue_idx')

    expect(explain(`
      SELECT dead_letter_id FROM inbound_dead_letter
      WHERE payload_blob_ref IS NOT NULL AND retain_until <= ?
      ORDER BY retain_until ASC
    `, '2027-02-01T00:00:00.000Z'))
      .toContain('inbound_dead_letter_retention_idx')

    // Mutate inbound_status_watermark and inbound_processed_message too and verify canonicalStateHash invariance
    freshDb.driver.prepare(`
      INSERT INTO inbound_status_watermark (
        workspace_id, epoch, port_key, source_system, entity_id, state_sequence, updated_at
      ) VALUES ('ws-alpha', 'epoch-a', 'critical-alert-status', 'lis-prod', 'ALERT-HASH-1', 42, ?)
    `).run(tsA)
    freshDb.driver.prepare(`
      INSERT INTO inbound_processed_message (
        workspace_id, epoch, port_key, source_system, processed_id,
        source_message_id, source_sequence, event_kind, outcome,
        payload_sha256, canonical_payload_sha256, processed_at
      ) VALUES ('ws-alpha', 'epoch-a', 'diagnostic-report-feed', 'lis-prod', 'pm-hash-1',
        'msg-hash-1', 1, 'data-event', 'accepted', ?, ?, ?)
    `).run(validSha, validSha, tsA)
    // Duplicate source_sequence rejected by partial UNIQUE index
    expect(() => freshDb.driver.prepare(`
      INSERT INTO inbound_processed_message (
        workspace_id, epoch, port_key, source_system, processed_id,
        source_message_id, source_sequence, event_kind, outcome,
        payload_sha256, canonical_payload_sha256, processed_at
      ) VALUES ('ws-alpha', 'epoch-a', 'diagnostic-report-feed', 'lis-prod', 'pm-hash-dup-seq',
        'msg-hash-other', 1, 'data-event', 'accepted', ?, ?, ?)
    `).run(validSha, validSha, tsA)).toThrow(/UNIQUE constraint failed/)
    // Both source_message_id and source_sequence NULL rejected by CHECK constraint
    expect(() => freshDb.driver.prepare(`
      INSERT INTO inbound_processed_message (
        workspace_id, epoch, port_key, source_system, processed_id,
        source_message_id, source_sequence, event_kind, outcome,
        payload_sha256, canonical_payload_sha256, processed_at
      ) VALUES ('ws-alpha', 'epoch-a', 'diagnostic-report-feed', 'lis-prod', 'pm-null-both',
        NULL, NULL, 'data-event', 'accepted', ?, ?, ?)
    `).run(validSha, validSha, tsA)).toThrow(/CHECK constraint failed/)

    // CRITICAL: Mutating inbound_feed_cursor, inbound_dead_letter, inbound_processed_message, and inbound_status_watermark MUST NOT change canonicalStateHash!
    expect(canonicalStateHash(freshDb)).toBe(freshHash)
    freshDb.close()

    // Path 2: Legacy pre-0141 DB upgraded forward
    const legacyPath = join(dir, 'legacy.sqlite')
    const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    closeFns.push(() => { if (legacyDb.driver.open) legacyDb.close() })
    expect(applyMigrations(legacyDb, preDir).schemaVersion).toBe(preFiles.length)
    seedWorkspaces(legacyDb, false)
    expect(readBackgroundActors(legacyDb)).toEqual([])

    expect(applyMigrations(legacyDb)).toEqual({
      applied: [
        TARGET_MIGRATION,
        '0142_external-report-receipt-and-finding-link.sql',
        '0143_launch-ticket-jti.sql',
        '0144_inbound-processed-message.sql',
        '0145_command-delegation-columns.sql',
        '0146_practitioner-role-followup-nurse.sql',
        '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql',
      ],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(readBackgroundActors(legacyDb)).toEqual(expectedBackgroundActors)
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(legacyDb.diagnostics().integrity).toBe('ok')
    const upgradedHash = canonicalStateHash(legacyDb)
    expect(upgradedHash).toBe(freshHash)

    // Disabling actor-system-background is NOT resurrected by re-running provisioning
    legacyDb.driver.prepare(`
      UPDATE workspace_actor SET status = 'disabled'
      WHERE workspace_id = 'ws-beta' AND actor_id = ?
    `).run(SYSTEM_BACKGROUND_ACTOR_ID)
    provisionWorkspaceSystemActors(legacyDb, { workspaceId: 'ws-beta' })
    expect(z.object({ status: z.string() }).parse(legacyDb.driver.prepare(`
      SELECT status FROM workspace_actor WHERE workspace_id = 'ws-beta' AND actor_id = ?
    `).get(SYSTEM_BACKGROUND_ACTOR_ID)).status).toBe('disabled')
    // Restore active for backup/restore comparison against freshHash
    legacyDb.driver.prepare(`
      UPDATE workspace_actor SET status = 'active'
      WHERE workspace_id = 'ws-beta' AND actor_id = ?
    `).run(SYSTEM_BACKGROUND_ACTOR_ID)

    // Path 3: Backup and restore
    const backupPath = join(dir, 'backup.sqlite')
    const restoredPath = join(dir, 'restored.sqlite')
    expect(await backupDatabase(legacyDb, backupPath)).toMatchObject({
      canonicalStateHash: upgradedHash,
      integrity: 'ok',
      schemaVersion: expectedSchemaVersion(),
    })
    expect(await restoreDatabase({
      authorityDatabasePath: legacyPath,
      backupPath,
      busyTimeoutMs: 5_000,
      destinationPath: restoredPath,
      expectedSchemaVersion: expectedSchemaVersion(),
    })).toMatchObject({
      canonicalStateHash: upgradedHash,
      integrity: 'ok',
      schemaVersion: expectedSchemaVersion(),
    })
    const restoredDb = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
    closeFns.push(() => { if (restoredDb.driver.open) restoredDb.close() })
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
    expect(readBackgroundActors(restoredDb)).toEqual(expectedBackgroundActors)
  })

  it('selects per-stream system principals, enforces allowlist without draft/high-risk-write, and rejects sync-query ports', async () => {
    // 1. Static principal selection contract
    expect(resolveInboundSystemPrincipal({ portKey: 'diagnostic-report-feed', diagnosticCategory: 'laboratory' }))
      .toMatchObject({ actorId: 'actor-lis-system', roleCode: 'lis-system' })
    expect(resolveInboundSystemPrincipal({ portKey: 'diagnostic-report-feed', diagnosticCategory: 'imaging' }))
      .toMatchObject({ actorId: 'actor-ris-system', roleCode: 'ris-system' })
    expect(resolveInboundSystemPrincipal({ portKey: 'diagnostic-report-feed', diagnosticCategory: 'examination' }))
      .toMatchObject({ actorId: 'actor-ris-system', roleCode: 'ris-system' })
    expect(resolveInboundSystemPrincipal({ portKey: 'diagnostic-report-feed', diagnosticCategory: 'pathology' }))
      .toMatchObject({ actorId: 'actor-pathology-system', roleCode: 'pathology-system' })
    for (const nonReportPort of [
      'patient-encounter-feed',
      'service-request-feed',
      'critical-alert-status',
      'external-clinical-write',
      'patient-channel',
    ] as const) {
      expect(resolveInboundSystemPrincipal({ portKey: nonReportPort }))
        .toMatchObject({ actorId: SYSTEM_BACKGROUND_ACTOR_ID, roleCode: 'system-background' })
    }

    // 2. Allowlist invariant: NO draft and NO high-risk-write operations in ANY system principal!
    const catalogById = new Map(hisOperationCatalog.map(op => [op.id, op]))
    expect(BACKGROUND_SYSTEM_PRINCIPAL.actorId).toBe(SYSTEM_BACKGROUND_ACTOR_ID)
    for (const principal of WORKSPACE_SYSTEM_PRINCIPALS) {
      for (const operationId of Object.keys(principal.allowedOperationResources)) {
        expect(operationId.toLowerCase()).not.toContain('draft')
        const catalogEntry = catalogById.get(operationId)
        if (catalogEntry !== undefined) {
          expect(catalogEntry.risk).not.toBe('high-risk-write')
          expect(catalogEntry.identities).toContain('system')
        }
      }
      expect(Object.hasOwn(principal.allowedOperationResources, 'inbound.dead-letter.discard')).toBe(false)
    }

    // 3. Runtime principal resolution & sync-query rejection
    const dir = await makeTempDir('clinmesh-w2-11-principals-')
    const currentNow = new Date('2026-12-08T10:00:00.000Z')
    const { runtimePromise } = createSliceRuntimeWithReferenceAdapters({ dir, now: () => currentNow })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())

    // Sync-query port 'medication-list' MUST be rejected at both kernel and HTTP boundaries and NEVER enter dead-letter
    expect(() => assertInboundPipelinePortKey('medication-list')).toThrow(InboundReliabilityError)
    try {
      assertInboundPipelinePortKey('medication-list')
    } catch (error) {
      expect(error).toBeInstanceOf(InboundReliabilityError)
      expect((error as InboundReliabilityError).code).toBe('INBOUND_PORT_NOT_SUPPORTED')
      expect((error as InboundReliabilityError).status).toBe(400)
    }
    const adminCookie = await signIn(runtime)
    const badBackfillPortRes = await runtime.app.request('/api/his/v1/inbound/sources/actions/backfill', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { portKey: 'medication-list', sourceSystem: 'his-rx' } }),
    })
    expect(badBackfillPortRes.status).toBe(400)
    expect(runtime.inboundReliability.listDeadLetters({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
    }, { status: 'all' }).items).toHaveLength(0)

    const observedActors: Array<{ portKey: string; actorId: string; roleCode: string; actorKind?: string | undefined }> = []
    runtime.inboundReliability.registerMessageHandler('diagnostic-report-feed', (ctx) => {
      observedActors.push({
        portKey: ctx.portKey,
        actorId: ctx.systemActor.actorId,
        roleCode: ctx.systemActor.roleCode,
        actorKind: ctx.systemActor.actorKind,
      })
      return { outcome: 'accepted' }
    })
    runtime.inboundReliability.registerMessageHandler('patient-encounter-feed', (ctx) => {
      observedActors.push({
        portKey: ctx.portKey,
        actorId: ctx.systemActor.actorId,
        roleCode: ctx.systemActor.roleCode,
        actorKind: ctx.systemActor.actorKind,
      })
      return { outcome: 'accepted' }
    })

    for (const [idx, category] of (['laboratory', 'imaging', 'examination', 'pathology'] as const).entries()) {
      const res = await runtime.inboundReliability.ingestRawMessage({
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        portKey: 'diagnostic-report-feed',
        sourceSystem: `src-${category}`,
        rawPayload: JSON.stringify({
          sourceSystem: `src-${category}`,
          fillerReportNo: `RPT-${idx + 1}`,
          externalPatientId: 'EXT-P1',
          category,
          reportStatus: 'final',
          issuedAt: '2026-12-08T10:00:00.000Z',
          observations: [],
        }),
      })
      expect(res.outcome).toBe('accepted')
    }

    const encRes = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'empi-main',
      rawPayload: JSON.stringify({
        sourceSystem: 'empi-main',
        eventType: 'encounter-admitted',
        externalPatientId: 'EXT-P1',
        externalEncounterId: 'EXT-ENC-1',
        admittedAt: '2026-12-08T10:00:00.000Z',
      }),
    })
    expect(encRes.outcome).toBe('accepted')

    expect(observedActors).toEqual([
      { portKey: 'diagnostic-report-feed', actorId: 'actor-lis-system', roleCode: 'lis-system', actorKind: 'system' },
      { portKey: 'diagnostic-report-feed', actorId: 'actor-ris-system', roleCode: 'ris-system', actorKind: 'system' },
      { portKey: 'diagnostic-report-feed', actorId: 'actor-ris-system', roleCode: 'ris-system', actorKind: 'system' },
      { portKey: 'diagnostic-report-feed', actorId: 'actor-pathology-system', roleCode: 'pathology-system', actorKind: 'system' },
      { portKey: 'patient-encounter-feed', actorId: 'actor-system-background', roleCode: 'system-background', actorKind: 'system' },
    ])

    // Disabling actor-system-background blocks subsequent system-background messages into dead-letter instead of substituting another actor
    runtime.database.driver.prepare(`
      UPDATE workspace_actor SET status = 'disabled'
      WHERE workspace_id = 'workspace-demo' AND actor_id = ?
    `).run(SYSTEM_BACKGROUND_ACTOR_ID)

    const disabledRes = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'empi-main',
      sourceMessageId: 'msg-disabled-bg',
      rawPayload: JSON.stringify({
        sourceSystem: 'empi-main',
        eventType: 'encounter-discharged',
        externalPatientId: 'EXT-P1',
        externalEncounterId: 'EXT-ENC-1',
        dischargedAt: '2026-12-08T10:05:00.000Z',
      }),
    })
    expect(disabledRes.outcome).toBe('dead-lettered')
    expect(observedActors).toHaveLength(5)
  }, 30_000)

  it('handles duplicate delivery, sequence gap backfill (failure + HTTP recovery), single malformed message isolation, active dedup, closed immutability, and fail-closed patient-channel verification', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-fault-sim-')
    let currentNow = new Date('2026-12-08T10:00:00.000Z')
    const { suite, runtimePromise } = createSliceRuntimeWithReferenceAdapters({ dir, now: () => currentNow })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())
    const adminCookie = await signIn(runtime)

    // 1. Duplicate delivery idempotency on service-request-feed
    const handledOrders: string[] = []
    runtime.inboundReliability.registerMessageHandler('service-request-feed', (ctx) => {
      const payload = ctx.payload as { placerOrderNo: string }
      handledOrders.push(payload.placerOrderNo)
      return { outcome: 'accepted' }
    })
    suite.serviceRequestFeed.emitEvent({
      sourceSystem: 'his-orders',
      sourceId: 'ORD-001',
      payload: {
        sourceSystem: 'his-orders',
        placerOrderNo: 'ORD-001',
        externalPatientId: 'EXT-P1',
        category: 'laboratory',
        status: 'active',
        serviceCode: 'CBC',
        serviceDisplay: '血常规',
        authoredOn: '2026-12-08T10:00:00.000Z',
      },
    })
    suite.serviceRequestFeed.injectDuplicateSequence(1, 'his-orders')
    const dupPoll = await runtime.inboundReliability.pollSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'service-request-feed',
      sourceSystem: 'his-orders',
    })
    expect(dupPoll.status).toBe('ready')
    expect(dupPoll.processedCount).toBe(1)
    expect(dupPoll.duplicateOrStaleCount).toBe(1)
    expect(handledOrders).toEqual(['ORD-001'])

    // 2. Sequence gap -> backfill failure (preserves backfill_started_at + last_error_summary) -> HTTP backfill recovery
    const handledEncounters: string[] = []
    runtime.inboundReliability.registerMessageHandler('patient-encounter-feed', (ctx) => {
      const payload = ctx.payload as { externalEncounterId?: string }
      const encId = payload.externalEncounterId ?? 'unknown'
      handledEncounters.push(encId)
      if (encId === 'ENC-1') {
        // Inject timeout fault right after seq 1 succeeds so the upcoming gap backfill (2..2) fails!
        suite.patientEncounterFeed.faults.enqueueFault('pullEvents', { kind: 'timeout' })
      }
      return { outcome: 'accepted' }
    })

    for (const seq of [1, 2, 3]) {
      suite.patientEncounterFeed.emitEvent({
        sourceSystem: 'empi-his',
        sourceId: `ENC-${seq}`,
        payload: {
          sourceSystem: 'empi-his',
          eventType: 'encounter-admitted',
          externalPatientId: 'EXT-P1',
          externalEncounterId: `ENC-${seq}`,
          admittedAt: `2026-12-08T10:0${seq}:00.000Z`,
        },
      })
    }
    suite.patientEncounterFeed.hideSequencesFromLivePull([2], 'empi-his')

    const gapFailPoll = await runtime.inboundReliability.pollSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'empi-his',
    })
    expect(gapFailPoll.gapDetected).toBe(true)
    expect(gapFailPoll.backfillTriggered).toBe(true)
    expect(gapFailPoll.backfillOutcome).toBe('failed')
    expect(gapFailPoll.cursor).toMatchObject({
      lastSequence: 1,
      gapFromSequence: 2,
      gapToSequence: 2,
      backfillStatus: 'failed',
    })
    expect(gapFailPoll.cursor?.backfillStartedAt).toBeTruthy()
    expect(gapFailPoll.cursor?.lastErrorSummary).toBeTruthy()
    expect(handledEncounters).toEqual(['ENC-1'])

    // Recover the gap via HTTP POST /api/his/v1/inbound/sources/actions/backfill
    const backfillKey = randomUUID()
    const backfillRes = await runtime.app.request('/api/his/v1/inbound/sources/actions/backfill', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': backfillKey,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          portKey: 'patient-encounter-feed',
          sourceSystem: 'empi-his',
        },
      }),
    })
    expect(backfillRes.status).toBe(200)
    const backfillParsed = inboundBackfillTriggerResponseSchema.parse(await backfillRes.json())
    expect(backfillParsed.data).toMatchObject({
      mode: 'sequence-range',
      outcome: 'completed',
      processedCount: 1,
      cursor: {
        lastSequence: 2,
        gapFromSequence: null,
        gapToSequence: null,
        backfillStatus: 'idle',
        backfillStartedAt: null,
        lastErrorSummary: null,
      },
    })
    expect(handledEncounters).toEqual(['ENC-1', 'ENC-2'])

    // Next live poll advances seamlessly to seq 3
    const nextPoll = await runtime.inboundReliability.pollSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'empi-his',
    })
    expect(nextPoll.processedCount).toBe(1)
    expect(nextPoll.cursor?.lastSequence).toBe(3)
    expect(handledEncounters).toEqual(['ENC-1', 'ENC-2', 'ENC-3'])

    // 3. Single malformed / conflicting message isolation without blocking subsequent messages
    const handledReports: string[] = []
    runtime.inboundReliability.registerMessageHandler('diagnostic-report-feed', (ctx) => {
      const payload = ctx.payload as { fillerReportNo: string }
      if (payload.fillerReportNo === 'RPT-CONFLICT-2') {
        throw new InboundMessageProcessingError('idempotency-conflict', '同源报告修订号发生幂等键冲突')
      }
      handledReports.push(payload.fillerReportNo)
      return { outcome: 'accepted' }
    })

    // First: malformed raw JSON on a source with NO cursor row MUST enter dead-letter without creating a cursor row!
    const noCursorDeadLetter = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-orphan-push',
      sourceMessageId: 'bad-json-1',
      rawPayload: '{not-valid-json',
    })
    expect(noCursorDeadLetter.outcome).toBe('dead-lettered')
    expect(runtime.inboundReliability.listSources(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      { portKey: 'diagnostic-report-feed', sourceSystem: 'lis-orphan-push' },
    ).items).toHaveLength(0)

    // Repeat same open failure -> active dedup increments attempt_count & extends retain_until
    const firstDlId = noCursorDeadLetter.deadLetter!.deadLetterId
    const firstRetainUntil = noCursorDeadLetter.deadLetter!.retainUntil
    currentNow = new Date('2026-12-13T10:00:00.000Z')
    const dedupRepeat = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-orphan-push',
      sourceMessageId: 'bad-json-1',
      rawPayload: '{not-valid-json',
    })
    expect(dedupRepeat.outcome).toBe('dead-lettered')
    expect(dedupRepeat.deadLetter?.deadLetterId).toBe(firstDlId)
    expect(dedupRepeat.deadLetter?.attemptCount).toBe(2)
    expect(dedupRepeat.deadLetter!.retainUntil > firstRetainUntil).toBe(true)

    // Discard firstDlId -> becomes immutable -> subsequent failure with same sourceMessageId creates a NEW row!
    const discardRes = await runtime.app.request(`/api/his/v1/inbound/dead-letters/${firstDlId}/actions/discard`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { resolutionNote: '上游已作废此畸形报文' } }),
    })
    expect(discardRes.status).toBe(200)
    const discardedBody = inboundDeadLetterDiscardResponseSchema.parse(await discardRes.json())
    expect(discardedBody.data.deadLetter.status).toBe('discarded')

    // Re-discarding closed dead letter -> 409 DEAD_LETTER_ALREADY_CLOSED
    const closedRetry = await runtime.app.request(`/api/his/v1/inbound/dead-letters/${firstDlId}/actions/retry`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: {} }),
    })
    expect(closedRetry.status).toBe(409)

    // Re-failing same sourceMessageId after prior row is closed -> brand new dead_letter_id!
    const newRowAfterClose = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-orphan-push',
      sourceMessageId: 'bad-json-1',
      rawPayload: '{still-not-json',
    })
    expect(newRowAfterClose.outcome).toBe('dead-lettered')
    expect(newRowAfterClose.deadLetter?.deadLetterId).not.toBe(firstDlId)
    expect(newRowAfterClose.deadLetter?.attemptCount).toBe(1)

    // Now test isolation in a 3-message pull batch (seq 1 OK, seq 2 idempotency-conflict -> dead-letter, seq 3 OK!)
    for (const reportNo of ['RPT-OK-1', 'RPT-CONFLICT-2', 'RPT-OK-3']) {
      suite.diagnosticReportFeed.emitReportRevision({
        sourceSystem: 'lis-main',
        action: 'create',
        sourceRevision: 'v1',
        payload: {
          sourceSystem: 'lis-main',
          fillerReportNo: reportNo,
          externalPatientId: 'EXT-P1',
          category: 'laboratory',
          reportStatus: 'final',
          issuedAt: currentNow.toISOString(),
          observations: [],
        },
      })
    }
    const isolatedPoll = await runtime.inboundReliability.pollSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-main',
    })
    expect(isolatedPoll.processedCount).toBe(2)
    expect(isolatedPoll.deadLetteredCount).toBe(1)
    expect(isolatedPoll.cursor?.lastSequence).toBe(3)
    expect(handledReports).toEqual(['RPT-OK-1', 'RPT-OK-3'])

    // 4. Patient channel callback: fail-closed on missing/invalid signature, accepted on valid Ed25519 signature
    const handledCallbacks: string[] = []
    runtime.inboundReliability.registerMessageHandler('patient-channel', (ctx) => {
      const payload = ctx.payload as { callbackId: string }
      handledCallbacks.push(payload.callbackId)
      return { outcome: 'accepted' }
    })
    const callbackBody = JSON.stringify({
      sourceSystem: 'wechat-hospital',
      callbackId: 'cb-2026-01',
      clientSubmissionId: 'sub:p1:bp1',
      patientId: 'patient-1',
      channel: 'wechat-miniapp',
      callbackKind: 'questionnaire-submission',
      patientSupplied: true,
      sequence: 1,
      submittedAt: currentNow.toISOString(),
      content: { systolicMmHg: 122 },
    })
    const tsHeader = currentNow.toISOString()

    // Missing signature -> dead-lettered (signature-invalid)
    const missingSigRes = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-channel',
      sourceSystem: 'wechat-hospital',
      sourceMessageId: 'cb-2026-01-nosig',
      rawPayload: callbackBody,
    })
    expect(missingSigRes.outcome).toBe('dead-lettered')
    expect(missingSigRes.deadLetter?.failureKind).toBe('signature-invalid')

    // Retrying a signature-invalid dead letter MUST NOT bypass verification from raw blob
    const retrySigInvalid = await runtime.app.request(
      `/api/his/v1/inbound/dead-letters/${missingSigRes.deadLetter!.deadLetterId}/actions/retry`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': randomUUID(),
          origin: ORIGIN,
        },
        body: JSON.stringify({ input: {} }),
      },
    )
    expect(retrySigInvalid.status).toBe(200)
    const retrySigParsed = inboundDeadLetterRetryResponseSchema.parse(await retrySigInvalid.json())
    expect(retrySigParsed.data.outcome).toBe('requeued')
    expect(handledCallbacks).toEqual([])

    // Valid Ed25519 signature -> accepted!
    const validSig = suite.patientChannel.signCallback({ rawBody: callbackBody, timestampHeader: tsHeader })
    const validCbRes = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-channel',
      sourceSystem: 'wechat-hospital',
      rawPayload: callbackBody,
      signatureInput: {
        signatureHeader: validSig,
        timestampHeader: tsHeader,
        keyId: suite.patientChannel.defaultKeyId,
      },
    })
    expect(validCbRes.outcome).toBe('accepted')
    expect(handledCallbacks).toEqual(['cb-2026-01'])
  }, 30_000)

  it('reflects heartbeat interruption in GET /api/assembly/v1/capabilities syncStatus in real time and recovers via checkHeartbeatsAndBackfill', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-heartbeat-')
    let currentNow = new Date('2026-12-08T10:00:00.000Z')
    const { suite, runtimePromise } = createSliceRuntimeWithReferenceAdapters({ dir, now: () => currentNow })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())
    const adminCookie = await signIn(runtime)

    const telemetryEvents: InboundReliabilityTelemetryEvent[] = []
    runtime.inboundReliability.setTelemetryObserver((event) => {
      telemetryEvents.push(event)
    })

    const fetchCapabilitySyncStatus = async (portKey: string) => {
      const res = await runtime.app.request('/api/assembly/v1/capabilities', {
        headers: { cookie: adminCookie },
      })
      expect(res.status).toBe(200)
      const body = capabilityMatrixResponseSchema.parse(await res.json())
      return body.items.find(c => c.portKey === portKey)?.syncStatus
    }

    // Initially no cursors -> syncStatus omitted (undefined)
    expect(await fetchCapabilitySyncStatus('critical-alert-status')).toBeUndefined()
    expect(await fetchCapabilitySyncStatus('external-clinical-write')).toBeUndefined()

    // Handshake both status streams -> syncStatus: 'ok'
    await runtime.inboundReliability.handshakeSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: 'lis-alerts',
    })
    await runtime.inboundReliability.handshakeSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'external-clinical-write',
      sourceSystem: 'reference-hospital-clinical-write',
    })
    expect(await fetchCapabilitySyncStatus('critical-alert-status')).toBe('ok')
    expect(await fetchCapabilitySyncStatus('external-clinical-write')).toBe('ok')

    // Prepare an external-clinical-write submission and downstream status transition + critical alert status
    const handledAlertEntities: string[] = []
    const handledWriteEntities: string[] = []
    runtime.inboundReliability.registerMessageHandler('critical-alert-status', (ctx) => {
      handledAlertEntities.push(ctx.messageId ?? 'unknown')
      return { outcome: 'accepted' }
    })
    runtime.inboundReliability.registerMessageHandler('external-clinical-write', (ctx) => {
      handledWriteEntities.push(ctx.messageId ?? 'unknown')
      return { outcome: 'accepted' }
    })

    const submitKey = randomUUID()
    const submitRes = await suite.externalClinicalWrite.submitCommand({
      idempotencyKey: submitKey,
      changesetId: 'cs-hb-1',
      stepIndex: 0,
      writeKind: 'medication-order-draft',
      patientId: 'patient-1',
      encounterId: 'enc-1',
      approvedByActorId: 'actor-doctor',
      approvedAt: currentNow.toISOString(),
      payload: { drugCode: 'ASP-100' },
    })
    expect(submitRes.status).toBe('submitted')

    // Advance clock by 70s (> 2 * 30s heartbeat interval) without heartbeats -> syncStatus: 'interrupted'!
    currentNow = new Date('2026-12-08T10:01:10.000Z')
    expect(await fetchCapabilitySyncStatus('critical-alert-status')).toBe('interrupted')
    expect(await fetchCapabilitySyncStatus('external-clinical-write')).toBe('interrupted')

    // Emit missed events during interruption
    suite.criticalAlertStatus.emitStatusUpdate({
      sourceSystem: 'lis-alerts',
      alertId: 'ALERT-HB-1',
      patientId: 'patient-1',
      diagnosticReportId: 'RPT-HB-1',
      diagnosticReportVersion: 1,
      state: 'acknowledged',
      stateSequence: 1,
      severity: 'critical',
      summaryZh: '血钾 6.9 mmol/L 已签收',
      acknowledgedByStaffId: 'DOC-1',
      acknowledgedAt: currentNow.toISOString(),
      readOnly: true,
    })
    suite.externalClinicalWrite.returnSubmission(submitKey, {
      returnReason: '药房库存不足退回',
      returnedBy: '药师审核',
      returnedAt: currentNow.toISOString(),
    })

    // Heartbeat watcher detects interruption, emits telemetry, and runs catch-up backfill!
    const checks = await runtime.inboundReliability.checkHeartbeatsAndBackfill({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
    })
    expect(checks).toHaveLength(2)
    expect(checks.every(c => c.backfillTriggered && c.backfillOutcome === 'completed')).toBe(true)
    expect(handledAlertEntities).toHaveLength(1)
    // submitCommand emits initial accepted status event + returnSubmission emits returned status event
    expect(handledWriteEntities).toHaveLength(2)
    expect(telemetryEvents.filter(e => e.event === 'inbound.heartbeat.interrupted')).toHaveLength(2)

    // Still interrupted until a fresh heartbeat arrives (0-heartbeat backfill MUST NOT falsely clear interrupted!)
    // Also verify W2-8 extended fields (plugins, deploymentPolicy, launchSignature) coexist with W2-11 syncStatus.
    const interruptedCapRes = await runtime.app.request('/api/assembly/v1/capabilities', {
      headers: { cookie: adminCookie },
    })
    expect(interruptedCapRes.status).toBe(200)
    const interruptedCapabilities = capabilityMatrixResponseSchema.parse(await interruptedCapRes.json())
    expect(interruptedCapabilities.plugins.length).toBeGreaterThan(0)
    expect(interruptedCapabilities.deploymentPolicy.length).toBeGreaterThan(0)
    expect(interruptedCapabilities.launchSignature).toBe('disabled')
    expect(
      interruptedCapabilities.items.find(item => item.portKey === 'critical-alert-status')?.syncStatus,
    ).toBe('interrupted')
    expect(
      interruptedCapabilities.items.find(item => item.portKey === 'external-clinical-write')?.syncStatus,
    ).toBe('interrupted')

    // Emit fresh heartbeats and poll -> syncStatus recovers to 'ok' in real time!
    suite.criticalAlertStatus.emitHeartbeat(currentNow.toISOString())
    suite.externalClinicalWrite.emitStatusHeartbeat(currentNow.toISOString())
    await runtime.inboundReliability.pollSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: 'lis-alerts',
    })
    await runtime.inboundReliability.pollSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'external-clinical-write',
      sourceSystem: 'reference-hospital-clinical-write',
    })
    // Also verify handshake refreshes lis-alerts (since defaultSourceSystem in reference adapter may differ from 'lis-alerts')
    await runtime.inboundReliability.handshakeSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: 'lis-alerts',
    })
    expect(await fetchCapabilitySyncStatus('critical-alert-status')).toBe('ok')
    expect(await fetchCapabilitySyncStatus('external-clinical-write')).toBe('ok')
  }, 30_000)

  it('enforces RBAC & identity boundaries: agents (assist AND sandbox evaluation) and system principals cannot discard dead letters; human admin succeeds with audit', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-rbac-')
    const currentNow = new Date('2026-12-08T10:00:00.000Z')
    const { runtimePromise } = createSliceRuntimeWithReferenceAdapters({ dir, now: () => currentNow })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

    const enqueued = await runtime.inboundReliability.enqueueDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'service-request-feed',
      sourceSystem: 'his-orders',
      sourceMessageId: 'msg-rbac-1',
      failureKind: 'schema-invalid',
      failureSummary: '字段缺失',
      rawPayload: JSON.stringify({ broken: true }),
    })
    const dlId = enqueued.record.deadLetterId

    // Create admin-scoped assist Agent Grant and sandbox evaluation Agent Grant
    const adminSession = await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))
    const adminPractitionerRoleId = adminSession.actor.practitionerRoleId
    expect(adminPractitionerRoleId).toBeTruthy()
    const adminHeaders = new Headers({
      cookie: adminCookie,
      origin: ORIGIN,
      'x-clinmesh-practitioner-role': adminPractitionerRoleId!,
    })
    const agentClient = await runtime.identity.createAgentClient(
      adminHeaders,
      { name: 'Inbound Ops Test Agent' },
      randomUUID(),
    )
    const assistGrant = await runtime.identity.createAgentGrant(adminHeaders, {
      agentClientId: agentClient.agentClientId,
      operationIds: ['inbound.sources.list', 'inbound.dead-letters.list'],
      practitionerRoleId: adminPractitionerRoleId!,
      purpose: 'assist',
      ttlSeconds: 3_600,
    }, randomUUID())

    // Evaluation grant in sandbox world attempting to include discard MUST be rejected at grant issuance time
    // because inbound.dead-letter.discard is in HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS!
    await expect(runtime.identity.createAgentGrant(adminHeaders, {
      agentClientId: agentClient.agentClientId,
      operationIds: [
        'inbound.sources.list',
        'inbound.dead-letters.list',
        'inbound.backfill.trigger',
        'inbound.dead-letter.retry',
        'inbound.dead-letter.discard',
      ],
      practitionerRoleId: adminPractitionerRoleId!,
      purpose: 'evaluation',
      ttlSeconds: 3_600,
    }, randomUUID())).rejects.toThrow(IdentityError)

    // Evaluation grant with the remaining inbound ops succeeds, but attempting HTTP discard is rejected (403)
    const evalGrant = await runtime.identity.createAgentGrant(adminHeaders, {
      agentClientId: agentClient.agentClientId,
      operationIds: [
        'inbound.sources.list',
        'inbound.dead-letters.list',
        'inbound.backfill.trigger',
        'inbound.dead-letter.retry',
      ],
      practitionerRoleId: adminPractitionerRoleId!,
      purpose: 'evaluation',
      ttlSeconds: 3_600,
    }, randomUUID())

    // 1. Query endpoints: admin human & admin-granted agent allowed; doctor human forbidden (403)
    const adminListSources = await runtime.app.request('/api/his/v1/inbound/sources', {
      headers: { cookie: adminCookie },
    })
    expect(adminListSources.status).toBe(200)
    inboundSourcesListResponseSchema.parse(await adminListSources.json())

    const agentListDeadLetters = await runtime.app.request('/api/his/v1/inbound/dead-letters?status=open', {
      headers: { authorization: `Bearer ${assistGrant.token}` },
    })
    expect(agentListDeadLetters.status).toBe(200)
    expect(inboundDeadLettersListResponseSchema.parse(await agentListDeadLetters.json()).items).toHaveLength(1)

    const doctorListDeadLetters = await runtime.app.request('/api/his/v1/inbound/dead-letters', {
      headers: { cookie: doctorCookie },
    })
    expect(doctorListDeadLetters.status).toBe(403)

    // 2. Discard dead letter (high-risk-write, human admin ONLY):
    // - assist agent -> 403
    const assistDiscard = await runtime.app.request(`/api/his/v1/inbound/dead-letters/${dlId}/actions/discard`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${assistGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({ input: { resolutionNote: 'assist agent 尝试丢弃' } }),
    })
    expect(assistDiscard.status).toBe(403)

    // - sandbox evaluation agent -> ALSO 403 (explicitly rejected by kernel!)
    const evalDiscard = await runtime.app.request(`/api/his/v1/inbound/dead-letters/${dlId}/actions/discard`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${evalGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({ input: { resolutionNote: 'evaluation agent 尝试丢弃' } }),
    })
    expect(evalDiscard.status).toBe(403)

    // - doctor human -> 403
    const doctorDiscard = await runtime.app.request(`/api/his/v1/inbound/dead-letters/${dlId}/actions/discard`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { resolutionNote: '非管理员尝试丢弃' } }),
    })
    expect(doctorDiscard.status).toBe(403)

    // - system principal calling service directly -> 403 (blocked by CommandExecutor system allowlist AND kernel human-only check)
    const bgActor = runtime.identity.resolveSystemActor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      scenarioRunId: adminSession.actor.scenarioRunId,
      actorId: SYSTEM_BACKGROUND_ACTOR_ID,
      operation: 'inbound.dead-letter.retry',
      resource: 'inbound-dead-letter',
    })
    expect(() => runtime.inboundReliability.discardDeadLetter({
      context: bgActor,
      deadLetterId: dlId,
      idempotencyKey: randomUUID(),
      resolutionNote: '系统主体尝试丢弃',
    })).toThrow(IdentityError)
    // - agent ActorContext calling service directly -> 403 InboundReliabilityError(OPERATION_IDENTITY_NOT_ALLOWED)
    expect(() => runtime.inboundReliability.discardDeadLetter({
      context: { ...adminSession.actor, actorKind: 'agent' },
      deadLetterId: dlId,
      idempotencyKey: randomUUID(),
      resolutionNote: '智能体上下文尝试直调服务丢弃',
    })).toThrow(InboundReliabilityError)

    // - human administrator -> 200 + resolvedByActorId + retainUntil updated + audit_log written
    const humanDiscardKey = randomUUID()
    const humanDiscard = await runtime.app.request(`/api/his/v1/inbound/dead-letters/${dlId}/actions/discard`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': humanDiscardKey,
        origin: ORIGIN,
      },
      body: JSON.stringify({ input: { resolutionNote: '管理员人工确认丢弃' } }),
    })
    expect(humanDiscard.status).toBe(200)
    const discardParsed = inboundDeadLetterDiscardResponseSchema.parse(await humanDiscard.json())
    expect(discardParsed.data.deadLetter).toMatchObject({
      deadLetterId: dlId,
      status: 'discarded',
      resolvedByActorId: adminSession.actor.actorId,
      resolutionNote: '管理员人工确认丢弃',
      retainUntil: '2027-01-07T10:00:00.000Z',
    })

    // Audit log recorded for human admin
    const auditRow = z.object({
      actor_id: z.string(),
      operation: z.string(),
      outcome: z.string(),
    }).parse(runtime.database.driver.prepare(`
      SELECT actor_id, operation, outcome FROM audit_log
      WHERE audit_id = ?
    `).get(discardParsed.auditId))
    expect(auditRow).toEqual({
      actor_id: adminSession.actor.actorId,
      operation: 'inbound.dead-letter.discard',
      outcome: 'success',
    })
  }, 30_000)

  it('stores raw dead-letter payloads only in BlobStore (zero raw payload in SQLite/logs/telemetry/HTTP), sweeps after 30 days with crash-resume and orphan cleanup, and falls back to fetchById / sequence-backfill when blob is missing', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-retention-')
    let currentNow = new Date('2026-12-01T00:00:00.000Z')
    const { suite, dbPath, dataDir, runtimePromise } = createSliceRuntimeWithReferenceAdapters({
      dir,
      now: () => currentNow,
      retentionDays: 30,
    })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())
    const adminCookie = await signIn(runtime)

    const capturedLogs: Array<Readonly<Record<string, unknown>>> = []
    const capturedTelemetry: InboundReliabilityTelemetryEvent[] = []
    runtime.inboundReliability.setLogger({
      info: entry => capturedLogs.push(entry),
      warn: entry => capturedLogs.push(entry),
      error: entry => capturedLogs.push(entry),
    })
    runtime.inboundReliability.setTelemetryObserver(event => capturedTelemetry.push(event))

    const rawSentinel = 'PHI-SENSITIVE-RAW-BODY-TOKEN-99887766'
    const badRawPayload = JSON.stringify({
      sourceSystem: 'lis-secret',
      secretPatientName: rawSentinel,
      malformed: true,
    })

    const dl1 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-secret',
      sourceMessageId: 'msg-secret-1',
      rawPayload: badRawPayload,
    })
    expect(dl1.outcome).toBe('dead-lettered')
    const dl1Record = dl1.deadLetter!
    expect(dl1Record.payloadBlobRef).toBe(buildDeadLetterBlobKey(dl1Record.deadLetterId, dl1Record.payloadSha256))
    expect(dl1Record.retainUntil).toBe('2026-12-31T00:00:00.000Z')

    // 1. Verify raw payload exists in BlobStore, and NEVER in SQLite, HTTP, logs, or telemetry!
    const blobStore = new LocalFsBlobStore(join(dataDir, 'blobs'))
    const storedBlob = await blobStore.get(dl1Record.payloadBlobRef!)
    expect(Buffer.from(storedBlob).toString('utf8')).toContain(rawSentinel)

    // Checkpoint WAL and inspect raw SQLite file bytes -> zero raw payload!
    runtime.database.driver.pragma('wal_checkpoint(TRUNCATE)')
    const rawSqliteBytes = await readFile(dbPath)
    expect(rawSqliteBytes.includes(Buffer.from(rawSentinel, 'utf8'))).toBe(false)

    // HTTP dead-letter list -> zero raw payload and no raw blob path leaked
    const listRes = await runtime.app.request('/api/his/v1/inbound/dead-letters?status=all', {
      headers: { cookie: adminCookie },
    })
    const listText = await listRes.text()
    expect(listText).not.toContain(rawSentinel)
    expect(listText).not.toContain(INBOUND_DEAD_LETTER_BLOB_PREFIX)

    // Logs & telemetry -> zero raw payload, only deadLetterId & payloadSha256
    expect(JSON.stringify(capturedLogs)).not.toContain(rawSentinel)
    expect(JSON.stringify(capturedTelemetry)).not.toContain(rawSentinel)
    expect(capturedTelemetry.some(
      e => e.event === 'inbound.dead-letter.enqueued'
        && e.deadLetterId === dl1Record.deadLetterId
        && e.payloadSha256 === dl1Record.payloadSha256,
    )).toBe(true)

    // 2. Sweep before 30d -> blob preserved; advance to day 31 -> crash after blob delete -> resume sweep clears DB ref!
    currentNow = new Date('2026-12-20T00:00:00.000Z')
    const earlySweep = await runtime.inboundReliability.sweepExpiredDeadLetterPayloads()
    expect(earlySweep.blobsDeleted).toBe(0)
    expect(await blobStore.head(dl1Record.payloadBlobRef!)).toBeDefined()

    // Plant an orphan blob under inbound-dead-letters/ to test orphan cleanup
    const orphanKey = `${INBOUND_DEAD_LETTER_BLOB_PREFIX}/orphan-stale-000000.bin`
    await blobStore.put(orphanKey, new TextEncoder().encode('orphan-payload'))
    expect(await blobStore.head(orphanKey)).toBeDefined()

    // Advance past 30 days -> simulate crash right after blob deletion (before clearing SQLite payload_blob_ref)
    currentNow = new Date('2027-01-02T00:00:00.000Z')
    await expect(runtime.inboundReliability.sweepExpiredDeadLetterPayloads({
      onBeforeClearDbRef: () => {
        throw new Error('simulated crash between blob delete and DB clear')
      },
    })).rejects.toThrow(/simulated crash/)

    // Blob file is ALREADY gone from disk, but SQLite payload_blob_ref is STILL set!
    expect(await blobStore.head(dl1Record.payloadBlobRef!)).toBeUndefined()
    expect(runtime.inboundReliability.getDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      deadLetterId: dl1Record.deadLetterId,
    })?.payloadBlobRef).toBe(dl1Record.payloadBlobRef)

    // Next sweep run resumes cleanly (ENOENT treated as success), clears payload_blob_ref, preserves metadata, and deletes orphan!
    const resumedSweep = await runtime.inboundReliability.sweepExpiredDeadLetterPayloads()
    expect(resumedSweep.dbRefsCleared).toBe(1)
    expect(resumedSweep.orphansDeleted).toBe(1)
    expect(await blobStore.head(orphanKey)).toBeUndefined()
    const afterSweepRow = runtime.inboundReliability.getDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      deadLetterId: dl1Record.deadLetterId,
    })
    expect(afterSweepRow).toMatchObject({
      deadLetterId: dl1Record.deadLetterId,
      payloadSha256: dl1Record.payloadSha256,
      payloadBlobRef: null,
      status: 'open',
      failureKind: 'schema-invalid',
    })

    // 3. Missing-blob fallback A: fetchById recovery on diagnostic-report-feed
    const recoveredReports: string[] = []
    runtime.inboundReliability.registerMessageHandler('diagnostic-report-feed', (ctx) => {
      const payload = ctx.payload as { fillerReportNo: string }
      recoveredReports.push(payload.fillerReportNo)
      return { outcome: 'accepted' }
    })
    suite.diagnosticReportFeed.emitReportRevision({
      sourceSystem: 'lis-fallback',
      action: 'create',
      sourceRevision: 'v1',
      payload: {
        sourceSystem: 'lis-fallback',
        fillerReportNo: 'RPT-FETCH-RECOVERY',
        externalPatientId: 'EXT-P9',
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: currentNow.toISOString(),
        observations: [],
      },
    })
    const dlFetch = await runtime.inboundReliability.enqueueDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-fallback',
      sourceMessageId: 'RPT-FETCH-RECOVERY',
      failureKind: 'handler-error',
      failureSummary: '瞬时异常',
      rawPayload: '{"placeholder":true}',
    })
    // Simulate blob purged / missing after backup restore
    await blobStore.delete(dlFetch.record.payloadBlobRef!)
    expect(await blobStore.head(dlFetch.record.payloadBlobRef!)).toBeUndefined()

    const retryFetchRes = await runtime.app.request(
      `/api/his/v1/inbound/dead-letters/${dlFetch.record.deadLetterId}/actions/retry`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': randomUUID(),
          origin: ORIGIN,
        },
        body: JSON.stringify({ input: {} }),
      },
    )
    expect(retryFetchRes.status).toBe(200)
    const retryFetchParsed = inboundDeadLetterRetryResponseSchema.parse(await retryFetchRes.json())
    expect(retryFetchParsed.data.outcome).toBe('resolved')
    expect(retryFetchParsed.data.recoverySource).toBe('fetch-by-id')
    expect(retryFetchParsed.data.deadLetter.status).toBe('resolved')
    expect(recoveredReports).toEqual(['RPT-FETCH-RECOVERY'])

    // 4. Missing-blob fallback B: sequence-backfill recovery on critical-alert-status (where fetchById is unsupported!)
    const recoveredAlerts: string[] = []
    runtime.inboundReliability.registerMessageHandler('critical-alert-status', (ctx) => {
      recoveredAlerts.push(ctx.messageId ?? 'unknown')
      return { outcome: 'accepted' }
    })
    const emittedAlert = suite.criticalAlertStatus.emitStatusUpdate({
      sourceSystem: 'lis-alert-fallback',
      alertId: 'ALERT-SEQ-RECOVERY',
      patientId: 'patient-9',
      diagnosticReportId: 'RPT-9',
      diagnosticReportVersion: 1,
      state: 'raised',
      stateSequence: 1,
      severity: 'critical',
      summaryZh: '血钠 118 mmol/L',
      readOnly: true,
    })
    const dlSeq = await runtime.inboundReliability.enqueueDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: 'lis-alert-fallback',
      sourceMessageId: emittedAlert.envelope.messageId,
      sourceSequence: emittedAlert.envelope.streamSequence,
      failureKind: 'handler-error',
      failureSummary: '下游处理瞬时异常',
      rawPayload: '{"placeholder":true}',
    })
    await blobStore.delete(dlSeq.record.payloadBlobRef!)

    const retrySeqRes = await runtime.app.request(
      `/api/his/v1/inbound/dead-letters/${dlSeq.record.deadLetterId}/actions/retry`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': randomUUID(),
          origin: ORIGIN,
        },
        body: JSON.stringify({ input: {} }),
      },
    )
    expect(retrySeqRes.status).toBe(200)
    const retrySeqParsed = inboundDeadLetterRetryResponseSchema.parse(await retrySeqRes.json())
    expect(retrySeqParsed.data.outcome).toBe('resolved')
    expect(retrySeqParsed.data.recoverySource).toBe('sequence-backfill')
    expect(retrySeqParsed.data.deadLetter.status).toBe('resolved')
    expect(recoveredAlerts).toEqual([emittedAlert.envelope.messageId])

    // Final check: ZERO raw sentinel in all accumulated logs & telemetry
    expect(JSON.stringify(capturedLogs)).not.toContain(rawSentinel)
    expect(JSON.stringify(capturedTelemetry)).not.toContain(rawSentinel)
  }, 30_000)

  it('prevents PII and raw error message leakage, recovers fetchById exceptions from retrying to open, enforces retry/backfill concurrency 409, honors autoBackfillGaps=false, and blocks agent actors and inactive runs', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-hardening-')
    let currentNow = new Date('2026-12-08T10:00:00.000Z')
    const { suite, dataDir, runtimePromise } = createSliceRuntimeWithReferenceAdapters({
      dir,
      now: () => currentNow,
      retentionDays: 30,
    })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())
    const adminCookie = await signIn(runtime)
    const adminSession = await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))
    const blobStore = new LocalFsBlobStore(join(dataDir, 'blobs'))

    const capturedLogs: Array<Readonly<Record<string, unknown>>> = []
    const capturedTelemetry: InboundReliabilityTelemetryEvent[] = []
    runtime.inboundReliability.setLogger({
      info: entry => capturedLogs.push(entry),
      warn: entry => capturedLogs.push(entry),
      error: entry => capturedLogs.push(entry),
    })
    runtime.inboundReliability.setTelemetryObserver(event => capturedTelemetry.push(event))

    // 1. patient-encounter-feed without sourceMessageId uses sha256 prefix, NEVER externalPatientId PII
    const sensitivePatientId = 'SENSITIVE-EXT-PID-99887766'
    runtime.inboundReliability.registerMessageHandler('patient-encounter-feed', () => ({
      outcome: 'dead-letter',
      failureKind: 'patient-unmatched',
      failureSummary: '患者未命中主索引',
    }), { sourceSystem: 'his-pii-guard' })

    const rawEncounterPayload = JSON.stringify({
      sourceSystem: 'his-pii-guard',
      eventType: 'encounter-admitted',
      externalPatientId: sensitivePatientId,
      externalEncounterId: 'EXT-ENC-PII-001',
      patientName: '张敏',
      gender: 'female',
      birthDate: '1988-02-02',
      departmentCode: 'CARDIO',
      departmentName: '心内科',
      encounterClass: 'outpatient',
      admittedAt: '2026-12-08T10:00:00.000Z',
    })
    const piiIngest = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'his-pii-guard',
      rawPayload: rawEncounterPayload,
    })
    expect(piiIngest.outcome).toBe('dead-lettered')
    expect(piiIngest.deadLetter?.sourceMessageId).toMatch(/^patient-encounter:sha256:[a-f0-9]{16}$/)
    expect(piiIngest.deadLetter?.sourceMessageId).not.toContain(sensitivePatientId)
    expect(JSON.stringify(capturedLogs)).not.toContain(sensitivePatientId)
    expect(JSON.stringify(capturedTelemetry)).not.toContain(sensitivePatientId)

    // 2. autoBackfillGaps: false in pollSource skips BOTH primary and ingestRawMessage secondary backfill
    const encounterPort = runtime.moduleHost.ports.resolve(PATIENT_ENCOUNTER_FEED_PORT)
    let encounterPullCalls = 0
    const origEncounterPull = encounterPort.pullEvents.bind(encounterPort)
    encounterPort.pullEvents = async (arg) => {
      encounterPullCalls += 1
      return origEncounterPull(arg)
    }
    runtime.inboundReliability.registerMessageHandler('patient-encounter-feed', () => ({
      outcome: 'accepted',
    }), { sourceSystem: 'his-no-backfill' })

    // Seed sequence 1, then emit sequence 2 & 3, poll with afterSequence=1 returning ONLY seq 3 to simulate a gap
    suite.patientEncounterFeed.emitEvent({
      sourceSystem: 'his-no-backfill',
      sourceId: 'EXT-ENC-NB-1',
      payload: {
        sourceSystem: 'his-no-backfill',
        eventType: 'encounter-admitted',
        externalPatientId: 'EXT-NB-1',
        externalEncounterId: 'EXT-ENC-NB-1',
        patientName: '合成患者甲',
        gender: 'male',
        birthDate: '1980-01-01',
        departmentCode: 'CARDIO',
        departmentName: '心内科',
        encounterClass: 'outpatient',
        admittedAt: '2026-12-08T10:00:00.000Z',
      },
    })
    const pollInitial = await runtime.inboundReliability.pollSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'his-no-backfill',
      autoBackfillGaps: false,
    })
    expect(pollInitial.processedCount).toBe(1)
    expect(encounterPullCalls).toBe(1)

    // Emit seq 2 and seq 3; mock pullEvents once to return only seq 3 (gap at seq 2)
    suite.patientEncounterFeed.emitEvent({
      sourceSystem: 'his-no-backfill',
      sourceId: 'EXT-ENC-NB-2',
      payload: {
        sourceSystem: 'his-no-backfill',
        eventType: 'encounter-admitted',
        externalPatientId: 'EXT-NB-2',
        externalEncounterId: 'EXT-ENC-NB-2',
        patientName: '合成患者乙',
        gender: 'female',
        birthDate: '1981-01-01',
        departmentCode: 'CARDIO',
        departmentName: '心内科',
        encounterClass: 'outpatient',
        admittedAt: '2026-12-08T10:01:00.000Z',
      },
    })
    const seq3Emitted = suite.patientEncounterFeed.emitEvent({
      sourceSystem: 'his-no-backfill',
      sourceId: 'EXT-ENC-NB-3',
      payload: {
        sourceSystem: 'his-no-backfill',
        eventType: 'encounter-admitted',
        externalPatientId: 'EXT-NB-3',
        externalEncounterId: 'EXT-ENC-NB-3',
        patientName: '合成患者丙',
        gender: 'female',
        birthDate: '1982-01-01',
        departmentCode: 'CARDIO',
        departmentName: '心内科',
        encounterClass: 'outpatient',
        admittedAt: '2026-12-08T10:02:00.000Z',
      },
    })
    let gapPollPullCount = 0
    encounterPort.pullEvents = async () => {
      gapPollPullCount += 1
      return {
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: 'his-no-backfill',
        events: [seq3Emitted],
        hasMore: false,
        latestSequence: seq3Emitted.sequence,
      }
    }
    const pollNoBackfill = await runtime.inboundReliability.pollSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'his-no-backfill',
      autoBackfillGaps: false,
    })
    expect(pollNoBackfill.gapDetected).toBe(true)
    expect(pollNoBackfill.backfillTriggered).toBe(false)
    expect(pollNoBackfill.processedCount).toBe(1)
    // Only the initial pullEvents occurred; ZERO secondary backfill pullEvents inside ingestRawMessage!
    expect(gapPollPullCount).toBe(1)

    // 3. Unknown exception in backfill NEVER leaks raw error.message
    const secretBackfillErr = 'SECRET_SQL_OR_PATIENT_DATA_MUST_NOT_LEAK'
    encounterPort.pullEvents = async () => {
      throw new TypeError(secretBackfillErr)
    }
    const failedBackfill = await runtime.inboundReliability.triggerBackfill({
      context: adminSession.actor,
      portKey: 'patient-encounter-feed',
      sourceSystem: 'his-no-backfill',
      idempotencyKey: randomUUID(),
    })
    expect(failedBackfill.data.outcome).toBe('failed')
    expect(failedBackfill.data.errorSummary).toContain('TypeError')
    expect(failedBackfill.data.errorSummary).not.toContain(secretBackfillErr)
    expect(failedBackfill.data.cursor.lastErrorSummary).not.toContain(secretBackfillErr)

    // 4. retryDeadLetter: fetchById throwing rolls back to 'open' (never stuck 'retrying'), increments attemptCount, extends retainUntil, and rejects concurrent retry with 409
    const reportPort = runtime.moduleHost.ports.resolve(DIAGNOSTIC_REPORT_FEED_PORT)
    const secretFetchErr = 'SECRET_UPSTREAM_AUTH_HEADER_LEAK'
    let releaseFirstFetch!: () => void
    let firstFetchStarted!: () => void
    const firstFetchStartedPromise = new Promise<void>((resolveStarted) => {
      firstFetchStarted = resolveStarted
    })
    const firstFetchGate = new Promise<void>((resolveGate) => {
      releaseFirstFetch = resolveGate
    })
    let fetchAttempt = 0
    reportPort.fetchById = async () => {
      fetchAttempt += 1
      if (fetchAttempt === 1) {
        firstFetchStarted()
        await firstFetchGate
      }
      throw new RangeError(secretFetchErr)
    }

    const dlThrowing = await runtime.inboundReliability.enqueueDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-throw-test',
      sourceMessageId: 'RPT-THROW-1',
      failureKind: 'handler-error',
      failureSummary: '初始处理异常',
      rawPayload: '{"placeholder":true}',
    })
    const initialRetainUntil = dlThrowing.record.retainUntil
    await blobStore.delete(dlThrowing.record.payloadBlobRef!)

    // Advance time so retainUntil extension is strictly observable
    currentNow = new Date('2026-12-09T10:00:00.000Z')

    // Start first retry (pauses inside fetchById while row is claimed as 'retrying')
    const firstRetryPromise = runtime.inboundReliability.retryDeadLetter({
      context: adminSession.actor,
      deadLetterId: dlThrowing.record.deadLetterId,
      idempotencyKey: randomUUID(),
    })
    await firstFetchStartedPromise

    // Second concurrent retry MUST fail with 409 DEAD_LETTER_RETRY_IN_PROGRESS
    let concurrentRetryErr: unknown
    try {
      await runtime.inboundReliability.retryDeadLetter({
        context: adminSession.actor,
        deadLetterId: dlThrowing.record.deadLetterId,
        idempotencyKey: randomUUID(),
      })
    } catch (error) {
      concurrentRetryErr = error
    }
    expect(concurrentRetryErr).toBeInstanceOf(InboundReliabilityError)
    expect((concurrentRetryErr as InboundReliabilityError).status).toBe(409)
    expect((concurrentRetryErr as InboundReliabilityError).code).toBe('DEAD_LETTER_RETRY_IN_PROGRESS')

    // Release first fetchById -> throws RangeError -> retryDeadLetter commits requeued ('open'), attemptCount=2, retainUntil extended, zero raw message leak!
    releaseFirstFetch()
    const requeuedResp = await firstRetryPromise
    expect(requeuedResp.data.outcome).toBe('requeued')
    expect(requeuedResp.data.deadLetter.status).toBe('open')
    expect(requeuedResp.data.deadLetter.attemptCount).toBe(2)
    expect(Date.parse(requeuedResp.data.deadLetter.retainUntil)).toBeGreaterThan(Date.parse(initialRetainUntil))
    expect(requeuedResp.data.failureSummary).toContain('RangeError')
    expect(requeuedResp.data.failureSummary).not.toContain(secretFetchErr)

    // 5. Concurrent triggerBackfill for same (workspaceId, epoch, portKey, sourceSystem) rejects with 409 BACKFILL_ALREADY_IN_PROGRESS
    let releaseBackfill!: () => void
    let backfillStarted!: () => void
    const backfillStartedPromise = new Promise<void>((r) => { backfillStarted = r })
    const backfillGate = new Promise<void>((r) => { releaseBackfill = r })
    encounterPort.pullEvents = async () => {
      backfillStarted()
      await backfillGate
      return {
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: 'his-no-backfill',
        events: [],
        hasMore: false,
      }
    }
    const firstBackfillPromise = runtime.inboundReliability.triggerBackfill({
      context: adminSession.actor,
      portKey: 'patient-encounter-feed',
      sourceSystem: 'his-no-backfill',
      idempotencyKey: randomUUID(),
    })
    await backfillStartedPromise
    let concurrentBackfillErr: unknown
    try {
      await runtime.inboundReliability.triggerBackfill({
        context: adminSession.actor,
        portKey: 'patient-encounter-feed',
        sourceSystem: 'his-no-backfill',
        idempotencyKey: randomUUID(),
      })
    } catch (error) {
      concurrentBackfillErr = error
    }
    expect(concurrentBackfillErr).toBeInstanceOf(InboundReliabilityError)
    expect((concurrentBackfillErr as InboundReliabilityError).status).toBe(409)
    expect((concurrentBackfillErr as InboundReliabilityError).code).toBe('BACKFILL_ALREADY_IN_PROGRESS')
    releaseBackfill()
    await firstBackfillPromise

    // 6. Agent actor kind is explicitly rejected on triggerBackfill & retryDeadLetter
    await expect(runtime.inboundReliability.triggerBackfill({
      context: { ...adminSession.actor, actorKind: 'agent', agentGrantId: 'grant-synthetic-agent' },
      portKey: 'patient-encounter-feed',
      sourceSystem: 'his-no-backfill',
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'OPERATION_IDENTITY_NOT_ALLOWED', status: 403 })

    await expect(runtime.inboundReliability.retryDeadLetter({
      context: { ...adminSession.actor, actorKind: 'agent', agentGrantId: 'grant-synthetic-agent' },
      deadLetterId: dlThrowing.record.deadLetterId,
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'OPERATION_IDENTITY_NOT_ALLOWED', status: 403 })

    // 7. listSources aggregates pending dead letters via LEFT JOIN GROUP BY cleanly
    const listedSources = runtime.inboundReliability.listSources(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
    )
    expect(listedSources.items.length).toBeGreaterThanOrEqual(1)

    // 8. Inactive scenario run fails fast BEFORE mutating dead-letter status or calling external ports
    const inactiveActor = { ...adminSession.actor, scenarioRunId: 'scenario-run-nonexistent' }
    await expect(runtime.inboundReliability.retryDeadLetter({
      context: inactiveActor,
      deadLetterId: dlThrowing.record.deadLetterId,
      idempotencyKey: randomUUID(),
    })).rejects.toThrow(/not active/i)
    expect(runtime.inboundReliability.getDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      deadLetterId: dlThrowing.record.deadLetterId,
    })?.status).toBe('open')
  }, 30_000)

  it('分页耗尽缺口补拉（含未推进失败保护）、完整元组哈希防超长幂等键碰撞与死信重试状态流单调水位守卫', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-codex-r1-')
    const { suite, runtimePromise } = createSliceRuntimeWithReferenceAdapters({
      dir,
      now: () => new Date('2026-12-08T12:00:00.000Z'),
      retentionDays: 30,
    })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())

    const adminCookie = await signIn(runtime)
    const adminSession = await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))

    // 1. Paginated gap backfill: cursor=1, incoming seq=6 -> provider returns [2..3] (hasMore=true, nextCursorToken='page-2')
    //    then [4..5] (hasMore=false) -> all pages exhausted before gap clears and seq=6 processes!
    const paginatedSource = 'his-paginated-backfill'
    const receivedSeqs: number[] = []
    runtime.inboundReliability.registerMessageHandler('patient-encounter-feed', (ctx) => {
      if (ctx.sequence !== undefined) receivedSeqs.push(ctx.sequence)
      return { outcome: 'accepted' }
    }, { sourceSystem: paginatedSource })

    const makeEncounterEnvelope = (sourceSystem: string, seq: number, sourceId?: string) => ({
      ...suite.patientEncounterFeed.emitEvent({
        sourceSystem,
        sourceId: sourceId ?? `EXT-ENC-${sourceSystem.slice(0, 12)}-${seq}`,
        payload: {
          sourceSystem,
          eventType: 'encounter-admitted',
          externalEncounterId: `EXT-PAG-${seq}`,
          externalPatientId: `EXT-PAT-${seq}`,
          patientName: '测试患者',
          gender: 'male',
          birthDate: '1980-01-01',
          departmentCode: 'CARD',
          departmentName: '心内科',
          encounterClass: 'outpatient',
          admittedAt: `2026-12-08T12:0${seq % 10}:00.000Z`,
        },
      }),
      sequence: seq,
    })

    // Seed cursor at seq 1
    const first = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: paginatedSource,
      rawPayload: JSON.stringify(makeEncounterEnvelope(paginatedSource, 1)),
    })
    expect(first.outcome).toBe('accepted')

    const encounterPort = runtime.moduleHost.ports.resolve(PATIENT_ENCOUNTER_FEED_PORT)
    const pullCalls: Array<{ fromSequence?: number; toSequence?: number; cursorToken?: string }> = []
    encounterPort.pullEvents = async (arg) => {
      pullCalls.push({
        ...(arg.fromSequence === undefined ? {} : { fromSequence: arg.fromSequence }),
        ...(arg.toSequence === undefined ? {} : { toSequence: arg.toSequence }),
        ...(arg.cursorToken === undefined ? {} : { cursorToken: arg.cursorToken }),
      })
      if (arg.sourceSystem === paginatedSource) {
        if (arg.cursorToken === undefined) {
          return {
            status: 'ready',
            provider: 'external-adapter',
            sourceSystem: paginatedSource,
            events: [
              makeEncounterEnvelope(paginatedSource, 2),
              makeEncounterEnvelope(paginatedSource, 3),
            ],
            hasMore: true,
            nextCursorToken: 'page-2',
          }
        }
        return {
          status: 'ready',
          provider: 'external-adapter',
          sourceSystem: paginatedSource,
          events: [
            makeEncounterEnvelope(paginatedSource, 4),
            makeEncounterEnvelope(paginatedSource, 5),
          ],
          hasMore: false,
        }
      }
      // Stalled provider for stalledSource: returns seq 2..3 with hasMore=true and never advances
      return {
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: arg.sourceSystem,
        events: arg.fromSequence === 2
          ? [makeEncounterEnvelope(arg.sourceSystem, 2), makeEncounterEnvelope(arg.sourceSystem, 3)]
          : [],
        hasMore: true,
        nextCursorToken: 'stuck-token',
      }
    }

    const incoming6 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: paginatedSource,
      rawPayload: JSON.stringify(makeEncounterEnvelope(paginatedSource, 6)),
    })
    expect(incoming6.outcome).toBe('accepted')
    expect(incoming6.backfill?.outcome).toBe('completed')
    expect(incoming6.backfill?.processedCount).toBe(4)
    expect(pullCalls).toEqual([
      { fromSequence: 2, toSequence: 5 },
      { fromSequence: 4, toSequence: 5, cursorToken: 'page-2' },
    ])
    expect(receivedSeqs).toEqual([1, 2, 3, 4, 5, 6])

    // 1b. Stalled pagination (hasMore=true without progress) MUST fail backfill, preserve remaining gap, and NOT advance cursor to seq 10!
    const stalledSource = 'his-stalled-backfill'
    const stalledSeqs: number[] = []
    runtime.inboundReliability.registerMessageHandler('patient-encounter-feed', (ctx) => {
      if (ctx.sequence !== undefined) stalledSeqs.push(ctx.sequence)
      return { outcome: 'accepted' }
    }, { sourceSystem: stalledSource })
    expect((await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: stalledSource,
      rawPayload: JSON.stringify(makeEncounterEnvelope(stalledSource, 1)),
    })).outcome).toBe('accepted')

    const incoming10 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: stalledSource,
      rawPayload: JSON.stringify(makeEncounterEnvelope(stalledSource, 10)),
    })
    expect(incoming10.outcome).toBe('gap-backfill-failed')
    expect(stalledSeqs).toEqual([1, 2, 3])
    const stalledCursor = runtime.inboundReliability.listSources(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
    ).items.find(item => item.sourceSystem === stalledSource)
    expect(stalledCursor?.lastSequence).toBe(3)
    expect(stalledCursor?.gapFromSequence).toBe(4)
    expect(stalledCursor?.gapToSequence).toBe(9)
    expect(stalledCursor?.backfillStatus).toBe('failed')

    // 2. Complete-tuple SHA-256 idempotency key prevents collision on very long sourceSystem names
    const longSource = `his-long-hospital-integration-source-name-${'x'.repeat(90)}`
    let longSourceAccepted = 0
    runtime.inboundReliability.registerMessageHandler('patient-encounter-feed', (ctx) => {
      ctx.executeAsSystem({
        dataSchema: z.object({ ok: z.literal(true) }),
        input: { msg: ctx.messageId },
      }, () => ({
        data: { ok: true as const },
        effects: [],
      }))
      longSourceAccepted += 1
      return { outcome: 'accepted' }
    }, { sourceSystem: longSource })

    const long1 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: longSource,
      rawPayload: JSON.stringify(makeEncounterEnvelope(longSource, 1, 'distinct-msg-alpha')),
    })
    const long2 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: longSource,
      rawPayload: JSON.stringify(makeEncounterEnvelope(longSource, 2, 'distinct-msg-beta')),
    })
    expect(long1.outcome).toBe('accepted')
    expect(long2.outcome).toBe('accepted')
    expect(longSourceAccepted).toBe(2)

    // 3. Status-event dead-letter retry enforces monotonic stateSequence guard & updates watermark
    const statusSource = 'alert-retry-watermark'
    let failState1 = true
    let failState3 = true
    const appliedStatusSeqs: number[] = []
    runtime.inboundReliability.registerMessageHandler('critical-alert-status', (ctx) => {
      const stateSeq = (ctx.payload as { stateSequence: number }).stateSequence
      if (stateSeq === 1 && failState1) {
        return { outcome: 'dead-letter', failureKind: 'handler-error', failureSummary: '模拟状态1处理失败' }
      }
      if (stateSeq === 3 && failState3) {
        return { outcome: 'dead-letter', failureKind: 'handler-error', failureSummary: '模拟状态3处理失败' }
      }
      appliedStatusSeqs.push(stateSeq)
      return { outcome: 'accepted' }
    }, { sourceSystem: statusSource })

    const makeAlertStatus = (seq: number, stateSequence: number, state: 'acknowledged' | 'acted' | 'raised') => ({
      ...suite.criticalAlertStatus.emitStatusUpdate({
        sourceSystem: statusSource,
        alertId: 'ALERT-WM-01',
        patientId: 'patient-1',
        diagnosticReportId: 'RPT-WM-01',
        diagnosticReportVersion: 1,
        state,
        stateSequence,
        severity: 'critical',
        summaryZh: '危急值状态更新',
        ...(state === 'acknowledged'
          ? { acknowledgedByStaffId: 'DOC-1', acknowledgedAt: `2026-12-08T13:0${stateSequence}:00.000Z` }
          : {}),
        ...(state === 'acted'
          ? { actedAt: `2026-12-08T13:0${stateSequence}:00.000Z` }
          : {}),
        readOnly: true,
      }).envelope,
      streamSequence: seq,
    })

    // stateSequence 1 fails -> dead-lettered
    const s1 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: statusSource,
      rawPayload: JSON.stringify(makeAlertStatus(1, 1, 'raised')),
    })
    expect(s1.outcome).toBe('dead-lettered')
    expect(s1.deadLetter?.failureKind).toBe('handler-error')
    const dlState1Id = s1.deadLetter!.deadLetterId

    // stateSequence 2 succeeds -> advances watermark to 2
    const s2 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: statusSource,
      rawPayload: JSON.stringify(makeAlertStatus(2, 2, 'acknowledged')),
    })
    expect(s2.outcome).toBe('accepted')
    expect(appliedStatusSeqs).toEqual([2])

    // Retrying older dead letter (stateSequence 1) MUST NOT invoke handler, and closes dead letter cleanly
    failState1 = false
    const retryStale = await runtime.inboundReliability.retryDeadLetter({
      context: adminSession.actor,
      deadLetterId: dlState1Id,
      idempotencyKey: randomUUID(),
    })
    expect(retryStale.data.outcome).toBe('resolved')
    expect(appliedStatusSeqs).toEqual([2])

    // stateSequence 3 fails -> dead-lettered -> retry succeeds -> advances watermark to 3
    const s3 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: statusSource,
      rawPayload: JSON.stringify(makeAlertStatus(3, 3, 'acted')),
    })
    expect(s3.outcome).toBe('dead-lettered')
    expect(s3.deadLetter?.failureKind).toBe('handler-error')
    failState3 = false
    const retryNewer = await runtime.inboundReliability.retryDeadLetter({
      context: adminSession.actor,
      deadLetterId: s3.deadLetter!.deadLetterId,
      idempotencyKey: randomUUID(),
    })
    expect(retryNewer.data.outcome).toBe('resolved')
    expect(appliedStatusSeqs).toEqual([2, 3])

    // Subsequent stale stateSequence 2 MUST be ignored as stale because retry updated watermark to 3
    const staleAfterRetry = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: statusSource,
      rawPayload: JSON.stringify(makeAlertStatus(4, 2, 'acknowledged')),
    })
    expect(staleAfterRetry.outcome).toBe('ignored-stale')
    expect(appliedStatusSeqs).toEqual([2, 3])
  }, 30_000)

  it('局部补拉保留已有缺口未覆盖区间且不越过前置缺口推进水位，状态流实体水位经重启持久化防旧状态回放', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-partial-gap-restart-')
    const dbPath = join(dir, 'his.sqlite')
    const dataDir = join(dir, 'data')
    const suite = createReferenceNarrowPortAdapterSuite({ now: () => new Date('2026-12-08T14:00:00.000Z') })
    const bootRuntime = () => createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'synthetic-w2-11-inbound-reliability-secret-0123456789',
      cursorSecret: 'synthetic-w2-11-cursor-secret-0123456789',
      dataGovernance: {
        blobRootDir: join(dataDir, 'blobs'),
        catalogDatabasePath: join(dataDir, 'catalog.sqlite'),
        packsRootDir: join(dataDir, 'packs'),
        remoteCredentialsPath: join(dataDir, 'remote-credentials.json'),
        runtimeAssemblyPath: join(dataDir, 'runtime-assembly.json'),
        syncOnBoot: false,
      },
      databasePath: dbPath,
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      now: () => new Date('2026-12-08T14:00:00.000Z'),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: [ORIGIN],
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'clinical-evidence',
          'cds',
          'outpatient',
          'agent-runtime',
        ],
        externalPorts: suite.bindings,
      },
    })
    const runtime1 = await bootRuntime()
    let runtime1Closed = false
    closeFns.push(() => { if (!runtime1Closed) runtime1.close() })

    const adminCookie = await signIn(runtime1)
    const adminSession = await runtime1.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))

    // 1. Seed existing wide gap [2, 99] with last_sequence = 1
    const gapSource = 'his-partial-gap-src'
    const receivedSeqs: number[] = []
    runtime1.inboundReliability.registerMessageHandler('patient-encounter-feed', (ctx) => {
      if (ctx.sequence !== undefined) receivedSeqs.push(ctx.sequence)
      return { outcome: 'accepted' }
    }, { sourceSystem: gapSource })

    const makeEncounterEvent = (seq: number) => ({
      ...suite.patientEncounterFeed.emitEvent({
        sourceSystem: gapSource,
        sourceId: `EXT-PARTIAL-${seq}`,
        payload: {
          sourceSystem: gapSource,
          eventType: 'encounter-admitted',
          externalEncounterId: `EXT-E-${seq}`,
          externalPatientId: `EXT-P-${seq}`,
          patientName: '局部补拉测试',
          gender: 'female',
          birthDate: '1988-05-05',
          departmentCode: 'CARD',
          departmentName: '心内科',
          encounterClass: 'outpatient',
          admittedAt: `2026-12-08T14:0${seq % 10}:00.000Z`,
        },
      }),
      sequence: seq,
    })

    // Deliver sequence 1 -> establishes last_sequence = 1
    const first = await runtime1.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: gapSource,
      rawPayload: JSON.stringify(makeEncounterEvent(1)),
    })
    expect(first.outcome).toBe('accepted')

    // Force wide gap [2, 99] in cursor
    runtime1.database.driver.prepare(`
      UPDATE inbound_feed_cursor
      SET gap_from_sequence = 2, gap_to_sequence = 99
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
        AND port_key = 'patient-encounter-feed' AND source_system = ?
    `).run(gapSource)

    let failPull = false
    const encounterPort = runtime1.moduleHost.ports.resolve(PATIENT_ENCOUNTER_FEED_PORT)
    encounterPort.pullEvents = async (input) => {
      if (failPull) {
        return { status: 'unknown', provider: 'external-adapter', reason: '模拟局部补拉失败', retryable: true }
      }
      const from = input.fromSequence ?? 1
      const to = input.toSequence ?? from
      const events = []
      for (let s = from; s <= to; s += 1) {
        events.push(makeEncounterEvent(s))
      }
      return {
        status: 'ready',
        provider: 'external-adapter',
        retrievedAt: '2026-12-08T14:01:00.000Z',
        sourceSystem: gapSource,
        events,
        nextCursorToken: `partial-cur-${to}`,
        hasMore: false,
      }
    }

    // 1a. Interior partial backfill [20, 30] MUST keep gap=[2, 99] AND last_sequence=1!
    const interiorBf = await runtime1.inboundReliability.triggerBackfill({
      context: adminSession.actor,
      portKey: 'patient-encounter-feed',
      sourceSystem: gapSource,
      fromSequence: 20,
      toSequence: 30,
      idempotencyKey: randomUUID(),
    })
    expect(interiorBf.data.outcome).toBe('completed')
    expect(interiorBf.data.processedCount).toBe(11)
    expect(interiorBf.data.cursor.gapFromSequence).toBe(2)
    expect(interiorBf.data.cursor.gapToSequence).toBe(99)
    expect(interiorBf.data.cursor.lastSequence).toBe(1)

    // Subsequent normal push for seq=2 MUST NOT be treated as duplicate and advances to lastSequence=2, gap=[3, 99]
    const pushSeq2 = await runtime1.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: gapSource,
      rawPayload: JSON.stringify(makeEncounterEvent(2)),
    })
    expect(pushSeq2.outcome).toBe('accepted')
    const afterPush2 = runtime1.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: gapSource,
    })
    expect(afterPush2?.lastSequence).toBe(2)
    expect(afterPush2?.gapFromSequence).toBe(3)
    expect(afterPush2?.gapToSequence).toBe(99)

    // 1b. Failing interior partial backfill [40, 50] MUST preserve [3, 99] intact
    failPull = true
    const failedInteriorBf = await runtime1.inboundReliability.triggerBackfill({
      context: adminSession.actor,
      portKey: 'patient-encounter-feed',
      sourceSystem: gapSource,
      fromSequence: 40,
      toSequence: 50,
      idempotencyKey: randomUUID(),
    })
    expect(failedInteriorBf.data.outcome).toBe('failed')
    expect(failedInteriorBf.data.cursor.gapFromSequence).toBe(3)
    expect(failedInteriorBf.data.cursor.gapToSequence).toBe(99)
    expect(failedInteriorBf.data.cursor.lastSequence).toBe(2)
    failPull = false

    // 1c. Suffix partial backfill [90, 99] shrinks gap to [3, 89] without jumping last_sequence
    const suffixBf = await runtime1.inboundReliability.triggerBackfill({
      context: adminSession.actor,
      portKey: 'patient-encounter-feed',
      sourceSystem: gapSource,
      fromSequence: 90,
      toSequence: 99,
      idempotencyKey: randomUUID(),
    })
    expect(suffixBf.data.outcome).toBe('completed')
    expect(suffixBf.data.cursor.gapFromSequence).toBe(3)
    expect(suffixBf.data.cursor.gapToSequence).toBe(89)
    expect(suffixBf.data.cursor.lastSequence).toBe(2)

    // 1d. Prefix partial backfill [3, 10] shrinks gap to [11, 89] and safely advances last_sequence to 10
    const prefixBf = await runtime1.inboundReliability.triggerBackfill({
      context: adminSession.actor,
      portKey: 'patient-encounter-feed',
      sourceSystem: gapSource,
      fromSequence: 3,
      toSequence: 10,
      idempotencyKey: randomUUID(),
    })
    expect(prefixBf.data.outcome).toBe('completed')
    expect(prefixBf.data.cursor.gapFromSequence).toBe(11)
    expect(prefixBf.data.cursor.gapToSequence).toBe(89)
    expect(prefixBf.data.cursor.lastSequence).toBe(10)

    // 2. Persistent status watermark across full runtime restart
    const restartSource = 'alert-restart-wm-src'
    runtime1.inboundReliability.registerMessageHandler('critical-alert-status', (ctx) => {
      const stateSeq = (ctx.payload as { stateSequence: number }).stateSequence
      if (stateSeq === 1) {
        return { outcome: 'dead-letter', failureKind: 'handler-error', failureSummary: '模拟状态1失败' }
      }
      return { outcome: 'accepted' }
    }, { sourceSystem: restartSource })

    const makeRestartStatus = (seq: number, stateSequence: number, state: 'raised' | 'acknowledged') => ({
      ...suite.criticalAlertStatus.emitStatusUpdate({
        sourceSystem: restartSource,
        alertId: 'ALERT-RESTART-01',
        patientId: 'patient-1',
        diagnosticReportId: 'RPT-RESTART-01',
        diagnosticReportVersion: 1,
        state,
        stateSequence,
        severity: 'critical',
        summaryZh: '重启水位测试',
        ...(state === 'acknowledged'
          ? { acknowledgedByStaffId: 'DOC-1', acknowledgedAt: '2026-12-08T14:02:00.000Z' }
          : {}),
        readOnly: true,
      }).envelope,
      streamSequence: seq,
    })

    const deadStatus1 = await runtime1.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: restartSource,
      rawPayload: JSON.stringify(makeRestartStatus(1, 1, 'raised')),
    })
    expect(deadStatus1.outcome).toBe('dead-lettered')
    expect(deadStatus1.deadLetter?.failureKind).toBe('handler-error')
    const staleDeadLetterId = deadStatus1.deadLetter!.deadLetterId

    const okStatus2 = await runtime1.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: restartSource,
      rawPayload: JSON.stringify(makeRestartStatus(2, 2, 'acknowledged')),
    })
    expect(okStatus2.outcome).toBe('accepted')

    // Simulate full process restart: close runtime1 and boot fresh runtime2 against same dbPath/dataDir
    runtime1.close()
    runtime1Closed = true

    const runtime2 = await bootRuntime()
    closeFns.push(() => runtime2.close())

    const restartedHandlerSeqs: number[] = []
    runtime2.inboundReliability.registerMessageHandler('critical-alert-status', (ctx) => {
      restartedHandlerSeqs.push((ctx.payload as { stateSequence: number }).stateSequence)
      return { outcome: 'accepted' }
    }, { sourceSystem: restartSource })

    const adminCookie2 = await signIn(runtime2)
    const adminSession2 = await runtime2.identity.resolveSessionContext(new Headers({ cookie: adminCookie2 }))

    // Retrying dead-lettered stateSequence=1 AFTER restart MUST read persisted watermark=2 and skip handler!
    const retryAfterRestart = await runtime2.inboundReliability.retryDeadLetter({
      context: adminSession2.actor,
      deadLetterId: staleDeadLetterId,
      idempotencyKey: randomUUID(),
    })
    expect(retryAfterRestart.data.outcome).toBe('resolved')
    expect(restartedHandlerSeqs).toEqual([])

    // Fresh stale push after restart MUST also be ignored-stale
    const stalePushAfterRestart = await runtime2.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: restartSource,
      rawPayload: JSON.stringify(makeRestartStatus(3, 1, 'raised')),
    })
    expect(stalePushAfterRestart.outcome).toBe('ignored-stale')
    expect(restartedHandlerSeqs).toEqual([])
  }, 30_000)

  it('心跳／握手推进游标前执行序号缺口检测，且按实体串行化并发状态入站与死信重试', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-hb-gap-and-entity-lock-')
    const { suite, runtimePromise } = createSliceRuntimeWithReferenceAdapters({
      dir,
      now: () => new Date('2026-12-08T15:00:00.000Z'),
    })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())

    const adminCookie = await signIn(runtime)
    const adminSession = await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))

    // 1. Heartbeat with jumping streamSequence MUST detect gap BEFORE advancing last_sequence!
    const hbSource = 'alert-hb-gap-src'
    const hbAppliedSeqs: number[] = []
    runtime.inboundReliability.registerMessageHandler('critical-alert-status', (ctx) => {
      if (ctx.sequence !== undefined) hbAppliedSeqs.push(ctx.sequence)
      return { outcome: 'accepted' }
    }, { sourceSystem: hbSource })

    const makeAlertEvt = (seq: number, stateSequence: number, alertId: string, state: 'raised' | 'acknowledged' | 'acted' = 'raised') => ({
      ...suite.criticalAlertStatus.emitStatusUpdate({
        sourceSystem: hbSource,
        alertId,
        patientId: 'patient-1',
        diagnosticReportId: `RPT-${alertId}`,
        diagnosticReportVersion: 1,
        state,
        stateSequence,
        severity: 'critical',
        summaryZh: '心跳缺口测试',
        ...(state === 'acknowledged'
          ? { acknowledgedByStaffId: 'DOC-1', acknowledgedAt: '2026-12-08T15:00:00.000Z' }
          : {}),
        ...(state === 'acted'
          ? { actedAt: '2026-12-08T15:00:00.000Z' }
          : {}),
        readOnly: true,
      }).envelope,
      streamSequence: seq,
    })

    const makeHeartbeat = (seq: number, occurredAt: string) => ({
      ...suite.criticalAlertStatus.emitHeartbeat(hbSource),
      streamSequence: seq,
      occurredAt,
    })

    // Seed seq = 1
    const initEvt = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: hbSource,
      rawPayload: JSON.stringify(makeAlertEvt(1, 1, 'ALERT-HB-1')),
    })
    expect(initEvt.outcome).toBe('accepted')

    // Heartbeat at seq = 5 with autoBackfillGaps = false MUST record gap [2, 4] and keep lastSequence = 1
    const hbNoBf = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: hbSource,
      rawPayload: JSON.stringify(makeHeartbeat(5, '2026-12-08T15:01:00.000Z')),
      autoBackfillGaps: false,
    })
    expect(hbNoBf.outcome).toBe('accepted')
    const afterHbNoBf = runtime.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: hbSource,
    })
    expect(afterHbNoBf?.lastSequence).toBe(1)
    expect(afterHbNoBf?.gapFromSequence).toBe(2)
    expect(afterHbNoBf?.gapToSequence).toBe(4)
    expect(afterHbNoBf?.lastHeartbeatAt).toBe('2026-12-08T15:01:00.000Z')

    // Missed event seq = 2 arrives -> MUST NOT be dropped as duplicate!
    const missedSeq2 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: hbSource,
      rawPayload: JSON.stringify(makeAlertEvt(2, 1, 'ALERT-HB-2')),
    })
    expect(missedSeq2.outcome).toBe('accepted')
    expect(hbAppliedSeqs).toEqual([1, 2])

    // Now heartbeat at seq = 5 with autoBackfillGaps = true (failing backfill) -> gap-backfill-failed, lastSequence stays 2!
    const alertPort = runtime.moduleHost.ports.resolve(CRITICAL_ALERT_STATUS_PORT)
    let failHbBackfill = true
    alertPort.pollStatusUpdates = async (arg) => {
      if (failHbBackfill) {
        return { status: 'unknown', provider: 'external-adapter', reason: '模拟心跳缺口补拉失败', retryable: true }
      }
      const from = arg.fromSequence ?? 3
      const to = arg.toSequence ?? 4
      const events = []
      for (let s = from; s <= to; s += 1) {
        events.push(makeAlertEvt(s, 1, `ALERT-HB-${s}`))
      }
      return {
        status: 'ready',
        provider: 'external-adapter',
        retrievedAt: '2026-12-08T15:02:00.000Z',
        sourceSystem: hbSource,
        events,
        hasMore: false,
      }
    }

    const hbFailedBf = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: hbSource,
      rawPayload: JSON.stringify(makeHeartbeat(5, '2026-12-08T15:02:00.000Z')),
    })
    expect(hbFailedBf.outcome).toBe('gap-backfill-failed')
    const afterHbFailed = runtime.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: hbSource,
    })
    expect(afterHbFailed?.lastSequence).toBe(2)
    expect(afterHbFailed?.gapFromSequence).toBe(3)
    expect(afterHbFailed?.gapToSequence).toBe(4)

    // Once backfill succeeds, heartbeat seq = 5 recovers [3, 4] and then advances lastSequence to 5!
    failHbBackfill = false
    const hbRecovered = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: hbSource,
      rawPayload: JSON.stringify(makeHeartbeat(5, '2026-12-08T15:03:00.000Z')),
    })
    expect(hbRecovered.outcome).toBe('accepted')
    expect(hbAppliedSeqs).toEqual([1, 2, 3, 4])
    const afterHbRecovered = runtime.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: hbSource,
    })
    expect(afterHbRecovered?.lastSequence).toBe(5)
    expect(afterHbRecovered?.gapFromSequence).toBeNull()

    // 2. Per-entity serialization across concurrent async ingest and dead-letter retry
    const lockSource = 'alert-entity-lock-src'
    const completionOrder: number[] = []
    let releaseState1!: () => void
    let state1EnteredResolve!: () => void
    const state1Entered = new Promise<void>((resolve) => {
      state1EnteredResolve = resolve
    })
    let releaseState4!: () => void
    let state4EnteredResolve!: () => void
    const state4Entered = new Promise<void>((resolve) => {
      state4EnteredResolve = resolve
    })
    let failState3 = true

    runtime.inboundReliability.registerMessageHandler('critical-alert-status', async (ctx) => {
      const stateSeq = (ctx.payload as { stateSequence: number }).stateSequence
      if (stateSeq === 1) {
        state1EnteredResolve()
        await new Promise<void>((resolve) => { releaseState1 = resolve })
      }
      if (stateSeq === 3 && failState3) {
        return { outcome: 'dead-letter', failureKind: 'handler-error', failureSummary: '状态3首次失败' }
      }
      if (stateSeq === 4) {
        state4EnteredResolve()
        await new Promise<void>((resolve) => { releaseState4 = resolve })
      }
      completionOrder.push(stateSeq)
      return { outcome: 'accepted' }
    }, { sourceSystem: lockSource })

    const makeLockEvt = (seq: number, stateSequence: number, state: 'raised' | 'acknowledged' | 'acted') => ({
      ...suite.criticalAlertStatus.emitStatusUpdate({
        sourceSystem: lockSource,
        alertId: 'ALERT-LOCK-01',
        patientId: 'patient-1',
        diagnosticReportId: 'RPT-LOCK-01',
        diagnosticReportVersion: 1,
        state,
        stateSequence,
        severity: 'critical',
        summaryZh: '并发实体锁测试',
        ...(state === 'acknowledged'
          ? { acknowledgedByStaffId: 'DOC-1', acknowledgedAt: '2026-12-08T15:04:00.000Z' }
          : {}),
        ...(state === 'acted'
          ? { actedAt: '2026-12-08T15:05:00.000Z' }
          : {}),
        readOnly: true,
      }).envelope,
      streamSequence: seq,
    })

    // 2a. Start slow state 1, wait until it enters async handler, then concurrently send fast state 2.
    const p1 = runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: lockSource,
      rawPayload: JSON.stringify(makeLockEvt(1, 1, 'raised')),
      autoBackfillGaps: false,
    })
    await state1Entered
    const p2 = runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: lockSource,
      rawPayload: JSON.stringify(makeLockEvt(2, 2, 'acknowledged')),
      autoBackfillGaps: false,
    })
    // Give event loop a tick; state 2 MUST still be waiting behind state 1!
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(completionOrder).toEqual([])
    releaseState1()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.outcome).toBe('accepted')
    expect(r2.outcome).toBe('accepted')
    expect(completionOrder).toEqual([1, 2])

    // 2b. Dead-letter state 3, then overlap slow state 4 ingest with retryDeadLetter(state 3).
    const s3Dead = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: lockSource,
      rawPayload: JSON.stringify(makeLockEvt(3, 3, 'acknowledged')),
      autoBackfillGaps: false,
    })
    expect(s3Dead.outcome).toBe('dead-lettered')
    failState3 = false

    const p4 = runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'critical-alert-status',
      sourceSystem: lockSource,
      rawPayload: JSON.stringify(makeLockEvt(4, 4, 'acted')),
      autoBackfillGaps: false,
    })
    await state4Entered
    const pRetry3 = runtime.inboundReliability.retryDeadLetter({
      context: adminSession.actor,
      deadLetterId: s3Dead.deadLetter!.deadLetterId,
      idempotencyKey: randomUUID(),
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(completionOrder).toEqual([1, 2])
    releaseState4()
    const [r4, rRetry3] = await Promise.all([p4, pRetry3])
    expect(r4.outcome).toBe('accepted')
    expect(rRetry3.data.outcome).toBe('resolved')
    // State 3 retry waited for state 4 to commit watermark=4, then saw 3 < 4 and skipped handler!
    expect(completionOrder).toEqual([1, 2, 4])

    // 3. Direct ingestRawMessage with autoBackfillGaps: false on a business data-event MUST still record gap
    //    and prevent lastSequence from jumping over [2, 99], so missed events remain acceptable later.
    const directNoBfSource = 'his-direct-no-backfill-gap'
    const directSeqs: number[] = []
    runtime.inboundReliability.registerMessageHandler('patient-encounter-feed', (ctx) => {
      if (ctx.sequence !== undefined) directSeqs.push(ctx.sequence)
      return { outcome: 'accepted' }
    }, { sourceSystem: directNoBfSource })

    const makeDirectEnc = (seq: number) => ({
      ...suite.patientEncounterFeed.emitEvent({
        sourceSystem: directNoBfSource,
        sourceId: `EXT-DIRECT-NOBF-${seq}`,
        payload: {
          sourceSystem: directNoBfSource,
          eventType: 'encounter-admitted',
          externalEncounterId: `EXT-DN-E-${seq}`,
          externalPatientId: `EXT-DN-P-${seq}`,
          patientName: '直连关闭补拉缺口测试',
          gender: 'male',
          birthDate: '1985-03-03',
          departmentCode: 'CARD',
          departmentName: '心内科',
          encounterClass: 'outpatient',
          admittedAt: '2026-12-08T15:10:00.000Z',
        },
      }),
      sequence: seq,
    })

    const directSeq1 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: directNoBfSource,
      rawPayload: JSON.stringify(makeDirectEnc(1)),
      autoBackfillGaps: false,
    })
    expect(directSeq1.outcome).toBe('accepted')

    const directSeq100 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: directNoBfSource,
      rawPayload: JSON.stringify(makeDirectEnc(100)),
      autoBackfillGaps: false,
    })
    expect(directSeq100.outcome).toBe('accepted')
    const afterDirectGap = runtime.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: directNoBfSource,
    })
    expect(afterDirectGap?.lastSequence).toBe(1)
    expect(afterDirectGap?.gapFromSequence).toBe(2)
    expect(afterDirectGap?.gapToSequence).toBe(99)

    // Subsequent missed event seq=2 MUST NOT be treated as duplicate and advances to lastSequence=2, gap=[3, 99]
    const directSeq2 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: directNoBfSource,
      rawPayload: JSON.stringify(makeDirectEnc(2)),
      autoBackfillGaps: false,
    })
    expect(directSeq2.outcome).toBe('accepted')
    expect(directSeqs).toEqual([1, 100, 2])
    const afterDirectSeq2 = runtime.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: directNoBfSource,
    })
    expect(afterDirectSeq2?.lastSequence).toBe(2)
    expect(afterDirectSeq2?.gapFromSequence).toBe(3)
    expect(afterDirectSeq2?.gapToSequence).toBe(99)
  }, 30_000)

  it('按 blobKey 互斥异步清扫与同原文续期，并支持持久化 retrying 死信重启恢复与租约过期回收', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-blob-mutex-and-retrying-recovery-')
    const dbPath = join(dir, 'his.sqlite')
    const dataDir = join(dir, 'data')
    const rawBlobStore = new LocalFsBlobStore(join(dataDir, 'blobs'))
    let holdDeleteForKey: string | undefined
    let deleteEnteredResolve!: () => void
    const deleteEntered = new Promise<void>((resolve) => {
      deleteEnteredResolve = resolve
    })
    let releaseDelete!: () => void
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve
    })
    let holdHeadForKey: string | undefined
    let headEnteredResolve!: () => void
    const headEntered = new Promise<void>((resolve) => {
      headEnteredResolve = resolve
    })
    let releaseHead!: () => void
    const headGate = new Promise<void>((resolve) => {
      releaseHead = resolve
    })
    const interceptingBlobStore: typeof rawBlobStore = Object.assign(
      Object.create(Object.getPrototypeOf(rawBlobStore) as object),
      rawBlobStore,
      {
        put: rawBlobStore.put.bind(rawBlobStore),
        putStream: rawBlobStore.putStream.bind(rawBlobStore),
        get: rawBlobStore.get.bind(rawBlobStore),
        getStream: rawBlobStore.getStream.bind(rawBlobStore),
        getRange: rawBlobStore.getRange.bind(rawBlobStore),
        head: async (key: string) => {
          if (holdHeadForKey === key) {
            headEnteredResolve()
            await headGate
          }
          return rawBlobStore.head(key)
        },
        list: rawBlobStore.list.bind(rawBlobStore),
        verifySha256: rawBlobStore.verifySha256.bind(rawBlobStore),
        delete: async (key: string) => {
          if (holdDeleteForKey === key) {
            deleteEnteredResolve()
            await deleteGate
          }
          return rawBlobStore.delete(key)
        },
      },
    )

    let currentNow = new Date('2026-12-08T16:00:00.000Z')
    const suite = createReferenceNarrowPortAdapterSuite({ now: () => currentNow })
    const bootRuntime = () => createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'synthetic-w2-11-inbound-reliability-secret-0123456789',
      cursorSecret: 'synthetic-w2-11-cursor-secret-0123456789',
      dataGovernance: {
        blobRootDir: join(dataDir, 'blobs'),
        catalogDatabasePath: join(dataDir, 'catalog.sqlite'),
        packsRootDir: join(dataDir, 'packs'),
        remoteCredentialsPath: join(dataDir, 'remote-credentials.json'),
        runtimeAssemblyPath: join(dataDir, 'runtime-assembly.json'),
        syncOnBoot: false,
      },
      databasePath: dbPath,
      demoPassword: TEST_PASSWORD,
      inboundReliability: {
        blobStore: interceptingBlobStore,
        deadLetterRetentionDays: 30,
      },
      migrationMode: 'apply',
      now: () => currentNow,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: [ORIGIN],
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'clinical-evidence',
          'cds',
          'outpatient',
          'agent-runtime',
        ],
        externalPorts: suite.bindings,
      },
    })

    const runtime1 = await bootRuntime()
    let runtime1Closed = false
    closeFns.push(() => { if (!runtime1Closed) runtime1.close() })

    // 1. Interleave slow async sweep delete with concurrent enqueueDeadLetter renewal on same blobKey
    const rawPayload = JSON.stringify({
      ...suite.patientEncounterFeed.emitEvent({
        sourceSystem: 'his-blob-mutex-src',
        sourceId: 'EXT-BLOB-MUTEX-1',
        payload: {
          sourceSystem: 'his-blob-mutex-src',
          eventType: 'encounter-admitted',
          externalEncounterId: 'EXT-BM-E-1',
          externalPatientId: 'EXT-BM-P-1',
          patientName: '原文互斥测试',
          gender: 'male',
          birthDate: '1982-06-06',
          departmentCode: 'CARD',
          departmentName: '心内科',
          encounterClass: 'outpatient',
          admittedAt: '2026-12-08T16:00:00.000Z',
        },
      }),
      sequence: 1,
    })

    const enqueued1 = await runtime1.inboundReliability.enqueueDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'his-blob-mutex-src',
      sourceMessageId: 'EXT-BLOB-MUTEX-1',
      sourceSequence: 1,
      failureKind: 'handler-error',
      failureSummary: '首次失败',
      rawPayload,
    })
    const targetBlobKey = enqueued1.record.payloadBlobRef!
    expect(targetBlobKey).toBeTruthy()

    // Advance time past 30-day retention so sweep selects this row, and hold blobStore.delete mid-flight
    currentNow = new Date('2027-01-10T16:00:00.000Z')
    holdDeleteForKey = targetBlobKey

    const sweepPromise = runtime1.inboundReliability.sweepExpiredDeadLetterPayloads({
      now: currentNow.toISOString(),
    })
    await deleteEntered

    // While sweep is mid-delete, same payload fails again and renews dead letter -> MUST wait for mutex!
    const renewalPromise = runtime1.inboundReliability.enqueueDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'his-blob-mutex-src',
      sourceMessageId: 'EXT-BLOB-MUTEX-1',
      sourceSequence: 1,
      failureKind: 'handler-error',
      failureSummary: '续期再次失败',
      rawPayload,
    })

    // Release sweep delete -> sweep clears DB ref -> renewal runs after mutex -> re-writes blob & extends retainUntil!
    releaseDelete()
    const [sweepRes, renewedRes] = await Promise.all([sweepPromise, renewalPromise])
    expect(sweepRes.blobsDeleted).toBe(1)
    expect(renewedRes.deduplicated).toBe(true)
    expect(renewedRes.record.attemptCount).toBe(2)
    expect(renewedRes.record.payloadBlobRef).toBe(targetBlobKey)
    expect(Date.parse(renewedRes.record.retainUntil)).toBeGreaterThan(currentNow.getTime())

    // Physical blob MUST exist and match exact original bytes (never "renewed DB ref with missing file")!
    const survivingBytes = await rawBlobStore.get(targetBlobKey)
    expect(Buffer.from(survivingBytes).toString('utf8')).toBe(rawPayload)

    // 2. Crash-restart recovery for persisted status='retrying' dead letters and backfill_status='running' cursors
    runtime1.database.driver.prepare(`
      UPDATE inbound_dead_letter
      SET status = 'retrying'
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND dead_letter_id = ?
    `).run(enqueued1.record.deadLetterId)
    runtime1.database.driver.prepare(`
      INSERT INTO inbound_feed_cursor (
        workspace_id, epoch, port_key, source_system, subscription_status,
        backfill_status, backfill_started_at, updated_at
      ) VALUES ('workspace-demo', 'epoch-1', 'patient-encounter-feed', 'his-crashed-bf', 'active', 'running', ?, ?)
    `).run(currentNow.toISOString(), currentNow.toISOString())

    runtime1.close()
    runtime1Closed = true

    const runtime2 = await bootRuntime()
    closeFns.push(() => runtime2.close())

    // Boot recovery MUST have reset crashed retrying dead letter -> 'open' and crashed running backfill -> 'failed'!
    const recoveredRow = runtime2.inboundReliability.getDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      deadLetterId: enqueued1.record.deadLetterId,
    })
    expect(recoveredRow?.status).toBe('open')
    const recoveredCursor = runtime2.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'his-crashed-bf',
    })
    expect(recoveredCursor?.backfillStatus).toBe('failed')

    // Now test standalone lease-expiry reclaim (without rebooting): simulate stale 'retrying' older than 5 min lease
    runtime2.database.driver.prepare(`
      UPDATE inbound_dead_letter
      SET status = 'retrying', last_failed_at = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND dead_letter_id = ?
    `).run('2027-01-10T15:50:00.000Z', enqueued1.record.deadLetterId)

    let handledOnRecovery = 0
    runtime2.inboundReliability.registerMessageHandler('patient-encounter-feed', () => {
      handledOnRecovery += 1
      return { outcome: 'accepted' }
    }, { sourceSystem: 'his-blob-mutex-src' })

    const adminCookie2 = await signIn(runtime2)
    const adminSession2 = await runtime2.identity.resolveSessionContext(new Headers({ cookie: adminCookie2 }))

    const reclaimedRetry = await runtime2.inboundReliability.retryDeadLetter({
      context: adminSession2.actor,
      deadLetterId: enqueued1.record.deadLetterId,
      idempotencyKey: randomUUID(),
    })
    expect(reclaimedRetry.data.outcome).toBe('resolved')
    expect(reclaimedRetry.data.recoverySource).toBe('blob')
    expect(handledOnRecovery).toBe(1)

    // 3. Concurrent discard while same payload's enqueueDeadLetter is awaiting blobStore.head
    //    MUST allocate a brand-new deadLetterId & blobKey (NEVER fail with PRIMARY KEY UNIQUE constraint)!
    const racePayload = JSON.stringify({
      ...suite.patientEncounterFeed.emitEvent({
        sourceSystem: 'his-close-race-src',
        sourceId: 'EXT-CLOSE-RACE-1',
        payload: {
          sourceSystem: 'his-close-race-src',
          eventType: 'encounter-admitted',
          externalEncounterId: 'EXT-CR-E-1',
          externalPatientId: 'EXT-CR-P-1',
          patientName: '并发关闭重分配测试',
          gender: 'female',
          birthDate: '1991-02-02',
          departmentCode: 'CARD',
          departmentName: '心内科',
          encounterClass: 'outpatient',
          admittedAt: '2027-01-10T16:00:00.000Z',
        },
      }),
      sequence: 1,
    })
    const raceFirst = await runtime2.inboundReliability.enqueueDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'his-close-race-src',
      sourceMessageId: 'EXT-CLOSE-RACE-1',
      sourceSequence: 1,
      failureKind: 'handler-error',
      failureSummary: '初始死信',
      rawPayload: racePayload,
    })
    const raceOldId = raceFirst.record.deadLetterId
    const raceOldBlobKey = raceFirst.record.payloadBlobRef!
    holdHeadForKey = raceOldBlobKey

    const raceSecondPromise = runtime2.inboundReliability.enqueueDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'patient-encounter-feed',
      sourceSystem: 'his-close-race-src',
      sourceMessageId: 'EXT-CLOSE-RACE-1',
      sourceSequence: 1,
      failureKind: 'handler-error',
      failureSummary: '并发关闭后新失败',
      rawPayload: racePayload,
    })
    await headEntered

    // Discard original dead letter while second enqueue is suspended inside blobStore.head
    const discardedOld = runtime2.inboundReliability.discardDeadLetter({
      context: adminSession2.actor,
      deadLetterId: raceOldId,
      resolutionNote: '人工丢弃旧死信',
      idempotencyKey: randomUUID(),
    })
    expect(discardedOld.data.deadLetter.status).toBe('discarded')

    holdHeadForKey = undefined
    releaseHead()
    const raceSecond = await raceSecondPromise
    expect(raceSecond.deduplicated).toBe(false)
    expect(raceSecond.record.deadLetterId).not.toBe(raceOldId)
    expect(raceSecond.record.payloadBlobRef).toBeTruthy()
    expect(raceSecond.record.payloadBlobRef).not.toBe(raceOldBlobKey)
    expect(raceSecond.record.status).toBe('open')
    expect(raceSecond.record.attemptCount).toBe(1)

    // Both old discarded row and new open row keep their own intact blobs
    expect(Buffer.from(await rawBlobStore.get(raceOldBlobKey)).toString('utf8')).toBe(racePayload)
    expect(Buffer.from(await rawBlobStore.get(raceSecond.record.payloadBlobRef!)).toString('utf8')).toBe(racePayload)
  }, 30_000)

  it('空终页与不完整页补拉保留剩余缺口且仅按已确认连续序号推进，迟到序号仍触发业务处理并干净收口', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-contiguous-backfill-')
    const { suite, runtimePromise } = createSliceRuntimeWithReferenceAdapters({
      dir,
      now: () => new Date('2026-12-09T09:00:00.000Z'),
    })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())

    // 场景 A：序号 1 入账 -> 序号 3 到达触发 [2, 2] 补拉 -> 适配器返回合法空终页 -> 迟到序号 2 必须调用业务处理器而非判重复
    const emptyPageSource = 'lis-empty-final-page-src'
    const handledReportNos: string[] = []
    runtime.inboundReliability.registerMessageHandler('diagnostic-report-feed', (ctx) => {
      const payload = ctx.payload as { fillerReportNo: string }
      handledReportNos.push(payload.fillerReportNo)
      return { outcome: 'accepted' }
    }, { sourceSystem: emptyPageSource })

    const makeReportEnvelope = (sourceSystem: string, seq: number, reportNo: string) => ({
      eventKind: 'event' as const,
      portKey: 'diagnostic-report-feed' as const,
      sourceSystem,
      messageId: `${sourceSystem}-msg-${seq}`,
      sequence: seq,
      occurredAt: `2026-12-09T09:0${seq % 10}:00.000Z`,
      payload: {
        sourceSystem,
        fillerReportNo: reportNo,
        externalPatientId: `EXT-PAT-GAP-${seq}`,
        category: 'laboratory' as const,
        reportStatus: 'final' as const,
        issuedAt: `2026-12-09T09:0${seq % 10}:00.000Z`,
        observations: [],
      },
    })

    const reportPort = runtime.moduleHost.ports.resolve(DIAGNOSTIC_REPORT_FEED_PORT)
    reportPort.pullEvents = async (arg) => {
      if (arg.sourceSystem === emptyPageSource) {
        // 合法空终页：序号 2 尚未出现在上游补拉视图中
        return {
          status: 'ready',
          provider: 'external-adapter',
          sourceSystem: emptyPageSource,
          events: [],
          hasMore: false,
        }
      }
      // 场景 B：部分页补拉，[2, 5] 仅返回 [2, 3] 并以 hasMore=false 结束
      return {
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: arg.sourceSystem,
        events: [
          makeReportEnvelope(arg.sourceSystem, 2, 'RPT-PART-2'),
          makeReportEnvelope(arg.sourceSystem, 3, 'RPT-PART-3'),
        ],
        hasMore: false,
      }
    }

    const r1 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: emptyPageSource,
      rawPayload: JSON.stringify(makeReportEnvelope(emptyPageSource, 1, 'RPT-GAP-1')),
    })
    expect(r1.outcome).toBe('accepted')

    const r3 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: emptyPageSource,
      rawPayload: JSON.stringify(makeReportEnvelope(emptyPageSource, 3, 'RPT-GAP-3')),
    })
    expect(r3.outcome).toBe('accepted')
    expect(handledReportNos).toEqual(['RPT-GAP-1', 'RPT-GAP-3'])

    // 空终页补拉后绝不可清除 [2, 2] 缺口或将 lastSequence 越过未确认序号 2 推进到 3
    const cursorBeforeSeq2 = runtime.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: emptyPageSource,
    })
    expect(cursorBeforeSeq2?.lastSequence).toBe(1)
    expect(cursorBeforeSeq2?.gapFromSequence).toBe(2)
    expect(cursorBeforeSeq2?.gapToSequence).toBe(2)

    // 迟到序号 2 到达：必须触发业务处理器（不可返回 duplicate），并干净收口缺口且连续推进至 3
    const r2 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: emptyPageSource,
      rawPayload: JSON.stringify(makeReportEnvelope(emptyPageSource, 2, 'RPT-GAP-2')),
    })
    expect(r2.outcome).toBe('accepted')
    expect(handledReportNos).toEqual(['RPT-GAP-1', 'RPT-GAP-3', 'RPT-GAP-2'])

    const cursorAfterSeq2 = runtime.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: emptyPageSource,
    })
    expect(cursorAfterSeq2?.lastSequence).toBe(3)
    expect(cursorAfterSeq2?.gapFromSequence).toBeNull()
    expect(cursorAfterSeq2?.gapToSequence).toBeNull()

    // 后续序号 4 到达应无缝连续推进至 4，无虚假缺口
    const r4 = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: emptyPageSource,
      rawPayload: JSON.stringify(makeReportEnvelope(emptyPageSource, 4, 'RPT-GAP-4')),
    })
    expect(r4.outcome).toBe('accepted')
    expect(runtime.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: emptyPageSource,
    })?.lastSequence).toBe(4)

    // 场景 B：部分页补拉（缺口 [2, 5] 仅返回 [2, 3]）-> lastSequence 仅推进到 3，保留剩余缺口 [4, 5]
    const partialPageSource = 'lis-partial-final-page-src'
    const partialHandled: string[] = []
    runtime.inboundReliability.registerMessageHandler('diagnostic-report-feed', (ctx) => {
      const payload = ctx.payload as { fillerReportNo: string }
      partialHandled.push(payload.fillerReportNo)
      return { outcome: 'accepted' }
    }, { sourceSystem: partialPageSource })

    expect((await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: partialPageSource,
      rawPayload: JSON.stringify(makeReportEnvelope(partialPageSource, 1, 'RPT-PART-1')),
    })).outcome).toBe('accepted')

    expect((await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: partialPageSource,
      rawPayload: JSON.stringify(makeReportEnvelope(partialPageSource, 6, 'RPT-PART-6')),
    })).outcome).toBe('accepted')

    const partialCursor = runtime.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: partialPageSource,
    })
    expect(partialCursor?.lastSequence).toBe(3)
    expect(partialCursor?.gapFromSequence).toBe(4)
    expect(partialCursor?.gapToSequence).toBe(5)

    // 迟到的序号 4、5 到达后分别调用业务处理器，并在 5 到达后连续推进至 6 且清零缺口
    expect((await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: partialPageSource,
      rawPayload: JSON.stringify(makeReportEnvelope(partialPageSource, 4, 'RPT-PART-4')),
    })).outcome).toBe('accepted')
    expect((await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: partialPageSource,
      rawPayload: JSON.stringify(makeReportEnvelope(partialPageSource, 5, 'RPT-PART-5')),
    })).outcome).toBe('accepted')
    expect(partialHandled).toEqual([
      'RPT-PART-1',
      'RPT-PART-2',
      'RPT-PART-3',
      'RPT-PART-6',
      'RPT-PART-4',
      'RPT-PART-5',
    ])
    const partialFinalCursor = runtime.inboundReliability.getCursor({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: partialPageSource,
    })
    expect(partialFinalCursor?.lastSequence).toBe(6)
    expect(partialFinalCursor?.gapFromSequence).toBeNull()
    expect(partialFinalCursor?.gapToSequence).toBeNull()
    expect(suite).toBeDefined()
  }, 30_000)

  it('推送与轮询重投原消息标识和原序号但篡改载荷时，在判重短路前检出并落入 idempotency-conflict 死信', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-same-seq-conflict-')
    const { suite, dataDir, runtimePromise } = createSliceRuntimeWithReferenceAdapters({
      dir,
      now: () => new Date('2026-12-09T09:10:00.000Z'),
    })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())
    const blobStore = new LocalFsBlobStore(join(dataDir, 'blobs'))

    // 1. 推送路径：原 messageId + 原 sequence 重投相同载荷 -> duplicate；篡改载荷 -> idempotency-conflict 死信
    const pushSource = 'lis-push-conflict-src'
    let pushHandlerCalls = 0
    runtime.inboundReliability.registerMessageHandler('diagnostic-report-feed', () => {
      pushHandlerCalls += 1
      return { outcome: 'accepted' }
    }, { sourceSystem: pushSource })

    const basePushEnvelope = {
      eventKind: 'event' as const,
      portKey: 'diagnostic-report-feed' as const,
      sourceSystem: pushSource,
      messageId: 'same-msg-push-1',
      sequence: 1,
      occurredAt: '2026-12-09T09:10:00.000Z',
      payload: {
        sourceSystem: pushSource,
        fillerReportNo: 'RPT-SAME-SEQ-1',
        externalPatientId: 'EXT-P-SAME-1',
        category: 'laboratory' as const,
        reportStatus: 'final' as const,
        issuedAt: '2026-12-09T09:10:00.000Z',
        conclusionText: '血钾 4.2 mmol/L',
        observations: [],
      },
    }
    const pushFirst = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: pushSource,
      rawPayload: JSON.stringify(basePushEnvelope),
    })
    expect(pushFirst.outcome).toBe('accepted')
    expect(pushHandlerCalls).toBe(1)

    // 原样重投 -> 幂等返回 duplicate
    const pushExactDup = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: pushSource,
      rawPayload: JSON.stringify(basePushEnvelope),
    })
    expect(pushExactDup.outcome).toBe('duplicate')
    expect(pushHandlerCalls).toBe(1)

    // 原 messageId + 原 sequence + 篡改载荷 -> 必须路由至 idempotency-conflict 死信（不可静默判 duplicate）
    const mutatedPushRaw = JSON.stringify({
      ...basePushEnvelope,
      payload: {
        ...basePushEnvelope.payload,
        conclusionText: '血钾 7.9 mmol/L（篡改载荷）',
      },
    })
    const pushConflict = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: pushSource,
      rawPayload: mutatedPushRaw,
    })
    expect(pushConflict.outcome).toBe('dead-lettered')
    expect(pushConflict.deadLetter?.failureKind).toBe('idempotency-conflict')
    expect(pushConflict.deadLetter?.sourceMessageId).toBe('same-msg-push-1')
    expect(pushConflict.deadLetter?.sourceSequence).toBe(1)
    expect(pushConflict.deadLetter?.payloadBlobRef).toBeTruthy()
    expect(Buffer.from(await blobStore.get(pushConflict.deadLetter!.payloadBlobRef!)).toString('utf8')).toBe(mutatedPushRaw)
    expect(pushHandlerCalls).toBe(1)

    // 2. 轮询路径：pollSource 拉到 sequence <= lastSequence 且载荷篡改的消息 -> 必须落入 idempotency-conflict 死信
    const pollSourceName = 'lis-poll-conflict-src'
    let pollHandlerCalls = 0
    runtime.inboundReliability.registerMessageHandler('diagnostic-report-feed', () => {
      pollHandlerCalls += 1
      return { outcome: 'accepted' }
    }, { sourceSystem: pollSourceName })

    const basePollEnvelope = {
      eventKind: 'event' as const,
      portKey: 'diagnostic-report-feed' as const,
      sourceSystem: pollSourceName,
      messageId: 'same-msg-poll-1',
      sequence: 1,
      occurredAt: '2026-12-09T09:11:00.000Z',
      payload: {
        sourceSystem: pollSourceName,
        fillerReportNo: 'RPT-POLL-SAME-1',
        externalPatientId: 'EXT-P-POLL-1',
        category: 'laboratory' as const,
        reportStatus: 'final' as const,
        issuedAt: '2026-12-09T09:11:00.000Z',
        conclusionText: '肌钙蛋白正常',
        observations: [],
      },
    }
    const mutatedPollEnvelope = {
      ...basePollEnvelope,
      payload: {
        ...basePollEnvelope.payload,
        conclusionText: '肌钙蛋白显著升高（同序号篡改）',
      },
    }

    const reportPort = runtime.moduleHost.ports.resolve(DIAGNOSTIC_REPORT_FEED_PORT)
    let pollRound = 0
    reportPort.pullEvents = async () => {
      pollRound += 1
      return {
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: pollSourceName,
        events: pollRound === 1 ? [basePollEnvelope] : [basePollEnvelope, mutatedPollEnvelope],
        hasMore: false,
      }
    }

    const poll1 = await runtime.inboundReliability.pollSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: pollSourceName,
    })
    expect(poll1.processedCount).toBe(1)
    expect(poll1.deadLetteredCount).toBe(0)
    expect(poll1.cursor?.lastSequence).toBe(1)

    const poll2 = await runtime.inboundReliability.pollSource({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: pollSourceName,
    })
    expect(poll2.processedCount).toBe(0)
    expect(poll2.duplicateOrStaleCount).toBe(1)
    expect(poll2.deadLetteredCount).toBe(1)
    expect(pollHandlerCalls).toBe(1)

    const pollConflicts = runtime.inboundReliability.listDeadLetters(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      { portKey: 'diagnostic-report-feed', sourceSystem: pollSourceName, status: 'open' },
    )
    expect(pollConflicts.items).toHaveLength(1)
    expect(pollConflicts.items[0]?.failureKind).toBe('idempotency-conflict')
    expect(pollConflicts.items[0]?.sourceMessageId).toBe('same-msg-poll-1')
    expect(pollConflicts.items[0]?.sourceSequence).toBe(1)
    expect(suite).toBeDefined()
  }, 30_000)

  it('在途重试期间拒绝并发丢弃死信（409 DEAD_LETTER_RETRY_IN_PROGRESS），确保终态、审计与业务入账严格一致', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-discard-vs-retry-race-')
    const currentNow = new Date('2026-12-09T09:20:00.000Z')
    const { dataDir, runtimePromise } = createSliceRuntimeWithReferenceAdapters({
      dir,
      now: () => currentNow,
    })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())

    const adminCookie = await signIn(runtime)
    const adminSession = await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))
    const blobStore = new LocalFsBlobStore(join(dataDir, 'blobs'))

    const raceSource = 'lis-discard-retry-race-src'
    const ingestedReports: string[] = []
    let shouldFail = true
    runtime.inboundReliability.registerMessageHandler('diagnostic-report-feed', (ctx) => {
      if (shouldFail) {
        return { outcome: 'dead-letter', failureKind: 'handler-error', failureSummary: '模拟首次入账失败' }
      }
      const payload = ctx.payload as { fillerReportNo: string }
      ingestedReports.push(payload.fillerReportNo)
      return { outcome: 'accepted' }
    }, { sourceSystem: raceSource })

    const rawReport = JSON.stringify({
      eventKind: 'event',
      portKey: 'diagnostic-report-feed',
      sourceSystem: raceSource,
      messageId: 'msg-discard-retry-race-1',
      sequence: 1,
      occurredAt: currentNow.toISOString(),
      payload: {
        sourceSystem: raceSource,
        fillerReportNo: 'RPT-RACE-001',
        externalPatientId: 'EXT-PAT-RACE-1',
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: currentNow.toISOString(),
        observations: [],
      },
    })
    const failed = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: raceSource,
      rawPayload: rawReport,
    })
    expect(failed.outcome).toBe('dead-lettered')
    const deadLetterId = failed.deadLetter!.deadLetterId

    // 删除原文 Blob，强制 retryDeadLetter 走异步 fetchById，并在 fetchById 处挂起等待并发丢弃
    await blobStore.delete(failed.deadLetter!.payloadBlobRef!)
    let fetchEnteredResolve!: () => void
    const fetchEntered = new Promise<void>((resolve) => { fetchEnteredResolve = resolve })
    let releaseFetch!: () => void
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve })

    const reportPort = runtime.moduleHost.ports.resolve(DIAGNOSTIC_REPORT_FEED_PORT)
    reportPort.fetchById = async () => {
      fetchEnteredResolve()
      await fetchGate
      return {
        status: 'found',
        provider: 'external-adapter',
        sourceSystem: raceSource,
        sourceId: 'msg-discard-retry-race-1',
        retrievedAt: currentNow.toISOString(),
        payload: {
          sourceSystem: raceSource,
          fillerReportNo: 'RPT-RACE-001',
          externalPatientId: 'EXT-PAT-RACE-1',
          category: 'laboratory',
          reportStatus: 'final',
          issuedAt: currentNow.toISOString(),
          observations: [],
        },
      }
    }

    shouldFail = false
    const retryPromise = runtime.inboundReliability.retryDeadLetter({
      context: adminSession.actor,
      deadLetterId,
      idempotencyKey: randomUUID(),
    })
    await fetchEntered

    // 在途重试期间（status = 'retrying'），直接调用与 HTTP 调用丢弃均必须确定返回 409 DEAD_LETTER_RETRY_IN_PROGRESS
    let directDiscardError: unknown
    try {
      runtime.inboundReliability.discardDeadLetter({
        context: adminSession.actor,
        deadLetterId,
        resolutionNote: '尝试在重试在途时丢弃',
        idempotencyKey: randomUUID(),
      })
    } catch (error) {
      directDiscardError = error
    }
    expect(directDiscardError).toBeInstanceOf(InboundReliabilityError)
    expect((directDiscardError as InboundReliabilityError).status).toBe(409)
    expect((directDiscardError as InboundReliabilityError).code).toBe('DEAD_LETTER_RETRY_IN_PROGRESS')

    const httpDiscardRes = await runtime.app.request(
      `/api/his/v1/inbound/dead-letters/${deadLetterId}/actions/discard`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': randomUUID(),
          origin: ORIGIN,
        },
        body: JSON.stringify({ input: { resolutionNote: 'HTTP 并发尝试丢弃' } }),
      },
    )
    expect(httpDiscardRes.status).toBe(409)
    const httpDiscardBody = z.object({ error: z.object({ code: z.string() }) }).parse(await httpDiscardRes.json())
    expect(httpDiscardBody.error.code).toBe('DEAD_LETTER_RETRY_IN_PROGRESS')

    // 放行在途重试 -> 业务处理器精确执行 1 次、死信终态为 resolved、审计日志中绝不存在丢弃记录
    releaseFetch()
    const retryResp = await retryPromise
    expect(retryResp.data.outcome).toBe('resolved')
    expect(retryResp.data.deadLetter.status).toBe('resolved')
    expect(ingestedReports).toEqual(['RPT-RACE-001'])

    const finalRecord = runtime.inboundReliability.getDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      deadLetterId,
    })
    expect(finalRecord?.status).toBe('resolved')

    const discardAudits = z.array(z.object({
      audit_id: z.string(),
      outcome: z.string(),
    })).parse(runtime.database.driver.prepare(`
      SELECT audit_id, outcome FROM audit_log
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
        AND operation = 'inbound.dead-letter.discard'
    `).all())
    expect(discardAudits.filter(row => row.outcome === 'success')).toHaveLength(0)

    // 持久化处于活跃租约内的 retrying 死信同样拒绝丢弃；恢复为 open 后可正常丢弃
    const dlLease = await runtime.inboundReliability.enqueueDeadLetter({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: raceSource,
      sourceMessageId: 'msg-lease-discard-check',
      failureKind: 'handler-error',
      failureSummary: '活跃租约测试',
      rawPayload: '{"lease":true}',
    })
    runtime.database.driver.prepare(`
      UPDATE inbound_dead_letter
      SET status = 'retrying', last_failed_at = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND dead_letter_id = ?
    `).run(currentNow.toISOString(), dlLease.record.deadLetterId)

    expect(() => runtime.inboundReliability.discardDeadLetter({
      context: adminSession.actor,
      deadLetterId: dlLease.record.deadLetterId,
      resolutionNote: '租约未过期时尝试丢弃',
      idempotencyKey: randomUUID(),
    })).toThrowError(InboundReliabilityError)

    runtime.database.driver.prepare(`
      UPDATE inbound_dead_letter
      SET status = 'open'
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND dead_letter_id = ?
    `).run(dlLease.record.deadLetterId)

    const okDiscard = runtime.inboundReliability.discardDeadLetter({
      context: adminSession.actor,
      deadLetterId: dlLease.record.deadLetterId,
      resolutionNote: '重试退回 open 后正式丢弃',
      idempotencyKey: randomUUID(),
    })
    expect(okDiscard.data.deadLetter.status).toBe('discarded')
  }, 30_000)

  it('生产运行时自动调度心跳检测与缺口补拉任务，强制同源单飞、覆盖重启后恢复并在 close() 后彻底停止', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-auto-hb-scheduler-')
    const dbPath = join(dir, 'his.sqlite')
    const dataDir = join(dir, 'data')
    let currentNow = new Date('2026-12-09T10:00:00.000Z')
    const suite = createReferenceNarrowPortAdapterSuite({ now: () => currentNow })

    const bootRuntime = () => createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'synthetic-w2-11-inbound-reliability-secret-0123456789',
      cursorSecret: 'synthetic-w2-11-cursor-secret-0123456789',
      dataGovernance: {
        blobRootDir: join(dataDir, 'blobs'),
        catalogDatabasePath: join(dataDir, 'catalog.sqlite'),
        packsRootDir: join(dataDir, 'packs'),
        remoteCredentialsPath: join(dataDir, 'remote-credentials.json'),
        runtimeAssemblyPath: join(dataDir, 'runtime-assembly.json'),
        syncOnBoot: false,
      },
      databasePath: dbPath,
      demoPassword: TEST_PASSWORD,
      inboundReliability: {
        defaultHeartbeatIntervalMs: 30_000,
        heartbeatGraceMultiplier: 2,
        heartbeatCheckIntervalMs: 10_000,
        maxConcurrentBackfills: 2,
      },
      migrationMode: 'apply',
      now: () => currentNow,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: [ORIGIN],
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'clinical-evidence',
          'cds',
          'outpatient',
          'agent-runtime',
        ],
        externalPorts: suite.bindings,
      },
    })

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const runtime1 = await bootRuntime()
      let runtime1Closed = false
      closeFns.push(async () => { if (!runtime1Closed) await runtime1.close() })

      const handledAlerts: string[] = []
      let secondAlertHandledResolve!: () => void
      const secondAlertHandled = new Promise<void>((resolve) => { secondAlertHandledResolve = resolve })
      runtime1.inboundReliability.registerMessageHandler('critical-alert-status', (ctx) => {
        const payload = ctx.payload as { alertId: string }
        handledAlerts.push(payload.alertId)
        if (payload.alertId === 'ALERT-AUTO-2') {
          secondAlertHandledResolve()
        }
        return { outcome: 'accepted' }
      }, { sourceSystem: 'lis-auto-hb' })

      await runtime1.inboundReliability.handshakeSource({
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        portKey: 'critical-alert-status',
        sourceSystem: 'lis-auto-hb',
      })

      // 静默断流（推进时钟 70s > 2 * 30s），上游产生一条漏收危急值状态
      currentNow = new Date('2026-12-09T10:01:10.000Z')
      suite.criticalAlertStatus.emitStatusUpdate({
        sourceSystem: 'lis-auto-hb',
        alertId: 'ALERT-AUTO-1',
        patientId: 'patient-1',
        diagnosticReportId: 'RPT-AUTO-1',
        diagnosticReportVersion: 1,
        state: 'raised',
        stateSequence: 1,
        severity: 'critical',
        summaryZh: '自动心跳补拉测试 1',
        readOnly: true,
      })

      // 无需手动调用 checkHeartbeatsAndBackfill：定时任务到点自动触发补拉并交付业务处理器
      await vi.advanceTimersByTimeAsync(10_000)
      expect(handledAlerts).toEqual(['ALERT-AUTO-1'])

      // 验证同源单飞（per-source single-flight）：在途补拉挂起期间多次触发定时器，绝不并发重入
      const alertPort = runtime1.moduleHost.ports.resolve(CRITICAL_ALERT_STATUS_PORT)
      const origPollStatusUpdates = alertPort.pollStatusUpdates.bind(alertPort)
      let pollEnteredResolve!: () => void
      const pollEntered = new Promise<void>((resolve) => { pollEnteredResolve = resolve })
      let releasePoll!: () => void
      const pollGate = new Promise<void>((resolve) => { releasePoll = resolve })
      let activePolls = 0
      let maxConcurrentPolls = 0
      let totalPolls = 0
      alertPort.pollStatusUpdates = async (arg) => {
        totalPolls += 1
        activePolls += 1
        maxConcurrentPolls = Math.max(maxConcurrentPolls, activePolls)
        if (totalPolls === 1) {
          pollEnteredResolve()
          await pollGate
        }
        try {
          return await origPollStatusUpdates(arg)
        } finally {
          activePolls -= 1
        }
      }

      suite.criticalAlertStatus.emitStatusUpdate({
        sourceSystem: 'lis-auto-hb',
        alertId: 'ALERT-AUTO-2',
        patientId: 'patient-1',
        diagnosticReportId: 'RPT-AUTO-2',
        diagnosticReportVersion: 1,
        state: 'raised',
        stateSequence: 1,
        severity: 'critical',
        summaryZh: '同源单飞测试 2',
        readOnly: true,
      })

      const firstTick = vi.advanceTimersByTimeAsync(10_000)
      await pollEntered
      // 补拉尚未完成时继续推进两次周期，不得对同源重复拉取
      await vi.advanceTimersByTimeAsync(20_000)
      expect(totalPolls).toBe(1)
      expect(maxConcurrentPolls).toBe(1)
      releasePoll()
      await firstTick
      await secondAlertHandled
      expect(handledAlerts).toEqual(['ALERT-AUTO-1', 'ALERT-AUTO-2'])

      // 预置崩溃残留的 running 缺口补拉（seq 1 已入账，[2, 2] 缺口未完成），验证重启后自动恢复补拉
      const restartSource = 'empi-restart-auto'
      suite.patientEncounterFeed.emitEvent({
        sourceSystem: restartSource,
        sourceId: 'ENC-RST-1',
        sequence: 1,
        payload: {
          sourceSystem: restartSource,
          eventType: 'encounter-admitted',
          externalPatientId: 'EXT-RST-P1',
          externalEncounterId: 'ENC-RST-1',
          admittedAt: currentNow.toISOString(),
        },
      })
      suite.patientEncounterFeed.emitEvent({
        sourceSystem: restartSource,
        sourceId: 'ENC-RST-2',
        sequence: 2,
        payload: {
          sourceSystem: restartSource,
          eventType: 'encounter-admitted',
          externalPatientId: 'EXT-RST-P2',
          externalEncounterId: 'ENC-RST-2',
          admittedAt: currentNow.toISOString(),
        },
      })
      runtime1.database.driver.prepare(`
        INSERT INTO inbound_feed_cursor (
          workspace_id, epoch, port_key, source_system, subscription_status,
          last_sequence, last_heartbeat_at, gap_from_sequence, gap_to_sequence,
          backfill_status, backfill_started_at, updated_at
        ) VALUES ('workspace-demo', 'epoch-1', 'patient-encounter-feed', ?, 'active',
          1, ?, 2, 2, 'running', ?, ?)
      `).run(restartSource, currentNow.toISOString(), currentNow.toISOString(), currentNow.toISOString())

      // 关闭 runtime1 后推进定时器，绝不再触发旧运行时的后台拉取
      await runtime1.close()
      runtime1Closed = true
      const pollsAfterClose = totalPolls
      await vi.advanceTimersByTimeAsync(30_000)
      expect(totalPolls).toBe(pollsAfterClose)

      // 重启 runtime2：启动恢复将 running -> failed，后台周期任务自动补拉并闭环缺口 [2, 2]
      const runtime2 = await bootRuntime()
      let runtime2Closed = false
      closeFns.push(async () => { if (!runtime2Closed) await runtime2.close() })

      const recoveredEncounters: string[] = []
      runtime2.inboundReliability.registerMessageHandler('patient-encounter-feed', (ctx) => {
        const payload = ctx.payload as { externalEncounterId?: string }
        recoveredEncounters.push(payload.externalEncounterId ?? 'unknown')
        return { outcome: 'accepted' }
      }, { sourceSystem: restartSource })

      expect(runtime2.inboundReliability.getCursor({
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        portKey: 'patient-encounter-feed',
        sourceSystem: restartSource,
      })?.backfillStatus).toBe('failed')

      await vi.advanceTimersByTimeAsync(10_000)
      expect(recoveredEncounters).toEqual(['ENC-RST-2'])
      const healedCursor = runtime2.inboundReliability.getCursor({
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        portKey: 'patient-encounter-feed',
        sourceSystem: restartSource,
      })
      expect(healedCursor?.lastSequence).toBe(2)
      expect(healedCursor?.gapFromSequence).toBeNull()
      expect(healedCursor?.gapToSequence).toBeNull()
      expect(healedCursor?.backfillStatus).toBe('idle')

      await runtime2.close()
      runtime2Closed = true
    } finally {
      vi.useRealTimers()
    }
  }, 30_000)

  it('院方开单号、报告号与可识别患者的外部消息标识经假名化指纹隔离，绝不原样进入 OTel Span、Pino 日志或入站遥测事件', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-telemetry-pseudonym-')
    const dataDir = join(dir, 'data')
    const rawOrderNo = 'ORD-HOSP-2026-994411'
    const rawReportNo = 'RPT-HOSP-2026-778899'
    const patientIdentifiableMsgId = 'LIS-PAT-110101199001011234-ORD-994411'
    const rawExternalPatientId = 'PAT-ID-110101199001011234'
    const sensitiveIdentifiers = [
      rawOrderNo,
      rawReportNo,
      patientIdentifiableMsgId,
      rawExternalPatientId,
    ] as const

    const spanExporter = new InMemorySpanExporter()
    const pinoLines: string[] = []
    const telemetry = createClinMeshTelemetry({
      serviceName: 'clinmesh-inbound-pseudonym-test',
      worldMode: 'sandbox',
      logLevel: 'debug',
      logDestination: {
        write(chunk: string) {
          for (const line of chunk.split('\n')) {
            const trimmed = line.trim()
            if (trimmed.length > 0) pinoLines.push(trimmed)
          }
        },
      },
      spanExporters: [spanExporter],
      useSimpleSpanProcessor: true,
    })
    closeFns.push(() => telemetry.close())

    const observedEvents: InboundReliabilityTelemetryEvent[] = []
    const observedLogs: Array<Readonly<Record<string, unknown>>> = []
    const suite = createReferenceNarrowPortAdapterSuite({ now: () => new Date('2026-12-09T11:00:00.000Z') })
    const runtime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'synthetic-w2-11-inbound-reliability-secret-0123456789',
      cursorSecret: 'synthetic-w2-11-cursor-secret-0123456789',
      dataGovernance: {
        blobRootDir: join(dataDir, 'blobs'),
        catalogDatabasePath: join(dataDir, 'catalog.sqlite'),
        packsRootDir: join(dataDir, 'packs'),
        remoteCredentialsPath: join(dataDir, 'remote-credentials.json'),
        runtimeAssemblyPath: join(dataDir, 'runtime-assembly.json'),
        syncOnBoot: false,
      },
      databasePath: join(dir, 'his.sqlite'),
      demoPassword: TEST_PASSWORD,
      inboundReliability: {
        telemetryObserver: event => observedEvents.push(event),
        logger: {
          info: entry => observedLogs.push(entry),
          warn: entry => observedLogs.push(entry),
          error: entry => observedLogs.push(entry),
        },
      },
      migrationMode: 'apply',
      now: () => new Date('2026-12-09T11:00:00.000Z'),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      telemetry,
      trustedOrigins: [ORIGIN],
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence', 'cds', 'outpatient', 'agent-runtime'],
        externalPorts: suite.bindings,
      },
    })
    closeFns.push(() => runtime.close())

    runtime.inboundReliability.registerMessageHandler('service-request-feed', () => ({ outcome: 'accepted' }), {
      sourceSystem: 'his-order-privacy',
    })
    runtime.inboundReliability.registerMessageHandler('diagnostic-report-feed', () => ({
      outcome: 'dead-letter',
      failureKind: 'patient-unmatched',
      failureSummary: '患者未命中主索引',
    }), { sourceSystem: 'lis-report-privacy' })

    spanExporter.reset()
    pinoLines.length = 0

    // 1. 缺省 sourceMessageId 的申请单（回退消息标识绝不得拼接 rawOrderNo）
    const srRes = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'service-request-feed',
      sourceSystem: 'his-order-privacy',
      rawPayload: JSON.stringify({
        sourceSystem: 'his-order-privacy',
        placerOrderNo: rawOrderNo,
        externalPatientId: rawExternalPatientId,
        category: 'laboratory',
        status: 'active',
        serviceCode: 'CBC',
        serviceDisplay: '血常规',
        authoredOn: '2026-12-09T11:00:00.000Z',
      }),
    })
    expect(srRes.outcome).toBe('accepted')

    // 2. 缺省 sourceMessageId 的诊断报告入死信（回退消息标识绝不得拼接 rawReportNo）
    const drFallbackRes = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-report-privacy',
      rawPayload: JSON.stringify({
        sourceSystem: 'lis-report-privacy',
        fillerReportNo: rawReportNo,
        externalPatientId: rawExternalPatientId,
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-12-09T11:00:00.000Z',
        observations: [],
      }),
    })
    expect(drFallbackRes.outcome).toBe('dead-lettered')
    expect(drFallbackRes.deadLetter?.sourceMessageId).toMatch(/^diagnostic-report:sha256:[0-9a-f]{16}$/)
    expect(drFallbackRes.deadLetter?.sourceMessageId).not.toContain(rawReportNo)

    // 3. 显式携带可识别患者的外部 sourceMessageId 入站与入死信（OTel / Pino / logger 仅输出 msgfp:<16-hex>）
    const drExplicitRes = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-report-privacy',
      sourceMessageId: patientIdentifiableMsgId,
      sourceSequence: 1,
      rawPayload: JSON.stringify({
        sourceSystem: 'lis-report-privacy',
        fillerReportNo: `${rawReportNo}-EXPLICIT`,
        externalPatientId: rawExternalPatientId,
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-12-09T11:01:00.000Z',
        observations: [],
      }),
    })
    expect(drExplicitRes.outcome).toBe('dead-lettered')

    await telemetry.forceFlush()
    const inboundSpans = spanExporter.getFinishedSpans().filter(
      span => span.name === TELEMETRY_SPAN_NAMES.inboundPipeline,
    )
    expect(inboundSpans.length).toBeGreaterThanOrEqual(3)

    // 全部 OTel span 属性中必须为 msgfp:<16-hex>，且绝不出现任何原始院方单号或可识别患者的外部消息标识
    for (const span of inboundSpans) {
      const msgAttr = span.attributes[TELEMETRY_ATTRIBUTES.inboundMessageId]
      if (msgAttr !== undefined) {
        expect(String(msgAttr)).toMatch(/^msgfp:[0-9a-f]{16}$/)
      }
      const serialized = JSON.stringify({ name: span.name, attributes: span.attributes, status: span.status })
      for (const secret of sensitiveIdentifiers) {
        expect(serialized).not.toContain(secret)
      }
    }

    // 全部 Pino 结构化日志行与 InboundReliabilityLogger 记录中绝不出现任何原始外部业务标识
    expect(pinoLines.length).toBeGreaterThan(0)
    for (const line of pinoLines) {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (typeof parsed.messageId === 'string') {
        expect(parsed.messageId).toMatch(/^msgfp:[0-9a-f]{16}$/)
      }
      for (const secret of sensitiveIdentifiers) {
        expect(line).not.toContain(secret)
      }
    }
    expect(observedLogs.length).toBeGreaterThanOrEqual(3)
    expect(observedEvents.length).toBeGreaterThanOrEqual(3)
    const serializedLogger = JSON.stringify(observedLogs)
    const serializedEvents = JSON.stringify(observedEvents)
    for (const secret of sensitiveIdentifiers) {
      expect(serializedLogger).not.toContain(secret)
      expect(serializedEvents).not.toContain(secret)
    }
  }, 30_000)

  it('跨重叠心跳巡检周期全局强制共享 maxConcurrentBackfills 并发预算，不叠加放大在途补拉数', async () => {
    const dir = await makeTempDir('clinmesh-w2-11-global-backfill-cap-')
    let nowMs = Date.parse('2026-12-09T12:00:00.000Z')
    const { runtimePromise } = createSliceRuntimeWithReferenceAdapters({
      dir,
      now: () => new Date(nowMs),
    })
    const runtime = await runtimePromise
    closeFns.push(() => runtime.close())

    // Register 6 distinct interrupted sources
    const sources = ['lis-cap-1', 'lis-cap-2', 'lis-cap-3', 'lis-cap-4', 'lis-cap-5', 'lis-cap-6']
    for (const src of sources) {
      runtime.inboundReliability.recordHeartbeat({
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        portKey: 'diagnostic-report-feed',
        sourceSystem: src,
        heartbeatAt: '2026-12-09T12:00:00.000Z',
        heartbeatIntervalMs: 1_000,
      })
    }
    // Advance clock past heartbeat timeout (3x interval)
    nowMs += 10_000

    let inFlight = 0
    let maxObservedInFlight = 0
    const gates: Array<() => void> = []
    const reportPort = runtime.moduleHost.ports.resolve(DIAGNOSTIC_REPORT_FEED_PORT)
    reportPort.pullEvents = async (arg) => {
      inFlight += 1
      maxObservedInFlight = Math.max(maxObservedInFlight, inFlight)
      await new Promise<void>((resolve) => {
        gates.push(resolve)
      })
      inFlight -= 1
      return {
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: arg.sourceSystem ?? 'unknown',
        events: [],
        hasMore: false,
      }
    }

    // Launch 3 overlapping heartbeat-check cycles concurrently while adapters are blocked
    const cycle1 = runtime.inboundReliability.checkHeartbeatsAndBackfill({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      maxConcurrency: 2,
    })
    const cycle2 = runtime.inboundReliability.checkHeartbeatsAndBackfill({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      maxConcurrency: 2,
    })
    const cycle3 = runtime.inboundReliability.checkHeartbeatsAndBackfill({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      maxConcurrency: 2,
    })

    // Drain blocked gates until all 3 overlapping cycles settle
    for (let step = 0; step < 30; step += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      while (gates.length > 0) {
        gates.shift()!()
      }
    }
    await Promise.all([cycle1, cycle2, cycle3])

    expect(maxObservedInFlight).toBeGreaterThan(0)
    expect(maxObservedInFlight).toBeLessThanOrEqual(2)
  }, 30_000)
})
