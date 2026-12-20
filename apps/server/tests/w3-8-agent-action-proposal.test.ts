import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  agentCapabilityGrantSchema,
  agentClientSchema,
} from '@clinmesh/contracts/agent'
import {
  agentActionApproveResponseSchema,
  agentActionListResponseSchema,
  agentActionProposeResponseSchema,
  agentActionRejectResponseSchema,
  agentWriteApprovalReadResponseSchema,
  agentWriteApprovalUpdateResponseSchema,
} from '@clinmesh/contracts/agent-actions'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  PRACTITIONER_ROLE_HEADER,
  apiErrorSchema,
  clinicalSignPreviewResponseSchema,
  clinicalSignResponseSchema,
  createPatientResponseSchema,
  doctorCaseDetailSchema,
  encounterCompletionResponseSchema,
  examinationRequestDraftResponseSchema,
  issueExaminationRequestResponseSchema,
  sessionContextSchema,
  startVisitResponseSchema,
} from '@clinmesh/contracts/his'
import {
  commandReceiptLookupSchema,
  getHisOperation,
  isTier2ProposableOperation,
  listTier2ProposableOperations,
} from '@clinmesh/contracts/his-operations'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import { inpatientDischargeResponseSchema } from '@clinmesh/contracts/inpatient-discharge'
import { capabilityMatrixResponseSchema } from '@clinmesh/contracts/runtime-assembly'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type {
  JsonChatCompletionInput,
  JsonChatCompletionsProvider,
} from '../src/infrastructure/ai/openai-chat-completions.ts'
import {
  NON_AUTHORITATIVE_STATE_TABLES,
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  restoreDatabase,
  type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  AgentActionProposalService,
  AuditQuery,
  TABLE_OWNERSHIP_MANIFEST,
  createDefaultRuntimeAssemblyProfile,
  runWithInProcessProposalDispatch,
  type ActorContext,
  type AgentActionProposalFaultHooks,
  type DelegatedSessionVerifierPort,
} from '../src/kernel/index.ts'
import { persona, StubSyntheaProvider, startConsultationCase } from './fixtures/consultation.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider as MultiPatientStubSyntheaProvider,
  commandHeaders,
  createRevisitDraftCase,
  selectAdditionalDoctorRole,
  signIn,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const ORIGIN = 'http://localhost'
const DEMO_PASSWORD = 'Synthetic-Demo-Password-2026!'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

class ScriptedDialogueProvider implements JsonChatCompletionsProvider {
  readonly requests: JsonChatCompletionInput[] = []
  readonly #outputs: unknown[]

  constructor(outputs: unknown[]) {
    this.#outputs = outputs
  }

  async completeJson(input: JsonChatCompletionInput) {
    this.requests.push(input)
    const output = this.#outputs.shift()
    if (output === undefined) throw new Error('No scripted dialogue output remains')
    if (output instanceof Error) throw output
    return { content: JSON.stringify(output), model: 'synthetic-dialogue-model' }
  }
}

async function createManagedRuntime(options: {
  readonly databasePath?: string
  readonly runtimeAssemblyPath?: string
  readonly delegatedSessionVerifier?: DelegatedSessionVerifierPort
  readonly agentActionProposalFaultHooks?: AgentActionProposalFaultHooks
  readonly chatCompletionsProvider?: JsonChatCompletionsProvider
  readonly syntheaProvider?: StubSyntheaProvider | MultiPatientStubSyntheaProvider
  readonly now?: () => Date
  readonly autoCleanup?: boolean
} = {}) {
  const dir = options.databasePath === undefined
    ? await mkdtemp(join(tmpdir(), 'clinmesh-w3-8-'))
    : undefined
  const databasePath = options.databasePath ?? join(dir!, 'clinmesh.sqlite')
  const runtimeAssemblyPath = options.runtimeAssemblyPath ?? (dir === undefined ? undefined : join(dir, 'runtime-assembly.json'))
  const runtime = await createClinMeshRuntime({
    authBaseUrl: ORIGIN,
    authSecret: 'synthetic-w3-8-auth-secret-32-bytes-minimum',
    cursorSecret: 'synthetic-w3-8-cursor-secret-32-bytes-minimum',
    databasePath,
    demoPassword: DEMO_PASSWORD,
    migrationMode: 'apply',
    outboxRetryDelayMs: 0,
    trustedOrigins: [ORIGIN],
    ...(runtimeAssemblyPath === undefined
      ? {}
      : { dataGovernance: { runtimeAssemblyPath } }),
    ...(options.delegatedSessionVerifier === undefined
      ? {}
      : { delegatedSessionVerifier: options.delegatedSessionVerifier }),
    ...(options.agentActionProposalFaultHooks === undefined
      ? {}
      : { agentActionProposalFaultHooks: options.agentActionProposalFaultHooks }),
    ...(options.chatCompletionsProvider === undefined
      ? {}
      : {
          chatCompletionsProvider: options.chatCompletionsProvider,
          consultationModel: 'synthetic-consultation-model',
          investigationModel: 'synthetic-investigation-model',
          patientPersonaModel: 'synthetic-persona-model',
          syntheaProvider: options.syntheaProvider ?? new StubSyntheaProvider(),
        }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  if (options.autoCleanup !== false) {
    cleanups.push(async () => {
      await runtime.close()
      if (dir !== undefined) {
        await rm(dir, { force: true, recursive: true })
      }
    })
  }
  return { databasePath, dir, runtime, runtimeAssemblyPath }
}

async function mintExternalGrant(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  adminCookie: string,
  input: {
    readonly name: string
    readonly practitionerRoleId: string
    readonly operationIds: readonly string[]
    readonly proposeOperationIds?: readonly string[]
    readonly purpose?: 'assist' | 'evaluation'
    readonly ttlSeconds?: number
  },
) {
  const clientRes = await runtime.app.request('/api/agent/v1/clients', {
    method: 'POST',
    headers: {
      ...commandHeaders(adminCookie),
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    },
    body: JSON.stringify({ name: input.name }),
  })
  expect(clientRes.status).toBe(200)
  const client = agentClientSchema.parse(await clientRes.json())

  const grantRes = await runtime.app.request('/api/agent/v1/grants', {
    method: 'POST',
    headers: {
      ...commandHeaders(adminCookie),
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    },
    body: JSON.stringify({
      agentClientId: client.agentClientId,
      operationIds: [...input.operationIds],
      ...(input.proposeOperationIds === undefined ? {} : { proposeOperationIds: [...input.proposeOperationIds] }),
      practitionerRoleId: input.practitionerRoleId,
      purpose: input.purpose ?? 'assist',
      ttlSeconds: input.ttlSeconds ?? 3_600,
    }),
  })
  return { client, grantRes }
}

async function setApprovalModes(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  adminCookie: string,
  operations: Record<string, 'per-item' | 'batch' | 'auto'>,
) {
  const readRes = await runtime.app.request('/api/his/v1/admin/agent-write-approval', {
    headers: { cookie: adminCookie },
  })
  expect(readRes.status).toBe(200)
  const current = agentWriteApprovalReadResponseSchema.parse(await readRes.json())

  const updateRes = await runtime.app.request('/api/his/v1/admin/agent-write-approval', {
    method: 'PUT',
    headers: {
      ...commandHeaders(adminCookie),
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    },
    body: JSON.stringify({
      expectedAssemblyVersion: current.assemblyVersion,
      operations,
    }),
  })
  expect(updateRes.status).toBe(200)
  return agentWriteApprovalUpdateResponseSchema.parse(await updateRes.json())
}

function seedBaseWorkspaceForMigrationTest(db: ClinMeshDatabase): void {
  const ts = '2026-12-09T08:00:00.000Z'
  db.driver.prepare(
    "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000150' WHERE singleton = 1",
  ).run()
  db.driver.prepare(`
    INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
    VALUES ('ws-0150', 'W3-8 迁移验证工作区', 'epoch-1', 1, ?)
  `).run(ts)
  db.driver.prepare(`
    INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
    VALUES ('ws-0150', 'epoch-1', 'active', 'scenario-0150', ?, ?)
  `).run(ts, ts)
  db.driver.prepare(`
    INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
    VALUES ('ws-0150', 'epoch-1', 'run-0150', 'scenario-0150', 'active', ?)
  `).run(ts)
  db.driver.prepare(`
    INSERT INTO scenario_epoch_state (
      workspace_id, epoch, scenario_run_id, scenario_id,
      deterministic_seed, virtual_time, clock_revision, initial_state_hash
    ) VALUES ('ws-0150', 'epoch-1', 'run-0150', 'scenario-0150', 150, ?, 1, ?)
  `).run(ts, '0'.repeat(64))
  db.driver.prepare(`
    INSERT INTO practitioner_role_binding (
      workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active
    ) VALUES ('ws-0150', 'pr-admin-0150', 'prac-admin-0150', 'administrator', 'org-0150', 'loc-0150', 1)
  `).run()
  db.driver.prepare(`
    INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
    VALUES ('ws-0150', 'actor-clinician-assistant', 'agent', 'active', ?)
    ON CONFLICT (workspace_id, actor_id) DO NOTHING
  `).run(ts)
  db.driver.prepare(`
    INSERT INTO agent_client (
      agent_client_id, workspace_id, actor_id, name, status, created_by_actor_id, created_at
    ) VALUES ('client-0150', 'ws-0150', 'actor-agent-0150', '合成运维代理', 'active', 'actor-admin-0150', ?)
  `).run(ts)
  db.driver.prepare(`
    INSERT INTO agent_capability_grant (
      workspace_id, epoch, grant_id, token_hash, agent_client_id,
      scenario_run_id, practitioner_role_id, purpose,
      catalog_hash, policy_version, expires_at, created_by_actor_id, created_at
    ) VALUES (
      'ws-0150', 'epoch-1', 'grant-0150', ?, 'client-0150',
      'run-0150', 'pr-admin-0150', 'assist',
      ?, 1, '2026-12-10T08:00:00.000Z', 'actor-admin-0150', ?
    )
  `).run('a'.repeat(64), 'b'.repeat(64), ts)
}

function insertProposalRow(
  db: ClinMeshDatabase,
  overrides: Partial<{
    proposal_id: string
    operation_id: string
    command_operation: string
    input_json: string
    expected_versions_json: string
    patient_id: string | null
    subject_kind: string | null
    subject_id: string | null
    proposed_by_actor_id: string
    delegated_practitioner_role_id: string
    agent_grant_id: string | null
    delegating_actor_id: string | null
    delegated_session_id: string | null
    rationale: string
    approval_mode: string
    status: string
    decided_by_actor_id: string | null
    decided_by_practitioner_role_id: string | null
    decided_at: string | null
    decision_note: string | null
    execution_actor_id: string | null
    execution_idempotency_key: string
    receipt_json: string | null
    error_json: string | null
  }> = {},
): void {
  const ts = '2026-12-09T09:00:00.000Z'
  const row = {
    proposal_id: overrides.proposal_id ?? randomUUID(),
    operation_id: overrides.operation_id ?? 'inbound.backfill.trigger',
    command_operation: overrides.command_operation ?? 'inbound.backfill.trigger',
    input_json: overrides.input_json ?? '{}',
    expected_versions_json: overrides.expected_versions_json ?? '{}',
    patient_id: overrides.patient_id !== undefined ? overrides.patient_id : null,
    subject_kind: overrides.subject_kind !== undefined ? overrides.subject_kind : null,
    subject_id: overrides.subject_id !== undefined ? overrides.subject_id : null,
    proposed_by_actor_id: overrides.proposed_by_actor_id ?? 'actor-agent-0150',
    delegated_practitioner_role_id: overrides.delegated_practitioner_role_id ?? 'pr-admin-0150',
    agent_grant_id: overrides.agent_grant_id !== undefined ? overrides.agent_grant_id : 'grant-0150',
    delegating_actor_id: overrides.delegating_actor_id !== undefined ? overrides.delegating_actor_id : null,
    delegated_session_id: overrides.delegated_session_id !== undefined ? overrides.delegated_session_id : null,
    rationale: overrides.rationale ?? '合成理由',
    approval_mode: overrides.approval_mode ?? 'per-item',
    status: overrides.status ?? 'pending',
    decided_by_actor_id: overrides.decided_by_actor_id !== undefined ? overrides.decided_by_actor_id : null,
    decided_by_practitioner_role_id: overrides.decided_by_practitioner_role_id !== undefined ? overrides.decided_by_practitioner_role_id : null,
    decided_at: overrides.decided_at !== undefined ? overrides.decided_at : null,
    decision_note: overrides.decision_note !== undefined ? overrides.decision_note : null,
    execution_actor_id: overrides.execution_actor_id !== undefined ? overrides.execution_actor_id : null,
    execution_idempotency_key: overrides.execution_idempotency_key ?? `proposal-exec:${randomUUID()}`,
    receipt_json: overrides.receipt_json !== undefined ? overrides.receipt_json : null,
    error_json: overrides.error_json !== undefined ? overrides.error_json : null,
  }
  db.driver.prepare(`
    INSERT INTO agent_action_proposal (
      workspace_id, epoch, proposal_id, operation_id, command_operation,
      input_json, expected_versions_json,
      patient_id, subject_kind, subject_id,
      proposed_by_actor_id, delegated_practitioner_role_id,
      agent_grant_id, delegating_actor_id, delegated_session_id,
      rationale, approval_mode, status,
      decided_by_actor_id, decided_by_practitioner_role_id, decided_at, decision_note,
      execution_actor_id, execution_idempotency_key, receipt_json, error_json,
      created_at, updated_at
    ) VALUES (
      'ws-0150', 'epoch-1', ?, ?, ?,
      ?, ?,
      ?, ?, ?,
      ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?
    )
  `).run(
    row.proposal_id,
    row.operation_id,
    row.command_operation,
    row.input_json,
    row.expected_versions_json,
    row.patient_id,
    row.subject_kind,
    row.subject_id,
    row.proposed_by_actor_id,
    row.delegated_practitioner_role_id,
    row.agent_grant_id,
    row.delegating_actor_id,
    row.delegated_session_id,
    row.rationale,
    row.approval_mode,
    row.status,
    row.decided_by_actor_id,
    row.decided_by_practitioner_role_id,
    row.decided_at,
    row.decision_note,
    row.execution_actor_id,
    row.execution_idempotency_key,
    row.receipt_json,
    row.error_json,
    ts,
    ts,
  )
}

describe('Preview W3-8｜第 ② 档操作提议、授权清单 access_kind、审批设置与能力矩阵', () => {
  it('校验 0150 迁移、全部 CHECK 约束、内核表归属登记与三路径 canonicalStateHash 确定性', async () => {
    expect(TABLE_OWNERSHIP_MANIFEST.agent_action_proposal).toEqual({ owner: 'kernel' })
    expect(NON_AUTHORITATIVE_STATE_TABLES.has('agent_action_proposal')).toBe(false)

    const workDir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-8-migration-'))
    cleanups.push(() => rm(workDir, { force: true, recursive: true }))

    // 1. 新建库检验索引与全部 CHECK 约束
    const freshPath = join(workDir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
    cleanups.push(async () => freshDb.close())
    applyMigrations(freshDb)
    seedBaseWorkspaceForMigrationTest(freshDb)

    const indexes = z.array(z.object({ name: z.string() })).parse(
      freshDb.driver.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_action_proposal'",
      ).all(),
    ).map(row => row.name)
    for (const expectedIndex of [
      'agent_action_proposal_pending_idx',
      'agent_action_proposal_subject_idx',
      'agent_action_proposal_proposer_idx',
      'agent_action_proposal_auto_pending_idx',
    ]) {
      expect(indexes).toContain(expectedIndex)
    }

    // agent_grant_operation.access_kind 默认 'invoke' 且拒绝非法枚举
    freshDb.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id)
      VALUES ('ws-0150', 'epoch-1', 'grant-0150', 'agent-action.propose')
    `).run()
    const insertedOp = z.object({ access_kind: z.string() }).parse(
      freshDb.driver.prepare(
        "SELECT access_kind FROM agent_grant_operation WHERE grant_id = 'grant-0150' AND operation_id = 'agent-action.propose'",
      ).get(),
    )
    expect(insertedOp.access_kind).toBe('invoke')
    expect(() => {
      freshDb.driver.prepare(`
        INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id, access_kind)
        VALUES ('ws-0150', 'epoch-1', 'grant-0150', 'patient.search', 'invalid-kind')
      `).run()
    }).toThrow()

    // 合法基线行应成功插入
    const dupExecKey = 'proposal-exec:unique-key-1'
    insertProposalRow(freshDb, { execution_idempotency_key: dupExecKey })
    // 唯一索引约束
    expect(() => insertProposalRow(freshDb, { execution_idempotency_key: dupExecKey })).toThrow()

    // 逐条验证列级与 13 条表级 CHECK 约束
    const invalidCases: Array<[string, Parameters<typeof insertProposalRow>[1]]> = [
      ['json_valid(input_json)', { input_json: '{bad json' }],
      ['json_valid(expected_versions_json)', { expected_versions_json: 'not-json' }],
      ['length(rationale) > 0', { rationale: '' }],
      ['subject_kind enum', { subject_kind: 'invalid-kind', subject_id: 's1', patient_id: 'p1' }],
      ['approval_mode enum', { approval_mode: 'always' }],
      ['status enum', { status: 'queued' }],
      ['json_valid(receipt_json)', { receipt_json: '{bad' }],
      ['json_valid(error_json)', { error_json: '{bad' }],
      ['CHECK 1a: subject_kind non-null without subject_id', { subject_kind: 'outpatient', subject_id: null, patient_id: 'p1' }],
      ['CHECK 1b: subject_id non-null without subject_kind', { subject_kind: null, subject_id: 'case-1', patient_id: 'p1' }],
      ['CHECK 2: subject_kind non-null without patient_id', { subject_kind: 'outpatient', subject_id: 'case-1', patient_id: null }],
      ['CHECK 3: decided_by_actor_id without decided_at', {
        status: 'rejected',
        decided_by_actor_id: 'actor-admin-0150',
        decided_by_practitioner_role_id: 'pr-admin-0150',
        decided_at: null,
      }],
      ['CHECK 4: decided_by_actor_id without decided_by_practitioner_role_id', {
        status: 'rejected',
        decided_by_actor_id: 'actor-admin-0150',
        decided_by_practitioner_role_id: null,
        decided_at: '2026-12-09T09:05:00.000Z',
      }],
      ['CHECK 5: self-approval decided_by_actor_id == proposed_by_actor_id', {
        status: 'rejected',
        proposed_by_actor_id: 'actor-same',
        decided_by_actor_id: 'actor-same',
        decided_by_practitioner_role_id: 'pr-admin-0150',
        decided_at: '2026-12-09T09:05:00.000Z',
      }],
      ['CHECK 6: auto mode with decided_by_actor_id', {
        approval_mode: 'auto',
        status: 'executed',
        decided_by_actor_id: 'actor-admin-0150',
        decided_by_practitioner_role_id: 'pr-admin-0150',
        decided_at: '2026-12-09T09:05:00.000Z',
        execution_actor_id: 'actor-agent-0150',
      }],
      ['CHECK 7: pending with execution_actor_id', {
        status: 'pending',
        execution_actor_id: 'actor-agent-0150',
      }],
      ['CHECK 8: non-auto executed without decided_by_actor_id', {
        approval_mode: 'per-item',
        status: 'executed',
        decided_by_actor_id: null,
        execution_actor_id: 'actor-admin-0150',
      }],
      ['CHECK 9: executed without execution_actor_id', {
        approval_mode: 'auto',
        status: 'executed',
        execution_actor_id: null,
      }],
      ['CHECK 10: rejected with execution_actor_id', {
        approval_mode: 'per-item',
        status: 'rejected',
        decided_by_actor_id: 'actor-admin-0150',
        decided_by_practitioner_role_id: 'pr-admin-0150',
        decided_at: '2026-12-09T09:05:00.000Z',
        execution_actor_id: 'actor-admin-0150',
      }],
      ['CHECK 11a: both agent_grant_id and delegated_session_id null', {
        agent_grant_id: null,
        delegating_actor_id: null,
        delegated_session_id: null,
      }],
      ['CHECK 11b: both agent_grant_id and delegated_session_id non-null', {
        agent_grant_id: 'grant-0150',
        delegating_actor_id: 'actor-admin-0150',
        delegated_session_id: 'sess-0150',
      }],
      ['CHECK 12: delegating_actor_id null with delegated_session_id non-null', {
        agent_grant_id: null,
        delegating_actor_id: null,
        delegated_session_id: 'sess-0150',
      }],
      ['CHECK 13a: auto mode execution_actor_id != proposed_by_actor_id', {
        approval_mode: 'auto',
        status: 'executed',
        proposed_by_actor_id: 'actor-agent-0150',
        execution_actor_id: 'actor-other',
      }],
      ['CHECK 13b: non-auto mode execution_actor_id != decided_by_actor_id', {
        approval_mode: 'batch',
        status: 'executed',
        proposed_by_actor_id: 'actor-agent-0150',
        decided_by_actor_id: 'actor-admin-0150',
        decided_by_practitioner_role_id: 'pr-admin-0150',
        decided_at: '2026-12-09T09:05:00.000Z',
        execution_actor_id: 'actor-agent-0150',
      }],
    ]
    for (const [label, overrides] of invalidCases) {
      expect(() => insertProposalRow(freshDb, overrides), label).toThrow()
    }

    // 2. 三路径 canonicalStateHash（新建库 vs 旧库升级 vs 备份恢复）
    const legacyDir = join(workDir, 'pre-0150-migrations')
    await mkdir(legacyDir, { recursive: true })
    const allSql = (await readdir(DRIZZLE_DIR)).filter(name => name.endsWith('.sql')).sort()
    const pre0150Sql = allSql.filter(name => name < '0151_agent-action-proposal.sql')
    for (const name of pre0150Sql) {
      await copyFile(join(DRIZZLE_DIR, name), join(legacyDir, name))
    }

    const dbFreshPath = join(workDir, 'path-fresh.sqlite')
    const dbUpgradedPath = join(workDir, 'path-upgraded.sqlite')
    const backupFilePath = join(workDir, 'path-backup.sqlite')
    const dbRestoredPath = join(workDir, 'path-restored.sqlite')

    const dbUpgraded = openClinMeshDatabase({ databasePath: dbUpgradedPath, busyTimeoutMs: 5_000 })
    cleanups.push(async () => dbUpgraded.close())
    applyMigrations(dbUpgraded, legacyDir)
    seedBaseWorkspaceForMigrationTest(dbUpgraded)
    // 旧库无 access_kind 列时插入一条直接调用授权项
    dbUpgraded.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id)
      VALUES ('ws-0150', 'epoch-1', 'grant-0150', 'agent-action.propose')
    `).run()
    // 升级应用 0150 迁移
    applyMigrations(dbUpgraded, DRIZZLE_DIR)
    // 升级后补充 'propose' 授权项与提议行
    dbUpgraded.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id, access_kind)
      VALUES ('ws-0150', 'epoch-1', 'grant-0150', 'inbound.backfill.trigger', 'propose')
    `).run()
    insertProposalRow(dbUpgraded, {
      proposal_id: '11111111-1111-4111-8111-111111111150',
      execution_idempotency_key: 'proposal-exec:11111111-1111-4111-8111-111111111150',
      approval_mode: 'batch',
      rationale: '三路径哈希验证提议',
    })

    const dbFresh = openClinMeshDatabase({ databasePath: dbFreshPath, busyTimeoutMs: 5_000 })
    cleanups.push(async () => dbFresh.close())
    applyMigrations(dbFresh, DRIZZLE_DIR)
    seedBaseWorkspaceForMigrationTest(dbFresh)
    seedPatientChannelPrincipals(dbFresh)
    dbFresh.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id, access_kind)
      VALUES
        ('ws-0150', 'epoch-1', 'grant-0150', 'agent-action.propose', 'invoke'),
        ('ws-0150', 'epoch-1', 'grant-0150', 'inbound.backfill.trigger', 'propose')
    `).run()
    insertProposalRow(dbFresh, {
      proposal_id: '11111111-1111-4111-8111-111111111150',
      execution_idempotency_key: 'proposal-exec:11111111-1111-4111-8111-111111111150',
      approval_mode: 'batch',
      rationale: '三路径哈希验证提议',
    })

    const hashFresh = canonicalStateHash(dbFresh)
    const hashUpgraded = canonicalStateHash(dbUpgraded)
    expect(hashUpgraded).toBe(hashFresh)

    await backupDatabase(dbFresh, backupFilePath)
    dbFresh.close()
    await restoreDatabase({
      authorityDatabasePath: dbFreshPath,
      backupPath: backupFilePath,
      busyTimeoutMs: 5_000,
      destinationPath: dbRestoredPath,
      expectedSchemaVersion: expectedSchemaVersion(),
    })
    const dbRestored = openClinMeshDatabase({ databasePath: dbRestoredPath, busyTimeoutMs: 5_000 })
    cleanups.push(async () => dbRestored.close())

    const hashRestored = canonicalStateHash(dbRestored)
    expect(hashRestored).toBe(hashFresh)
  })

  it('兼容不含 agentWriteApproval 的 v2 装配配置，跨模块/策略修改保留设置，仅管理员可改并留审计，能力矩阵回显且拒入高危操作', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-8-c2-'))
    cleanups.push(() => rm(dir, { force: true, recursive: true }))
    const runtimeAssemblyPath = join(dir, 'runtime-assembly.json')
    const databasePath = join(dir, 'clinmesh.sqlite')

    // 预写不带 agentWriteApproval 字段的旧 v2 装配配置
    await writeFile(runtimeAssemblyPath, JSON.stringify({
      schemaVersion: 2,
      worldMode: 'sandbox',
      capabilityScope: 'full-hospital',
      capabilityBindings: {},
      activatedPacks: {},
      enabledModules: [
        'identity',
        'hospital-catalog',
        'data-governance',
        'outpatient',
        'inpatient',
        'pharmacy',
        'diagnostics',
        'billing',
        'drg-cn',
        'cds',
        'clinical-evidence',
        'case-simulation',
        'agent-runtime',
        'voice',
        'fhir-interop',
        'collaboration-canvas',
        'imaging-viewer',
        'lakehouse',
        'agent-mirage',
        'remote-distribution',
      ],
      updatedAt: '2026-12-01T00:00:00.000Z',
    }, null, 2))

    const { runtime } = await createManagedRuntime({
      databasePath,
      runtimeAssemblyPath,
    })
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)

    // 1. 不带 agentWriteApproval 的 v2 配置照常读取，所有可提议操作默认 per-item，且不含任何 high-risk-write
    const initialReadRes = await runtime.app.request('/api/his/v1/admin/agent-write-approval', {
      headers: { cookie: adminCookie },
    })
    expect(initialReadRes.status).toBe(200)
    const initialSettings = agentWriteApprovalReadResponseSchema.parse(await initialReadRes.json())
    const expectedProposable = listTier2ProposableOperations()
    expect(initialSettings.items.map(item => item.operationId).sort())
      .toEqual(expectedProposable.map(op => op.id).sort())
    expect(initialSettings.items.every(item => item.mode === 'per-item')).toBe(true)
    expect(initialSettings.items.some(item => item.operationId === 'encounter.diagnosis.confirm')).toBe(false)
    expect(initialSettings.items.some(item => item.operationId === 'inbound.dead-letter.discard')).toBe(false)

    // 2. 非管理员人类与外部 Agent 均被拒绝读取与修改
    const doctorReadRes = await runtime.app.request('/api/his/v1/admin/agent-write-approval', {
      headers: { cookie: doctorCookie },
    })
    expect(doctorReadRes.status).toBe(403)
    const doctorUpdateRes = await runtime.app.request('/api/his/v1/admin/agent-write-approval', {
      method: 'PUT',
      headers: {
        ...commandHeaders(doctorCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
      },
      body: JSON.stringify({
        expectedAssemblyVersion: initialSettings.assemblyVersion,
        operations: { 'inbound.backfill.trigger': 'batch' },
      }),
    })
    expect(doctorUpdateRes.status).toBe(403)

    // 尝试将 agent-write-approval.update 授予 sandbox evaluation Grant 必须被拒
    const { grantRes: deniedEvalGrant } = await mintExternalGrant(runtime, adminCookie, {
      name: 'Attempt approval config agent',
      practitionerRoleId: 'practitioner-role-administrator',
      operationIds: ['agent-write-approval.update'],
      purpose: 'evaluation',
    })
    expect(deniedEvalGrant.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedEvalGrant.json()).error.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')

    // 3. 高危写入与不可提议操作不可被配置（403 OPERATION_NOT_PROPOSABLE）
    for (const forbiddenOp of [
      'encounter.diagnosis.confirm',
      'inbound.dead-letter.discard',
      'encounter.clinical-document.sign.cancel',
      'agent-action.propose',
    ]) {
      const badRes = await runtime.app.request('/api/his/v1/admin/agent-write-approval', {
        method: 'PUT',
        headers: {
          ...commandHeaders(adminCookie),
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
        body: JSON.stringify({
          expectedAssemblyVersion: initialSettings.assemblyVersion,
          operations: { [forbiddenOp]: 'auto' },
        }),
      })
      expect(badRes.status, forbiddenOp).toBe(403)
      expect(apiErrorSchema.parse(await badRes.json()).error.code).toBe('OPERATION_NOT_PROPOSABLE')
    }

    // 4. 管理员更新并落审计，旧版本返回 409 ASSEMBLY_VERSION_CONFLICT
    const updated = await setApprovalModes(runtime, adminCookie, {
      'inbound.backfill.trigger': 'batch',
      'encounter.consultation.ask': 'auto',
    })
    expect(updated.data.operations['inbound.backfill.trigger']).toBe('batch')
    expect(updated.data.operations['encounter.consultation.ask']).toBe('auto')
    expect(updated.auditId).toBeTruthy()

    const staleRes = await runtime.app.request('/api/his/v1/admin/agent-write-approval', {
      method: 'PUT',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({
        expectedAssemblyVersion: initialSettings.assemblyVersion,
        operations: { 'inbound.dead-letter.retry': 'batch' },
      }),
    })
    expect(staleRes.status).toBe(409)
    expect(apiErrorSchema.parse(await staleRes.json()).error.code).toBe('ASSEMBLY_VERSION_CONFLICT')

    const audits = new AuditQuery(runtime.database)
      .list({ workspaceId: 'workspace-demo', epoch: 'epoch-1' })
      .filter(entry => entry.operation === 'agent-write-approval.update')
    expect(audits.length).toBeGreaterThanOrEqual(1)

    // 5. 能力矩阵 GET /api/assembly/v1/capabilities 显示每个可提出操作的当前模式（无高危操作）
    const capRes = await runtime.app.request('/api/assembly/v1/capabilities', {
      headers: { cookie: adminCookie },
    })
    expect(capRes.status).toBe(200)
    const capabilities = capabilityMatrixResponseSchema.parse(await capRes.json())
    const capByOp = new Map(capabilities.agentWriteApproval.map(item => [item.operationId, item.mode]))
    expect(capByOp.get('inbound.backfill.trigger')).toBe('batch')
    expect(capByOp.get('encounter.consultation.ask')).toBe('auto')
    expect(capByOp.get('inbound.dead-letter.retry')).toBe('per-item')
    expect(capByOp.has('encounter.diagnosis.confirm')).toBe(false)
    expect(capByOp.has('inbound.dead-letter.discard')).toBe(false)

    // 6. 修改模块装配与部署策略均保留已保存的 agentWriteApproval，且 schemaVersion 保持为 2
    const currentAssemblyRes = await runtime.app.request('/api/assembly/v1/profile', {
      headers: { cookie: adminCookie },
    })
    expect(currentAssemblyRes.status).toBe(200)
    const currentAssembly = z.object({
      desiredProfile: z.object({ enabledModules: z.array(z.string()) }),
    }).parse(await currentAssemblyRes.json())
    const profilePutRes = await runtime.app.request('/api/assembly/v1/profile', {
      method: 'PUT',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({
        enabledModules: [
          ...currentAssembly.desiredProfile.enabledModules.filter(id => id !== 'agent-mirage'),
          'clinical-proposal',
          'longitudinal-care',
        ],
      }),
    })
    expect(profilePutRes.status, await profilePutRes.clone().text()).toBe(200)

    const policyPutRes = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
      method: 'PUT',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({
        externalLlm: false,
      }),
    })
    expect(policyPutRes.status).toBe(200)

    const persistedRaw = JSON.parse(await readFile(runtimeAssemblyPath, 'utf8')) as {
      schemaVersion: number
      agentWriteApproval?: { operations?: Record<string, string> }
    }
    expect(persistedRaw.schemaVersion).toBe(2)
    expect(persistedRaw.agentWriteApproval?.operations?.['inbound.backfill.trigger']).toBe('batch')
    expect(persistedRaw.agentWriteApproval?.operations?.['encounter.consultation.ask']).toBe('auto')

    const afterRead = agentWriteApprovalReadResponseSchema.parse(
      await (await runtime.app.request('/api/his/v1/admin/agent-write-approval', {
        headers: { cookie: adminCookie },
      })).json(),
    )
    expect(afterRead.operations['inbound.backfill.trigger']).toBe('batch')
    expect(afterRead.operations['encounter.consultation.ask']).toBe('auto')

    // 7. 真实重启回归：关闭并重启运行时后，ModuleHost.boot() 必须完整保留自定义 agentWriteApproval
    const defaultProfileWithApproval = createDefaultRuntimeAssemblyProfile({
      agentWriteApproval: {
        operations: { 'inbound.backfill.trigger': 'batch' },
      },
    })
    expect(defaultProfileWithApproval.agentWriteApproval?.operations['inbound.backfill.trigger']).toBe('batch')

    await runtime.close()
    const { runtime: restartedRuntime } = await createManagedRuntime({
      databasePath,
      runtimeAssemblyPath,
    })
    const restartedAdminCookie = await signIn(restartedRuntime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const afterRestartRead = agentWriteApprovalReadResponseSchema.parse(
      await (await restartedRuntime.app.request('/api/his/v1/admin/agent-write-approval', {
        headers: { cookie: restartedAdminCookie },
      })).json(),
    )
    expect(afterRestartRead.operations['inbound.backfill.trigger']).toBe('batch')
    expect(afterRestartRead.operations['encounter.consultation.ask']).toBe('auto')

    const afterRestartCaps = capabilityMatrixResponseSchema.parse(
      await (await restartedRuntime.app.request('/api/assembly/v1/capabilities', {
        headers: { cookie: restartedAdminCookie },
      })).json(),
    )
    const restartedCapByOp = new Map(afterRestartCaps.agentWriteApproval.map(item => [item.operationId, item.mode]))
    expect(restartedCapByOp.get('inbound.backfill.trigger')).toBe('batch')
    expect(restartedCapByOp.get('encounter.consultation.ask')).toBe('auto')
  }, 30_000)

  it('纵向闭环写入仅限医生本人，拒绝提议授权、沙箱评估直调和历史提议分发', async () => {
    const { runtime } = await createManagedRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const practitionerRoleId = 'practitioner-role-outpatient-doctor'
    const headers = new Headers({
      cookie: await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD),
      [PRACTITIONER_ROLE_HEADER]: practitionerRoleId,
    })
    for (const operationId of [
      'longitudinal.closure.claim-orphan',
      'longitudinal.closure.return-visit',
      'longitudinal.closure.abnormal-followup',
      'longitudinal.closure.issue-external',
    ]) {
      const actor = await runtime.identity.resolveActorContext(headers, operationId)
      const { grantRes: evaluation } = await mintExternalGrant(runtime, adminCookie, {
        name: `Evaluation ${operationId}`, practitionerRoleId, operationIds: [operationId], purpose: 'evaluation',
      })
      expect(evaluation.status, operationId).toBe(403)
      expect(apiErrorSchema.parse(await evaluation.json()).error.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')
      const { grantRes: proposal } = await mintExternalGrant(runtime, adminCookie, {
        name: `Proposal ${operationId}`, practitionerRoleId, operationIds: ['agent-action.propose'], proposeOperationIds: [operationId],
      })
      expect(proposal.status, operationId).toBe(403)
      expect(apiErrorSchema.parse(await proposal.json()).error.code).toBe('OPERATION_NOT_PROPOSABLE')

      const dispatchHeaders = new Headers()
      await expect(runWithInProcessProposalDispatch(dispatchHeaders, {
        kind: 'approved-proposal', actor, epoch: actor.epoch, workspaceId: actor.workspaceId,
        operationId, proposalId: randomUUID(),
      }, () => runtime.identity.resolveActorContext(dispatchHeaders, operationId)))
        .rejects.toMatchObject({ code: 'OPERATION_NOT_PROPOSABLE' })
    }
  })

  it('外部 Grant 区分 invoke 与 propose：允许 propose 仅限人类第 ② 档操作但网关禁止直调，拒绝不可提议操作与外部伪造上下文', async () => {
    const { runtime } = await createManagedRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)

    // 签发 assist Grant：invoke 仅含提议与查询，propose 含仅限人类/系统的第 ② 档操作
    const { grantRes } = await mintExternalGrant(runtime, adminCookie, {
      name: 'Ops Proposal Agent',
      practitionerRoleId: 'practitioner-role-administrator',
      operationIds: ['agent-action.propose', 'agent-action.list', 'command.receipt.get'],
      proposeOperationIds: ['admin.pci-case.prepare', 'inbound.backfill.trigger'],
      purpose: 'assist',
    })
    expect(grantRes.status).toBe(200)
    const grant = agentCapabilityGrantSchema.parse(await grantRes.json())
    expect(grant.operationIds).toEqual(['agent-action.list', 'agent-action.propose', 'command.receipt.get'])
    expect(grant.proposeOperationIds).toEqual(['admin.pci-case.prepare', 'inbound.backfill.trigger'])

    // 签发时 proposeOperationIds 不得包含不可提议操作
    for (const badProposeOp of [
      'admin.laboratory-services.publish',
      'encounter.clinical-document.sign.cancel',
      'agent-action.propose',
      'agent-write-approval.update',
    ]) {
      const { grantRes: badGrantRes } = await mintExternalGrant(runtime, adminCookie, {
        name: `Bad propose grant ${badProposeOp}`,
        practitionerRoleId: 'practitioner-role-administrator',
        operationIds: ['agent-action.list'],
        proposeOperationIds: [badProposeOp],
      })
      expect(badGrantRes.status, badProposeOp).toBe(403)
      expect(apiErrorSchema.parse(await badGrantRes.json()).error.code).toBe('OPERATION_NOT_PROPOSABLE')
    }

    // 1. 网关仍拒绝外部智能体直接调用仅列为 'propose' 的目标操作
    const pciPreparePath = getHisOperation('admin.pci-case.prepare').http.path
    const directPciRes = await runtime.app.request(pciPreparePath, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({ input: { expectedEpoch: 'epoch-1' } }),
    })
    expect(directPciRes.status).toBe(403)
    expect(apiErrorSchema.parse(await directPciRes.json()).error.code).toBe('OPERATION_NOT_ALLOWED')

    // 2. 外部伪造任何内部头都无法绕过网关第 2、3 步
    const spoofedRes = await runtime.app.request(pciPreparePath, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-clinmesh-auto-proposal': 'true',
        'x-clinmesh-proposal-id': randomUUID(),
        'x-clinmesh-internal-dispatch': 'auto-proposal',
      },
      body: JSON.stringify({ input: { expectedEpoch: 'epoch-1' } }),
    })
    expect(spoofedRes.status).toBe(403)
    expect(apiErrorSchema.parse(await spoofedRes.json()).error.code).toBe('OPERATION_NOT_ALLOWED')

    // 3. 人类调用 agent-action.propose 必须被拒（仅限 agent 身份）
    const humanProposeRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({
        input: {
          operationId: 'admin.pci-case.prepare',
          input: { expectedEpoch: 'epoch-1' },
          expectedVersions: { epoch: 'epoch-1' },
          rationale: '人类不得直接调用 propose',
        },
      }),
    })
    expect(humanProposeRes.status).toBe(403)
    expect(apiErrorSchema.parse(await humanProposeRes.json()).error.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')

    // 4. 外部智能体提出未列入 propose 清单、高危、排除项或越岗操作均返回 403 OPERATION_NOT_PROPOSABLE
    const rejectedProposals = [
      ['unlisted Tier-2 op', 'admin.authored-case-pack.prepare', { expectedEpoch: 'epoch-1' }],
      ['high-risk-write op', 'admin.laboratory-services.publish', {}],
      ['excluded cancel sign', 'encounter.clinical-document.sign.cancel', {}],
      ['excluded agent-action.approve', 'agent-action.approve', { proposalIds: [randomUUID()] }],
      ['excluded agent-write-approval.update', 'agent-write-approval.update', {}],
      ['wrong role op', 'encounter.consultation.ask', {}],
    ] as const
    for (const [label, opId, opInput] of rejectedProposals) {
      const res = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${grant.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            operationId: opId,
            input: opInput,
            expectedVersions: {},
            rationale: `检验不可提议拒绝：${label}`,
          },
        }),
      })
      expect(res.status, label).toBe(403)
      expect(apiErrorSchema.parse(await res.json()).error.code, label).toBe('OPERATION_NOT_PROPOSABLE')
    }

    // 5. 合法 propose 清单中的目标操作可成功提出
    const okRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          operationId: 'admin.pci-case.prepare',
          input: { expectedEpoch: 'epoch-1' },
          expectedVersions: { epoch: 'epoch-1' },
          rationale: '按管理员排班准备固定合成 PCI 演练病例',
        },
      }),
    })
    expect(okRes.status).toBe(200)
    const proposed = agentActionProposeResponseSchema.parse(await okRes.json()).data.proposal
    expect(proposed.status).toBe('pending')
    expect(proposed.approvalMode).toBe('per-item')
    expect(proposed.agentGrantId).toBe(grant.grantId)
    expect(isTier2ProposableOperation({
      id: proposed.operationId,
      mode: 'command',
      risk: 'write',
    })).toBe(true)
  })

  it('覆盖逐条审批、批量部分失败独立执行、自审拒绝、逐条禁批、非待审冲突与拒绝流程', async () => {
    const { runtime } = await createManagedRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const adminSession = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: adminCookie } })).json(),
    )

    await setApprovalModes(runtime, adminCookie, {
      'admin.pci-case.prepare': 'per-item',
      'admin.authored-case-pack.prepare': 'batch',
      'inbound.dead-letter.retry': 'batch',
    })

    const { grantRes } = await mintExternalGrant(runtime, adminCookie, {
      name: 'Ops Batch Agent',
      practitionerRoleId: 'practitioner-role-administrator',
      operationIds: ['agent-action.propose', 'agent-action.list'],
      proposeOperationIds: [
        'admin.pci-case.prepare',
        'admin.authored-case-pack.prepare',
        'inbound.dead-letter.retry',
      ],
    })
    expect(grantRes.status).toBe(200)
    const grant = agentCapabilityGrantSchema.parse(await grantRes.json())

    const proposeAsAgent = async (operationId: string, opInput: Record<string, unknown>, rationale: string) => {
      const res = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${grant.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            operationId,
            input: opInput,
            expectedVersions: {},
            rationale,
          },
        }),
      })
      expect(res.status, operationId).toBe(200)
      return agentActionProposeResponseSchema.parse(await res.json()).data.proposal
    }

    const pPerItem = await proposeAsAgent('admin.pci-case.prepare', { expectedEpoch: 'epoch-1' }, '准备 PCI 病例')
    const pBatchOk = await proposeAsAgent('admin.authored-case-pack.prepare', { expectedEpoch: 'epoch-1' }, '准备五例专病包')
    // 不存在的死信编号会稳定返回 404 DEAD_LETTER_NOT_FOUND（用于验证批量独立执行与部分失败）
    const pBatchFail = await proposeAsAgent('inbound.dead-letter.retry', {
      deadLetterId: randomUUID(),
    }, '尝试重试不存在的死信消息')
    const pToReject = await proposeAsAgent('admin.pci-case.prepare', { expectedEpoch: 'epoch-1' }, '待拒绝提议')

    // 1. 列表过滤：智能体可见自己的 4 条，非管理员医生看不到管理员提议
    const agentList = agentActionListResponseSchema.parse(
      await (await runtime.app.request('/api/his/v1/agent-actions/proposals?status=pending', {
        headers: { authorization: `Bearer ${grant.token}` },
      })).json(),
    )
    expect(agentList.total).toBe(4)

    const doctorList = agentActionListResponseSchema.parse(
      await (await runtime.app.request('/api/his/v1/agent-actions/proposals?status=pending', {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    expect(doctorList.total).toBe(0)

    // 2. 批量批准包含 per-item 提议 -> 409 PROPOSAL_NOT_BATCH_APPROVABLE（整批拒绝，零执行）
    const mixedBatchRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({
        input: { proposalIds: [pPerItem.proposalId, pBatchOk.proposalId] },
      }),
    })
    expect(mixedBatchRes.status).toBe(409)
    expect(apiErrorSchema.parse(await mixedBatchRes.json()).error.code).toBe('PROPOSAL_NOT_BATCH_APPROVABLE')

    // 3. 单条批准 per-item 提议 -> 以批准人（人类管理员）身份执行
    const singleApproveRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({
        input: {
          proposalIds: [pPerItem.proposalId],
          decisionNote: '人工核对确认准备 PCI 病例',
        },
      }),
    })
    expect(singleApproveRes.status).toBe(200)
    const singleApprove = agentActionApproveResponseSchema.parse(await singleApproveRes.json()).data
    expect(singleApprove.results).toHaveLength(1)
    expect(singleApprove.results[0]!.ok).toBe(true)
    expect(singleApprove.results[0]!.proposal).toMatchObject({
      proposalId: pPerItem.proposalId,
      status: 'executed',
      decidedByActorId: adminSession.actor.actorId,
      executionActorId: adminSession.actor.actorId,
      decisionNote: '人工核对确认准备 PCI 病例',
    })
    expect(singleApprove.results[0]!.proposal?.receipt).toBeTruthy()

    // 已了结提议再次批准或拒绝均返回 409 PROPOSAL_NOT_PENDING
    const reApproveRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({ input: { proposalIds: [pPerItem.proposalId] } }),
    })
    expect(reApproveRes.status).toBe(409)
    expect(apiErrorSchema.parse(await reApproveRes.json()).error.code).toBe('PROPOSAL_NOT_PENDING')

    const rejectExecutedRes = await runtime.app.request(
      `/api/his/v1/agent-actions/proposals/${pPerItem.proposalId}/actions/reject`,
      {
        method: 'POST',
        headers: {
          ...commandHeaders(adminCookie),
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
        body: JSON.stringify({ input: { decisionNote: '重复拒绝' } }),
      },
    )
    expect(rejectExecutedRes.status).toBe(409)
    expect(apiErrorSchema.parse(await rejectExecutedRes.json()).error.code).toBe('PROPOSAL_NOT_PENDING')

    // 4. 拒绝待审提议，之后再次批准返回 409 PROPOSAL_NOT_PENDING
    const rejectRes = await runtime.app.request(
      `/api/his/v1/agent-actions/proposals/${pToReject.proposalId}/actions/reject`,
      {
        method: 'POST',
        headers: {
          ...commandHeaders(adminCookie),
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
        body: JSON.stringify({ input: { decisionNote: '本次暂不需要重复准备' } }),
      },
    )
    expect(rejectRes.status).toBe(200)
    const rejected = agentActionRejectResponseSchema.parse(await rejectRes.json()).data.proposal
    expect(rejected).toMatchObject({
      proposalId: pToReject.proposalId,
      status: 'rejected',
      decidedByActorId: adminSession.actor.actorId,
      executionActorId: null,
    })

    const approveRejectedRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({ input: { proposalIds: [pToReject.proposalId] } }),
    })
    expect(approveRejectedRes.status).toBe(409)
    expect(apiErrorSchema.parse(await approveRejectedRes.json()).error.code).toBe('PROPOSAL_NOT_PENDING')

    // 5. 批量批准多条 batch 提议：每条独立执行，一条成功、一条失败互不影响
    const batchApproveRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({
        input: {
          proposalIds: [pBatchOk.proposalId, pBatchFail.proposalId],
          decisionNote: '批量核准非患者运维提议',
        },
      }),
    })
    expect(batchApproveRes.status).toBe(200)
    const batchData = agentActionApproveResponseSchema.parse(await batchApproveRes.json()).data
    expect(batchData.results).toHaveLength(2)
    expect(batchData.results[0]).toMatchObject({
      proposalId: pBatchOk.proposalId,
      ok: true,
      error: null,
      proposal: expect.objectContaining({
        status: 'executed',
        decidedByActorId: adminSession.actor.actorId,
        executionActorId: adminSession.actor.actorId,
      }),
    })
    expect(batchData.results[1]).toMatchObject({
      proposalId: pBatchFail.proposalId,
      ok: false,
      proposal: expect.objectContaining({
        status: 'failed',
        decidedByActorId: adminSession.actor.actorId,
        executionActorId: adminSession.actor.actorId,
      }),
    })
    expect(batchData.results[1]!.error).toBeTruthy()

    // 6. 禁止自审（403 PROPOSAL_SELF_APPROVAL_FORBIDDEN）
    const selfProposalId = randomUUID()
    const nowIso = new Date().toISOString()
    runtime.database.driver.prepare(`
      INSERT INTO agent_action_proposal (
        workspace_id, epoch, proposal_id, operation_id, command_operation,
        input_json, expected_versions_json,
        patient_id, subject_kind, subject_id,
        proposed_by_actor_id, delegated_practitioner_role_id,
        agent_grant_id, delegating_actor_id, delegated_session_id,
        rationale, approval_mode, status,
        execution_idempotency_key, created_at, updated_at
      ) VALUES (
        'workspace-demo', 'epoch-1', ?, 'admin.pci-case.prepare', 'admin.pci-case.prepare',
        '{"expectedEpoch":"epoch-1"}', '{}',
        NULL, NULL, NULL,
        ?, 'practitioner-role-administrator',
        ?, NULL, NULL,
        '验证自审禁止守卫', 'per-item', 'pending',
        ?, ?, ?
      )
    `).run(
      selfProposalId,
      adminSession.actor.actorId,
      grant.grantId,
      `proposal-exec:${selfProposalId}`,
      nowIso,
      nowIso,
    )

    const selfApproveRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({ input: { proposalIds: [selfProposalId] } }),
    })
    expect(selfApproveRes.status).toBe(403)
    expect(apiErrorSchema.parse(await selfApproveRes.json()).error.code).toBe('PROPOSAL_SELF_APPROVAL_FORBIDDEN')

    const selfRejectRes = await runtime.app.request(
      `/api/his/v1/agent-actions/proposals/${selfProposalId}/actions/reject`,
      {
        method: 'POST',
        headers: {
          ...commandHeaders(adminCookie),
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
        body: JSON.stringify({ input: { decisionNote: '自拒亦禁止' } }),
      },
    )
    expect(selfRejectRes.status).toBe(403)
    expect(apiErrorSchema.parse(await selfRejectRes.json()).error.code).toBe('PROPOSAL_SELF_APPROVAL_FORBIDDEN')
  })

  it('校验 D3 访问范围过滤与门诊完诊、住院离院主体关闭自动过期', async () => {
    const { runtime } = await createManagedRuntime({
      chatCompletionsProvider: new ScriptedDialogueProvider([persona, { reply: '站起时更明显。' }]),
    })
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, DEMO_PASSWORD)

    // ── A. 门诊病例：D3 照护团队过滤 + 完诊自动过期 ──
    const started = await startConsultationCase(runtime)
    const claimRes = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${started.encounterId}`]: started.encounterVersion,
            [`Task/${started.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      },
    )
    expect(claimRes.status).toBe(200)
    const claimed = startVisitResponseSchema.parse(await claimRes.json()).data
    const claimedEncounterVersion = claimed.encounterVersion
    const claimedTaskVersion = claimed.taskVersion

    const { grantRes: opGrantRes } = await mintExternalGrant(runtime, adminCookie, {
      name: 'Outpatient Proposal Agent',
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      operationIds: ['agent-action.propose', 'agent-action.list'],
      proposeOperationIds: ['encounter.consultation.ask'],
    })
    expect(opGrantRes.status).toBe(200)
    const opGrant = agentCapabilityGrantSchema.parse(await opGrantRes.json())

    const opProposeRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          operationId: 'encounter.consultation.ask',
          input: {
            encounterId: started.encounterId,
            encounterVersion: claimedEncounterVersion,
            taskId: started.doctorTaskId,
            taskVersion: claimedTaskVersion,
            expectedConsultationVersion: 2,
            message: '请问头晕持续多久了？',
          },
          expectedVersions: {
            [`Encounter/${started.encounterId}`]: claimedEncounterVersion,
            [`Task/${started.doctorTaskId}`]: claimedTaskVersion,
          },
          rationale: '补充追问起病时长',
        },
      }),
    })
    expect(opProposeRes.status).toBe(200)
    const opProposal = agentActionProposeResponseSchema.parse(await opProposeRes.json()).data.proposal
    expect(opProposal).toMatchObject({
      subjectKind: 'outpatient',
      subjectId: started.outpatientCaseId,
      status: 'pending',
    })
    expect(opProposal.patientId).toBeTruthy()

    // 不在照护团队内的其他门诊医生不可见、不可批、不可拒
    const otherList = agentActionListResponseSchema.parse(
      await (await runtime.app.request('/api/his/v1/agent-actions/proposals?status=pending', {
        headers: { cookie: otherDoctorCookie },
      })).json(),
    )
    expect(otherList.items.some(item => item.proposalId === opProposal.proposalId)).toBe(false)

    const otherApproveRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: commandHeaders(otherDoctorCookie),
      body: JSON.stringify({ input: { proposalIds: [opProposal.proposalId] } }),
    })
    expect(otherApproveRes.status).toBe(403)
    expect(apiErrorSchema.parse(await otherApproveRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 主诊医生可见该提议
    const ownerList = agentActionListResponseSchema.parse(
      await (await runtime.app.request('/api/his/v1/agent-actions/proposals?status=pending', {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    expect(ownerList.items.some(item => item.proposalId === opProposal.proposalId)).toBe(true)

    // 门诊完诊 -> 该病例未决提议自动过期
    await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.outpatientCaseId)
    const beforeNoMedDetail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    const noMedRes = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${started.encounterId}`]: beforeNoMedDetail.encounter.versionId,
          },
          input: { expectedDraftVersion: 0 },
        }),
      },
    )
    expect(noMedRes.status).toBe(200)
    const latestDetail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    const completeRes = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${started.encounterId}`]: latestDetail.encounter.versionId,
          },
          input: {},
        }),
      },
    )
    expect(completeRes.status).toBe(200)
    encounterCompletionResponseSchema.parse(await completeRes.json())

    const afterCompleteList = agentActionListResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/agent-actions/proposals?subjectKind=outpatient&subjectId=${started.outpatientCaseId}`, {
        headers: { authorization: `Bearer ${opGrant.token}` },
      })).json(),
    )
    expect(afterCompleteList.items[0]?.status).toBe('expired')

    const approveExpiredOpRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({ input: { proposalIds: [opProposal.proposalId] } }),
    })
    expect(approveExpiredOpRes.status).toBe(409)
    expect(apiErrorSchema.parse(await approveExpiredOpRes.json()).error.code).toBe('PROPOSAL_NOT_PENDING')

    // ── B. 住院病例：出院离区（depart）自动过期 ──
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', DEMO_PASSWORD)
    const inpatientDoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const wardNurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', DEMO_PASSWORD)

    const createPatientRes = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1976-04-18',
          gender: 'male',
          identifier: `CM-SYN-W38-${randomUUID()}`,
          name: '住院主体过期测试患者',
        },
      }),
    })
    expect(createPatientRes.status).toBe(200)
    const patientSummary = createPatientResponseSchema.parse(await createPatientRes.json()).data.patient
    const patientFhir = fhirResourceSchema.parse(
      await (await runtime.app.request(`/fhir/R5/Patient/${patientSummary.id}`, {
        headers: { cookie: registrarCookie },
      })).json(),
    )

    const admitRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        input: {
          expectedEpoch: 'epoch-1',
          patientId: patientFhir.id,
          patientVersion: patientFhir.meta!.versionId,
          admissionRoute: 'direct',
          wardId: 'ward-general',
          depositFen: 100000,
        },
      }),
    })
    expect(admitRes.status).toBe(200)
    const registered = inpatientCommandResponseSchema.parse(await admitRes.json()).data.admission
    const admissionPath = `/api/his/v1/inpatient/admissions/${registered.id}`

    const receiveRes = await runtime.app.request(`${admissionPath}/receive`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: registered.versionId,
          bedId: 'bed-general-1',
        },
      }),
    })
    expect(receiveRes.status).toBe(200)
    const admitted = inpatientCommandResponseSchema.parse(await receiveRes.json()).data.admission

    const { grantRes: ipGrantRes } = await mintExternalGrant(runtime, adminCookie, {
      name: 'Inpatient Proposal Agent',
      practitionerRoleId: 'practitioner-role-inpatient-doctor',
      operationIds: ['agent-action.propose', 'agent-action.list'],
      proposeOperationIds: ['inpatient.drg.review.handoff'],
    })
    expect(ipGrantRes.status).toBe(200)
    const ipGrant = agentCapabilityGrantSchema.parse(await ipGrantRes.json())

    const ipProposeRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ipGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          operationId: 'inpatient.drg.review.handoff',
          input: {
            admissionId: registered.id,
            expectedVersion: 1,
            note: '申请整理出院前 DRG 核查责任交接',
          },
          expectedVersions: {},
          rationale: '住院第 ② 档提议待离院自动过期验证',
        },
      }),
    })
    expect(ipProposeRes.status).toBe(200)
    const ipProposal = agentActionProposeResponseSchema.parse(await ipProposeRes.json()).data.proposal
    expect(ipProposal).toMatchObject({
      subjectKind: 'inpatient',
      subjectId: registered.id,
      patientId: patientFhir.id,
      status: 'pending',
    })

    // 住院开具出院证 -> 病区离区（depart）
    const issueDischargeRes = await runtime.app.request(`${admissionPath}/discharge/issue`, {
      method: 'POST',
      headers: commandHeaders(inpatientDoctorCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: admitted.versionId,
          reason: '恢复良好准予出院',
        },
      }),
    })
    expect(issueDischargeRes.status).toBe(200)
    const issued = inpatientDischargeResponseSchema.parse(await issueDischargeRes.json()).data.admission

    const departRes = await runtime.app.request(`${admissionPath}/discharge/depart`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: issued.versionId,
          reason: '已核对办理离区',
          departureMethod: 'home',
        },
      }),
    })
    expect(departRes.status).toBe(200)

    const afterDepartList = agentActionListResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/agent-actions/proposals?subjectKind=inpatient&subjectId=${registered.id}`, {
        headers: { authorization: `Bearer ${ipGrant.token}` },
      })).json(),
    )
    expect(afterDepartList.items[0]?.status).toBe('expired')
  })

  it('免审批（auto）：同事务提交、执行失败记 failed、提交前主体关闭原子回滚目标命令，以及中断重启恢复（不自动重跑）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-8-auto-'))
    cleanups.push(() => rm(dir, { force: true, recursive: true }))
    const databasePath = join(dir, 'clinmesh.sqlite')
    const runtimeAssemblyPath = join(dir, 'runtime-assembly.json')

    let abortBeforeDispatch = false
    let expireBeforeDispatch = false
    let expireBeforeCommit = false
    let dbRef: ClinMeshDatabase | undefined

    const faultHooks: AgentActionProposalFaultHooks = {
      beforeAutoDispatch: (proposal) => {
        if (expireBeforeDispatch && dbRef !== undefined) {
          dbRef.driver.prepare(`
            UPDATE agent_action_proposal
            SET status = 'expired', updated_at = ?
            WHERE proposal_id = ? AND status = 'pending'
          `).run(new Date().toISOString(), proposal.proposalId)
          return undefined
        }
        return abortBeforeDispatch ? 'abort-before-dispatch' : undefined
      },
      beforeTargetBeforeCommit: (proposal) => {
        if (expireBeforeCommit && dbRef !== undefined) {
          dbRef.driver.prepare(`
            UPDATE agent_action_proposal
            SET status = 'expired', updated_at = ?
            WHERE proposal_id = ? AND status = 'pending'
          `).run(new Date().toISOString(), proposal.proposalId)
        }
      },
    }

    const { runtime: runtime1 } = await createManagedRuntime({
      databasePath,
      runtimeAssemblyPath,
      agentActionProposalFaultHooks: faultHooks,
      autoCleanup: false,
    })
    dbRef = runtime1.database

    try {
      const adminCookie = await signIn(runtime1, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
      await setApprovalModes(runtime1, adminCookie, {
        'admin.pci-case.prepare': 'auto',
        'admin.authored-case-pack.prepare': 'auto',
        'inbound.dead-letter.retry': 'auto',
      })

      const { client, grantRes } = await mintExternalGrant(runtime1, adminCookie, {
        name: 'Auto Mode Ops Agent',
        practitionerRoleId: 'practitioner-role-administrator',
        operationIds: ['agent-action.propose', 'agent-action.list', 'command.receipt.get'],
        proposeOperationIds: [
          'admin.pci-case.prepare',
          'admin.authored-case-pack.prepare',
          'inbound.dead-letter.retry',
        ],
      })
      expect(grantRes.status).toBe(200)
      const grant = agentCapabilityGrantSchema.parse(await grantRes.json())

      // 1. 免审批正常路径：落库后以智能体身份执行，同事务置为 executed，后续可读回执
      const autoOkRes = await runtime1.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${grant.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            operationId: 'admin.pci-case.prepare',
            input: { expectedEpoch: 'epoch-1' },
            expectedVersions: { epoch: 'epoch-1' },
            rationale: '免审批准备 PCI 固定病例',
          },
        }),
      })
      expect(autoOkRes.status).toBe(200)
      const autoOk = agentActionProposeResponseSchema.parse(await autoOkRes.json()).data.proposal
      expect(autoOk).toMatchObject({
        approvalMode: 'auto',
        status: 'executed',
        proposedByActorId: client.actorId,
        executionActorId: client.actorId,
        decidedByActorId: null,
      })
      expect(autoOk.receipt).toBeTruthy()

      const receiptRes = await runtime1.app.request(
        `/api/his/v1/command-receipts?operationId=admin.pci-case.prepare&idempotencyKey=${encodeURIComponent(autoOk.executionIdempotencyKey)}`,
        { headers: { authorization: `Bearer ${grant.token}` } },
      )
      expect(receiptRes.status).toBe(200)
      expect(commandReceiptLookupSchema.parse(await receiptRes.json()).status).toBe('completed')

      // 2. 免审批执行失败 -> 提议记为 failed
      const autoFailRes = await runtime1.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${grant.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            operationId: 'inbound.dead-letter.retry',
            input: {
              deadLetterId: randomUUID(),
            },
            expectedVersions: {},
            rationale: '验证免审批目标失败时记为 failed',
          },
        }),
      })
      expect(autoFailRes.status).toBe(200)
      const autoFail = agentActionProposeResponseSchema.parse(await autoFailRes.json()).data.proposal
      expect(autoFail.status).toBe('failed')
      expect(autoFail.decidedByActorId).toBeNull()
      expect(autoFail.error).toBeTruthy()

      // 3a. 故障注入：主体在免审批分发前关闭使提议过期 -> 网关拦截且提议保持 expired，目标零写入
      const countBeforeRollback = z.object({ total: z.number().int() }).parse(
        runtime1.database.driver.prepare(
          "SELECT COUNT(*) AS total FROM command_receipt WHERE operation = 'synthetic-case.authored-pack.prepare'",
        ).get(),
      ).total
      expect(countBeforeRollback).toBe(0)

      expireBeforeDispatch = true
      const expiredPreDispatchRes = await runtime1.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${grant.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            operationId: 'admin.authored-case-pack.prepare',
            input: { expectedEpoch: 'epoch-1' },
            expectedVersions: { epoch: 'epoch-1' },
            rationale: '验证分发前主体关闭使提议保持 expired 且不执行目标命令',
          },
        }),
      })
      expireBeforeDispatch = false
      expect(expiredPreDispatchRes.status).toBe(200)
      const expiredPreDispatch = agentActionProposeResponseSchema.parse(await expiredPreDispatchRes.json()).data.proposal
      expect(expiredPreDispatch.status).toBe('expired')
      expect(expiredPreDispatch.executionActorId).toBeNull()

      // 3b. 故障注入：目标命令事务内 beforeCommit 阶段检测到提议不再 pending -> 更新 0 行抛 409，整笔目标 SQLite 事务原子回滚
      expireBeforeCommit = true
      const rollbackRes = await runtime1.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${grant.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            operationId: 'admin.authored-case-pack.prepare',
            input: { expectedEpoch: 'epoch-1' },
            expectedVersions: { epoch: 'epoch-1' },
            rationale: '验证提交前条件更新 0 行导致目标事务原子回滚',
          },
        }),
      })
      expireBeforeCommit = false
      expect(rollbackRes.status).toBe(200)
      const rolledBack = agentActionProposeResponseSchema.parse(await rollbackRes.json()).data.proposal
      // beforeCommit 抛错导致整笔事务（含目标命令写入）完全回滚，且不被覆盖为 failed
      expect(rolledBack.status).toBe('pending')
      expect(rolledBack.executionActorId).toBeNull()
      // 将该测试提议显式标为 expired，避免干扰下方中断恢复扫描计数
      runtime1.database.driver.prepare(
        "UPDATE agent_action_proposal SET status = 'expired' WHERE proposal_id = ?",
      ).run(rolledBack.proposalId)
      // 目标命令写入与回执已全部回滚
      const countAfterRollback = z.object({ total: z.number().int() }).parse(
        runtime1.database.driver.prepare(
          "SELECT COUNT(*) AS total FROM command_receipt WHERE operation = 'synthetic-case.authored-pack.prepare'",
        ).get(),
      ).total
      expect(countAfterRollback).toBe(0)

      // 4. 故障注入：落库提交后、执行前进程中断（两条：一条无回执、一条已有目标回执）
      abortBeforeDispatch = true
      const crashedNoReceiptRes = await runtime1.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${grant.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            operationId: 'admin.authored-case-pack.prepare',
            input: { expectedEpoch: 'epoch-1' },
            expectedVersions: { epoch: 'epoch-1' },
            rationale: '模拟落库后未执行即进程中断',
          },
        }),
      })
      expect(crashedNoReceiptRes.status).toBe(200)
      const crashedNoReceipt = agentActionProposeResponseSchema.parse(await crashedNoReceiptRes.json()).data.proposal
      expect(crashedNoReceipt.status).toBe('pending')

      const crashedWithReceiptRes = await runtime1.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${grant.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            operationId: 'admin.pci-case.prepare',
            input: { expectedEpoch: 'epoch-1' },
            expectedVersions: { epoch: 'epoch-1' },
            rationale: '模拟目标回执已落盘但提议行未回写即中断',
          },
        }),
      })
      expect(crashedWithReceiptRes.status).toBe(200)
      const crashedWithReceipt = agentActionProposeResponseSchema.parse(await crashedWithReceiptRes.json()).data.proposal
      expect(crashedWithReceipt.status).toBe('pending')

      // 为第二条中断提议模拟目标命令回执已存在（复制 autoOk 的回执结构并绑定该提议的原幂等键）
      const existingReceipt = z.object({
        request_hash: z.string(),
        response_json: z.string(),
        audit_id: z.string(),
        created_at: z.string(),
      }).parse(
        runtime1.database.driver.prepare(`
          SELECT request_hash, response_json, audit_id, created_at
          FROM command_receipt
          WHERE operation = ? AND idempotency_key = ?
        `).get(autoOk.commandOperation, autoOk.executionIdempotencyKey),
      )
      runtime1.database.driver.prepare(`
        INSERT INTO command_receipt (
          workspace_id, epoch, actor_id, practitioner_role_id, operation,
          idempotency_key, request_hash, status, response_json, audit_id, created_at, updated_at
        ) VALUES (
          'workspace-demo', 'epoch-1', ?, 'practitioner-role-administrator', ?,
          ?, ?, 'completed', ?, ?, ?, ?
        )
      `).run(
        client.actorId,
        crashedWithReceipt.commandOperation,
        crashedWithReceipt.executionIdempotencyKey,
        existingReceipt.request_hash,
        existingReceipt.response_json,
        existingReceipt.audit_id,
        existingReceipt.created_at,
        existingReceipt.created_at,
      )

      await runtime1.close()

      // 5. 重启运行时 -> 内核启动步骤「免审批提议恢复」按原幂等键恢复
      const { runtime: runtime2 } = await createManagedRuntime({
        databasePath,
        runtimeAssemblyPath,
      })
      expect(runtime2.agentActionProposalBootRecovery).toEqual({
        scanned: 2,
        recoveredExecuted: 1,
        markedFailed: 1,
      })

      const adminCookie2 = await signIn(runtime2, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
      const recoveredList = agentActionListResponseSchema.parse(
        await (await runtime2.app.request('/api/his/v1/agent-actions/proposals', {
          headers: { cookie: adminCookie2 },
        })).json(),
      )
      const recoveredFailed = recoveredList.items.find(item => item.proposalId === crashedNoReceipt.proposalId)!
      const recoveredDone = recoveredList.items.find(item => item.proposalId === crashedWithReceipt.proposalId)!
      expect(recoveredFailed.status).toBe('failed')
      expect(recoveredFailed.executionActorId).toBeNull()
      expect(recoveredFailed.error).toMatchObject({ code: 'AUTO_PROPOSAL_INTERRUPTED' })
      expect(recoveredDone.status).toBe('executed')
      expect(recoveredDone.executionActorId).toBe(client.actorId)
      expect(recoveredDone.receipt).toBeTruthy()

      // 未执行的 authored-case-pack 绝没有被自动重跑
      const packCountAfterBoot = z.object({ total: z.number().int() }).parse(
        runtime2.database.driver.prepare(
          "SELECT COUNT(*) AS total FROM command_receipt WHERE operation = 'synthetic-case.authored-pack.prepare'",
        ).get(),
      ).total
      expect(packCountAfterBoot).toBe(0)

      // 审计链完整记录 auto 失败与启动期中断恢复两类写回
      const recoveryAudits = new AuditQuery(runtime2.database).list({
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
      })
      expect(recoveryAudits.some(entry => entry.operation === 'agent-action.auto.failed')).toBe(true)
      expect(recoveryAudits.some(entry => entry.operation === 'agent-action.auto-recovery.executed')).toBe(true)
      expect(recoveryAudits.some(entry => entry.operation === 'agent-action.auto-recovery.failed')).toBe(true)
      expect(recoveryAudits.some(entry => entry.operation === 'agent-action.list')).toBe(true)
    } finally {
      await runtime1.close().catch(() => undefined)
    }
  })

  it('后台任务授权复检（外部授权撤销/过期与委托会话夹具失效）及问诊追问受理后中断重启不重复发问', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-8-bg-consult-'))
    cleanups.push(() => rm(dir, { force: true, recursive: true }))
    const databasePath = join(dir, 'clinmesh.sqlite')
    const runtimeAssemblyPath = join(dir, 'runtime-assembly.json')

    let delegatedSessionActive = true
    let delegatedActorInfo: {
      actorId: string
      delegatingActorId: string
      delegatedSessionId: string
      practitionerId: string
      practitionerRoleId: string
      organizationId: string
      locationId: string
      scenarioRunId: string
    } | undefined

    const delegatedSessionVerifier: DelegatedSessionVerifierPort = {
      resolveFromHeaders: (headers) => {
        if (delegatedActorInfo === undefined) return undefined
        const headerVal = headers.get('x-test-delegated-session')
        if (headerVal !== delegatedActorInfo.delegatedSessionId) return undefined
        return {
          actorId: delegatedActorInfo.actorId,
          delegatingActorId: delegatedActorInfo.delegatingActorId,
          delegatedSessionId: delegatedActorInfo.delegatedSessionId,
          epoch: 'epoch-1',
          locationId: delegatedActorInfo.locationId,
          organizationId: delegatedActorInfo.organizationId,
          practitionerId: delegatedActorInfo.practitionerId,
          practitionerRoleId: delegatedActorInfo.practitionerRoleId,
          roleCode: 'outpatient-doctor',
          scenarioRunId: delegatedActorInfo.scenarioRunId,
          workspaceId: 'workspace-demo',
        }
      },
      verifySession: (input) => (
        delegatedSessionActive
        && delegatedActorInfo !== undefined
        && input.delegatedSessionId === delegatedActorInfo.delegatedSessionId
        && input.delegatingActorId === delegatedActorInfo.delegatingActorId
        && input.actorId === delegatedActorInfo.actorId
      ),
    }

    const dialogueProvider = new ScriptedDialogueProvider([
      persona,
      { reply: '外部代理追问后的患者回复：大概持续了三天。' },
      { reply: '委托会话夹具追问后的患者回复：没有伴随黑矇或晕厥。' },
    ])

    const { runtime: runtime1 } = await createManagedRuntime({
      databasePath,
      runtimeAssemblyPath,
      delegatedSessionVerifier,
      chatCompletionsProvider: dialogueProvider,
      autoCleanup: false,
    })

    try {
      const adminCookie = await signIn(runtime1, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
      const doctorCookie = await signIn(runtime1, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
      const doctorSession = sessionContextSchema.parse(
        await (await runtime1.app.request('/api/auth/context', { headers: { cookie: doctorCookie } })).json(),
      )
      const delegatedInfo = {
        actorId: 'actor-test-delegated-assistant',
        delegatingActorId: doctorSession.actor.actorId,
        delegatedSessionId: 'delegated-session-fixture-1',
        practitionerId: doctorSession.actor.practitionerId ?? 'practitioner-outpatient-doctor',
        practitionerRoleId: doctorSession.actor.practitionerRoleId!,
        organizationId: doctorSession.actor.organizationId!,
        locationId: doctorSession.actor.locationId!,
        scenarioRunId: doctorSession.actor.scenarioRunId,
      }
      delegatedActorInfo = delegatedInfo

      await setApprovalModes(runtime1, adminCookie, {
        'encounter.consultation.ask': 'auto',
      })

      const started = await startConsultationCase(runtime1)
      const claimRes = await runtime1.app.request(
        `/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`,
        {
          method: 'POST',
          headers: commandHeaders(doctorCookie),
          body: JSON.stringify({
            expectedVersions: {
              [`Encounter/${started.encounterId}`]: started.encounterVersion,
              [`Task/${started.doctorTaskId}`]: '1',
            },
            input: {},
          }),
        },
      )
      expect(claimRes.status).toBe(200)
      const claimed = startVisitResponseSchema.parse(await claimRes.json()).data
      const identityPort = runtime1.identity

      // ── 路径 1：外部授权 Grant 经免审批执行问诊追问 + 后台授权复检 + 撤销/过期后被拒 ──
      const { client: extClient, grantRes: extGrantRes } = await mintExternalGrant(runtime1, adminCookie, {
        name: 'Consultation Auto Agent',
        practitionerRoleId: doctorSession.actor.practitionerRoleId!,
        operationIds: ['agent-action.propose', 'agent-action.list', 'command.receipt.get', 'doctor.case.get'],
        proposeOperationIds: ['encounter.consultation.ask'],
      })
      expect(extGrantRes.status).toBe(200)
      const extGrant = agentCapabilityGrantSchema.parse(await extGrantRes.json())

      const extAskRes = await runtime1.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${extGrant.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            operationId: 'encounter.consultation.ask',
            input: {
              encounterId: started.encounterId,
              encounterVersion: claimed.encounterVersion,
              taskId: started.doctorTaskId,
              taskVersion: claimed.taskVersion,
              expectedConsultationVersion: 2,
              message: '外部代理追问：症状持续几天了？',
            },
            expectedVersions: {
              [`Encounter/${started.encounterId}`]: claimed.encounterVersion,
              [`Task/${started.doctorTaskId}`]: claimed.taskVersion,
            },
            rationale: '免审批补问病程时长',
          },
        }),
      })
      expect(extAskRes.status).toBe(200)
      const extProposal = agentActionProposeResponseSchema.parse(await extAskRes.json()).data.proposal
      expect(extProposal.status).toBe('executed')
      expect(extProposal.executionActorId).toBe(extClient.actorId)

      const extBgActor: ActorContext = {
        actorId: extClient.actorId,
        actorKind: 'agent',
        agentGrantId: extGrant.grantId,
        autoProposalId: extProposal.proposalId,
        epoch: 'epoch-1',
        locationId: delegatedInfo.locationId,
        organizationId: delegatedInfo.organizationId,
        practitionerId: delegatedInfo.practitionerId,
        practitionerRoleId: delegatedInfo.practitionerRoleId,
        roleCode: 'outpatient-doctor',
        scenarioRunId: doctorSession.actor.scenarioRunId,
        workspaceId: 'workspace-demo',
      }
      // 授权有效时后台任务复检与后续回执读取均放行
      expect(identityPort.doctorTaskContextStatus(extBgActor)).toBe('active')
      expect(identityPort.modelTaskContextStatus(extBgActor, ['consultation.ask-question', 'consultation.reply.retry'])).toBe('active')
      const extReceiptOk = await runtime1.app.request(
        `/api/his/v1/command-receipts?operationId=encounter.consultation.ask&idempotencyKey=${encodeURIComponent(extProposal.executionIdempotencyKey)}`,
        { headers: { authorization: `Bearer ${extGrant.token}` } },
      )
      expect(extReceiptOk.status).toBe(200)

      // 撤销外部授权后：后台复检变 inactive，后续状态/回执读取被拒（401 AGENT_TOKEN_INVALID）
      const revokeRes = await runtime1.app.request(`/api/agent/v1/grants/${extGrant.grantId}/actions/revoke`, {
        method: 'POST',
        headers: {
          ...commandHeaders(adminCookie),
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
        body: '{}',
      })
      expect(revokeRes.status).toBe(200)
      expect(identityPort.doctorTaskContextStatus(extBgActor)).toBe('inactive')
      expect(identityPort.modelTaskContextStatus(extBgActor, ['consultation.ask-question'])).toBe('inactive')
      const extReceiptRevoked = await runtime1.app.request(
        `/api/his/v1/command-receipts?operationId=encounter.consultation.ask&idempotencyKey=${encodeURIComponent(extProposal.executionIdempotencyKey)}`,
        { headers: { authorization: `Bearer ${extGrant.token}` } },
      )
      expect(extReceiptRevoked.status).toBe(401)
      expect(apiErrorSchema.parse(await extReceiptRevoked.json()).error.code).toBe('AGENT_TOKEN_INVALID')

      // 恢复未撤销但将 expires_at 置为过期 -> 同样变 inactive 且后续读取 401
      runtime1.database.driver.prepare(
        "UPDATE agent_capability_grant SET revoked_at = NULL, expires_at = '2020-01-01T00:00:00.000Z' WHERE grant_id = ?",
      ).run(extGrant.grantId)
      expect(identityPort.doctorTaskContextStatus(extBgActor)).toBe('inactive')
      expect(identityPort.modelTaskContextStatus(extBgActor, ['consultation.ask-question'])).toBe('inactive')
      const extReceiptExpired = await runtime1.app.request(
        `/api/his/v1/command-receipts?operationId=encounter.consultation.ask&idempotencyKey=${encodeURIComponent(extProposal.executionIdempotencyKey)}`,
        { headers: { authorization: `Bearer ${extGrant.token}` } },
      )
      expect(extReceiptExpired.status).toBe(401)

      // ── 路径 2：抽象委托会话夹具 + 问诊追问受理后中断，重启后回填 executed 且绝不重复发问 ──
      const caseAfterExt = doctorCaseDetailSchema.parse(
        await (await runtime1.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, {
          headers: { cookie: doctorCookie },
        })).json(),
      )
      const consultVersionBeforeDelegated = caseAfterExt.consultation!.version

      const delegatedAskRes = await runtime1.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          'x-test-delegated-session': delegatedInfo.delegatedSessionId,
        },
        body: JSON.stringify({
          input: {
            operationId: 'encounter.consultation.ask',
            input: {
              encounterId: started.encounterId,
              encounterVersion: caseAfterExt.encounter.versionId,
              taskId: caseAfterExt.taskId,
              taskVersion: caseAfterExt.taskVersion,
              expectedConsultationVersion: consultVersionBeforeDelegated,
              message: '委托会话夹具追问：有没有伴随黑矇或晕厥？',
            },
            expectedVersions: {
              [`Encounter/${started.encounterId}`]: caseAfterExt.encounter.versionId,
              [`Task/${caseAfterExt.taskId}`]: caseAfterExt.taskVersion,
            },
            rationale: '验证委托会话夹具免审批与受理中断恢复',
          },
        }),
      })
      expect(delegatedAskRes.status).toBe(200)
      const delegatedProposal = agentActionProposeResponseSchema.parse(await delegatedAskRes.json()).data.proposal
      expect(delegatedProposal).toMatchObject({
        approvalMode: 'auto',
        status: 'executed',
        agentGrantId: null,
        delegatingActorId: delegatedInfo.delegatingActorId,
        delegatedSessionId: delegatedInfo.delegatedSessionId,
        executionActorId: delegatedInfo.actorId,
      })

      const delegatedBgActor: ActorContext = {
        actorId: delegatedInfo.actorId,
        actorKind: 'agent',
        autoProposalId: delegatedProposal.proposalId,
        delegatedSessionId: delegatedInfo.delegatedSessionId,
        delegatingActorId: delegatedInfo.delegatingActorId,
        epoch: 'epoch-1',
        locationId: delegatedInfo.locationId,
        organizationId: delegatedInfo.organizationId,
        practitionerId: delegatedInfo.practitionerId,
        practitionerRoleId: delegatedInfo.practitionerRoleId,
        roleCode: 'outpatient-doctor',
        scenarioRunId: delegatedInfo.scenarioRunId,
        workspaceId: 'workspace-demo',
      }
      // 委托会话有效时复检 active 且可读回执
      expect(identityPort.doctorTaskContextStatus(delegatedBgActor)).toBe('active')
      expect(identityPort.modelTaskContextStatus(delegatedBgActor, ['consultation.ask-question'])).toBe('active')
      const delegatedReceiptOk = await runtime1.app.request(
        `/api/his/v1/command-receipts?operationId=encounter.consultation.ask&idempotencyKey=${encodeURIComponent(delegatedProposal.executionIdempotencyKey)}`,
        { headers: { 'x-test-delegated-session': delegatedInfo.delegatedSessionId } },
      )
      expect(delegatedReceiptOk.status).toBe(200)

      // 委托会话夹具失效后：后台复检变 inactive 且后续回执读取被拒（401 AGENT_TOKEN_INVALID）
      delegatedSessionActive = false
      expect(identityPort.doctorTaskContextStatus(delegatedBgActor)).toBe('inactive')
      expect(identityPort.modelTaskContextStatus(delegatedBgActor, ['consultation.ask-question'])).toBe('inactive')
      const delegatedReceiptExpired = await runtime1.app.request(
        `/api/his/v1/command-receipts?operationId=encounter.consultation.ask&idempotencyKey=${encodeURIComponent(delegatedProposal.executionIdempotencyKey)}`,
        { headers: { 'x-test-delegated-session': delegatedInfo.delegatedSessionId } },
      )
      expect(delegatedReceiptExpired.status).toBe(401)
      expect(apiErrorSchema.parse(await delegatedReceiptExpired.json()).error.code).toBe('AGENT_TOKEN_INVALID')

      // 模拟「问诊追问在受理事务提交后中断，尚未生成最终回执且提议仍为 pending」
      const doctorTurnsBeforeRestart = doctorCaseDetailSchema.parse(
        await (await runtime1.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, {
          headers: { cookie: doctorCookie },
        })).json(),
      ).consultation!.turns.filter(turn => turn.speaker === 'doctor')
      expect(doctorTurnsBeforeRestart).toHaveLength(2)

      // 仅保留受理回执 consultation.doctor-turn.append，删除最终回执并将提议还原为 pending
      const acceptReceiptCount = z.object({ total: z.number().int() }).parse(
        runtime1.database.driver.prepare(`
          SELECT COUNT(*) AS total
          FROM command_receipt
          WHERE operation = 'consultation.doctor-turn.append' AND idempotency_key = ?
        `).get(`${delegatedProposal.executionIdempotencyKey}:doctor-turn`),
      ).total
      expect(acceptReceiptCount).toBe(1)

      runtime1.database.driver.prepare(`
        DELETE FROM command_receipt
        WHERE operation = 'consultation.ask-question' AND idempotency_key = ?
      `).run(delegatedProposal.executionIdempotencyKey)
      runtime1.database.driver.prepare(`
        UPDATE agent_action_proposal
        SET status = 'pending', execution_actor_id = NULL, receipt_json = NULL
        WHERE proposal_id = ?
      `).run(delegatedProposal.proposalId)

      const requestsBeforeRestart = dialogueProvider.requests.length
      await runtime1.close()

      // 重启运行时：内核启动步骤通过受理回执（consultation.doctor-turn.append）补记 executed，绝不重复发问
      const restartProvider = new ScriptedDialogueProvider([])
      const { runtime: runtime2 } = await createManagedRuntime({
        databasePath,
        runtimeAssemblyPath,
        delegatedSessionVerifier,
        chatCompletionsProvider: restartProvider,
      })
      expect(runtime2.agentActionProposalBootRecovery).toEqual({
        scanned: 1,
        recoveredExecuted: 1,
        markedFailed: 0,
      })
      expect(restartProvider.requests).toHaveLength(0)

      const doctorCookie2 = await signIn(runtime2, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
      const caseAfterRestart = doctorCaseDetailSchema.parse(
        await (await runtime2.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, {
          headers: { cookie: doctorCookie2 },
        })).json(),
      )
      expect(caseAfterRestart.consultation!.turns.filter(turn => turn.speaker === 'doctor')).toHaveLength(2)
      expect(requestsBeforeRestart).toBe(3)

      const recoveredProposalRow = z.object({ status: z.string(), execution_actor_id: z.string().nullable() }).parse(
        runtime2.database.driver.prepare(
          'SELECT status, execution_actor_id FROM agent_action_proposal WHERE proposal_id = ?',
        ).get(delegatedProposal.proposalId),
      )
      expect(recoveredProposalRow).toEqual({
        status: 'executed',
        execution_actor_id: delegatedInfo.actorId,
      })
    } finally {
      await runtime1.close().catch(() => undefined)
    }
  })

  it('审查修复回归：actor/role 停用拒检、D3 fail-closed、医技重试 requestId 交叉校验、auto 终态幂等重放、expectedVersions 冲突、批量权限先于模式校验与复诊 signAndComplete 过期', async () => {
    let disableActorBeforeDispatch = false
    let disableRoleBeforeDispatch = false
    let activeActorIdToDisable: string | undefined
    let activeRoleIdToDisable: string | undefined
    let activeDb: ClinMeshDatabase | undefined

    const { runtime } = await createManagedRuntime({
      agentActionProposalFaultHooks: {
        beforeAutoDispatch: () => {
          if (disableActorBeforeDispatch && activeDb !== undefined && activeActorIdToDisable !== undefined) {
            activeDb.driver.prepare(
              "UPDATE workspace_actor SET status = 'disabled' WHERE workspace_id = 'workspace-demo' AND actor_id = ?",
            ).run(activeActorIdToDisable)
          }
          if (disableRoleBeforeDispatch && activeDb !== undefined && activeRoleIdToDisable !== undefined) {
            activeDb.driver.prepare(
              "UPDATE practitioner_role_binding SET active = 0 WHERE workspace_id = 'workspace-demo' AND practitioner_role_id = ?",
            ).run(activeRoleIdToDisable)
          }
        },
      },
      chatCompletionsProvider: new QueuePersonaProvider(),
      syntheaProvider: new MultiPatientStubSyntheaProvider(),
    })
    activeDb = runtime.database

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, DEMO_PASSWORD)
    const doctorSession = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: doctorCookie } })).json(),
    )
    const otherDoctorSession = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: otherDoctorCookie } })).json(),
    )

    // ── 1. D3 访问判定未注入时 fail-closed（403 / 隐藏列表项） ──
    const failClosedService = new AgentActionProposalService({
      commands: runtime.commands,
      database: runtime.database,
      fhir: runtime.fhir,
      getEffectiveApprovalMode: () => 'per-item',
      getEnabledModules: () => new Set<string>(runtime.moduleHost.bootedModules),
      getWorldMode: () => 'sandbox',
      hasActiveGrantProposeOperation: () => true,
    })

    const startedA = await startConsultationCase(runtime)
    const claimARes = await runtime.app.request(
      `/api/his/v1/encounters/${startedA.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${startedA.encounterId}`]: startedA.encounterVersion,
            [`Task/${startedA.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      },
    )
    expect(claimARes.status).toBe(200)
    const claimedA = startVisitResponseSchema.parse(await claimARes.json()).data

    const { client: opClient, grantRes: opGrantRes } = await mintExternalGrant(runtime, adminCookie, {
      name: 'W3-8 Hardening Outpatient Agent',
      practitionerRoleId: doctorSession.actor.practitionerRoleId!,
      operationIds: ['agent-action.propose', 'agent-action.list', 'command.receipt.get'],
      proposeOperationIds: [
        'encounter.consultation.ask',
        'encounter.consultation.reply.retry',
        'examination-request.retry',
        'laboratory-request.retry-generation',
      ],
    })
    expect(opGrantRes.status).toBe(200)
    const opGrant = agentCapabilityGrantSchema.parse(await opGrantRes.json())

    const agentActorA: ActorContext = {
      actorId: opClient.actorId,
      actorKind: 'agent',
      agentGrantId: opGrant.grantId,
      epoch: 'epoch-1',
      ...(doctorSession.actor.locationId === undefined ? {} : { locationId: doctorSession.actor.locationId }),
      ...(doctorSession.actor.organizationId === undefined ? {} : { organizationId: doctorSession.actor.organizationId }),
      ...(doctorSession.actor.practitionerId === undefined ? {} : { practitionerId: doctorSession.actor.practitionerId }),
      ...(doctorSession.actor.practitionerRoleId === undefined ? {} : { practitionerRoleId: doctorSession.actor.practitionerRoleId }),
      roleCode: 'outpatient-doctor',
      scenarioRunId: doctorSession.actor.scenarioRunId,
      workspaceId: 'workspace-demo',
    }
    await expect(failClosedService.propose(agentActorA, {
      operationId: 'encounter.consultation.ask',
      input: {
        encounterId: startedA.encounterId,
        encounterVersion: claimedA.encounterVersion,
        taskId: startedA.doctorTaskId,
        taskVersion: claimedA.taskVersion,
        expectedConsultationVersion: 2,
        message: '验证 D3 未注入时 fail-closed',
      },
      expectedVersions: {},
      rationale: '验证未注入访问判定服务时拒绝患者级提议',
    }, randomUUID())).rejects.toMatchObject({ code: 'ROLE_NOT_ALLOWED', status: 403 })

    // ── 2. 患者类操作未命中 ID 不得降级为非患者提议 ──
    const missingEncounterRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          operationId: 'encounter.consultation.ask',
          input: {
            encounterId: 'enc-does-not-exist-999',
            encounterVersion: '1',
            taskId: startedA.doctorTaskId,
            taskVersion: claimedA.taskVersion,
            expectedConsultationVersion: 2,
            message: '尝试用不存在的 encounterId 绕过主体锚定',
          },
          expectedVersions: {},
          rationale: '不存在就诊 ID 必须拒绝而非降级',
        },
      }),
    })
    expect([403, 404]).toContain(missingEncounterRes.status)

    // ── 3. 医技重试 requestId 交叉校验：患者 A 的 taskId + 越权患者 B 的 requestId 必须被拦 ──
    const gateA = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, startedA.outpatientCaseId)
    const draftExamARes = await runtime.app.request(
      `/api/his/v1/encounters/${startedA.encounterId}/examination-request/draft`,
      {
        method: 'PUT',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${startedA.encounterId}`]: gateA.encounterVersion },
          input: { serviceId: 'examination-ecg-12-lead', expectedDraftVersion: 0, indication: '评估心电活动' },
        }),
      },
    )
    expect(draftExamARes.status, await draftExamARes.clone().text()).toBe(200)
    const draftExamA = examinationRequestDraftResponseSchema.parse(await draftExamARes.json()).data
    const issueExamARes = await runtime.app.request(
      `/api/his/v1/encounters/${startedA.encounterId}/examination-request/actions/issue`,
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${startedA.encounterId}`]: gateA.encounterVersion },
          input: { expectedDraftVersion: draftExamA.draftVersion },
        }),
      },
    )
    expect(issueExamARes.status, await issueExamARes.clone().text()).toBe(200)
    const examReqA = issueExaminationRequestResponseSchema.parse(await issueExamARes.json()).data.request

    // 创建另一患者 B 并由另一门诊医生认领、开立检查申请 B
    const startedB = await startConsultationCase(runtime)
    const claimBRes = await runtime.app.request(
      `/api/his/v1/encounters/${startedB.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: commandHeaders(otherDoctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${startedB.encounterId}`]: startedB.encounterVersion,
            [`Task/${startedB.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      },
    )
    expect(claimBRes.status).toBe(200)
    const gateB = await satisfyOutpatientOrderPrerequisites(runtime, otherDoctorCookie, startedB.outpatientCaseId)
    const draftExamBRes = await runtime.app.request(
      `/api/his/v1/encounters/${startedB.encounterId}/examination-request/draft`,
      {
        method: 'PUT',
        headers: commandHeaders(otherDoctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${startedB.encounterId}`]: gateB.encounterVersion },
          input: { serviceId: 'examination-ecg-12-lead', expectedDraftVersion: 0, indication: '评估心电活动' },
        }),
      },
    )
    expect(draftExamBRes.status, await draftExamBRes.clone().text()).toBe(200)
    const draftExamB = examinationRequestDraftResponseSchema.parse(await draftExamBRes.json()).data
    const issueExamBRes = await runtime.app.request(
      `/api/his/v1/encounters/${startedB.encounterId}/examination-request/actions/issue`,
      {
        method: 'POST',
        headers: commandHeaders(otherDoctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${startedB.encounterId}`]: gateB.encounterVersion },
          input: { expectedDraftVersion: draftExamB.draftVersion },
        }),
      },
    )
    expect(issueExamBRes.status, await issueExamBRes.clone().text()).toBe(200)
    const examReqB = issueExaminationRequestResponseSchema.parse(await issueExamBRes.json()).data.request

    for (const retryOpId of ['examination-request.retry', 'laboratory-request.retry-generation'] as const) {
      const crossPatientRetryRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${opGrant.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            operationId: retryOpId,
            input: {
              requestId: examReqB.id,
              expectedRequestVersion: examReqB.version,
              taskId: examReqA.taskId,
              taskVersion: examReqA.taskVersion,
            },
            expectedVersions: {},
            rationale: '验证用本人患者 A 的 taskId 拼越权患者 B 的 requestId 必须被拦',
          },
        }),
      })
      expect(crossPatientRetryRes.status, retryOpId).toBe(403)
      expect(apiErrorSchema.parse(await crossPatientRetryRes.json()).error.code, retryOpId).toBe('ROLE_NOT_ALLOWED')
    }

    const unknownRequestRetryRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          operationId: 'examination-request.retry',
          input: {
            requestId: 'req-nonexistent-999',
            expectedRequestVersion: 1,
            taskId: examReqA.taskId,
            taskVersion: examReqA.taskVersion,
          },
          expectedVersions: {},
          rationale: '验证不存在的 requestId 必须被拦',
        },
      }),
    })
    expect(unknownRequestRetryRes.status).toBe(403)
    expect(apiErrorSchema.parse(await unknownRequestRetryRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // ── 4. 批量批准权限先于模式校验 + expectedVersions 失配返回 409 VERSION_CONFLICT ──
    const detailA = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${startedA.outpatientCaseId}`, {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    const staleVersionProposalRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          operationId: 'encounter.consultation.ask',
          input: {
            encounterId: startedA.encounterId,
            encounterVersion: detailA.encounter.versionId,
            taskId: detailA.taskId,
            taskVersion: detailA.taskVersion,
            expectedConsultationVersion: detailA.consultation!.version,
            message: '验证批审权限顺序与版本冲突',
          },
          expectedVersions: {
            [`Encounter/${startedA.encounterId}`]: '999',
          },
          rationale: '验证版本冲突与越权批审隔离',
        },
      }),
    })
    expect(staleVersionProposalRes.status).toBe(200)
    const staleVersionProposal = agentActionProposeResponseSchema.parse(await staleVersionProposalRes.json()).data.proposal

    // 未注入 D3 的 failClosedService 列表不可见患者提议，单条批准也返回 403
    const failClosedHumanActor: ActorContext = {
      actorId: doctorSession.actor.actorId,
      actorKind: 'human',
      epoch: 'epoch-1',
      ...(doctorSession.actor.locationId === undefined ? {} : { locationId: doctorSession.actor.locationId }),
      ...(doctorSession.actor.organizationId === undefined ? {} : { organizationId: doctorSession.actor.organizationId }),
      ...(doctorSession.actor.practitionerId === undefined ? {} : { practitionerId: doctorSession.actor.practitionerId }),
      ...(doctorSession.actor.practitionerRoleId === undefined ? {} : { practitionerRoleId: doctorSession.actor.practitionerRoleId }),
      roleCode: 'outpatient-doctor',
      scenarioRunId: doctorSession.actor.scenarioRunId,
      workspaceId: 'workspace-demo',
    }
    const failClosedList = failClosedService.list(failClosedHumanActor, { limit: 50, offset: 0 })
    expect(failClosedList.items.some(item => item.proposalId === staleVersionProposal.proposalId)).toBe(false)
    await expect(
      failClosedService.approve(failClosedHumanActor, { proposalIds: [staleVersionProposal.proposalId] }, randomUUID()),
    ).rejects.toMatchObject({ code: 'ROLE_NOT_ALLOWED', status: 403 })

    // 越权医生批量批准 per-item 提议：必须先返回 403 ROLE_NOT_ALLOWED，绝不返回 409 或泄露 operationId
    const unauthBatchRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: commandHeaders(otherDoctorCookie),
      body: JSON.stringify({
        input: { proposalIds: [staleVersionProposal.proposalId, randomUUID()] },
      }),
    })
    expect(unauthBatchRes.status).toBe(403)
    const unauthBatchBody = apiErrorSchema.parse(await unauthBatchRes.json())
    expect(unauthBatchBody.error.code).toBe('ROLE_NOT_ALLOWED')
    expect(unauthBatchBody.error.message).not.toContain('encounter.consultation.ask')

    // 主诊医生批准该提议：顶层 expectedVersions 失配 -> 409 VERSION_CONFLICT
    const versionConflictRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: { proposalIds: [staleVersionProposal.proposalId] },
      }),
    })
    expect(versionConflictRes.status).toBe(409)
    expect(apiErrorSchema.parse(await versionConflictRes.json()).error.code).toBe('VERSION_CONFLICT')

    // ── 5. 复诊签署并完诊（signAndComplete）自动过期未决第 ② 档提议（独立干净运行时避免前序检查 Outbox 干扰） ──
    const { runtime: revisitRuntime } = await createManagedRuntime()
    const revisitAdminCookie = await signIn(revisitRuntime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const revisitCase = await createRevisitDraftCase(revisitRuntime, DEMO_PASSWORD)
    const revisitDoctorSession = sessionContextSchema.parse(
      await (await revisitRuntime.app.request('/api/auth/context', {
        headers: { cookie: revisitCase.doctorCookie },
      })).json(),
    )
    const { grantRes: revisitGrantRes } = await mintExternalGrant(revisitRuntime, revisitAdminCookie, {
      name: 'Revisit SignAndComplete Proposal Agent',
      practitionerRoleId: revisitDoctorSession.actor.practitionerRoleId!,
      operationIds: ['agent-action.propose', 'agent-action.list'],
      proposeOperationIds: ['encounter.consultation.reply.retry'],
    })
    expect(revisitGrantRes.status).toBe(200)
    const revisitGrant = agentCapabilityGrantSchema.parse(await revisitGrantRes.json())

    const revisitProposalRes = await revisitRuntime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${revisitGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          operationId: 'encounter.consultation.reply.retry',
          input: {
            encounterId: revisitCase.registration.encounterId,
            expectedConsultationVersion: 1,
          },
          expectedVersions: {},
          rationale: '验证复诊 signAndComplete 路径自动过期未决提议',
        },
      }),
    })
    expect(revisitProposalRes.status).toBe(200)
    const revisitProposal = agentActionProposeResponseSchema.parse(await revisitProposalRes.json()).data.proposal
    expect(revisitProposal.status).toBe('pending')

    const signExpectedVersions = {
      [`Condition/${revisitCase.draft.conditionId}`]: '1',
      [`Encounter/${revisitCase.registration.encounterId}`]: '6',
      [`Task/${revisitCase.report.taskId}`]: '2',
      ...Object.fromEntries(revisitCase.draft.medicationRequestIds.map(id => [`MedicationRequest/${id}`, '1'])),
    }
    const previewSignRes = await revisitRuntime.app.request(
      `/api/his/v1/encounters/${revisitCase.registration.encounterId}/actions/preview-sign`,
      {
        method: 'POST',
        headers: commandHeaders(revisitCase.doctorCookie),
        body: JSON.stringify({
          expectedVersions: signExpectedVersions,
          input: {
            expectedDraftVersions: {
              documentDraft: 1,
              prescription: 1,
              revisitDraft: 1,
            },
          },
        }),
      },
    )
    expect(previewSignRes.status).toBe(200)
    const signPreview = clinicalSignPreviewResponseSchema.parse(await previewSignRes.json()).data

    const signAndCompleteRes = await revisitRuntime.app.request(
      `/api/his/v1/encounters/${revisitCase.registration.encounterId}/actions/sign-and-complete`,
      {
        method: 'POST',
        headers: commandHeaders(revisitCase.doctorCookie),
        body: JSON.stringify({
          expectedVersions: signExpectedVersions,
          input: signPreview,
        }),
      },
    )
    expect(signAndCompleteRes.status).toBe(200)
    clinicalSignResponseSchema.parse(await signAndCompleteRes.json())

    const afterSignList = agentActionListResponseSchema.parse(
      await (await revisitRuntime.app.request(
        `/api/his/v1/agent-actions/proposals?subjectKind=outpatient&subjectId=${revisitCase.caseId}`,
        { headers: { authorization: `Bearer ${revisitGrant.token}` } },
      )).json(),
    )
    expect(afterSignList.items.find(item => item.proposalId === revisitProposal.proposalId)?.status).toBe('expired')

    // ── 6. 免审批授权复检（workspace_actor 停用与 practitioner_role_binding 停用）+ auto 终态幂等重放 ──
    await setApprovalModes(runtime, adminCookie, {
      'admin.pci-case.prepare': 'auto',
      'encounter.consultation.ask': 'auto',
    })

    const { client: adminAgentClient, grantRes: adminAgentGrantRes } = await mintExternalGrant(runtime, adminCookie, {
      name: 'Auto Replay & Deactivation Agent',
      practitionerRoleId: 'practitioner-role-administrator',
      operationIds: ['agent-action.propose', 'agent-action.list', 'command.receipt.get'],
      proposeOperationIds: ['admin.pci-case.prepare'],
    })
    expect(adminAgentGrantRes.status).toBe(200)
    const adminAgentGrant = agentCapabilityGrantSchema.parse(await adminAgentGrantRes.json())

    // 6a. auto 模式正常执行 + 幂等重放（含终态 Scenario Run）返回最新终态 executed（绝非陈旧 pending）
    const autoReplayIdemKey = randomUUID()
    const autoReplayPayload = {
      input: {
        operationId: 'admin.pci-case.prepare',
        input: { expectedEpoch: 'epoch-1' },
        expectedVersions: { epoch: 'epoch-1' },
        rationale: '验证 auto 模式幂等重放终态一致',
      },
    }
    const autoFirstRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminAgentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': autoReplayIdemKey,
      },
      body: JSON.stringify(autoReplayPayload),
    })
    expect(autoFirstRes.status).toBe(200)
    const autoFirst = agentActionProposeResponseSchema.parse(await autoFirstRes.json())
    expect(autoFirst.data.proposal.status).toBe('executed')
    expect(autoFirst.data.proposal.receipt).toBeTruthy()

    // 立即重放必须仍返回 executed 与完整回执
    const autoRetryActiveRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminAgentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': autoReplayIdemKey,
      },
      body: JSON.stringify(autoReplayPayload),
    })
    expect(autoRetryActiveRes.status).toBe(200)
    const autoRetryActive = agentActionProposeResponseSchema.parse(await autoRetryActiveRes.json())
    expect(autoRetryActive.data.proposal.proposalId).toBe(autoFirst.data.proposal.proposalId)
    expect(autoRetryActive.data.proposal.status).toBe('executed')
    expect(autoRetryActive.data.proposal.receipt).toEqual(autoFirst.data.proposal.receipt)

    // 6b. auto 模式顶层 expectedVersions 失配 -> 记 failed 且 error.code === 'VERSION_CONFLICT'
    const autoVersionFailIdemKey = randomUUID()
    const autoVersionFailPayload = {
      input: {
        operationId: 'admin.pci-case.prepare',
        input: { expectedEpoch: 'epoch-1' },
        expectedVersions: { epoch: 'epoch-stale' },
        rationale: '验证 auto 模式版本冲突记录 failed',
      },
    }
    const autoVersionFailRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminAgentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': autoVersionFailIdemKey,
      },
      body: JSON.stringify(autoVersionFailPayload),
    })
    expect(autoVersionFailRes.status).toBe(200)
    const autoVersionFail = agentActionProposeResponseSchema.parse(await autoVersionFailRes.json()).data.proposal
    expect(autoVersionFail.status).toBe('failed')
    expect(autoVersionFail.error).toMatchObject({ code: 'VERSION_CONFLICT', httpStatus: 409 })

    // 6c. 后台复检：停用 workspace_actor 或停用 practitioner_role_binding 均立即变 inactive
    const bgActor: ActorContext = {
      actorId: adminAgentClient.actorId,
      actorKind: 'agent',
      agentGrantId: adminAgentGrant.grantId,
      autoProposalId: autoFirst.data.proposal.proposalId,
      epoch: 'epoch-1',
      locationId: 'location-clinmesh-admin',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-administrator',
      practitionerRoleId: 'practitioner-role-administrator',
      roleCode: 'administrator',
      scenarioRunId: doctorSession.actor.scenarioRunId,
      workspaceId: 'workspace-demo',
    }
    expect(runtime.identity.modelTaskContextStatus(bgActor, ['admin.pci-case.prepare'])).toBe('active')

    // 停用 workspace_actor（保持 agent_client.status = 'active'）-> 立即拒绝
    runtime.database.driver.prepare(
      "UPDATE workspace_actor SET status = 'disabled' WHERE workspace_id = 'workspace-demo' AND actor_id = ?",
    ).run(adminAgentClient.actorId)
    expect(runtime.identity.modelTaskContextStatus(bgActor, ['admin.pci-case.prepare'])).toBe('inactive')

    // 恢复 workspace_actor，停用 practitioner_role_binding -> 立即拒绝
    runtime.database.driver.prepare(
      "UPDATE workspace_actor SET status = 'active' WHERE workspace_id = 'workspace-demo' AND actor_id = ?",
    ).run(adminAgentClient.actorId)
    expect(runtime.identity.modelTaskContextStatus(bgActor, ['admin.pci-case.prepare'])).toBe('active')

    // 使用独立岗位绑定验证 role 停用同时阻断后台复检与进程内 auto 分发
    const { client: otherDocAgentClient, grantRes: otherDocAgentGrantRes } = await mintExternalGrant(runtime, adminCookie, {
      name: 'Role Deactivation Auto Agent',
      practitionerRoleId: otherDoctorSession.actor.practitionerRoleId!,
      operationIds: ['agent-action.propose', 'agent-action.list'],
      proposeOperationIds: ['encounter.consultation.ask'],
    })
    expect(otherDocAgentGrantRes.status).toBe(200)
    const otherDocAgentGrant = agentCapabilityGrantSchema.parse(await otherDocAgentGrantRes.json())

    // 进程内 auto 分发前停用 actor -> 分发被网关拒绝（AGENT_TOKEN_INVALID），提议记 failed
    activeActorIdToDisable = adminAgentClient.actorId
    disableActorBeforeDispatch = true
    const actorDisabledDispatchRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminAgentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          operationId: 'admin.pci-case.prepare',
          input: { expectedEpoch: 'epoch-1' },
          expectedVersions: { epoch: 'epoch-1' },
          rationale: '验证分发前 actor 停用导致 auto 拒绝',
        },
      }),
    })
    disableActorBeforeDispatch = false
    runtime.database.driver.prepare(
      "UPDATE workspace_actor SET status = 'active' WHERE workspace_id = 'workspace-demo' AND actor_id = ?",
    ).run(adminAgentClient.actorId)
    expect(actorDisabledDispatchRes.status).toBe(200)
    const actorDisabledProposal = agentActionProposeResponseSchema.parse(await actorDisabledDispatchRes.json()).data.proposal
    expect(actorDisabledProposal.status).toBe('failed')
    expect(actorDisabledProposal.error).toMatchObject({ code: 'AGENT_TOKEN_INVALID' })

    // 进程内 auto 分发前停用 practitioner_role_binding -> 分发被网关拒绝且后台复检 inactive
    const detailB = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${startedB.outpatientCaseId}`, {
        headers: { cookie: otherDoctorCookie },
      })).json(),
    )
    activeRoleIdToDisable = otherDoctorSession.actor.practitionerRoleId!
    disableRoleBeforeDispatch = true
    const roleDisabledDispatchRes = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${otherDocAgentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          operationId: 'encounter.consultation.ask',
          input: {
            encounterId: startedB.encounterId,
            encounterVersion: detailB.encounter.versionId,
            taskId: detailB.taskId,
            taskVersion: detailB.taskVersion,
            expectedConsultationVersion: detailB.consultation?.version ?? 1,
            message: '验证岗位停用后 auto 分发被拒',
          },
          expectedVersions: {},
          rationale: '验证分发前岗位停用拒绝',
        },
      }),
    })
    disableRoleBeforeDispatch = false
    expect(roleDisabledDispatchRes.status).toBe(200)
    const roleDisabledProposal = agentActionProposeResponseSchema.parse(await roleDisabledDispatchRes.json()).data.proposal
    expect(roleDisabledProposal.status).toBe('failed')
    expect(roleDisabledProposal.error).toMatchObject({ code: 'AGENT_TOKEN_INVALID' })

    // 同时验证后台任务复检在 practitioner_role_binding.active = 0 时返回 inactive
    const bgRoleDisabledActor: ActorContext = {
      actorId: otherDocAgentClient.actorId,
      actorKind: 'agent',
      agentGrantId: otherDocAgentGrant.grantId,
      autoProposalId: roleDisabledProposal.proposalId,
      epoch: 'epoch-1',
      ...(otherDoctorSession.actor.locationId === undefined ? {} : { locationId: otherDoctorSession.actor.locationId }),
      ...(otherDoctorSession.actor.organizationId === undefined ? {} : { organizationId: otherDoctorSession.actor.organizationId }),
      ...(otherDoctorSession.actor.practitionerId === undefined ? {} : { practitionerId: otherDoctorSession.actor.practitionerId }),
      ...(otherDoctorSession.actor.practitionerRoleId === undefined ? {} : { practitionerRoleId: otherDoctorSession.actor.practitionerRoleId }),
      roleCode: 'outpatient-doctor',
      scenarioRunId: otherDoctorSession.actor.scenarioRunId,
      workspaceId: 'workspace-demo',
    }
    expect(runtime.identity.modelTaskContextStatus(bgRoleDisabledActor, ['encounter.consultation.ask'])).toBe('inactive')
    // 恢复岗位激活以便观察复检仍校验其他状态，再置回 active = 0 验证对比
    runtime.database.driver.prepare(
      "UPDATE practitioner_role_binding SET active = 0 WHERE workspace_id = 'workspace-demo' AND practitioner_role_id = 'practitioner-role-administrator'",
    ).run()
    expect(runtime.identity.modelTaskContextStatus(bgActor, ['admin.pci-case.prepare'])).toBe('inactive')
    runtime.database.driver.prepare(
      "UPDATE practitioner_role_binding SET active = 1 WHERE workspace_id = 'workspace-demo' AND practitioner_role_id = 'practitioner-role-administrator'",
    ).run()

    // 6d. Scenario Run 进入终态后重放 auto 提议仍返回一致终态（executed 与 failed），绝不返回陈旧 pending
    const adminAgentActor = await runtime.identity.resolveActorContext(
      new Headers({ authorization: `Bearer ${adminAgentGrant.token}` }),
      'agent-action.propose',
    )
    runtime.database.driver.prepare(
      "UPDATE scenario_run SET status = 'completed' WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'",
    ).run()
    const autoReplayTerminal = await runtime.agentActionProposals.propose(
      adminAgentActor,
      autoReplayPayload.input,
      autoReplayIdemKey,
    )
    expect(autoReplayTerminal.data.proposal.status).toBe('executed')
    expect(autoReplayTerminal.data.proposal.receipt).toEqual(autoFirst.data.proposal.receipt)

    const autoFailReplayTerminal = await runtime.agentActionProposals.propose(
      adminAgentActor,
      autoVersionFailPayload.input,
      autoVersionFailIdemKey,
    )
    expect(autoFailReplayTerminal.data.proposal.status).toBe('failed')
    expect(autoFailReplayTerminal.data.proposal.error).toMatchObject({ code: 'VERSION_CONFLICT', httpStatus: 409 })
  })

  it('W3-27 住院同患者多次就诊审批隔离、单项拒绝审计、批量混合结果幂等重放与离院互不影响', async () => {
    const { runtime } = await createManagedRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', DEMO_PASSWORD)
    const inpatientDoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const wardNurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', DEMO_PASSWORD)
    const outpatientDoctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)

    // 配置 inpatient.drg.reservation.create 为 batch，inpatient.drg.review.todo.act 保持 per-item
    await setApprovalModes(runtime, adminCookie, {
      'inpatient.drg.reservation.create': 'batch',
      'inpatient.drg.review.todo.act': 'per-item',
    })

    const createPatientRes = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1972-08-10',
          gender: 'male',
          identifier: `CM-SYN-W327-IP-${randomUUID()}`,
          name: '同患多住院审批患者',
        },
      }),
    })
    expect(createPatientRes.status).toBe(200)
    const patient = createPatientResponseSchema.parse(await createPatientRes.json()).data.patient

    async function admitAndReceive(bedId: string) {
      const patientFhir = fhirResourceSchema.parse(
        await (await runtime.app.request(`/fhir/R5/Patient/${patient.id}`, {
          headers: { cookie: registrarCookie },
        })).json(),
      )
      const admitRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
        method: 'POST',
        headers: commandHeaders(registrarCookie),
        body: JSON.stringify({
          input: {
            expectedEpoch: 'epoch-1',
            patientId: patientFhir.id,
            patientVersion: patientFhir.meta!.versionId,
            admissionRoute: 'direct',
            wardId: 'ward-general',
            depositFen: 100000,
          },
        }),
      })
      expect(admitRes.status, await admitRes.clone().text()).toBe(200)
      const registered = inpatientCommandResponseSchema.parse(await admitRes.json()).data.admission
      const receiveRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${registered.id}/receive`, {
        method: 'POST',
        headers: commandHeaders(wardNurseCookie),
        body: JSON.stringify({
          input: {
            encounterVersion: registered.versionId,
            bedId,
          },
        }),
      })
      expect(receiveRes.status, await receiveRes.clone().text()).toBe(200)
      return inpatientCommandResponseSchema.parse(await receiveRes.json()).data.admission
    }

    const admissionA = await admitAndReceive('bed-general-1')
    const admissionB = await admitAndReceive('bed-general-2')
    expect(admissionA.id).not.toBe(admissionB.id)
    expect(admissionA.patientId).toBe(admissionB.patientId)

    const { grantRes } = await mintExternalGrant(runtime, adminCookie, {
      name: 'Inpatient W3-27 Agent',
      practitionerRoleId: 'practitioner-role-inpatient-doctor',
      operationIds: ['agent-action.propose', 'agent-action.list'],
      proposeOperationIds: ['inpatient.drg.reservation.create', 'inpatient.drg.review.todo.act'],
    })
    expect(grantRes.status).toBe(200)
    const ipGrant = agentCapabilityGrantSchema.parse(await grantRes.json())

    async function propose(
      operationId: 'inpatient.drg.reservation.create' | 'inpatient.drg.review.todo.act',
      input: Record<string, unknown>,
      rationale: string,
      expectedVersions: Record<string, string> = {},
    ) {
      const res = await runtime.app.request('/api/his/v1/agent-actions/proposals', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ipGrant.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: { operationId, input, expectedVersions, rationale },
        }),
      })
      expect(res.status, await res.clone().text()).toBe(200)
      return agentActionProposeResponseSchema.parse(await res.json()).data.proposal
    }

    // 住院 A：2 条 batch（第 1 条成功执行，第 2 条因携带陈旧 encounterVersion 触发真实版本冲突）+ 1 条 per-item
    const aBatch1 = await propose(
      'inpatient.drg.reservation.create',
      {
        admissionId: admissionA.id,
        encounterVersion: admissionA.versionId,
        materialId: 'hospital-material-balloon',
        catalogVersion: 1,
        quantity: 1,
        reason: '住院A首次耗材预留',
      },
      '住院A批量项1',
    )
    const aBatch2 = await propose(
      'inpatient.drg.reservation.create',
      {
        admissionId: admissionA.id,
        encounterVersion: '999',
        materialId: 'hospital-material-catheter',
        catalogVersion: 1,
        quantity: 1,
        reason: '住院A次条旧版本耗材预留',
      },
      '住院A批量项2',
    )
    const aPerItem = await propose(
      'inpatient.drg.review.todo.act',
      {
        admissionId: admissionA.id,
        todoId: 'todo-a-1',
        expectedTodoVersion: 1,
        expectedFingerprint: 'a'.repeat(64),
        action: 'recheck',
        note: '住院A待办复查说明',
      },
      '住院A逐条项拒绝测试',
    )
    // 住院 B：1 条 batch 提议
    const bBatch = await propose(
      'inpatient.drg.reservation.create',
      {
        admissionId: admissionB.id,
        encounterVersion: admissionB.versionId,
        materialId: 'hospital-material-balloon',
        catalogVersion: 1,
        quantity: 1,
        reason: '住院B独立耗材预留',
      },
      '住院B独立提议',
    )

    // 1. 按 (subjectKind, subjectId) 严格隔离同患者两次住院
    const listA = agentActionListResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/agent-actions/proposals?status=pending&subjectKind=inpatient&subjectId=${admissionA.id}`,
        { headers: { cookie: inpatientDoctorCookie } },
      )).json(),
    )
    expect(listA.items.map(item => item.proposalId).sort()).toEqual([aBatch1.proposalId, aBatch2.proposalId, aPerItem.proposalId].sort())

    const listB = agentActionListResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/agent-actions/proposals?status=pending&subjectKind=inpatient&subjectId=${admissionB.id}`,
        { headers: { cookie: inpatientDoctorCookie } },
      )).json(),
    )
    expect(listB.items.map(item => item.proposalId)).toEqual([bBatch.proposalId])

    // 门诊医生无权批准住院提议 -> 403 ROLE_NOT_ALLOWED
    const forbiddenApproveRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: commandHeaders(outpatientDoctorCookie),
      body: JSON.stringify({ input: { proposalIds: [aBatch1.proposalId] } }),
    })
    expect(forbiddenApproveRes.status).toBe(403)
    expect(apiErrorSchema.parse(await forbiddenApproveRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 2. 单项拒绝住院 A 的 per-item 提议，不影响同住院 batch 项与住院 B，且写入审计
    const rejectRes = await runtime.app.request(
      `/api/his/v1/agent-actions/proposals/${aPerItem.proposalId}/actions/reject`,
      {
        method: 'POST',
        headers: commandHeaders(inpatientDoctorCookie),
        body: JSON.stringify({ input: { decisionNote: '住院A暂不复查该待办' } }),
      },
    )
    expect(rejectRes.status, await rejectRes.clone().text()).toBe(200)
    const rejectBody = agentActionRejectResponseSchema.parse(await rejectRes.json())
    expect(rejectBody.data.proposal).toMatchObject({
      proposalId: aPerItem.proposalId,
      status: 'rejected',
      executionActorId: null,
      decisionNote: '住院A暂不复查该待办',
    })
    const rejectAuditRow = runtime.database.driver.prepare(
      'SELECT operation, actor_id FROM audit_log WHERE workspace_id = ? AND epoch = ? AND audit_id = ?',
    ).get('workspace-demo', 'epoch-1', rejectBody.auditId) as { operation: string; actor_id: string } | undefined
    expect(rejectAuditRow?.operation).toBe('agent-action.reject')

    // 重复拒绝或批准已拒绝提议返回 409 PROPOSAL_NOT_PENDING
    const reRejectRes = await runtime.app.request(
      `/api/his/v1/agent-actions/proposals/${aPerItem.proposalId}/actions/reject`,
      {
        method: 'POST',
        headers: commandHeaders(inpatientDoctorCookie),
        body: JSON.stringify({ input: {} }),
      },
    )
    expect(reRejectRes.status).toBe(409)
    expect(apiErrorSchema.parse(await reRejectRes.json()).error.code).toBe('PROPOSAL_NOT_PENDING')

    // 3. 住院 A 批量混合结果：第 1 条成功执行，第 2 条因版本推进失败（INPATIENT_DRG_REVIEW_STALE），原幂等键重放结果一致
    const batchIdemKey = randomUUID()
    const batchApproveRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: commandHeaders(inpatientDoctorCookie, batchIdemKey),
      body: JSON.stringify({ input: { proposalIds: [aBatch1.proposalId, aBatch2.proposalId] } }),
    })
    expect(batchApproveRes.status, await batchApproveRes.clone().text()).toBe(200)
    const batchResult = agentActionApproveResponseSchema.parse(await batchApproveRes.json())
    expect(batchResult.data.results).toHaveLength(2)
    expect(batchResult.data.results[0]).toMatchObject({
      proposalId: aBatch1.proposalId,
      ok: true,
      error: null,
      proposal: { status: 'executed' },
    })
    expect(batchResult.data.results[1]).toMatchObject({
      proposalId: aBatch2.proposalId,
      ok: false,
      proposal: { status: 'failed' },
      error: { code: 'EXPECTED_VERSION_CONFLICT', httpStatus: 409 },
    })

    // 原幂等键重放不重复执行，返回完全相同的混合结果
    const batchReplayRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: commandHeaders(inpatientDoctorCookie, batchIdemKey),
      body: JSON.stringify({ input: { proposalIds: [aBatch1.proposalId, aBatch2.proposalId] } }),
    })
    expect(batchReplayRes.status).toBe(200)
    expect(agentActionApproveResponseSchema.parse(await batchReplayRes.json()).data).toEqual(batchResult.data)

    // 4. 住院 A 离院不会使住院 B 的 pending 提议过期
    const issueDischargeARes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admissionA.id}/discharge/issue`, {
      method: 'POST',
      headers: commandHeaders(inpatientDoctorCookie),
      body: JSON.stringify({
        input: { encounterVersion: admissionA.versionId, reason: '住院A恢复准予出院' },
      }),
    })
    expect(issueDischargeARes.status).toBe(200)
    const issuedA = inpatientDischargeResponseSchema.parse(await issueDischargeARes.json()).data.admission
    const departARes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admissionA.id}/discharge/depart`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({
        input: { encounterVersion: issuedA.versionId, reason: '住院A办理离区', departureMethod: 'home' },
      }),
    })
    expect(departARes.status).toBe(200)

    const listBAfterDepartA = agentActionListResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/agent-actions/proposals?status=pending&subjectKind=inpatient&subjectId=${admissionB.id}`,
        { headers: { cookie: inpatientDoctorCookie } },
      )).json(),
    )
    expect(listBAfterDepartA.items.map(item => item.proposalId)).toEqual([bBatch.proposalId])
    expect(listBAfterDepartA.items[0]?.status).toBe('pending')
  })
})
