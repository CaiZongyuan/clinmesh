import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  ingestExternalReportResponseSchema,
  listClinicalFindingLinksResponseSchema,
  listExternalReportReceiptsResponseSchema,
  recordClinicalFindingLinkResponseSchema,
  revokeClinicalFindingLinkResponseSchema,
} from '@clinmesh/contracts/external-reports'
import { capabilityStatementSchema, fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import { listIdentityQuarantineResponseSchema } from '@clinmesh/contracts/local-source-ingestion'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createReferenceDiagnosticReportFeedAdapter } from '../src/adapters/index.ts'
import {
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  CommandExecutor,
  FhirRepository,
  InTransactionHookRegistry,
  ModuleHost,
  SqliteUnitOfWork,
  WorkspaceRepository,
  applyMigrations,
  createBusinessClock,
  getTableOwner,
  getTablesByOwner,
  openClinMeshDatabase,
} from '../src/kernel/index.ts'
import {
  CLINICAL_EVIDENCE_PORT,
  ExternalReportIdempotencyConflictError,
  ExternalReportPatientUnmatchedError,
  FHIR_ATTACHMENT_SHA256_EXTENSION_URL,
  createClinicalEvidenceModule,
  encodeDiseasePackArchive,
  expectedSystemActorIdForReportCategory,
  readDiseasePackDirectory,
  type ClinicalEvidencePort,
} from '../src/modules/clinical-evidence/index.ts'
import { createFhirInteropModule } from '../src/modules/fhir-interop/index.ts'
import {
  HospitalPackService,
  ReferenceDataService,
  SqliteReferenceProvider,
  createHospitalCatalogModule,
} from '../src/modules/hospital-catalog/index.ts'
import {
  IdentityService,
  createIdentityModule,
} from '../src/modules/identity/index.ts'
import { longitudinalCareModule } from '../src/modules/longitudinal-care/index.ts'
import {
  createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime,
  withTestPractitionerRoleClient,
} from './fixtures/request-role.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const ORIGIN = 'http://localhost'
const TEST_SECRET = 'w2-12-external-reports-secret-with-at-least-32-chars'
const TEST_PASSWORD = 'W2-12-Test-Password-2026!'

const auditLogRowSchema = z.object({
  operation: z.string(),
  outcome: z.string(),
})

const bundleEntrySchema = z.object({
  resourceType: z.literal('Bundle'),
  entry: z.array(z.object({
    resource: fhirResourceSchema,
  })).optional(),
})

interface RuntimeHarness {
  readonly app: Hono
  readonly clinicalEvidence: ClinicalEvidencePort
  readonly database: ReturnType<typeof openClinMeshDatabase>
  readonly fhir: FhirRepository
  readonly identity: IdentityService
  readonly advanceClock: (iso: string) => void
  readonly signIn: (email: string) => Promise<string>
  readonly createPatient: (input: {
    id: string
    name: string
    birthDate: string
    gender?: 'male' | 'female'
    nationalId?: string
    phone?: string
  }) => string
  readonly createServiceRequest: (patientId: string, id: string, authoredOn: string) => string
}

async function bootMinimalRuntime(
  cleanups: Array<() => Promise<void> | void>,
  initialIso = '2026-08-24T09:00:00+08:00',
  diseasePackDirs?: readonly string[],
  options?: { readonly includeLongitudinalCare?: boolean },
): Promise<RuntimeHarness> {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-12-runtime-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))

  const database = openClinMeshDatabase({
    busyTimeoutMs: 5_000,
    databasePath: join(dir, 'clinmesh.sqlite'),
  })
  cleanups.push(() => { if (database.driver.open) database.close() })
  applyMigrations(database)

  let currentIso = initialIso
  let clockRevision = 1
  const nowFn = () => new Date(currentIso)
  const businessClock = createBusinessClock({ mode: 'virtual', database, now: () => new Date(0) })
  const inTransactionHooks = new InTransactionHookRegistry({ database })
  const fhir = new FhirRepository(database, { cursorSecret: TEST_SECRET, now: nowFn })
  const commands = new CommandExecutor(database, fhir, {
    businessClock,
    inTransactionHooks,
    now: nowFn,
  })
  const workspaces = new WorkspaceRepository(database)
  const unitOfWork = new SqliteUnitOfWork({
    businessClock,
    commands,
    database,
    fhir,
    inTransactionHooks,
    now: nowFn,
    workspaces,
  })

  workspaces.install({
    workspaceId: 'workspace-demo',
    workspaceName: 'W2-12 Test Workspace',
    epoch: 'epoch-1',
    scenarioId: 'w2-12-standalone',
    scenarioRunId: 'run-1',
  })
  businessClock.state.seedEpochState({
    workspaceId: 'workspace-demo',
    epoch: 'epoch-1',
    scenarioRunId: 'run-1',
    scenarioId: 'w2-12-standalone',
    deterministicSeed: 756,
    virtualTime: currentIso,
    clockRevision,
    initialStateHash: '0'.repeat(64),
  })

  const identity = new IdentityService(database, {
    authBaseUrl: ORIGIN,
    authSecret: TEST_SECRET,
    commands,
    now: nowFn,
    trustedOrigins: [ORIGIN],
  })
  await identity.seedSyntheticAccounts({
    password: TEST_PASSWORD,
    workspaceId: 'workspace-demo',
  })

  const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
  for (const roleSeed of [
    {
      locationId: 'location-administrator',
      locationName: '信息科',
      practitionerId: 'practitioner-administrator',
      practitionerName: '合成管理员',
      roleCode: 'administrator',
      roleId: 'practitioner-role-administrator',
    },
    {
      locationId: 'location-outpatient-doctor',
      locationName: '心血管内科门诊',
      practitionerId: 'practitioner-outpatient-doctor',
      practitionerName: '合成门诊医生',
      roleCode: 'outpatient-doctor',
      roleId: 'practitioner-role-outpatient-doctor',
    },
    {
      locationId: 'ward-general',
      locationName: '心血管内科病区',
      practitionerId: 'practitioner-inpatient-doctor',
      practitionerName: '合成住院医生',
      roleCode: 'inpatient-doctor',
      roleId: 'practitioner-role-inpatient-doctor',
    },
    {
      locationId: 'ward-nurse-station',
      locationName: '病区护士站',
      practitionerId: 'practitioner-ward-nurse',
      practitionerName: '合成病区护士',
      roleCode: 'ward-nurse',
      roleId: 'practitioner-role-ward-nurse',
    },
    {
      locationId: 'location-pharmacy',
      locationName: '门诊药房',
      practitionerId: 'practitioner-pharmacist',
      practitionerName: '合成药师',
      roleCode: 'pharmacist',
      roleId: 'practitioner-role-pharmacist',
    },
  ]) {
    fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'Practitioner',
      id: roleSeed.practitionerId,
      name: [{ text: roleSeed.practitionerName }],
    }))
    fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'Location',
      id: roleSeed.locationId,
      name: roleSeed.locationName,
    }))
    fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'PractitionerRole',
      id: roleSeed.roleId,
      active: true,
      practitioner: { reference: `Practitioner/${roleSeed.practitionerId}` },
      location: [{ reference: `Location/${roleSeed.locationId}` }],
      code: [{ coding: [{ code: roleSeed.roleCode, system: 'https://clinmesh.local/roles' }] }],
    }))
  }

  const referenceProvider = new SqliteReferenceProvider()
  const referenceData = new ReferenceDataService()
  const hospitalCatalog = new HospitalPackService({ referenceProvider })

  // Intentionally boot WITHOUT outpatient / inpatient / diagnostics / case-simulation
  const host = await ModuleHost.boot({
    modules: [
      createIdentityModule({ identity }),
      createHospitalCatalogModule({
        hospitalPackService: hospitalCatalog,
        referenceData,
      }),
      createClinicalEvidenceModule({
        ...(diseasePackDirs === undefined ? {} : { diseasePackDirs }),
        now: nowFn,
        skipStartupExamVerification: true,
        tokenSecret: TEST_SECRET,
      }),
      ...(options?.includeLongitudinalCare === true ? [longitudinalCareModule] : []),
      createFhirInteropModule(),
    ],
    unitOfWork,
  })
  cleanups.push(() => host.shutdown())

  const app = new Hono()
  host.mountRoutes(app)
  const clinicalEvidence = host.ports.resolve(CLINICAL_EVIDENCE_PORT)

  const signIn = async (email: string): Promise<string> => {
    const res = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
      },
      body: JSON.stringify({ email, password: TEST_PASSWORD }),
    })
    expect(res.status, `sign-in failed for ${email}`).toBe(200)
    return res.headers.getSetCookie().map(c => c.split(';')[0]!).join('; ')
  }

  const advanceClock = (iso: string) => {
    currentIso = iso
    clockRevision += 1
    database.driver.prepare(`
      UPDATE scenario_epoch_state
      SET virtual_time = ?, clock_revision = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
    `).run(iso, clockRevision)
  }

  const createPatient = (input: {
    id: string
    name: string
    birthDate: string
    gender?: 'male' | 'female'
    nationalId?: string
    phone?: string
  }): string => {
    fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'Patient',
      id: input.id,
      active: true,
      name: [{ text: input.name }],
      gender: input.gender ?? 'male',
      birthDate: input.birthDate,
      ...(input.nationalId === undefined
        ? {}
        : {
            identifier: [{
              system: 'urn:oid:1.2.156.112605.1.1',
              value: input.nationalId,
            }],
          }),
      ...(input.phone === undefined
        ? {}
        : {
            telecom: [{ system: 'phone', value: input.phone }],
          }),
    }))
    const assignedAtUtc = new Date(Date.parse(currentIso)).toISOString()
    const actorRow = database.driver.prepare(`
      SELECT actor_id FROM workspace_actor WHERE workspace_id = ? LIMIT 1
    `).get(scope.workspaceId) as { actor_id: string } | undefined
    const assignedByActorId = actorRow?.actor_id
    if (assignedByActorId !== undefined) {
      for (const [teamRole, roleId, subjectKind] of [
        ['outpatient-attending', 'practitioner-role-outpatient-doctor', 'patient'],
        ['inpatient-attending', 'practitioner-role-inpatient-doctor', 'patient'],
      ] as const) {
        const hasRole = database.driver.prepare(`
          SELECT 1 FROM practitioner_role_binding WHERE workspace_id = ? AND practitioner_role_id = ? LIMIT 1
        `).get(scope.workspaceId, roleId) !== undefined
        if (!hasRole) continue
        database.driver.prepare(`
          INSERT INTO care_team_assignment (
            workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
            team_role, organization_id, location_id, practitioner_role_id, status,
            readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
            assigned_by_actor_id, assigned_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'organization-clinmesh', NULL, ?, 'active', NULL, 'external-sync', ?, NULL, ?, ?, NULL)
        `).run(
          scope.workspaceId,
          scope.epoch,
          `cta-w212-${input.id}-${teamRole}`,
          input.id,
          subjectKind,
          input.id,
          teamRole,
          roleId,
          `Patient/${input.id}`,
          assignedByActorId,
          assignedAtUtc,
        )
      }
    }
    return input.id
  }

  const createServiceRequest = (patientId: string, id: string, authoredOn: string): string => {
    fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'ServiceRequest',
      id,
      status: 'active',
      intent: 'order',
      subject: { reference: `Patient/${patientId}` },
      authoredOn,
      code: {
        concept: {
          coding: [{ code: '2823-3', display: '血清钾', system: 'http://loinc.org' }],
          text: '血清钾',
        },
      },
    }))
    return id
  }

  withTestPractitionerRoleClient({ app })

  return {
    advanceClock,
    app,
    clinicalEvidence,
    createPatient,
    createServiceRequest,
    database,
    fhir,
    identity,
    signIn,
  }
}

function authedHeaders(cookie: string, idempotencyKey?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie,
    origin: ORIGIN,
    ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
  }
}

describe('W2-12 (#756): external report receipts, revision chain, patient fact ledger, DocumentReference & clinical_finding_link', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('未配置隔离考场的直接模块装配可启动，延后预装且显式安装仍拒绝能力缺失', async () => {
    const runtime = await bootMinimalRuntime(cleanups)
    expect(runtime.database.driver.prepare('SELECT count(*) AS count FROM disease_pack_version').get()).toEqual({ count: 0 })
    const cookie = await runtime.signIn('admin@demo.clinmesh.local')
    const artifact = readDiseasePackDirectory(fileURLToPath(new URL('../disease-packs/familial-hypercholesterolemia', import.meta.url)))
    const response = await runtime.app.request('/api/his/v1/admin/disease-packs/install', {
      method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/json', 'idempotency-key': 'missing-install-exam', 'x-clinmesh-practitioner-role': 'practitioner-role-administrator' },
      body: JSON.stringify({ archiveBase64: Buffer.from(await encodeDiseasePackArchive(artifact)).toString('base64') }),
    })
    expect(response.status, await response.clone().text()).toBe(409)
    expect(apiErrorSchema.parse(await response.json()).error.code).toBe('EXAM_HARNESS_UNAVAILABLE')
    expect(runtime.database.driver.prepare('SELECT count(*) AS count FROM disease_pack_version').get()).toEqual({ count: 0 })
  })

  it('applies migration 0142 with exact DDL constraints, registers authoritative clinical-evidence ownership, and keeps canonicalStateHash identical across fresh, upgrade, and backup/restore paths', async () => {
    expect(getTableOwner('external_report_receipt')).toBe('clinical-evidence')
    expect(getTableOwner('clinical_finding_link')).toBe('clinical-evidence')
    expect(getTablesByOwner('clinical-evidence')).toContain('external_report_receipt')
    expect(getTablesByOwner('clinical-evidence')).toContain('clinical_finding_link')

    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-12-migration-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const targetMigration = '0142_external-report-receipt-and-finding-link.sql'
    const fixedTimestamp = '2026-12-08T10:00:00.000Z'

    const seedBaseAndW212Rows = (database: ReturnType<typeof openClinMeshDatabase>) => {
      database.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000142' WHERE singleton = 1",
      ).run()
      database.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
        VALUES ('ws-0142', 'Migration 0142 Workspace', 'epoch-1', 1, ?)
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at)
        VALUES ('ws-0142', 'epoch-1', 'active', 'scenario-0142', ?)
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
        VALUES
          ('ws-0142', 'actor-doc-1', 'human', 'active', ?),
          ('ws-0142', 'actor-clinician-assistant', 'agent', 'active', ?)
        ON CONFLICT (workspace_id, actor_id) DO NOTHING
      `).run(fixedTimestamp, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO practitioner_role_binding (
          workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active
        ) VALUES ('ws-0142', 'role-1', 'prac-1', 'outpatient-doctor', 'org-1', 'loc-1', 1)
      `).run()
    }

    const seedAuthoritativeW212Tables = (database: ReturnType<typeof openClinMeshDatabase>) => {
      database.driver.prepare(`
        INSERT INTO external_report_receipt (
          workspace_id, epoch, receipt_id, patient_id, ingestion_channel, source_system,
          filler_report_no, source_revision, report_status, diagnostic_report_id,
          diagnostic_report_version, service_request_id, supersedes_receipt_id,
          content_sha256, source_issued_at, received_at
        ) VALUES (
          'ws-0142', 'epoch-1', 'rcpt-1', 'pat-1', 'diagnostic-report-feed', 'lis-main',
          'LIS-001', 'rev-1', 'final', 'dr-1', 1, 'sr-1', NULL,
          ?, ?, ?
        )
      `).run('a'.repeat(64), fixedTimestamp, fixedTimestamp)

      database.driver.prepare(`
        INSERT INTO external_report_receipt (
          workspace_id, epoch, receipt_id, patient_id, ingestion_channel, source_system,
          filler_report_no, source_revision, report_status, diagnostic_report_id,
          diagnostic_report_version, service_request_id, supersedes_receipt_id,
          content_sha256, source_issued_at, received_at
        ) VALUES (
          'ws-0142', 'epoch-1', 'rcpt-2', 'pat-1', 'diagnostic-report-feed', 'lis-main',
          'LIS-001', 'rev-2', 'amended', 'dr-1', 2, 'sr-1', 'rcpt-1',
          ?, ?, ?
        )
      `).run('b'.repeat(64), fixedTimestamp, fixedTimestamp)

      database.driver.prepare(`
        INSERT INTO clinical_finding_link (
          workspace_id, epoch, link_id, patient_id, body_site_concept_code,
          earlier_observation_id, later_observation_id, earlier_source_ref, later_source_ref,
          decision, status, supersedes_link_id, note,
          actor_id, practitioner_id, practitioner_role_id, decided_at,
          revoked_at, revoked_by_actor_id, revoked_by_practitioner_role_id, updated_at
        ) VALUES (
          'ws-0142', 'epoch-1', 'lnk-1', 'pat-1', '44029006',
          'obs-a', 'obs-b', 'DocumentReference/doc-1', 'DiagnosticReport/dr-1',
          'confirmed-same', 'active', NULL, '左肺上叶结节对照',
          'actor-doc-1', 'prac-1', 'role-1', ?,
          NULL, NULL, NULL, ?
        )
      `).run(fixedTimestamp, fixedTimestamp)
    }

    const preDir = join(dir, 'pre-0142')
    await mkdir(preDir)
    const preFiles = (await readdir(DRIZZLE_DIR))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < targetMigration)
      .toSorted()
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(preDir, file))))

    // Path 1: Fresh database + strict DDL constraint verification
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (freshDb.driver.open) freshDb.close() })
    const freshResult = applyMigrations(freshDb)
    expect(freshResult.applied).toContain(targetMigration)
    expect(freshResult.schemaVersion).toBe(expectedSchemaVersion())
    seedBaseAndW212Rows(freshDb)
    seedPatientChannelPrincipals(freshDb)
    seedAuthoritativeW212Tables(freshDb)
    const freshHash = canonicalStateHash(freshDb)

    // Verify CHECK & UNIQUE constraints directly on SQLite DDL
    // 1. external_report_receipt rejects cancelled / unknown
    for (const forbiddenStatus of ['cancelled', 'unknown']) {
      expect(() => {
        freshDb.driver.prepare(`
          INSERT INTO external_report_receipt (
            workspace_id, epoch, receipt_id, patient_id, ingestion_channel, source_system,
            filler_report_no, source_revision, report_status, diagnostic_report_id,
            diagnostic_report_version, service_request_id, supersedes_receipt_id,
            content_sha256, source_issued_at, received_at
          ) VALUES (
            'ws-0142', 'epoch-1', ?, 'pat-1', 'diagnostic-report-feed', 'lis-main',
            'LIS-FORBID', 'rev-1', ?, 'dr-forbid', 1, NULL, NULL,
            ?, ?, ?
          )
        `).run(`rcpt-${forbiddenStatus}`, forbiddenStatus, 'c'.repeat(64), fixedTimestamp, fixedTimestamp)
      }).toThrow(/CHECK constraint failed/)
    }
    // 2. external_report_receipt rejects self-supersede
    expect(() => {
      freshDb.driver.prepare(`
        INSERT INTO external_report_receipt (
          workspace_id, epoch, receipt_id, patient_id, ingestion_channel, source_system,
          filler_report_no, source_revision, report_status, diagnostic_report_id,
          diagnostic_report_version, service_request_id, supersedes_receipt_id,
          content_sha256, source_issued_at, received_at
        ) VALUES (
          'ws-0142', 'epoch-1', 'rcpt-self', 'pat-1', 'diagnostic-report-feed', 'lis-main',
          'LIS-SELF', 'rev-1', 'final', 'dr-self', 1, NULL, 'rcpt-self',
          ?, ?, ?
        )
      `).run('d'.repeat(64), fixedTimestamp, fixedTimestamp)
    }).toThrow(/CHECK constraint failed/)
    // 3. clinical_finding_link rejects reversed unordered active pair (obs-b, obs-a)
    expect(() => {
      freshDb.driver.prepare(`
        INSERT INTO clinical_finding_link (
          workspace_id, epoch, link_id, patient_id, body_site_concept_code,
          earlier_observation_id, later_observation_id, earlier_source_ref, later_source_ref,
          decision, status, supersedes_link_id, note,
          actor_id, practitioner_id, practitioner_role_id, decided_at,
          revoked_at, revoked_by_actor_id, revoked_by_practitioner_role_id, updated_at
        ) VALUES (
          'ws-0142', 'epoch-1', 'lnk-rev-dup', 'pat-1', '44029006',
          'obs-b', 'obs-a', 'DiagnosticReport/dr-1', 'DocumentReference/doc-1',
          'distinct', 'active', NULL, NULL,
          'actor-doc-1', 'prac-1', 'role-1', ?,
          NULL, NULL, NULL, ?
        )
      `).run(fixedTimestamp, fixedTimestamp)
    }).toThrow(/UNIQUE constraint failed/)
    // 4. clinical_finding_link rejects identical observations, bad source ref, and invalid revoked columns
    expect(() => {
      freshDb.driver.prepare(`
        INSERT INTO clinical_finding_link (
          workspace_id, epoch, link_id, patient_id, body_site_concept_code,
          earlier_observation_id, later_observation_id, earlier_source_ref, later_source_ref,
          decision, status, supersedes_link_id, note,
          actor_id, practitioner_id, practitioner_role_id, decided_at,
          revoked_at, revoked_by_actor_id, revoked_by_practitioner_role_id, updated_at
        ) VALUES (
          'ws-0142', 'epoch-1', 'lnk-same-obs', 'pat-1', '44029006',
          'obs-x', 'obs-x', 'DiagnosticReport/dr-1', 'DiagnosticReport/dr-1',
          'confirmed-same', 'active', NULL, NULL,
          'actor-doc-1', 'prac-1', 'role-1', ?,
          NULL, NULL, NULL, ?
        )
      `).run(fixedTimestamp, fixedTimestamp)
    }).toThrow(/CHECK constraint failed/)
    expect(() => {
      freshDb.driver.prepare(`
        INSERT INTO clinical_finding_link (
          workspace_id, epoch, link_id, patient_id, body_site_concept_code,
          earlier_observation_id, later_observation_id, earlier_source_ref, later_source_ref,
          decision, status, supersedes_link_id, note,
          actor_id, practitioner_id, practitioner_role_id, decided_at,
          revoked_at, revoked_by_actor_id, revoked_by_practitioner_role_id, updated_at
        ) VALUES (
          'ws-0142', 'epoch-1', 'lnk-bad-ref', 'pat-1', '44029006',
          'obs-c', 'obs-d', 'Observation/obs-c', 'DiagnosticReport/dr-1',
          'confirmed-same', 'active', NULL, NULL,
          'actor-doc-1', 'prac-1', 'role-1', ?,
          NULL, NULL, NULL, ?
        )
      `).run(fixedTimestamp, fixedTimestamp)
    }).toThrow(/CHECK constraint failed/)
    expect(() => {
      freshDb.driver.prepare(`
        INSERT INTO clinical_finding_link (
          workspace_id, epoch, link_id, patient_id, body_site_concept_code,
          earlier_observation_id, later_observation_id, earlier_source_ref, later_source_ref,
          decision, status, supersedes_link_id, note,
          actor_id, practitioner_id, practitioner_role_id, decided_at,
          revoked_at, revoked_by_actor_id, revoked_by_practitioner_role_id, updated_at
        ) VALUES (
          'ws-0142', 'epoch-1', 'lnk-bad-revoke', 'pat-1', '44029006',
          'obs-e', 'obs-f', 'DiagnosticReport/dr-1', 'DocumentReference/doc-1',
          'confirmed-same', 'revoked', NULL, NULL,
          'actor-doc-1', 'prac-1', 'role-1', ?,
          NULL, NULL, NULL, ?
        )
      `).run(fixedTimestamp, fixedTimestamp)
    }).toThrow(/CHECK constraint failed/)
    expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(freshDb.diagnostics().integrity).toBe('ok')
    freshDb.close()

    // Path 2: Legacy pre-0142 DB upgraded to latest
    const legacyPath = join(dir, 'legacy.sqlite')
    const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (legacyDb.driver.open) legacyDb.close() })
    expect(applyMigrations(legacyDb, preDir).schemaVersion).toBe(preFiles.length)
    seedBaseAndW212Rows(legacyDb)
    expect(applyMigrations(legacyDb)).toEqual({
      applied: [targetMigration, '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    seedAuthoritativeW212Tables(legacyDb)
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(legacyDb.diagnostics().integrity).toBe('ok')
    const upgradedHash = canonicalStateHash(legacyDb)
    expect(upgradedHash).toBe(freshHash)

    // Path 3: Backup and restore from upgraded DB
    const backupPath = join(dir, 'backup.sqlite')
    const restoredPath = join(dir, 'restored.sqlite')
    expect(await backupDatabase(legacyDb, backupPath)).toMatchObject({
      canonicalStateHash: upgradedHash,
      integrity: 'ok',
      schemaVersion: expectedSchemaVersion(),
    })
    legacyDb.close()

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
    cleanups.push(() => { if (restoredDb.driver.open) restoredDb.close() })
    expect(restoredDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(restoredDb.diagnostics().integrity).toBe('ok')
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
  })

  it('ingests external & feed reports with idempotency, conflict signaling, linear non-branching revision chains, late-arrival auditing, ignored cancelled/unknown, channel-scoped orphan queue, and identity quarantine', async () => {
    const runtime = await bootMinimalRuntime(cleanups, '2026-08-24T09:00:00+08:00')
    const adminCookie = await runtime.signIn('admin@demo.clinmesh.local')
    const patientId = runtime.createPatient({
      id: 'pat-ext-01',
      name: '张建国',
      birthDate: '1965-04-12',
      nationalId: '110101196504120015',
      phone: '13800138001',
    })
    const srId = runtime.createServiceRequest(patientId, 'sr-lab-01', '2026-08-24T08:30:00+08:00')

    const resolveSystemForCategory = (category: 'laboratory' | 'imaging' | 'pathology' | 'examination') =>
      runtime.identity.resolveSystemActor({
        actorId: expectedSystemActorIdForReportCategory(category),
        epoch: 'epoch-1',
        operation: 'evidence.external-report.ingest',
        resource: 'external-report',
        scenarioRunId: 'run-1',
        workspaceId: 'workspace-demo',
      })

    // 1. System principal category isolation: ris-system cannot ingest laboratory report
    expect(() => runtime.clinicalEvidence.ingestExternalReport({
      context: resolveSystemForCategory('imaging'),
      idempotencyKey: `wrong-actor-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-WRONG-ACTOR',
        patientId,
        category: 'laboratory',
        reportStatus: 'final',
        observations: [{ code: '2823-3', display: '血清钾', status: 'final', valueQuantity: { value: 4.1, unit: 'mmol/L' } }],
      },
    })).toThrow(/lis-system/)

    // 2. Drive feed ingestion via W2-10 createReferenceDiagnosticReportFeedAdapter (final -> duplicate -> conflict -> amended -> corrected -> appended -> entered-in-error)
    const feed = createReferenceDiagnosticReportFeedAdapter({
      defaultSourceSystem: 'lis-main',
      now: () => new Date('2026-08-24T09:00:00+08:00'),
    })
    feed.emitReportRevision({
      action: 'create',
      sourceRevision: 'rev-1',
      payload: {
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-2026-100',
        externalPatientId: 'urn:oid:1.2.156.112605.1.1|110101196504120015',
        serviceRequestId: srId,
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-08-24T09:00:00+08:00',
        conclusionText: '初次终审结果',
        observations: [
          { code: '2823-3', codeSystem: 'http://loinc.org', display: '血清钾', status: 'final', valueQuantity: { value: 4.2, unit: 'mmol/L' } },
        ],
      },
    })
    const batch1 = await feed.pullEvents({ sourceSystem: 'lis-main' })
    expect(batch1.status).toBe('ready')
    if (batch1.status !== 'ready') throw new Error('expected ready')
    const envV1 = batch1.events[0]!
    if (envV1.eventKind !== 'event') throw new Error('expected event envelope')

    const lisActor = resolveSystemForCategory('laboratory')
    const v1Res = runtime.clinicalEvidence.ingestFromDiagnosticReportFeed({
      context: lisActor,
      envelope: envV1,
    })
    expect(v1Res.data.outcome).toBe('created')
    expect(v1Res.data.ingested).toBe(true)
    expect(v1Res.data.acknowledged).toBe(true)
    expect(v1Res.data.diagnosticReportVersion).toBe(1)
    expect(v1Res.data.orphanQueued).toBe(false)
    expect(v1Res.data.receipt?.supersedesReceiptId).toBeNull()
    const drId = v1Res.data.diagnosticReportId!
    const rcpt1Id = v1Res.data.receipt!.receiptId

    // Duplicate delivery (same revision + same payload) -> duplicate, acknowledged, zero extra receipts
    const dupRes = runtime.clinicalEvidence.ingestFromDiagnosticReportFeed({
      context: lisActor,
      envelope: envV1,
      idempotencyKey: `dup-different-cmd-key-${randomUUID()}`,
    })
    expect(dupRes.data.outcome).toBe('duplicate')
    expect(dupRes.data.ingested).toBe(false)
    expect(dupRes.data.acknowledged).toBe(true)
    expect(dupRes.data.receipt?.receiptId).toBe(rcpt1Id)

    // Same idempotency key (rev-1) with DIFFERENT content on diagnostic-report-feed -> ExternalReportIdempotencyConflictError (dead-letter marker)
    let feedConflict: unknown
    try {
      runtime.clinicalEvidence.ingestFromDiagnosticReportFeed({
        context: lisActor,
        envelope: {
          ...envV1,
          messageId: 'msg-conflict-1',
          sequence: 999,
          payload: {
            ...envV1.payload,
            conclusionText: '篡改后内容',
          },
        },
      })
    } catch (error) {
      feedConflict = error
    }
    expect(feedConflict).toBeInstanceOf(ExternalReportIdempotencyConflictError)
    const typedConflict = feedConflict as ExternalReportIdempotencyConflictError
    expect(typedConflict.status).toBe(409)
    expect(typedConflict.code).toBe('EXTERNAL_REPORT_IDEMPOTENCY_CONFLICT')
    expect(typedConflict.details).toMatchObject({
      deadLetterFailureKind: 'idempotency-conflict',
      fillerReportNo: 'LIS-2026-100',
      ingestionChannel: 'diagnostic-report-feed',
      shouldDeadLetter: true,
      sourceRevision: 'rev-1',
      sourceSystem: 'lis-main',
    })

    // Same idempotency key with DIFFERENT status on diagnostic-report-feed -> also conflict
    expect(() => runtime.clinicalEvidence.ingestFromDiagnosticReportFeed({
      context: lisActor,
      envelope: {
        ...envV1,
        messageId: 'msg-conflict-status',
        sequence: 1000,
        payload: {
          ...envV1.payload,
          reportStatus: 'amended',
        },
      },
    })).toThrow(ExternalReportIdempotencyConflictError)

    // Linear post-final revision chain: amended (v2) -> corrected (v3) -> appended (v4) -> entered-in-error (v5)
    runtime.advanceClock('2026-08-24T09:10:00+08:00')
    const v2Res = runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `rev-2-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-2026-100',
        sourceRevision: 'rev-2',
        supersedesSourceRevision: 'rev-1',
        patientId,
        serviceRequestId: srId,
        category: 'laboratory',
        reportStatus: 'amended',
        issuedAt: '2026-08-24T09:10:00+08:00',
        conclusionText: '修订结果',
        observations: [
          { code: '2823-3', codeSystem: 'http://loinc.org', display: '血清钾', status: 'amended', valueQuantity: { value: 5.1, unit: 'mmol/L' } },
        ],
      },
    })
    expect(v2Res.data.outcome).toBe('superseded')
    expect(v2Res.data.diagnosticReportId).toBe(drId)
    expect(v2Res.data.diagnosticReportVersion).toBe(2)
    expect(v2Res.data.receipt?.supersedesReceiptId).toBe(rcpt1Id)
    const rcpt2Id = v2Res.data.receipt!.receiptId

    // Re-delivering v1 AFTER v2 MUST report real chain head v2 in headReceipt
    const dupV1AfterV2 = runtime.clinicalEvidence.ingestFromDiagnosticReportFeed({
      context: lisActor,
      envelope: envV1,
      idempotencyKey: `dup-v1-after-v2-${randomUUID()}`,
    })
    expect(dupV1AfterV2.data.outcome).toBe('duplicate')
    expect(dupV1AfterV2.data.receipt?.receiptId).toBe(rcpt1Id)
    expect(dupV1AfterV2.data.headReceipt?.receiptId).toBe(rcpt2Id)
    expect(dupV1AfterV2.data.headReceipt?.diagnosticReportVersion).toBe(2)

    // Out-of-order late arrival 1: rev-0 (older revision than rev-2) -> stale-ignored, audited, acknowledged: true
    const staleOldRev = runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `stale-rev0-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-2026-100',
        sourceRevision: 'rev-0',
        patientId,
        serviceRequestId: srId,
        category: 'laboratory',
        reportStatus: 'preliminary',
        issuedAt: '2026-08-24T08:50:00+08:00',
        observations: [{ code: '2823-3', display: '血清钾', status: 'preliminary', valueQuantity: { value: 3.9, unit: 'mmol/L' } }],
      },
    })
    expect(staleOldRev.data.outcome).toBe('stale-ignored')
    expect(staleOldRev.data.ingested).toBe(false)
    expect(staleOldRev.data.acknowledged).toBe(true)
    expect(staleOldRev.data.receipt).toBeNull()
    expect(staleOldRev.data.headReceipt?.receiptId).toBe(rcpt2Id)

    // Out-of-order late arrival 2: superseding non-head (rev-1 instead of rev-2) -> stale-ignored, NO branching!
    const staleBranchAttempt = runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `stale-branch-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-2026-100',
        sourceRevision: 'rev-2b',
        supersedesSourceRevision: 'rev-1',
        patientId,
        serviceRequestId: srId,
        category: 'laboratory',
        reportStatus: 'corrected',
        issuedAt: '2026-08-24T09:15:00+08:00',
        observations: [{ code: '2823-3', display: '血清钾', status: 'corrected', valueQuantity: { value: 4.8, unit: 'mmol/L' } }],
      },
    })
    expect(staleBranchAttempt.data.outcome).toBe('stale-ignored')
    expect(staleBranchAttempt.data.acknowledged).toBe(true)

    // Out-of-order late arrival 3: earlier source_issued_at than head (without explicit earlier revision) -> stale-ignored
    const staleEarlierIssued = runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `stale-time-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-2026-100',
        patientId,
        serviceRequestId: srId,
        category: 'laboratory',
        reportStatus: 'amended',
        issuedAt: '2026-08-24T09:05:00+08:00',
        observations: [{ code: '2823-3', display: '血清钾', status: 'amended', valueQuantity: { value: 4.5, unit: 'mmol/L' } }],
      },
    })
    expect(staleEarlierIssued.data.outcome).toBe('stale-ignored')
    expect(staleEarlierIssued.data.acknowledged).toBe(true)

    // Verify stale-ignored audit logs were persisted
    const staleAudits = z.array(auditLogRowSchema).parse(
      runtime.database.driver.prepare(`
        SELECT operation, outcome
        FROM audit_log
        WHERE workspace_id = 'workspace-demo' AND operation = 'evidence.external-report.ingest.stale-ignored'
      `).all(),
    )
    expect(staleAudits.length).toBe(3)
    expect(staleAudits.every(row => row.outcome === 'success')).toBe(true)

    // Continue linear chain: corrected (v3) -> appended (v4) -> entered-in-error (v5)
    runtime.advanceClock('2026-08-24T09:20:00+08:00')
    const v3Res = runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `rev-3-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-2026-100',
        sourceRevision: 'rev-3',
        supersedesSourceRevision: 'rev-2',
        patientId,
        category: 'laboratory',
        reportStatus: 'corrected',
        issuedAt: '2026-08-24T09:20:00+08:00',
        conclusionText: '更正结果',
        observations: [{ code: '2823-3', codeSystem: 'http://loinc.org', display: '血清钾', status: 'corrected', valueQuantity: { value: 5.0, unit: 'mmol/L' } }],
      },
    })
    expect(v3Res.data.diagnosticReportVersion).toBe(3)
    expect(v3Res.data.receipt?.supersedesReceiptId).toBe(rcpt2Id)

    runtime.advanceClock('2026-08-24T09:30:00+08:00')
    const v4Res = runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `rev-4-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-2026-100',
        sourceRevision: 'rev-4',
        patientId,
        category: 'laboratory',
        reportStatus: 'appended',
        issuedAt: '2026-08-24T09:30:00+08:00',
        conclusionText: '补充说明：标本无溶血',
        observations: [{ code: '2823-3', codeSystem: 'http://loinc.org', display: '血清钾', status: 'final', valueQuantity: { value: 5.0, unit: 'mmol/L' } }],
      },
    })
    expect(v4Res.data.diagnosticReportVersion).toBe(4)
    expect(v4Res.data.receipt?.supersedesReceiptId).toBe(v3Res.data.receipt!.receiptId)

    runtime.advanceClock('2026-08-24T09:40:00+08:00')
    const v5Res = runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `rev-5-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-2026-100',
        sourceRevision: 'rev-5',
        patientId,
        category: 'laboratory',
        reportStatus: 'entered-in-error',
        issuedAt: '2026-08-24T09:40:00+08:00',
        conclusionText: '采血标本错误，作废',
        observations: [],
      },
    })
    expect(v5Res.data.diagnosticReportVersion).toBe(5)
    expect(v5Res.data.receipt?.supersedesReceiptId).toBe(v4Res.data.receipt!.receiptId)

    // A retracted (entered-in-error) report chain MUST NOT be silently resurrected by a forward non-retraction revision
    runtime.advanceClock('2026-08-24T09:42:00+08:00')
    expect(() => runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `rev-6-resurrect-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-2026-100',
        sourceRevision: 'rev-6',
        patientId,
        category: 'laboratory',
        reportStatus: 'amended',
        issuedAt: '2026-08-24T09:42:00+08:00',
        conclusionText: '尝试恢复已作废报告',
        observations: [],
      },
    })).toThrow(/entered-in-error/)

    // Administrator cannot read patient clinical FHIR resources (404); responsible doctor verifies v1 is preserved and full 5-version history exists via FHIR R5 HTTP
    const adminVread = await runtime.app.request(`/fhir/R5/DiagnosticReport/${drId}/_history/1`, {
      headers: { cookie: adminCookie },
    })
    expect(adminVread.status).toBe(404)

    const doctorCookieForHistory = await runtime.signIn('doctor@demo.clinmesh.local')
    const vread1 = await runtime.app.request(`/fhir/R5/DiagnosticReport/${drId}/_history/1`, {
      headers: { cookie: doctorCookieForHistory },
    })
    expect(vread1.status).toBe(200)
    const drV1 = fhirResourceSchema.parse(await vread1.json())
    expect(drV1['status']).toBe('final')
    expect(drV1['conclusion']).toBe('初次终审结果')

    const historyRes = await runtime.app.request(`/fhir/R5/DiagnosticReport/${drId}/_history`, {
      headers: { cookie: doctorCookieForHistory },
    })
    expect(historyRes.status).toBe(200)
    const historyBundle = bundleEntrySchema.parse(await historyRes.json())
    expect(historyBundle.entry).toHaveLength(5)

    // 3. Omitted sourceRevision derives SHA-256 including reportStatus; external-evidence-source conflict returns HTTP 409 directly
    const uploadBase = {
      ingestionChannel: 'external-evidence-source' as const,
      sourceSystem: 'outside-hospital-pacs',
      fillerReportNo: 'EXT-CT-001',
      patientId,
      category: 'imaging' as const,
      reportStatus: 'preliminary' as const,
      issuedAt: '2026-08-24T09:45:00+08:00',
      conclusionText: '左肺上叶 6mm 磨玻璃结节',
      observations: [{ code: 'CT-NODULE', display: '肺结节大小', status: 'preliminary' as const, valueQuantity: { value: 6, unit: 'mm' } }],
    }
    const upload1 = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `ext-upload-1-${randomUUID()}`),
      body: JSON.stringify(uploadBase),
    })
    expect(upload1.status).toBe(200)
    const upload1Parsed = ingestExternalReportResponseSchema.parse(await upload1.json())
    expect(upload1Parsed.data.outcome).toBe('created')
    expect(upload1Parsed.data.orphanQueued).toBe(false) // external-evidence-source NEVER enters orphan queue
    const derivedHashRev1 = upload1Parsed.data.receipt!.sourceRevision
    expect(derivedHashRev1).toMatch(/^[a-f0-9]{64}$/)

    // Same payload without sourceRevision -> duplicate
    const upload1Dup = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `ext-upload-1-dup-${randomUUID()}`),
      body: JSON.stringify(uploadBase),
    })
    expect(upload1Dup.status).toBe(200)
    expect(ingestExternalReportResponseSchema.parse(await upload1Dup.json()).data.outcome).toBe('duplicate')

    // Same payload with ONLY reportStatus changed (preliminary -> final) -> different derived SHA-256 revision -> supersedes cleanly!
    runtime.advanceClock('2026-08-24T09:50:00+08:00')
    const upload2 = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `ext-upload-2-${randomUUID()}`),
      body: JSON.stringify({
        ...uploadBase,
        reportStatus: 'final',
        issuedAt: '2026-08-24T09:50:00+08:00',
      }),
    })
    expect(upload2.status).toBe(200)
    const upload2Parsed = ingestExternalReportResponseSchema.parse(await upload2.json())
    expect(upload2Parsed.data.outcome).toBe('superseded')
    expect(upload2Parsed.data.receipt!.sourceRevision).not.toBe(derivedHashRev1)
    expect(upload2Parsed.data.receipt!.supersedesReceiptId).toBe(upload1Parsed.data.receipt!.receiptId)

    // External upload with EXPLICIT sourceRevision hitting conflict -> HTTP 409 with shouldDeadLetter: false
    const extRevConflict1 = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `ext-conf-1-${randomUUID()}`),
      body: JSON.stringify({
        ...uploadBase,
        fillerReportNo: 'EXT-CT-CONFLICT',
        sourceRevision: 'v1',
        reportStatus: 'final',
      }),
    })
    expect(extRevConflict1.status).toBe(200)
    const extRevConflict2 = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `ext-conf-2-${randomUUID()}`),
      body: JSON.stringify({
        ...uploadBase,
        fillerReportNo: 'EXT-CT-CONFLICT',
        sourceRevision: 'v1',
        reportStatus: 'final',
        conclusionText: '外院重复上传但正文被修改',
      }),
    })
    expect(extRevConflict2.status).toBe(409)
    const conflictBody = apiErrorSchema.parse(await extRevConflict2.json())
    expect(conflictBody.error.code).toBe('EXTERNAL_REPORT_IDEMPOTENCY_CONFLICT')

    // 4. cancelled & unknown never post (0 receipts, 0 DiagnosticReports)
    for (const ignoredStatus of ['cancelled', 'unknown'] as const) {
      const ignoredRes = runtime.clinicalEvidence.ingestExternalReport({
        context: lisActor,
        idempotencyKey: `ignored-${ignoredStatus}-${randomUUID()}`,
        body: {
          ingestionChannel: 'diagnostic-report-feed',
          sourceSystem: 'lis-main',
          fillerReportNo: `LIS-IGN-${ignoredStatus}`,
          patientId,
          category: 'laboratory',
          reportStatus: ignoredStatus,
          observations: [],
        },
      })
      expect(ignoredRes.data.outcome).toBe('ignored-status')
      expect(ignoredRes.data.ingested).toBe(false)
      expect(ignoredRes.data.acknowledged).toBe(true)
      expect(ignoredRes.data.receipt).toBeNull()
      expect(ignoredRes.data.diagnosticReportId).toBeNull()
    }
    const ignoredCount = runtime.database.driver.prepare(`
      SELECT COUNT(*) AS count FROM external_report_receipt
      WHERE filler_report_no LIKE 'LIS-IGN-%'
    `).get() as { count: number }
    expect(ignoredCount.count).toBe(0)

    // 5. Orphan queue: ONLY diagnostic-report-feed without serviceRequestId enters orphan queue
    const orphanFeedRes = runtime.clinicalEvidence.ingestExternalReport({
      context: resolveSystemForCategory('pathology'),
      idempotencyKey: `orphan-path-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'pathology-main',
        fillerReportNo: 'PATH-ORPHAN-01',
        patientId,
        category: 'pathology',
        reportStatus: 'final',
        issuedAt: '2026-08-24T09:55:00+08:00',
        conclusionText: '无申请单病理报告',
        observations: [],
      },
    })
    expect(orphanFeedRes.data.orphanQueued).toBe(true)

    const orphanListHttp = await runtime.app.request('/api/his/v1/evidence/external-reports?orphanOnly=true', {
      headers: { cookie: adminCookie },
    })
    expect(orphanListHttp.status).toBe(200)
    const orphanList = listExternalReportReceiptsResponseSchema.parse(await orphanListHttp.json())
    expect(orphanList.orphanCount).toBe(1)
    expect(orphanList.items.map(item => item.fillerReportNo)).toEqual(['PATH-ORPHAN-01'])

    // 6. Patient identity mismatch routes into existing local_ingestion_quarantine (0 receipt rows)
    const quarantineHttp = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `quarantine-mismatch-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'outside-clinic-a',
        fillerReportNo: 'EXT-MISMATCH-01',
        patientRef: {
          externalPatientId: 'OUTSIDE-PAT-999',
          fullName: '张建国',
          birthDate: '1970-01-01',
          nationalId: '110101197001019999',
        },
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      }),
    })
    expect(quarantineHttp.status).toBe(200)
    const quarantineRes = ingestExternalReportResponseSchema.parse(await quarantineHttp.json())
    expect(quarantineRes.data.outcome).toBe('quarantined-patient-mismatch')
    expect(quarantineRes.data.ingested).toBe(false)
    expect(quarantineRes.data.receipt).toBeNull()
    expect(quarantineRes.data.identityCandidate).not.toBeNull()

    const quarantineListHttp = await runtime.app.request('/api/his/v1/identity-quarantine', {
      headers: { cookie: adminCookie },
    })
    expect(quarantineListHttp.status).toBe(200)
    const quarantineList = listIdentityQuarantineResponseSchema.parse(await quarantineListHttp.json())
    expect(quarantineList.items.some(c => c.externalPatientId === 'OUTSIDE-PAT-999')).toBe(true)

    // Unmatched externalPatientId without demographics -> 422 ExternalReportPatientUnmatchedError
    expect(() => runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `unmatched-ext-id-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-NO-PATIENT',
        externalPatientId: 'UNKNOWN-PAT-404',
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      },
    })).toThrow(ExternalReportPatientUnmatchedError)
  })

  it('supports patient-level Clinical Fact Ledger subjects (patient/care-plan/diagnostic-closure), immediate entered-in-error retraction, and FHIR R5 DocumentReference without premature resources', async () => {
    const runtime = await bootMinimalRuntime(cleanups, '2026-08-24T10:00:00+08:00', undefined, {
      includeLongitudinalCare: true,
    })
    const adminCookie = await runtime.signIn('admin@demo.clinmesh.local')
    const doctorCookie = await runtime.signIn('doctor@demo.clinmesh.local')
    const patientId = runtime.createPatient({
      id: 'pat-ledger-01',
      name: '李梅',
      birthDate: '1972-09-15',
      gender: 'female',
    })

    // Ingest v1 final at 10:00 with attached DocumentReference
    const upload1 = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `ledger-v1-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'outside-hospital-b',
        fillerReportNo: 'EXT-LAB-77',
        sourceRevision: 'v1',
        patientId,
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-08-24T10:00:00+08:00',
        conclusionText: '血钾 4.2 mmol/L',
        observations: [
          { code: '2823-3', codeSystem: 'http://loinc.org', display: '血清钾', status: 'final', valueQuantity: { value: 4.2, unit: 'mmol/L' } },
        ],
        documentReference: {
          contentType: 'application/pdf',
          title: '外院检验报告原件.pdf',
          hashSha256: '1'.repeat(64),
          size: 24576,
        },
      }),
    })
    expect(upload1.status).toBe(200)
    const upload1Body = ingestExternalReportResponseSchema.parse(await upload1.json())
    const docRefId = upload1Body.data.documentReferenceId!
    expect(docRefId).toBeTruthy()

    // Ingest v2 amended at 10:30
    runtime.advanceClock('2026-08-24T10:30:00+08:00')
    const upload2 = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `ledger-v2-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'outside-hospital-b',
        fillerReportNo: 'EXT-LAB-77',
        sourceRevision: 'v2',
        patientId,
        category: 'laboratory',
        reportStatus: 'amended',
        issuedAt: '2026-08-24T10:30:00+08:00',
        conclusionText: '复测修订血钾 5.3 mmol/L',
        observations: [
          { code: '2823-3', codeSystem: 'http://loinc.org', display: '血清钾', status: 'amended', valueQuantity: { value: 5.3, unit: 'mmol/L' } },
        ],
      }),
    })
    expect(upload2.status).toBe(200)

    // Ingest v3 entered-in-error retraction at 11:00 (with empty observations)
    runtime.advanceClock('2026-08-24T11:00:00+08:00')
    const upload3 = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `ledger-v3-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'outside-hospital-b',
        fillerReportNo: 'EXT-LAB-77',
        sourceRevision: 'v3',
        patientId,
        category: 'laboratory',
        reportStatus: 'entered-in-error',
        issuedAt: '2026-08-24T11:00:00+08:00',
        observations: [],
      }),
    })
    expect(upload3.status).toBe(200)

    // Check asOf = 10:15 -> v1 active (4.2 mmol/L), subjectKind = patient
    const ledgerT1Res = await runtime.app.request(
      `/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=patient&asOf=${encodeURIComponent('2026-08-24T10:15:00+08:00')}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(ledgerT1Res.status).toBe(200)
    const ledgerT1 = clinicalFactLedgerSchema.parse(await ledgerT1Res.json())
    expect(ledgerT1.subjectKind).toBe('patient')
    expect(ledgerT1.subjectId).toBe(patientId)
    const kT1 = ledgerT1.facts.filter(f => f.itemCode.code === '2823-3')
    expect(kT1).toHaveLength(1)
    expect(kT1[0]!.value.normalizedValue).toEqual({ value: 4.2, unit: 'mmol/L' })
    expect(kT1[0]!.institutionScope).toBe('external')
    expect(kT1[0]!.provenance.sourceSystemId).toBe('outside-hospital-b')

    // Seed real longitudinal subjects (care_plan cp-001 & diagnostic_closure dc-001) resolved via longitudinal-care port
    // and grant doctor care-team access (W3-29 / #999)
    runtime.database.driver.prepare(`
      INSERT INTO diagnostic_closure (
        workspace_id, epoch, closure_id, task_id, patient_id, origin_encounter_id,
        organization_id, owner_role_id, kind, status, contact, release_events_json,
        revision, created_at, updated_at
      ) VALUES (
        'workspace-demo', 'epoch-1', 'dc-001', 'task-dc-001', ?, NULL,
        'organization-clinmesh', 'practitioner-role-outpatient-doctor',
        'external-order-tracking', 'pending-review', 'not-required', '[]',
        1, '2026-08-24T02:00:00.000Z', '2026-08-24T02:00:00.000Z'
      )
    `).run(patientId)
    const carePlanGoals = ['控制电解质稳定']
    runtime.database.driver.transaction(() => {
      runtime.database.driver.prepare(`
        INSERT INTO care_plan (
          workspace_id, epoch, plan_id, fhir_id, patient_id, origin_encounter_id,
          author_role_id, organization_id, status, current_version, effective_at,
          pack_id, pack_version, protocol_id, protocol_version, goals_json
        ) VALUES (
          'workspace-demo', 'epoch-1', 'cp-001', 'cp-001', ?, NULL,
          'practitioner-role-outpatient-doctor', 'organization-clinmesh', 'active', 1, '2026-08-24T02:00:00.000Z',
          'pack-cardiology', '1.0.0', 'proto-electrolyte', '1.0.0', ?
        )
      `).run(patientId, JSON.stringify(carePlanGoals))
      runtime.database.driver.prepare(`
        INSERT INTO care_plan_revision (
          workspace_id, epoch, plan_id, version, snapshot_json, author_role_id, revision_reason, created_at
        ) VALUES (
          'workspace-demo', 'epoch-1', 'cp-001', 1, ?, 'practitioner-role-outpatient-doctor',
          '初始激活随访计划', '2026-08-24T02:00:00.000Z'
        )
      `).run(JSON.stringify({
        planId: 'cp-001',
        version: 1,
        kind: 'activate',
        status: 'active',
        effectiveAt: '2026-08-24T02:00:00.000Z',
        reason: '初始激活随访计划',
        patientId,
        originEncounterId: null,
        subjectKind: 'patient',
        subjectId: patientId,
        organizationId: 'organization-clinmesh',
        authorRoleId: 'practitioner-role-outpatient-doctor',
        attendingRoleId: 'practitioner-role-outpatient-doctor',
        decisionId: 'dec-w2-12-cp-001',
        bindingRevision: 1,
        packId: 'pack-cardiology',
        packVersion: '1.0.0',
        goals: carePlanGoals,
        contentHash: 'b'.repeat(64),
        protocol: {
          id: 'proto-electrolyte',
          version: '1.0.0',
          titleZh: '电解质复测随访方案',
          applicableStageIds: ['stage-1'],
          candidateTimepoints: [{ id: 'tp-1' }],
          abnormalityRules: [{ id: 'abn-1' }],
          escalationThresholds: [{ id: 'esc-1' }],
          exitConditions: [{ id: 'exit-1' }],
          referralConditions: [{ id: 'ref-1' }],
          derivedInputs: [],
          educationNodes: [],
          mandatoryInPersonTimepointIds: [],
        },
      }))
    })()
    const ledgerActorRow = runtime.database.driver.prepare(`
      SELECT actor_id FROM workspace_actor WHERE workspace_id = 'workspace-demo' LIMIT 1
    `).get() as { actor_id: string }
    runtime.database.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id, status,
        readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
        assigned_by_actor_id, assigned_at, ended_at
      ) VALUES
        ('workspace-demo', 'epoch-1', 'cta-w2-12-cp-001', ?, 'care-plan', 'cp-001', 'outpatient-attending', 'organization-clinmesh', NULL, 'practitioner-role-outpatient-doctor', 'active', NULL, 'care-plan-activation', 'CarePlan/cp-001', NULL, ?, '2026-08-24T02:00:00.000Z', NULL),
        ('workspace-demo', 'epoch-1', 'cta-w2-12-dc-001', ?, 'diagnostic-closure', 'dc-001', 'outpatient-attending', 'organization-clinmesh', NULL, 'practitioner-role-outpatient-doctor', 'active', NULL, 'diagnostic-closure-open', 'Task/dc-001', NULL, ?, '2026-08-24T02:00:00.000Z', NULL)
    `).run(patientId, ledgerActorRow.actor_id, patientId, ledgerActorRow.actor_id)

    // Check asOf = 10:45 with subjectKind = care-plan & subjectId = cp-001 -> v2 active (5.3 mmol/L)
    const ledgerT2Res = await runtime.app.request(
      `/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=care-plan&subjectId=cp-001&asOf=${encodeURIComponent('2026-08-24T10:45:00+08:00')}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(ledgerT2Res.status).toBe(200)
    const ledgerT2 = clinicalFactLedgerSchema.parse(await ledgerT2Res.json())
    expect(ledgerT2.subjectKind).toBe('care-plan')
    expect(ledgerT2.subjectId).toBe('cp-001')
    const kT2 = ledgerT2.facts.filter(f => f.itemCode.code === '2823-3')
    expect(kT2).toHaveLength(1)
    expect(kT2[0]!.value.normalizedValue).toEqual({ value: 5.3, unit: 'mmol/L' })
    expect(kT2[0]!.recordStatus).toBe('amended')

    // Check asOf = 11:05 with subjectKind = diagnostic-closure -> old potassium facts immediately revoked!
    const ledgerT3Res = await runtime.app.request(
      `/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=diagnostic-closure&subjectId=dc-001&asOf=${encodeURIComponent('2026-08-24T11:05:00+08:00')}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(ledgerT3Res.status).toBe(200)
    const ledgerT3 = clinicalFactLedgerSchema.parse(await ledgerT3Res.json())
    expect(ledgerT3.subjectKind).toBe('diagnostic-closure')
    expect(ledgerT3.subjectId).toBe('dc-001')
    const kActiveNonError = ledgerT3.facts.filter(f => f.itemCode.code === '2823-3' && f.recordStatus !== 'entered-in-error')
    expect(kActiveNonError).toEqual([])
    const kRetracted = ledgerT3.facts.filter(f => f.itemCode.code === '2823-3' && f.recordStatus === 'entered-in-error')
    expect(kRetracted).toHaveLength(1)
    expect(kRetracted[0]!.relation.supersedesFactId).toBeTruthy()

    // Verify FHIR R5 DocumentReference read, vread, search, source_module ownership, and CapabilityStatement boundaries
    expect(runtime.fhir.readSourceModule({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, 'DocumentReference', docRefId)).toBe('clinical-evidence')
    expect(runtime.fhir.readSourceModule({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, 'DiagnosticReport', upload1Body.data.diagnosticReportId!)).toBe('clinical-evidence')
    expect(runtime.fhir.readSourceModule({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, 'Observation', upload1Body.data.observationIds[0]!)).toBe('clinical-evidence')
    const docRead = await runtime.app.request(`/fhir/R5/DocumentReference/${docRefId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(docRead.status).toBe(200)
    const docResource = fhirResourceSchema.parse(await docRead.json())
    expect(docResource.resourceType).toBe('DocumentReference')
    const r5AttachmentSchema = z.object({
      contentType: z.string().min(1),
      title: z.string().min(1).optional(),
      size: z.number().int().nonnegative().optional(),
      hash: z.never().optional(),
      extension: z.array(z.object({
        url: z.string().url(),
        valueString: z.string().regex(/^[0-9a-f]{64}$/),
      }).strict()).min(1),
    }).strict()
    const docContent = z.array(z.object({ attachment: r5AttachmentSchema }).strict()).parse(docResource['content'])
    expect('hash' in docContent[0]!.attachment).toBe(false)
    expect(docContent[0]!.attachment.hash).toBeUndefined()
    expect(docContent[0]!.attachment.extension).toEqual([{
      url: FHIR_ATTACHMENT_SHA256_EXTENSION_URL,
      valueString: '1'.repeat(64),
    }])
    expect(docResource['identifier']).toEqual([{
      system: 'urn:clinmesh:external-report:external-evidence-source:outside-hospital-b',
      value: 'EXT-LAB-77',
    }])

    const docVread = await runtime.app.request(`/fhir/R5/DocumentReference/${docRefId}/_history/1`, {
      headers: { cookie: doctorCookie },
    })
    expect(docVread.status).toBe(200)

    const docSearch = await runtime.app.request(
      `/fhir/R5/DocumentReference?patient=${encodeURIComponent(`Patient/${patientId}`)}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(docSearch.status).toBe(200)
    const docBundle = bundleEntrySchema.parse(await docSearch.json())
    expect(docBundle.entry?.map(e => e.resource.id)).toContain(docRefId)

    const metadataRes = await runtime.app.request('/fhir/R5/metadata', {
      headers: { cookie: doctorCookie },
    })
    expect(metadataRes.status).toBe(200)
    const cap = capabilityStatementSchema.parse(await metadataRes.json())
    const declaredTypes = cap.rest[0]!.resource?.map(r => r.type) ?? []
    expect(declaredTypes).toContain('DocumentReference')
    expect(declaredTypes).not.toContain('BodyStructure')
    expect(declaredTypes).not.toContain('QuestionnaireResponse')
    expect(declaredTypes).not.toContain('RequestOrchestration')
  })

  it('W5-2a2：人工定锚覆盖双向观察对并补入遗漏对，取代和撤销后不复用旧决定', async () => {
    const packDir = await mkdtemp(join(tmpdir(), 'clinmesh-anchor-operator-'))
    cleanups.push(() => rm(packDir, { force: true, recursive: true }))
    await cp(join(import.meta.dirname, '../disease-packs/coronary-cad'), packDir, { recursive: true })
    const originalPack = readDiseasePackDirectory(packDir)
    await mkdir(join(packDir, 'operators'), { recursive: true })
    const source = `function evaluate(json) {
      const input = JSON.parse(json);
      if ('anchors' in input || 'findingLinks' in input) throw new Error('anchor leaked');
      return JSON.stringify({ kind: 'lesion-correspondence', pairs: [{ from: 'obs-b', to: 'obs-a', relation: 'uncertain' }] });
    }`
    await writeFile(join(packDir, 'operators/lesion.js'), source)
    const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
    const manifest = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(join(packDir, 'manifest.json'), 'utf8')))
    manifest['version'] = 'synthetic-anchor-operator-v1'
    manifest['operators'] = [...originalPack.manifest.operators, { id: 'fixture-lesion', version: 1, entryFile: 'operators/lesion.js', sha256: hash(source), inputCategories: ['examination'], maxInputFacts: 10, params: [], outputKind: 'lesion-correspondence' }]
    await writeFile(join(packDir, 'manifest.json'), JSON.stringify(manifest))
    const files = [...originalPack.checksums, { path: 'operators/lesion.js', sha256: hash(source) }]
    await writeFile(join(packDir, 'checksums.json'), JSON.stringify({ files }))
    const runtime = await bootMinimalRuntime(cleanups, '2026-08-24T12:00:00.001+08:00', [packDir])
    const cookie = await runtime.signIn('doctor@demo.clinmesh.local')
    const actor = await runtime.identity.resolveRequestActor(new Headers({ cookie }), 'GET', '/api/his/v1/catalogs/disease-packs')
    const patientId = runtime.createPatient({ id: 'anchor-patient', name: '合成定锚患者', birthDate: '1960-01-01' })
    for (const suffix of ['a', 'b', 'c', 'd']) {
      runtime.fhir.create(actor, { resourceType: 'Observation', id: `obs-${suffix}`, status: 'final', subject: { reference: `Patient/${patientId}` }, code: { text: '合成结节' } })
      runtime.fhir.create(actor, { resourceType: 'DiagnosticReport', id: `report-${suffix}`, status: 'final', subject: { reference: `Patient/${patientId}` }, code: { text: '合成报告' }, result: [{ reference: `Observation/obs-${suffix}` }] })
    }
    const record = async (from: string, to: string, decision: 'confirmed-same' | 'distinct', supersedesLinkId?: string) => {
      const response = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
        method: 'POST', headers: authedHeaders(cookie, randomUUID()),
        body: JSON.stringify({ bodySiteConceptCode: '44029006', earlierObservationId: `obs-${from}`, laterObservationId: `obs-${to}`, earlierSourceRef: `DiagnosticReport/report-${from}`, laterSourceRef: `DiagnosticReport/report-${to}`, decision, ...(supersedesLinkId === undefined ? {} : { supersedesLinkId }) }),
      })
      expect(response.status).toBe(200)
      return recordClinicalFindingLinkResponseSchema.parse(await response.json()).data.link
    }
    const execute = (asOf = '2026-08-24T13:00:00+08:00') => runtime.clinicalEvidence.executePackOperator({ context: actor, asOf, packId: 'coronary-cad', packVersion: String(manifest['version']), operatorId: 'fixture-lesion', patientId })
    const first = await record('a', 'b', 'confirmed-same')
    await record('c', 'd', 'distinct')
    expect(await execute()).toEqual({ kind: 'lesion-correspondence', pairs: [
      { from: 'obs-b', to: 'obs-a', relation: 'same' },
      { from: 'obs-c', to: 'obs-d', relation: 'different' },
    ] })
    runtime.advanceClock('2026-08-24T12:10:00.001+08:00')
    const second = await record('b', 'a', 'distinct', first.linkId)
    expect(await execute()).toMatchObject({ pairs: [
      { from: 'obs-b', to: 'obs-a', relation: 'different' },
      { from: 'obs-c', to: 'obs-d', relation: 'different' },
    ] })
    runtime.advanceClock('2026-08-24T12:20:00.001+08:00')
    const revoked = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links/${second.linkId}/revoke`, { method: 'POST', headers: authedHeaders(cookie, randomUUID()), body: JSON.stringify({ note: '撤销合成定锚' }) })
    expect(revoked.status).toBe(200)
    expect(await execute()).toEqual({ kind: 'lesion-correspondence', pairs: [
      { from: 'obs-b', to: 'obs-a', relation: 'uncertain' },
      { from: 'obs-c', to: 'obs-d', relation: 'different' },
    ] })
    for (const [asOf, relation] of [
      ['2026-08-24T12:00:00.0006+08:00', 'uncertain'],
      ['2026-08-24T12:00:00.001+08:00', 'same'],
      ['2026-08-24T12:00:00.0016+08:00', 'same'],
      ['2026-08-24T12:10:00.0006+08:00', 'same'],
      ['2026-08-24T12:10:00.001+08:00', 'different'],
      ['2026-08-24T04:10:00.0016Z', 'different'],
      ['2026-08-24T12:20:00.0006+08:00', 'different'],
      ['2026-08-24T12:20:00.001+08:00', 'uncertain'],
      ['2026-08-24T04:20:00.0016Z', 'uncertain'],
    ]) {
      const result = await execute(asOf)
      expect(result.kind, asOf).toBe('lesion-correspondence')
      if (result.kind === 'lesion-correspondence') expect(result.pairs.find(pair => pair.from === 'obs-b' && pair.to === 'obs-a'), asOf).toEqual({ from: 'obs-b', to: 'obs-a', relation })
    }
    expect(await execute('2026-08-24T12:05:00+08:00')).toEqual({ kind: 'lesion-correspondence', pairs: [
      { from: 'obs-b', to: 'obs-a', relation: 'same' },
      { from: 'obs-c', to: 'obs-d', relation: 'different' },
    ] })
    expect(await execute('2026-08-24T11:59:00+08:00')).toEqual({ kind: 'lesion-correspondence', pairs: [
      { from: 'obs-b', to: 'obs-a', relation: 'uncertain' },
    ] })
  })

  it('enforces unordered uniqueness, atomic single-transaction re-adjudication, revocation, and licensed human doctor exclusivity on clinical_finding_link', async () => {
    const runtime = await bootMinimalRuntime(cleanups, '2026-08-24T12:00:00+08:00')
    const adminCookie = await runtime.signIn('admin@demo.clinmesh.local')
    const outpatientDocCookie = await runtime.signIn('doctor@demo.clinmesh.local')
    const inpatientDocCookie = await runtime.signIn('inpatient-doctor@demo.clinmesh.local')
    const nurseCookie = await runtime.signIn('ward-nurse@demo.clinmesh.local')
    const pharmacistCookie = await runtime.signIn('pharmacist@demo.clinmesh.local')
    const patientId = runtime.createPatient({
      id: 'pat-lesion-01',
      name: '王强',
      birthDate: '1960-02-20',
    })

    // Create two cross-period imaging reports with observations & a DocumentReference
    const r1 = ingestExternalReportResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/evidence/external-reports/ingest',
      {
        method: 'POST',
        headers: authedHeaders(adminCookie, `lesion-r1-${randomUUID()}`),
        body: JSON.stringify({
          ingestionChannel: 'external-evidence-source',
          sourceSystem: 'outside-ct-center',
          fillerReportNo: 'CT-2026-01',
          patientId,
          category: 'imaging',
          reportStatus: 'final',
          issuedAt: '2026-02-01T10:00:00+08:00',
          observations: [{ code: 'PULM-NODULE', display: '肺结节', status: 'final', valueQuantity: { value: 6, unit: 'mm' } }],
          documentReference: { contentType: 'application/pdf', title: '2月外院胸部CT.pdf' },
        }),
      },
    )).json())
    const r2 = ingestExternalReportResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/evidence/external-reports/ingest',
      {
        method: 'POST',
        headers: authedHeaders(adminCookie, `lesion-r2-${randomUUID()}`),
        body: JSON.stringify({
          ingestionChannel: 'diagnostic-report-feed',
          sourceSystem: 'ris-main',
          fillerReportNo: 'CT-2026-08',
          patientId,
          category: 'imaging',
          reportStatus: 'final',
          issuedAt: '2026-08-24T11:30:00+08:00',
          observations: [{ code: 'PULM-NODULE', display: '肺结节', status: 'final', valueQuantity: { value: 8, unit: 'mm' } }],
        }),
      },
    )).json())
    const obsEarly = r1.data.observationIds[0]!
    const obsLate = r2.data.observationIds[0]!
    const earlierRef = `DocumentReference/${r1.data.documentReferenceId!}`
    const laterRef = `DiagnosticReport/${r2.data.diagnosticReportId!}`

    // 1. Licensed human outpatient-doctor records active link
    const rec1Http = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(outpatientDocCookie, `fl-rec-1-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obsEarly,
        laterObservationId: obsLate,
        earlierSourceRef: earlierRef,
        laterSourceRef: laterRef,
        decision: 'confirmed-same',
        note: '左肺上叶同一结节由 6mm 增至 8mm',
      }),
    })
    expect(rec1Http.status).toBe(200)
    const rec1 = recordClinicalFindingLinkResponseSchema.parse(await rec1Http.json())
    expect(rec1.data.link.status).toBe('active')
    expect(rec1.data.link.decision).toBe('confirmed-same')
    expect(rec1.data.supersededLink).toBeNull()
    const link1Id = rec1.data.link.linkId

    // 2. Duplicate active link in SAME order -> 409
    const dupSameHttp = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(outpatientDocCookie, `fl-dup-same-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obsEarly,
        laterObservationId: obsLate,
        earlierSourceRef: earlierRef,
        laterSourceRef: laterRef,
        decision: 'distinct',
      }),
    })
    expect(dupSameHttp.status).toBe(409)
    expect(apiErrorSchema.parse(await dupSameHttp.json()).error.code).toBe('FINDING_LINK_ACTIVE_CONFLICT')

    // 3. Duplicate active link in REVERSED order (obsLate, obsEarly) -> ALSO 409!
    const dupRevHttp = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(inpatientDocCookie, `fl-dup-rev-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obsLate,
        laterObservationId: obsEarly,
        earlierSourceRef: laterRef,
        laterSourceRef: earlierRef,
        decision: 'distinct',
      }),
    })
    expect(dupRevHttp.status).toBe(409)
    expect(apiErrorSchema.parse(await dupRevHttp.json()).error.code).toBe('FINDING_LINK_ACTIVE_CONFLICT')

    // 4. Atomic re-adjudication by inpatient-doctor (passing supersedesLinkId, even in reversed order)
    runtime.advanceClock('2026-08-24T12:15:00+08:00')
    const rec2Http = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(inpatientDocCookie, `fl-readj-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obsLate,
        laterObservationId: obsEarly,
        earlierSourceRef: laterRef,
        laterSourceRef: earlierRef,
        decision: 'distinct',
        supersedesLinkId: link1Id,
        note: '薄层重建复核判定为不同肺段结节',
      }),
    })
    expect(rec2Http.status).toBe(200)
    const rec2 = recordClinicalFindingLinkResponseSchema.parse(await rec2Http.json())
    expect(rec2.data.link.status).toBe('active')
    expect(rec2.data.link.decision).toBe('distinct')
    expect(rec2.data.link.supersedesLinkId).toBe(link1Id)
    expect(rec2.data.supersededLink?.linkId).toBe(link1Id)
    expect(rec2.data.supersededLink?.status).toBe('superseded')
    const link2Id = rec2.data.link.linkId

    // status=active query returns only link2; unfiltered query returns both link1 (superseded) and link2 (active); administrator is denied clinical patient browsing
    const adminReadReject = await runtime.app.request(
      `/api/his/v1/patients/${patientId}/finding-links?status=active`,
      { headers: { cookie: adminCookie } },
    )
    expect(adminReadReject.status).toBe(403)
    expect(apiErrorSchema.parse(await adminReadReject.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    const activeList = listClinicalFindingLinksResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/patients/${patientId}/finding-links?status=active`,
      { headers: { cookie: inpatientDocCookie } },
    )).json())
    expect(activeList.activeCount).toBe(1)
    expect(activeList.items.map(i => i.linkId)).toEqual([link2Id])

    const fullList = listClinicalFindingLinksResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/patients/${patientId}/finding-links`,
      { headers: { cookie: outpatientDocCookie } },
    )).json())
    expect(fullList.totalCount).toBe(2)
    expect(fullList.activeCount).toBe(1)
    expect(fullList.items.map(i => ({ id: i.linkId, status: i.status }))).toEqual([
      { id: link1Id, status: 'superseded' },
      { id: link2Id, status: 'active' },
    ])

    // 5. Rejections: non-doctors (administrator, ward-nurse, pharmacist) -> 403
    for (const nonDoctorCookie of [adminCookie, nurseCookie, pharmacistCookie]) {
      const writeReject = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
        method: 'POST',
        headers: authedHeaders(nonDoctorCookie, `fl-non-doc-${randomUUID()}`),
        body: JSON.stringify({
          bodySiteConceptCode: '44029006',
          earlierObservationId: obsEarly,
          laterObservationId: obsLate,
          earlierSourceRef: earlierRef,
          laterSourceRef: laterRef,
          decision: 'distinct',
        }),
      })
      expect(writeReject.status).toBe(403)
      expect(apiErrorSchema.parse(await writeReject.json()).error.code).toBe('ROLE_NOT_ALLOWED')

      const revokeReject = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links/${link2Id}/revoke`, {
        method: 'POST',
        headers: authedHeaders(nonDoctorCookie, `fl-rev-non-doc-${randomUUID()}`),
        body: JSON.stringify({ note: '尝试越权撤销' }),
      })
      expect(revokeReject.status).toBe(403)
      expect(apiErrorSchema.parse(await revokeReject.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    }

    // 6. Rejections: Agent Bearer Grants — BOTH assist AND sandbox evaluation grants MUST be rejected 403!
    const doctorSession = await runtime.identity.resolveSessionContext(new Headers({ cookie: outpatientDocCookie }))
    const adminSession = await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))
    const doctorCtx = { actor: doctorSession.actor }

    const agentClientRes = await runtime.app.request('/api/agent/v1/clients', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `agent-client-${randomUUID()}`),
      body: JSON.stringify({ name: 'lesion-eval-agent' }),
    })
    expect(agentClientRes.status).toBe(200)
    const agentClientId = z.object({ agentClientId: z.string() })
      .loose()
      .parse(await agentClientRes.json())
      .agentClientId

    // Issuing an assist grant with finding-link write operation is rejected at issuance (403)
    const assistWriteGrantRes = await runtime.app.request('/api/agent/v1/grants', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `grant-assist-write-${randomUUID()}`),
      body: JSON.stringify({
        agentClientId,
        operationIds: ['evidence.finding-link.record'],
        practitionerRoleId: doctorCtx.actor.practitionerRoleId,
        purpose: 'assist',
        ttlSeconds: 900,
      }),
    })
    expect(assistWriteGrantRes.status).toBe(403)
    expect(apiErrorSchema.parse(await assistWriteGrantRes.json()).error.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')

    // Issuing a sandbox evaluation grant containing finding-link writes OR external-report ingest is ALSO rejected at issuance (403)
    // because they are registered in HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS!
    for (const blockedOpId of [
      'evidence.finding-link.record',
      'evidence.finding-link.revoke',
      'evidence.external-report.ingest',
    ] as const) {
      const blockedEvalGrantRes = await runtime.app.request('/api/agent/v1/grants', {
        method: 'POST',
        headers: authedHeaders(adminCookie, `grant-eval-blocked-${blockedOpId}-${randomUUID()}`),
        body: JSON.stringify({
          agentClientId,
          operationIds: [blockedOpId],
          practitionerRoleId: blockedOpId === 'evidence.external-report.ingest'
            ? adminSession.actor.practitionerRoleId
            : doctorCtx.actor.practitionerRoleId,
          purpose: 'evaluation',
          ttlSeconds: 900,
        }),
      })
      expect(blockedEvalGrantRes.status, blockedOpId).toBe(403)
      expect(apiErrorSchema.parse(await blockedEvalGrantRes.json()).error.code, blockedOpId)
        .toBe('OPERATION_IDENTITY_NOT_ALLOWED')
    }

    // Issuing a read-only sandbox evaluation grant for evidence.finding-link.list succeeds:
    // agent CAN read finding links, yet CANNOT POST write/revoke (403 OPERATION_NOT_ALLOWED at gateway).
    const evalGrantRes = await runtime.app.request('/api/agent/v1/grants', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `grant-eval-${randomUUID()}`),
      body: JSON.stringify({
        agentClientId,
        operationIds: ['evidence.finding-link.list'],
        practitionerRoleId: doctorCtx.actor.practitionerRoleId,
        purpose: 'evaluation',
        ttlSeconds: 900,
      }),
    })
    expect(evalGrantRes.status).toBe(200)
    const evalGrantToken = z.object({ token: z.string() })
      .loose()
      .parse(await evalGrantRes.json())
      .token

    // Agent CAN read finding links
    const agentListHttp = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      headers: { authorization: `Bearer ${evalGrantToken}` },
    })
    expect(agentListHttp.status).toBe(200)

    // Agent CANNOT record or revoke finding links via HTTP (rejected 403 at gateway)
    const agentRecordHttp = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${evalGrantToken}`,
        'content-type': 'application/json',
        'idempotency-key': `agent-rec-${randomUUID()}`,
      },
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obsEarly,
        laterObservationId: obsLate,
        earlierSourceRef: earlierRef,
        laterSourceRef: laterRef,
        decision: 'confirmed-same',
        supersedesLinkId: link2Id,
      }),
    })
    expect(agentRecordHttp.status).toBe(403)
    expect(apiErrorSchema.parse(await agentRecordHttp.json()).error.code).toBe('OPERATION_NOT_ALLOWED')

    const agentRevokeHttp = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links/${link2Id}/revoke`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${evalGrantToken}`,
        'content-type': 'application/json',
        'idempotency-key': `agent-rev-${randomUUID()}`,
      },
      body: JSON.stringify({ note: 'agent attempt' }),
    })
    expect(agentRevokeHttp.status).toBe(403)
    expect(apiErrorSchema.parse(await agentRevokeHttp.json()).error.code).toBe('OPERATION_NOT_ALLOWED')

    // Defense-in-depth: direct service call with an agent ActorContext is STILL blocked (403 OPERATION_IDENTITY_NOT_ALLOWED)
    const syntheticAgentDoctorCtx = {
      ...doctorCtx.actor,
      actorKind: 'agent' as const,
      agentClientId,
      agentGrantId: 'synthetic-defense-in-depth-grant',
    }
    expect(() => runtime.clinicalEvidence.recordClinicalFindingLink({
      context: syntheticAgentDoctorCtx,
      patientId,
      idempotencyKey: `agent-direct-rec-${randomUUID()}`,
      body: {
        bodySiteConceptCode: '44029006',
        earlierObservationId: obsEarly,
        laterObservationId: obsLate,
        earlierSourceRef: earlierRef,
        laterSourceRef: laterRef,
        decision: 'confirmed-same',
        supersedesLinkId: link2Id,
      },
    })).toThrow(/智能体/)
    expect(() => runtime.clinicalEvidence.revokeClinicalFindingLink({
      context: syntheticAgentDoctorCtx,
      patientId,
      linkId: link2Id,
      idempotencyKey: `agent-direct-rev-${randomUUID()}`,
      body: { note: 'direct agent attempt' },
    })).toThrow(/智能体/)

    // System actor calling finding link write directly -> rejected 403
    const risSystemActor = runtime.identity.resolveSystemActor({
      actorId: 'actor-ris-system',
      epoch: 'epoch-1',
      operation: 'evidence.external-report.ingest',
      resource: 'external-report',
      scenarioRunId: 'run-1',
      workspaceId: 'workspace-demo',
    })
    expect(() => runtime.clinicalEvidence.recordClinicalFindingLink({
      context: risSystemActor,
      patientId,
      idempotencyKey: `sys-fl-${randomUUID()}`,
      body: {
        bodySiteConceptCode: '44029006',
        earlierObservationId: obsEarly,
        laterObservationId: obsLate,
        earlierSourceRef: earlierRef,
        laterSourceRef: laterRef,
        decision: 'confirmed-same',
      },
    })).toThrow(/执业医生/)

    // 7. Licensed human doctor revokes active link, freeing the pair for a fresh active anchor
    runtime.advanceClock('2026-08-24T12:30:00+08:00')
    const revokeHttp = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links/${link2Id}/revoke`, {
      method: 'POST',
      headers: authedHeaders(outpatientDocCookie, `fl-revoke-${randomUUID()}`),
      body: JSON.stringify({ note: 'MDT 复核决定重新评估' }),
    })
    expect(revokeHttp.status).toBe(200)
    const revoked = revokeClinicalFindingLinkResponseSchema.parse(await revokeHttp.json())
    expect(revoked.data.link.status).toBe('revoked')
    expect(revoked.data.link.revokedAt).toBe('2026-08-24T12:30:00+08:00')
    expect(revoked.data.link.revokedByActorId).toBeTruthy()
    expect(revoked.data.link.revokedByPractitionerRoleId).toBeTruthy()

    // Re-creating a fresh active anchor on the same pair now succeeds
    const rec3Http = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(outpatientDocCookie, `fl-rec-3-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obsEarly,
        laterObservationId: obsLate,
        earlierSourceRef: earlierRef,
        laterSourceRef: laterRef,
        decision: 'distinct',
        note: '建议 3 个月后薄层 CT 复查再判',
      }),
    })
    expect(rec3Http.status).toBe(200)
    expect(recordClinicalFindingLinkResponseSchema.parse(await rec3Http.json()).data.link.status).toBe('active')
  })

  it('wires diagnostic-report-feed in clinical-evidence module to kernel InboundReliabilityService (persists receipt/FHIR & routes same-key conflict to idempotency-conflict dead-letter)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-12-inbound-wire-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const nowIso = '2026-12-08T10:00:00.000Z'
    const fullRuntime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: TEST_SECRET,
      cursorSecret: TEST_SECRET,
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      now: () => new Date(nowIso),
      trustedOrigins: [ORIGIN],
    })
    cleanups.push(() => fullRuntime.close())

    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const patientId = `pat-inbound-wire-${randomUUID()}`
    fullRuntime.fhir.forModule('clinical-evidence').create(scope, {
      resourceType: 'Patient',
      id: patientId,
      active: true,
      identifier: [
        { system: 'urn:clinmesh:source-patient:hospital-lis-wired', value: 'LIS-WIRE-PAT-1' },
        { system: 'urn:clinmesh:source-patient:hospital-ris-wired', value: 'RIS-WIRE-PAT-1' },
        { system: 'urn:clinmesh:source-patient:hospital-pathology-wired', value: 'PATH-WIRE-PAT-1' },
      ],
      name: [{ text: '入站联调患者' }],
      gender: 'female',
      birthDate: '1978-05-12',
    })

    // 1. Valid laboratory report pushed through kernel inboundReliability -> clinical-evidence handler (actor-lis-system)
    const labEnvelopeV1 = {
      eventKind: 'event',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
      messageId: 'drf-wire-msg-1',
      sequence: 1,
      occurredAt: '2026-12-08T09:50:00+08:00',
      revision: {
        action: 'create',
        sourceRevision: 'rev-1',
        sourceIssuedAt: '2026-12-08T09:50:00+08:00',
      },
      payload: {
        sourceSystem: 'hospital-lis-wired',
        fillerReportNo: 'LIS-WIRE-001',
        externalPatientId: 'LIS-WIRE-PAT-1',
        category: 'laboratory',
        reportStatus: 'final',
        sourceRevision: 'rev-1',
        issuedAt: '2026-12-08T09:50:00+08:00',
        conclusionText: '心肌酶谱升高',
        observations: [{
          code: '89579-7',
          codeSystem: 'http://loinc.org',
          display: '高敏肌钙蛋白I',
          status: 'final',
          valueQuantity: { value: 42.5, unit: 'ng/L' },
        }],
      },
    }
    const firstIngest = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
      rawPayload: JSON.stringify(labEnvelopeV1),
    })
    expect(firstIngest.outcome).toBe('accepted')
    expect(firstIngest.systemActorId).toBe('actor-lis-system')
    expect(firstIngest.systemRoleCode).toBe('lis-system')

    // Confirm receipt + FHIR DiagnosticReport & Observation were persisted under source_module='clinical-evidence'
    const receiptsAfterFirst = fullRuntime.database.driver.prepare(`
      SELECT receipt_id, diagnostic_report_id, diagnostic_report_version, report_status, service_request_id
      FROM external_report_receipt
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND source_system = 'hospital-lis-wired'
    `).all() as Array<{
      receipt_id: string
      diagnostic_report_id: string
      diagnostic_report_version: number
      report_status: string
      service_request_id: string | null
    }>
    expect(receiptsAfterFirst).toHaveLength(1)
    expect(receiptsAfterFirst[0]!.report_status).toBe('final')
    expect(receiptsAfterFirst[0]!.diagnostic_report_version).toBe(1)
    expect(receiptsAfterFirst[0]!.service_request_id).toBeNull()
    expect(fullRuntime.fhir.readSourceModule(scope, 'DiagnosticReport', receiptsAfterFirst[0]!.diagnostic_report_id))
      .toBe('clinical-evidence')

    const drResource = fullRuntime.fhir.read(scope, 'DiagnosticReport', receiptsAfterFirst[0]!.diagnostic_report_id)
    const obsRef = (drResource.result as Array<{ reference: string }>)[0]!.reference
    const obsId = obsRef.replace('Observation/', '')
    expect(fullRuntime.fhir.readSourceModule(scope, 'Observation', obsId)).toBe('clinical-evidence')

    // 2. Exact duplicate with same messageId & same sequence (both normal push and backfill replay) -> outcome='duplicate', still 1 receipt
    const exactSamePush = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
      rawPayload: JSON.stringify(labEnvelopeV1),
    })
    expect(exactSamePush.outcome).toBe('duplicate')

    const exactSameBackfill = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
      isBackfill: true,
      rawPayload: JSON.stringify(labEnvelopeV1),
    })
    expect(exactSameBackfill.outcome).toBe('duplicate')

    // 2b. Exact duplicate with new messageId/sequence -> outcome='duplicate', still 1 receipt
    const dupEnvelope = {
      ...labEnvelopeV1,
      messageId: 'drf-wire-msg-2-dup',
      sequence: 2,
    }
    const dupIngest = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
      rawPayload: JSON.stringify(dupEnvelope),
    })
    expect(dupIngest.outcome).toBe('duplicate')

    // 3. Same idempotency key (channel, sourceSystem, fillerReportNo, sourceRevision='rev-1') with DIFFERENT content
    //    MUST automatically map ExternalReportIdempotencyConflictError -> W2-11 'idempotency-conflict' dead-letter!
    const secretPayloadMarker = 'TAMPERED-VALUE-SENTINEL-DO-NOT-LEAK-TO-SQLITE'
    const conflictEnvelope = {
      ...labEnvelopeV1,
      messageId: 'drf-wire-msg-3-conflict',
      sequence: 3,
      payload: {
        ...labEnvelopeV1.payload,
        conclusionText: secretPayloadMarker,
        observations: [{
          code: '89579-7',
          codeSystem: 'http://loinc.org',
          display: '高敏肌钙蛋白I',
          status: 'final',
          valueQuantity: { value: 999.9, unit: 'ng/L' },
        }],
      },
    }
    const conflictIngest = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
      rawPayload: JSON.stringify(conflictEnvelope),
    })
    expect(conflictIngest.outcome).toBe('dead-lettered')
    expect(conflictIngest.deadLetter).toBeDefined()
    expect(conflictIngest.deadLetter!.failureKind).toBe('idempotency-conflict')
    expect(conflictIngest.deadLetter!.status).toBe('open')
    expect(conflictIngest.deadLetter!.failureSummary).not.toContain(secretPayloadMarker)

    // 3b. Re-delivering the EXACT SAME (messageId='drf-wire-msg-1', sequence=1) with mutated payload
    //     MUST also route to idempotency-conflict dead-letter BEFORE sequence <= lastSequence duplicate short-circuit!
    const sameSeqSecretMarker = 'SAME-SEQUENCE-TAMPERED-SENTINEL-DO-NOT-LEAK'
    const sameSeqConflictEnvelope = {
      ...labEnvelopeV1,
      payload: {
        ...labEnvelopeV1.payload,
        conclusionText: sameSeqSecretMarker,
        observations: [{
          code: '89579-7',
          codeSystem: 'http://loinc.org',
          display: '高敏肌钙蛋白I',
          status: 'final',
          valueQuantity: { value: 777.7, unit: 'ng/L' },
        }],
      },
    }
    const sameSeqConflictIngest = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
      rawPayload: JSON.stringify(sameSeqConflictEnvelope),
    })
    expect(sameSeqConflictIngest.outcome).toBe('dead-lettered')
    expect(sameSeqConflictIngest.deadLetter).toBeDefined()
    expect(sameSeqConflictIngest.deadLetter!.failureKind).toBe('idempotency-conflict')
    expect(sameSeqConflictIngest.deadLetter!.sourceMessageId).toBe('drf-wire-msg-1')
    expect(sameSeqConflictIngest.deadLetter!.sourceSequence).toBe(1)
    expect(sameSeqConflictIngest.deadLetter!.failureSummary).not.toContain(sameSeqSecretMarker)

    // 4. Subsequent imaging report routed to actor-ris-system succeeds without being blocked by the dead-lettered lab conflict
    const risEnvelope = {
      eventKind: 'event',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-ris-wired',
      messageId: 'drf-wire-ris-1',
      sequence: 1,
      occurredAt: '2026-12-08T09:55:00+08:00',
      payload: {
        sourceSystem: 'hospital-ris-wired',
        fillerReportNo: 'RIS-WIRE-001',
        externalPatientId: 'RIS-WIRE-PAT-1',
        category: 'imaging',
        reportStatus: 'final',
        sourceRevision: 'v1',
        issuedAt: '2026-12-08T09:55:00+08:00',
        conclusionText: '右肺上叶磨玻璃结节 6mm',
        observations: [],
      },
    }
    const risIngest = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-ris-wired',
      rawPayload: JSON.stringify(risEnvelope),
    })
    expect(risIngest.outcome).toBe('accepted')
    expect(risIngest.systemActorId).toBe('actor-ris-system')
    expect(risIngest.systemRoleCode).toBe('ris-system')

    // 5. Pathology report routes to actor-pathology-system / pathology-system and ignores unsynced externalEncounterId safely
    const pathEnvelope = {
      eventKind: 'event',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-pathology-wired',
      messageId: 'drf-wire-path-1',
      sequence: 1,
      occurredAt: '2026-12-08T09:56:00+08:00',
      payload: {
        sourceSystem: 'hospital-pathology-wired',
        fillerReportNo: 'PATH-WIRE-001',
        externalPatientId: 'PATH-WIRE-PAT-1',
        externalEncounterId: 'EXT-ENC-NOT-SYNCED-404',
        category: 'pathology',
        reportStatus: 'final',
        sourceRevision: 'v1',
        issuedAt: '2026-12-08T09:56:00+08:00',
        conclusionText: '肺腺癌（微乳头型）',
        observations: [],
      },
    }
    const pathIngest = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-pathology-wired',
      rawPayload: JSON.stringify(pathEnvelope),
    })
    expect(pathIngest.outcome).toBe('accepted')
    expect(pathIngest.systemActorId).toBe('actor-pathology-system')
    expect(pathIngest.systemRoleCode).toBe('pathology-system')
    const pathReceipt = fullRuntime.database.driver.prepare(`
      SELECT diagnostic_report_id FROM external_report_receipt
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND filler_report_no = 'PATH-WIRE-001'
    `).get() as { diagnostic_report_id: string }
    const pathDr = fullRuntime.fhir.read(scope, 'DiagnosticReport', pathReceipt.diagnostic_report_id)
    expect(pathDr['encounter']).toBeUndefined()

    // 6. Unmatched patient via W2-11 -> patient-unmatched dead-letter
    const unmatchedEnvelope = {
      ...labEnvelopeV1,
      messageId: 'drf-wire-unmatched-4',
      sequence: 4,
      payload: {
        ...labEnvelopeV1.payload,
        fillerReportNo: 'LIS-WIRE-UNMATCHED',
        externalPatientId: 'EXT-PATIENT-UNKNOWN-404',
      },
    }
    const unmatchedIngest = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
      rawPayload: JSON.stringify(unmatchedEnvelope),
    })
    expect(unmatchedIngest.outcome).toBe('dead-lettered')
    expect(unmatchedIngest.deadLetter?.failureKind).toBe('patient-unmatched')

    // 7. Mismatched revision.action ('retract') vs reportStatus ('final') -> dead-lettered cleanly
    const badActionEnvelope = {
      ...labEnvelopeV1,
      messageId: 'drf-wire-bad-action-5',
      sequence: 5,
      revision: {
        action: 'retract',
        sourceRevision: 'rev-2-bad',
        sourceIssuedAt: '2026-12-08T09:57:00+08:00',
      },
      payload: {
        ...labEnvelopeV1.payload,
        sourceRevision: 'rev-2-bad',
        reportStatus: 'final',
        issuedAt: '2026-12-08T09:57:00+08:00',
      },
    }
    const badActionIngest = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
      rawPayload: JSON.stringify(badActionEnvelope),
    })
    expect(badActionIngest.outcome).toBe('dead-lettered')
    expect(badActionIngest.deadLetter?.failureKind).toBe('unsupported-status')

    // 8. Valid v2 then out-of-order late rev-0 -> ignored-stale AND W2-11 cursor advances to sequence 7
    const labEnvelopeV2 = {
      ...labEnvelopeV1,
      messageId: 'drf-wire-msg-6-v2',
      sequence: 6,
      revision: {
        action: 'amend',
        sourceRevision: 'rev-2',
        supersedesSourceRevision: 'rev-1',
        sourceIssuedAt: '2026-12-08T09:58:00+08:00',
      },
      payload: {
        ...labEnvelopeV1.payload,
        sourceRevision: 'rev-2',
        supersedesSourceRevision: 'rev-1',
        reportStatus: 'amended',
        issuedAt: '2026-12-08T09:58:00+08:00',
        conclusionText: '复测修订值',
      },
    }
    const v2Wired = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
      rawPayload: JSON.stringify(labEnvelopeV2),
    })
    expect(v2Wired.outcome).toBe('accepted')

    const staleEnvelope = {
      ...labEnvelopeV1,
      messageId: 'drf-wire-msg-7-stale',
      sequence: 7,
      revision: {
        action: 'create',
        sourceRevision: 'rev-0',
        sourceIssuedAt: '2026-12-08T09:40:00+08:00',
      },
      payload: {
        ...labEnvelopeV1.payload,
        sourceRevision: 'rev-0',
        reportStatus: 'preliminary',
        issuedAt: '2026-12-08T09:40:00+08:00',
        conclusionText: '迟到初稿',
      },
    }
    const staleWired = await fullRuntime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
      rawPayload: JSON.stringify(staleEnvelope),
    })
    expect(staleWired.outcome).toBe('ignored-stale')
    const sourcesAfterStale = fullRuntime.inboundReliability.listSources(scope, {
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-wired',
    })
    expect(sourcesAfterStale.items[0]?.lastSequence).toBe(7)
  })

  it('enforces DocumentReference ownership guards, invalid-status finding-link rejection, zero cross-patient ID leakage, pagination/patient-scope limits, safe attachment URLs, quarantine slug/batchId compliance, and feed encounter matching', async () => {
    const runtime = await bootMinimalRuntime(cleanups, '2026-08-24T13:00:00+08:00')
    const adminCookie = await runtime.signIn('admin@demo.clinmesh.local')
    const doctorCookie = await runtime.signIn('doctor@demo.clinmesh.local')
    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }

    const patientA = runtime.createPatient({
      id: 'pat-sec-alpha',
      name: '患者甲',
      birthDate: '1970-01-01',
      nationalId: '110101197001010011',
    })
    const patientB = runtime.createPatient({
      id: 'pat-sec-beta',
      name: '患者乙',
      birthDate: '1975-02-02',
      nationalId: '110101197502020022',
    })

    // Seed local encounters for both patients (using clinical-evidence-unscoped root fhir in minimal harness)
    runtime.fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'Encounter',
      id: 'enc-sec-alpha',
      status: 'in-progress',
      subject: { reference: `Patient/${patientA}` },
    }))
    runtime.fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'Encounter',
      id: 'enc-sec-beta',
      status: 'in-progress',
      subject: { reference: `Patient/${patientB}` },
    }))
    const srBeta = runtime.createServiceRequest(patientB, 'sr-sec-beta', '2026-08-24T12:00:00+08:00')

    // 1. Create report A v1 with explicit DocumentReference 'doc-shared-guard' and safe https URL
    const repAV1 = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `doc-guard-a1-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-A-01',
        sourceRevision: 'v1',
        patientId: patientA,
        category: 'imaging',
        reportStatus: 'final',
        issuedAt: '2026-08-24T13:00:00+08:00',
        observations: [{ code: 'CT-1', display: '结节', status: 'final', valueQuantity: { value: 5, unit: 'mm' } }],
        documentReference: {
          documentId: 'doc-shared-guard',
          contentType: 'application/pdf',
          title: '患者甲原件v1.pdf',
          url: 'https://pacs.hospital.local/docs/alpha-v1.pdf',
        },
      }),
    })
    expect(repAV1.status).toBe(200)
    const repAV1Body = ingestExternalReportResponseSchema.parse(await repAV1.json())

    // Same report chain v2 updating its OWN doc-shared-guard succeeds
    const repAV2 = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `doc-guard-a2-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-A-01',
        sourceRevision: 'v2',
        patientId: patientA,
        category: 'imaging',
        reportStatus: 'amended',
        issuedAt: '2026-08-24T13:05:00+08:00',
        observations: [{ code: 'CT-1', display: '结节', status: 'amended', valueQuantity: { value: 6, unit: 'mm' } }],
        documentReference: {
          documentId: 'doc-shared-guard',
          contentType: 'application/pdf',
          title: '患者甲原件v2.pdf',
          url: 'urn:clinmesh:doc:alpha-v2',
        },
      }),
    })
    expect(repAV2.status).toBe(200)
    const docAfterV2 = runtime.fhir.read(scope, 'DocumentReference', 'doc-shared-guard')
    expect(docAfterV2.meta?.versionId).toBe('2')

    // Cross-patient documentId collision -> 409 EXTERNAL_REPORT_DOCUMENT_CONFLICT without echoing patientA!
    const crossPatDoc = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `doc-guard-cross-pat-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-B-01',
        sourceRevision: 'v1',
        patientId: patientB,
        category: 'imaging',
        reportStatus: 'final',
        observations: [],
        documentReference: {
          documentId: 'doc-shared-guard',
          contentType: 'application/pdf',
          title: '试图覆盖甲文档.pdf',
        },
      }),
    })
    expect(crossPatDoc.status).toBe(409)
    const crossPatErr = apiErrorSchema.parse(await crossPatDoc.json())
    expect(crossPatErr.error.code).toBe('EXTERNAL_REPORT_DOCUMENT_CONFLICT')
    expect(crossPatErr.error.message).not.toContain(patientA)

    // Cross-report same-patient documentId collision (new report head === undefined) -> 409 EXTERNAL_REPORT_DOCUMENT_CONFLICT
    const crossRptNewDoc = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `doc-guard-cross-rpt-new-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-A-02-OTHER',
        sourceRevision: 'v1',
        patientId: patientA,
        category: 'imaging',
        reportStatus: 'final',
        observations: [],
        documentReference: {
          documentId: 'doc-shared-guard',
          contentType: 'application/pdf',
          title: '同患者跨报告碰撞.pdf',
        },
      }),
    })
    expect(crossRptNewDoc.status).toBe(409)
    expect(apiErrorSchema.parse(await crossRptNewDoc.json()).error.code).toBe('EXTERNAL_REPORT_DOCUMENT_CONFLICT')

    // Cross-report same-patient documentId collision on an EXISTING second report chain (head !== undefined) -> 409
    const repA2V1 = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `doc-guard-a2-init-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-A-02-OTHER',
        sourceRevision: 'v1',
        patientId: patientA,
        category: 'imaging',
        reportStatus: 'final',
        observations: [{ code: 'CT-2', display: '结节2', status: 'final', valueQuantity: { value: 4, unit: 'mm' } }],
      }),
    })
    expect(repA2V1.status).toBe(200)
    const crossRptRevDoc = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `doc-guard-cross-rpt-rev-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-A-02-OTHER',
        sourceRevision: 'v2',
        patientId: patientA,
        category: 'imaging',
        reportStatus: 'amended',
        observations: [],
        documentReference: {
          documentId: 'doc-shared-guard',
          contentType: 'application/pdf',
          title: '已有他链修订尝试劫持文档.pdf',
        },
      }),
    })
    expect(crossRptRevDoc.status).toBe(409)
    expect(apiErrorSchema.parse(await crossRptRevDoc.json()).error.code).toBe('EXTERNAL_REPORT_DOCUMENT_CONFLICT')
    // Confirm original DocumentReference was NEVER overwritten by any conflict attempt
    expect(runtime.fhir.read(scope, 'DocumentReference', 'doc-shared-guard').meta?.versionId).toBe('2')

    // 2. Dangerous attachment URL schemes are rejected with HTTP 400
    const xssDocRes = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `doc-xss-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-XSS-1',
        patientId: patientA,
        category: 'imaging',
        reportStatus: 'final',
        observations: [],
        documentReference: {
          contentType: 'application/pdf',
          title: '恶意链接.pdf',
          url: 'javascript:alert(1)',
        },
      }),
    })
    expect(xssDocRes.status).toBe(400)

    // 3. Cross-patient ServiceRequest, Encounter, and chain-head mismatch errors NEVER leak other patient's ID
    for (const badBody of [
      {
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-LEAK-SR',
        patientId: patientA,
        serviceRequestId: srBeta,
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      },
      {
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-LEAK-ENC',
        patientId: patientA,
        encounterId: 'enc-sec-beta',
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      },
      {
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-A-01',
        sourceRevision: 'v3-cross',
        patientId: patientB,
        category: 'imaging',
        reportStatus: 'amended',
        observations: [],
      },
    ]) {
      const resp = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
        method: 'POST',
        headers: authedHeaders(adminCookie, `leak-check-${randomUUID()}`),
        body: JSON.stringify(badBody),
      })
      expect(resp.status).toBe(409)
      const parsedErr = apiErrorSchema.parse(await resp.json())
      const otherPatient = badBody.patientId === patientA ? patientB : patientA
      expect(parsedErr.error.message).not.toContain(otherPatient)
    }

    // 4. Explicit non-existent patientId NEVER falls back to externalPatientId; conflicting patientId & externalPatientId rejected 409
    const noFallbackRes = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `no-fallback-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-NO-FALLBACK',
        patientId: 'pat-does-not-exist',
        externalPatientId: 'urn:oid:1.2.156.112605.1.1|110101197001010011',
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      }),
    })
    expect(noFallbackRes.status).toBe(422)
    expect(apiErrorSchema.parse(await noFallbackRes.json()).error.code).toBe('EXTERNAL_REPORT_PATIENT_UNMATCHED')

    const conflictingIdsRes = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `conflict-pat-ids-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-pacs-1',
        fillerReportNo: 'RPT-CONFLICT-IDS',
        patientId: patientA,
        externalPatientId: 'urn:oid:1.2.156.112605.1.1|110101197502020022',
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      }),
    })
    expect(conflictingIdsRes.status).toBe(409)
    const conflictIdsErr = apiErrorSchema.parse(await conflictingIdsRes.json())
    expect(conflictIdsErr.error.code).toBe('EXTERNAL_REPORT_PATIENT_MISMATCH')
    expect(conflictIdsErr.error.message).not.toContain(patientB)

    // 5. Quarantine batchId is fixed-length 56 chars (<=128) and 1-char sourceSystem satisfies strictSlugSchema
    const shortSlugLongNo = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `short-slug-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'X',
        fillerReportNo: 'R'.repeat(120),
        patientRef: {
          externalPatientId: 'OUTSIDE-LONG-1',
          fullName: '患者甲',
          birthDate: '1980-01-01',
          nationalId: '110101198001019999',
        },
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      }),
    })
    expect(shortSlugLongNo.status).toBe(200)
    const shortSlugBody = ingestExternalReportResponseSchema.parse(await shortSlugLongNo.json())
    expect(shortSlugBody.data.outcome).toBe('quarantined-patient-mismatch')
    expect(shortSlugBody.data.identityCandidate?.batchId).toMatch(/^ext-rpt-[0-9a-f]{48}$/)
    expect(shortSlugBody.data.identityCandidate?.sourceSystemId).toBe('src-x')

    // 6. ingestFromDiagnosticReportFeed binds matching local encounter and omits cross-patient/unsynced encounters
    const lisActor = runtime.identity.resolveSystemActor({
      actorId: 'actor-lis-system',
      epoch: 'epoch-1',
      operation: 'evidence.external-report.ingest',
      resource: 'external-report',
      scenarioRunId: 'run-1',
      workspaceId: 'workspace-demo',
    })
    const feedMatchingEnc = runtime.clinicalEvidence.ingestFromDiagnosticReportFeed({
      context: lisActor,
      envelope: {
        eventKind: 'event',
        portKey: 'diagnostic-report-feed',
        sourceSystem: 'lis-enc-test',
        messageId: 'msg-enc-match',
        sequence: 1,
        occurredAt: '2026-08-24T13:10:00+08:00',
        payload: {
          sourceSystem: 'lis-enc-test',
          fillerReportNo: 'LIS-ENC-MATCH',
          externalPatientId: 'urn:oid:1.2.156.112605.1.1|110101197001010011',
          externalEncounterId: 'enc-sec-alpha',
          category: 'laboratory',
          reportStatus: 'final',
          observations: [],
        },
      },
    })
    expect(feedMatchingEnc.data.outcome).toBe('created')
    const matchedDr = runtime.fhir.read(scope, 'DiagnosticReport', feedMatchingEnc.data.diagnosticReportId!)
    expect(matchedDr['encounter']).toEqual({ reference: 'Encounter/enc-sec-alpha' })

    const feedOtherPatEnc = runtime.clinicalEvidence.ingestFromDiagnosticReportFeed({
      context: lisActor,
      envelope: {
        eventKind: 'event',
        portKey: 'diagnostic-report-feed',
        sourceSystem: 'lis-enc-test',
        messageId: 'msg-enc-other',
        sequence: 2,
        occurredAt: '2026-08-24T13:11:00+08:00',
        payload: {
          sourceSystem: 'lis-enc-test',
          fillerReportNo: 'LIS-ENC-OTHER',
          externalPatientId: 'urn:oid:1.2.156.112605.1.1|110101197001010011',
          externalEncounterId: 'enc-sec-beta',
          category: 'laboratory',
          reportStatus: 'final',
          observations: [],
        },
      },
    })
    expect(feedOtherPatEnc.data.outcome).toBe('created')
    expect(runtime.fhir.read(scope, 'DiagnosticReport', feedOtherPatEnc.data.diagnosticReportId!)['encounter']).toBeUndefined()

    // Also create an orphan report for patientB so hospital orphanCount > patientA orphanCount
    runtime.clinicalEvidence.ingestFromDiagnosticReportFeed({
      context: lisActor,
      envelope: {
        eventKind: 'event',
        portKey: 'diagnostic-report-feed',
        sourceSystem: 'lis-enc-test',
        messageId: 'msg-orphan-beta',
        sequence: 3,
        occurredAt: '2026-08-24T13:12:00+08:00',
        payload: {
          sourceSystem: 'lis-enc-test',
          fillerReportNo: 'LIS-ORPHAN-BETA',
          externalPatientId: 'urn:oid:1.2.156.112605.1.1|110101197502020022',
          category: 'laboratory',
          reportStatus: 'final',
          observations: [],
        },
      },
    })

    // 7. Pagination & non-admin patient scope on evidence.external-report.list
    const doctorNoPatient = await runtime.app.request('/api/his/v1/evidence/external-reports', {
      headers: { cookie: doctorCookie },
    })
    expect(doctorNoPatient.status).toBe(403)
    expect(apiErrorSchema.parse(await doctorNoPatient.json()).error.code).toBe('PATIENT_SCOPE_REQUIRED')

    const adminAll = listExternalReportReceiptsResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/evidence/external-reports?limit=2&offset=0',
      { headers: { cookie: adminCookie } },
    )).json())
    expect(adminAll.items).toHaveLength(2)
    expect(adminAll.totalCount).toBeGreaterThanOrEqual(5)
    expect(adminAll.orphanCount).toBe(3)

    const doctorForB = listExternalReportReceiptsResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/evidence/external-reports?patientId=${patientB}&limit=1&offset=0`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(doctorForB.items).toHaveLength(1)
    expect(doctorForB.totalCount).toBe(1)
    expect(doctorForB.orphanCount).toBe(1) // Scoped strictly to patientB, NOT hospital-wide 3

    const overLimitReceipts = await runtime.app.request('/api/his/v1/evidence/external-reports?limit=101', {
      headers: { cookie: adminCookie },
    })
    expect(overLimitReceipts.status).toBe(400)

    // 8. Finding link invalid status rejection & zero other-patient ID leak & pagination
    const obsValid = repAV1Body.data.observationIds[0]!
    const obsEnteredInError = runtime.fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'Observation',
      id: 'obs-err-status',
      status: 'entered-in-error',
      code: { text: '作废结节' },
      subject: { reference: `Patient/${patientA}` },
    })).id
    const obsOtherPatient = runtime.fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'Observation',
      id: 'obs-beta-only',
      status: 'final',
      code: { text: '他患结节' },
      subject: { reference: `Patient/${patientB}` },
    })).id

    const invalidStatusLink = await runtime.app.request(`/api/his/v1/patients/${patientA}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(doctorCookie, `fl-invalid-status-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obsValid,
        laterObservationId: obsEnteredInError,
        earlierSourceRef: `DiagnosticReport/${repAV1Body.data.diagnosticReportId!}`,
        laterSourceRef: `DocumentReference/doc-shared-guard`,
        decision: 'confirmed-same',
      }),
    })
    expect(invalidStatusLink.status).toBe(409)
    expect(apiErrorSchema.parse(await invalidStatusLink.json()).error.code).toBe('FINDING_REFERENCE_INVALID_STATUS')

    const crossPatLink = await runtime.app.request(`/api/his/v1/patients/${patientA}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(doctorCookie, `fl-cross-pat-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obsValid,
        laterObservationId: obsOtherPatient,
        earlierSourceRef: `DiagnosticReport/${repAV1Body.data.diagnosticReportId!}`,
        laterSourceRef: `DocumentReference/doc-shared-guard`,
        decision: 'confirmed-same',
      }),
    })
    expect(crossPatLink.status).toBe(409)
    const crossPatLinkErr = apiErrorSchema.parse(await crossPatLink.json())
    expect(crossPatLinkErr.error.code).toBe('FINDING_REFERENCE_PATIENT_MISMATCH')
    expect(crossPatLinkErr.error.message).not.toContain(patientB)

    // Create 2 legitimate cross-period finding links for patientA and verify limit/offset pagination & >100 rejection
    const repAPage1 = ingestExternalReportResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/evidence/external-reports/ingest',
      {
        method: 'POST',
        headers: authedHeaders(adminCookie, `page-rpt-1-${randomUUID()}`),
        body: JSON.stringify({
          ingestionChannel: 'external-evidence-source',
          sourceSystem: 'ext-pacs-1',
          fillerReportNo: 'RPT-A-PAGE-1',
          patientId: patientA,
          category: 'imaging',
          reportStatus: 'final',
          issuedAt: '2026-08-25T10:00:00+08:00',
          observations: [{ code: 'CT-P1', display: '结节P1', status: 'final', valueQuantity: { value: 6, unit: 'mm' } }],
          documentReference: { contentType: 'application/pdf', title: '复查CT-P1.pdf' },
        }),
      },
    )).json())
    const repAPage2 = ingestExternalReportResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/evidence/external-reports/ingest',
      {
        method: 'POST',
        headers: authedHeaders(adminCookie, `page-rpt-2-${randomUUID()}`),
        body: JSON.stringify({
          ingestionChannel: 'external-evidence-source',
          sourceSystem: 'ext-pacs-1',
          fillerReportNo: 'RPT-A-PAGE-2',
          patientId: patientA,
          category: 'imaging',
          reportStatus: 'final',
          issuedAt: '2026-08-26T10:00:00+08:00',
          observations: [{ code: 'CT-P2', display: '结节P2', status: 'final', valueQuantity: { value: 7, unit: 'mm' } }],
        }),
      },
    )).json())
    const obsExtra1 = repAPage1.data.observationIds[0]!
    const obsExtra2 = repAPage2.data.observationIds[0]!
    for (const [idx, [o1, s1, o2, s2]] of [
      [obsValid, `DiagnosticReport/${repAV1Body.data.diagnosticReportId!}`, obsExtra1, `DocumentReference/${repAPage1.data.documentReferenceId!}`],
      [obsExtra1, `DocumentReference/${repAPage1.data.documentReferenceId!}`, obsExtra2, `DiagnosticReport/${repAPage2.data.diagnosticReportId!}`],
    ].entries()) {
      const rec = await runtime.app.request(`/api/his/v1/patients/${patientA}/finding-links`, {
        method: 'POST',
        headers: authedHeaders(doctorCookie, `fl-page-rec-${idx}-${randomUUID()}`),
        body: JSON.stringify({
          bodySiteConceptCode: '44029006',
          earlierObservationId: o1,
          laterObservationId: o2,
          earlierSourceRef: s1,
          laterSourceRef: s2,
          decision: 'distinct',
        }),
      })
      expect(rec.status).toBe(200)
    }

    const page1 = listClinicalFindingLinksResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/patients/${patientA}/finding-links?limit=1&offset=0`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const page2 = listClinicalFindingLinksResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/patients/${patientA}/finding-links?limit=1&offset=1`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(page1.items).toHaveLength(1)
    expect(page1.totalCount).toBe(2)
    expect(page1.activeCount).toBe(2)
    expect(page2.items).toHaveLength(1)
    expect(page2.totalCount).toBe(2)
    expect(page2.items[0]!.linkId).not.toBe(page1.items[0]!.linkId)

    const overLimitLinks = await runtime.app.request(
      `/api/his/v1/patients/${patientA}/finding-links?limit=101`,
      { headers: { cookie: doctorCookie } },
    )
    expect(overLimitLinks.status).toBe(400)
  })

  it('keeps an independent report active in Clinical Fact Ledger when another independent report referencing the same ServiceRequest arrives as entered-in-error or corrected', async () => {
    const runtime = await bootMinimalRuntime(cleanups, '2026-08-24T09:00:00+08:00')
    const doctorCookie = await runtime.signIn('doctor@demo.clinmesh.local')
    const lisActor = runtime.identity.resolveSystemActor({
      actorId: expectedSystemActorIdForReportCategory('laboratory'),
      epoch: 'epoch-1',
      operation: 'evidence.external-report.ingest',
      resource: 'external-report',
      scenarioRunId: 'run-1',
      workspaceId: 'workspace-demo',
    })

    const patientId = runtime.createPatient({
      id: 'pat-shared-sr-indep',
      name: '共享申请单独立报告患者',
      birthDate: '1980-05-12',
      gender: 'male',
      nationalId: '110101198005121234',
    })
    const serviceRequestId = runtime.createServiceRequest(
      patientId,
      'sr-shared-indep-1',
      '2026-08-24T08:30:00+08:00',
    )

    // Report 1 from sourceSystem lis-main (fillerReportNo RPT-MAIN-1) is valid & final
    const r1Body = runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `indep-r1-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'RPT-MAIN-1',
        sourceRevision: '1',
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-08-24T09:10:00+08:00',
        patientId,
        serviceRequestId,
        reportCode: { code: 'LAB-K', display: '电解质检验' },
        conclusionText: '血清钾 4.2 mmol/L',
        observations: [
          {
            code: '2823-3',
            codeSystem: 'http://loinc.org',
            display: '血清钾',
            status: 'final',
            valueQuantity: { value: 4.2, unit: 'mmol/L' },
          },
        ],
      },
    })
    expect(r1Body.data.outcome).toBe('created')
    const validObsId = r1Body.data.observationIds[0]!

    // Report 2 from a different independent source/fillerReportNo references the SAME ServiceRequest
    // and arrives first-time as entered-in-error — MUST NOT retract Report 1's Observation fact!
    runtime.advanceClock('2026-08-24T09:30:00+08:00')
    const r2Body = runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `indep-r2-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-backup',
        fillerReportNo: 'RPT-BACKUP-ERR',
        sourceRevision: '1',
        category: 'laboratory',
        reportStatus: 'entered-in-error',
        issuedAt: '2026-08-24T09:25:00+08:00',
        patientId,
        serviceRequestId,
        reportCode: { code: 'LAB-K', display: '备用渠道误报' },
        observations: [],
      },
    })
    expect(r2Body.data.outcome).toBe('created')

    const ledgerAfterErrRes = await runtime.app.request(
      `/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=patient&asOf=${encodeURIComponent('2026-08-24T09:40:00+08:00')}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(ledgerAfterErrRes.status).toBe(200)
    const ledgerAfterErr = clinicalFactLedgerSchema.parse(await ledgerAfterErrRes.json())
    const validFactAfterErr = ledgerAfterErr.facts.find(f => f.provenance.recordId === validObsId)
    expect(validFactAfterErr).toBeDefined()
    expect(validFactAfterErr?.recordStatus).toBe('final')
    expect(validFactAfterErr?.eligibleForScoringAndRedLine).toBe(true)
    expect(validFactAfterErr?.value.normalizedValue).toEqual({ value: 4.2, unit: 'mmol/L' })

    // Report 3 from yet another independent fillerReportNo references the SAME ServiceRequest
    // and arrives first-time as corrected — MUST NOT supersede Report 1's Observation fact!
    runtime.advanceClock('2026-08-24T10:00:00+08:00')
    const r3Body = runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `indep-r3-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-third',
        fillerReportNo: 'RPT-THIRD-CORR',
        sourceRevision: '1',
        category: 'laboratory',
        reportStatus: 'corrected',
        issuedAt: '2026-08-24T09:55:00+08:00',
        patientId,
        serviceRequestId,
        reportCode: { code: 'LAB-K', display: '第三方更正渠道' },
        observations: [
          {
            code: '2823-3',
            codeSystem: 'http://loinc.org',
            display: '血清钾',
            status: 'amended',
            valueQuantity: { value: 4.6, unit: 'mmol/L' },
          },
        ],
      },
    })
    expect(r3Body.data.outcome).toBe('created')
    const thirdObsId = r3Body.data.observationIds[0]!

    const ledgerAfterCorrRes = await runtime.app.request(
      `/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=patient&asOf=${encodeURIComponent('2026-08-24T10:05:00+08:00')}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(ledgerAfterCorrRes.status).toBe(200)
    const ledgerAfterCorr = clinicalFactLedgerSchema.parse(await ledgerAfterCorrRes.json())
    const validFactAfterCorr = ledgerAfterCorr.facts.find(f => f.provenance.recordId === validObsId)
    const thirdFact = ledgerAfterCorr.facts.find(f => f.provenance.recordId === thirdObsId)
    expect(validFactAfterCorr?.eligibleForScoringAndRedLine).toBe(true)
    expect(validFactAfterCorr?.relation.supersededByFactId).toBeNull()
    expect(thirdFact?.eligibleForScoringAndRedLine).toBe(true)
    expect(thirdFact?.relation.supersedesFactId).toBeNull()
  })

  it('blocks unsafe cross-namespace patient fallback matching when LIS and HIS local IDs or unscoped identifiers collide, and routes strictly via source binding or registered namespace', async () => {
    const runtime = await bootMinimalRuntime(cleanups, '2026-08-24T14:00:00+08:00')
    const adminCookie = await runtime.signIn('admin@demo.clinmesh.local')
    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }

    // Patient A owns local FHIR Patient.id = 'P-COLLIDE-100', HIS MRN = 'P-COLLIDE-100', AND an unscoped identifier 'UNSCOPED-999'
    runtime.fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'Patient',
      id: 'P-COLLIDE-100',
      active: true,
      name: [{ text: '院内甲患者' }],
      gender: 'male',
      birthDate: '1962-03-15',
      identifier: [
        { system: 'urn:hosp:his:mrn', value: 'P-COLLIDE-100' },
        { value: 'UNSCOPED-999' },
        { system: 'urn:oid:1.2.156.112605.1.1', value: '110101196203150011' },
      ],
    }))
    // Patient B is the real owner of LIS ID 'P-COLLIDE-100' once bound, NOT Patient A
    const patientB = runtime.createPatient({
      id: 'pat-his-real-b',
      name: '院内乙患者',
      birthDate: '1988-07-20',
      gender: 'female',
      nationalId: '110101198807200022',
    })

    const lisActor = runtime.identity.resolveSystemActor({
      actorId: 'actor-lis-system',
      epoch: 'epoch-1',
      operation: 'evidence.external-report.ingest',
      resource: 'external-report',
      scenarioRunId: 'run-1',
      workspaceId: 'workspace-demo',
    })

    // 1. Colliding raw externalPatientId === Patient A's local FHIR Patient.id & HIS MRN (no LIS source binding!) -> MUST be rejected 422, ZERO writes to Patient A
    expect(() => runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `collide-raw-id-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-collide',
        fillerReportNo: 'LIS-COLLIDE-001',
        externalPatientId: 'P-COLLIDE-100',
        category: 'laboratory',
        reportStatus: 'final',
        observations: [
          { code: '2823-3', codeSystem: 'http://loinc.org', display: '血清钾', status: 'final', valueQuantity: { value: 6.8, unit: 'mmol/L' } },
        ],
      },
    })).toThrow(ExternalReportPatientUnmatchedError)

    // 2. Unscoped Patient.identifier value (no system) -> MUST be rejected 422, ZERO writes to Patient A
    expect(() => runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `collide-unscoped-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-collide',
        fillerReportNo: 'LIS-COLLIDE-002',
        externalPatientId: 'UNSCOPED-999',
        category: 'laboratory',
        reportStatus: 'final',
        observations: [
          { code: '2823-3', codeSystem: 'http://loinc.org', display: '血清钾', status: 'final', valueQuantity: { value: 6.9, unit: 'mmol/L' } },
        ],
      },
    })).toThrow(ExternalReportPatientUnmatchedError)

    // 3. Raw 18-digit national ID WITHOUT registered namespace system -> MUST be rejected 422
    expect(() => runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `collide-raw-ni-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-collide',
        fillerReportNo: 'LIS-COLLIDE-003',
        externalPatientId: '110101196203150011',
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      },
    })).toThrow(ExternalReportPatientUnmatchedError)

    // Verify ZERO Observations, DiagnosticReports, or receipts were written under Patient A!
    expect(runtime.fhir.searchAll(scope, 'Observation', new URLSearchParams({ patient: 'Patient/P-COLLIDE-100' }))).toEqual([])
    expect(runtime.fhir.searchAll(scope, 'DiagnosticReport', new URLSearchParams({ patient: 'Patient/P-COLLIDE-100' }))).toEqual([])
    const receiptsForA = runtime.database.driver.prepare(`
      SELECT COUNT(*) AS count FROM external_report_receipt WHERE patient_id = 'P-COLLIDE-100'
    `).get() as { count: number }
    expect(receiptsForA.count).toBe(0)

    // 4. Establish a confirmed source binding for (lis-collide, P-COLLIDE-100) -> Patient B via identity quarantine merge
    const quarantineFirst = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: authedHeaders(adminCookie, `collide-quarantine-${randomUUID()}`),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'lis-collide',
        fillerReportNo: 'LIS-COLLIDE-QUAR-1',
        patientRef: {
          externalPatientId: 'P-COLLIDE-100',
          fullName: '院内乙患者',
          birthDate: '1988-07-20',
          nationalId: '110101198807209999', // differs -> quarantined for manual review
        },
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      }),
    })
    expect(quarantineFirst.status).toBe(200)
    const quarantinedCandidate = ingestExternalReportResponseSchema.parse(await quarantineFirst.json()).data.identityCandidate!
    expect(quarantinedCandidate.resolutionStatus).toBe('rejected-distinct')

    // Confirm a legitimate source binding row in local_ingestion_quarantine pointing (lis-collide, P-COLLIDE-100) -> patientB
    runtime.database.driver.prepare(`
      UPDATE local_ingestion_quarantine
      SET resolution_status = 'confirmed-merged', target_patient_id = ?
      WHERE candidate_id = ?
    `).run(patientB, quarantinedCandidate.candidateId)

    // Now the colliding LIS ID 'P-COLLIDE-100' resolves strictly to Patient B, NEVER Patient A!
    const boundRes = runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `collide-bound-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-collide',
        fillerReportNo: 'LIS-COLLIDE-BOUND-1',
        externalPatientId: 'P-COLLIDE-100',
        category: 'laboratory',
        reportStatus: 'final',
        observations: [
          { code: '2823-3', codeSystem: 'http://loinc.org', display: '血清钾', status: 'final', valueQuantity: { value: 4.0, unit: 'mmol/L' } },
        ],
      },
    })
    expect(boundRes.data.outcome).toBe('created')
    expect(boundRes.data.receipt?.patientId).toBe(patientB)
    expect(runtime.fhir.searchAll(scope, 'Observation', new URLSearchParams({ patient: 'Patient/P-COLLIDE-100' }))).toEqual([])
    expect(runtime.fhir.searchAll(scope, 'Observation', new URLSearchParams({ patient: `Patient/${patientB}` }))).toHaveLength(1)

    // 5. Ambiguous registered namespace (two patients share same (system, value)) -> rejected fail-closed!
    runtime.fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'Patient',
      id: 'pat-dup-ni-1',
      active: true,
      name: [{ text: '重复身份证一' }],
      birthDate: '1970-05-05',
      identifier: [{ system: 'urn:oid:1.2.156.112605.1.1', value: '110101197005059999' }],
    }))
    runtime.fhir.create(scope, fhirResourceSchema.parse({
      resourceType: 'Patient',
      id: 'pat-dup-ni-2',
      active: true,
      name: [{ text: '重复身份证二' }],
      birthDate: '1970-05-05',
      identifier: [{ system: 'urn:oid:1.2.156.112605.1.1', value: '110101197005059999' }],
    }))
    expect(() => runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `collide-ambig-ni-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-collide',
        fillerReportNo: 'LIS-COLLIDE-AMBIG',
        externalPatientId: 'urn:oid:1.2.156.112605.1.1|110101197005059999',
        category: 'laboratory',
        reportStatus: 'final',
        observations: [],
      },
    })).toThrow(ExternalReportPatientUnmatchedError)
  })

  it('retires replaced observations on corrected replacement reports while keeping appended facts active, and excludes future-effective observations at earlier asOf', async () => {
    const runtime = await bootMinimalRuntime(cleanups, '2026-08-24T09:00:00+08:00')
    const doctorCookie = await runtime.signIn('doctor@demo.clinmesh.local')
    const lisActor = runtime.identity.resolveSystemActor({
      actorId: 'actor-lis-system',
      epoch: 'epoch-1',
      operation: 'evidence.external-report.ingest',
      resource: 'external-report',
      scenarioRunId: 'run-1',
      workspaceId: 'workspace-demo',
    })
    const patientId = runtime.createPatient({
      id: 'pat-corr-replace-01',
      name: '更正替换回归患者',
      birthDate: '1975-06-06',
    })

    // v1 final at 09:00 reports WRONG code A (2823-3 potassium 6.5)
    runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `corr-v1-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-CORR-SWAP-01',
        sourceRevision: 'v1',
        patientId,
        category: 'laboratory',
        reportStatus: 'final',
        effectiveAt: '2026-08-24T08:30:00+08:00',
        issuedAt: '2026-08-24T09:00:00+08:00',
        observations: [
          { code: '2823-3', codeSystem: 'http://loinc.org', display: '血清钾', status: 'final', valueQuantity: { value: 6.5, unit: 'mmol/L' } },
        ],
      },
    })

    // v2 corrected at 10:00 replaces with code B (2160-0 creatinine 96)
    runtime.advanceClock('2026-08-24T10:00:00+08:00')
    runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `corr-v2-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-CORR-SWAP-01',
        sourceRevision: 'v2',
        patientId,
        category: 'laboratory',
        reportStatus: 'corrected',
        effectiveAt: '2026-08-24T08:30:00+08:00',
        issuedAt: '2026-08-24T10:00:00+08:00',
        observations: [
          { code: '2160-0', codeSystem: 'http://loinc.org', display: '血清肌酐', status: 'corrected', valueQuantity: { value: 96, unit: 'umol/L' } },
        ],
      },
    })

    // v3 appended at 11:00 appends code C (13457-7 LDL-C 2.9) -> MUST preserve v2 creatinine!
    runtime.advanceClock('2026-08-24T11:00:00+08:00')
    runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `corr-v3-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-CORR-SWAP-01',
        sourceRevision: 'v3',
        patientId,
        category: 'laboratory',
        reportStatus: 'appended',
        effectiveAt: '2026-08-24T08:30:00+08:00',
        issuedAt: '2026-08-24T11:00:00+08:00',
        observations: [
          { code: '13457-7', codeSystem: 'http://loinc.org', display: 'LDL-C', status: 'final', valueQuantity: { value: 2.9, unit: 'mmol/L' } },
        ],
      },
    })

    // Also ingest a report issued/received at 11:00 whose effectiveAt is 14:00 (future relative to 11:30!)
    runtime.clinicalEvidence.ingestExternalReport({
      context: lisActor,
      idempotencyKey: `future-eff-${randomUUID()}`,
      body: {
        ingestionChannel: 'diagnostic-report-feed',
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-FUTURE-EFF-01',
        sourceRevision: 'v1',
        patientId,
        category: 'laboratory',
        reportStatus: 'final',
        effectiveAt: '2026-08-24T14:00:00+08:00',
        issuedAt: '2026-08-24T11:00:00+08:00',
        observations: [
          { code: '2951-2', codeSystem: 'http://loinc.org', display: '血清钠', status: 'final', valueQuantity: { value: 141, unit: 'mmol/L' } },
        ],
      },
    })

    const readLedger = async (asOf: string) => clinicalFactLedgerSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=patient&asOf=${encodeURIComponent(asOf)}`,
        { headers: { cookie: doctorCookie } },
      )).json(),
    )

    // Before v2 (09:30): wrong code A (2823-3) is active & eligible
    const ledgerT1 = await readLedger('2026-08-24T09:30:00+08:00')
    expect(ledgerT1.facts.filter(f => f.eligibleForScoringAndRedLine).map(f => f.itemCode.code)).toEqual(['2823-3'])

    // After v2 corrected (10:30): code A (2823-3) is retired (no active non-error / eligible fact), ONLY code B (2160-0) is active!
    const ledgerT2 = await readLedger('2026-08-24T10:30:00+08:00')
    expect(ledgerT2.facts.filter(f => f.eligibleForScoringAndRedLine).map(f => f.itemCode.code)).toEqual(['2160-0'])
    expect(ledgerT2.facts.filter(f => f.itemCode.code === '2823-3' && f.recordStatus !== 'entered-in-error')).toEqual([])

    // After v3 appended (11:30): BOTH code B (2160-0) AND appended code C (13457-7) are active; future-effective 2951-2 (14:00) is EXCLUDED!
    const ledgerT3 = await readLedger('2026-08-24T11:30:00+08:00')
    expect(ledgerT3.facts.filter(f => f.eligibleForScoringAndRedLine).map(f => f.itemCode.code).toSorted())
      .toEqual(['13457-7', '2160-0'])

    // At 14:00: future-effective 2951-2 becomes visible & eligible
    const ledgerT4 = await readLedger('2026-08-24T14:00:00+08:00')
    expect(ledgerT4.facts.filter(f => f.eligibleForScoringAndRedLine).map(f => f.itemCode.code).toSorted())
      .toEqual(['13457-7', '2160-0', '2951-2'])
  })

  it('rejects clinical_finding_link when observation does not belong to the specified DiagnosticReport or DocumentReference, or when both observations belong to the same report', async () => {
    const runtime = await bootMinimalRuntime(cleanups, '2026-08-24T15:00:00+08:00')
    const adminCookie = await runtime.signIn('admin@demo.clinmesh.local')
    const doctorCookie = await runtime.signIn('doctor@demo.clinmesh.local')
    const patientId = runtime.createPatient({
      id: 'pat-fl-membership-01',
      name: '定锚来源归属验证患者',
      birthDate: '1966-08-08',
    })

    // Report 1 has TWO observations (obs1a, obs1b) + DocumentReference doc1
    const r1 = ingestExternalReportResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/evidence/external-reports/ingest',
      {
        method: 'POST',
        headers: authedHeaders(adminCookie, `fl-mem-r1-${randomUUID()}`),
        body: JSON.stringify({
          ingestionChannel: 'external-evidence-source',
          sourceSystem: 'pacs-a',
          fillerReportNo: 'CT-MEM-01',
          patientId,
          category: 'imaging',
          reportStatus: 'final',
          issuedAt: '2026-03-01T10:00:00+08:00',
          observations: [
            { code: 'PULM-NODULE-1', display: '右肺上叶结节', status: 'final', valueQuantity: { value: 6, unit: 'mm' } },
            { code: 'PULM-NODULE-2', display: '左肺下叶结节', status: 'final', valueQuantity: { value: 4, unit: 'mm' } },
          ],
          documentReference: { contentType: 'application/pdf', title: '3月胸部CT.pdf' },
        }),
      },
    )).json())
    // Report 2 has ONE observation (obs2) + DocumentReference doc2
    const r2 = ingestExternalReportResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/evidence/external-reports/ingest',
      {
        method: 'POST',
        headers: authedHeaders(adminCookie, `fl-mem-r2-${randomUUID()}`),
        body: JSON.stringify({
          ingestionChannel: 'external-evidence-source',
          sourceSystem: 'pacs-a',
          fillerReportNo: 'CT-MEM-02',
          patientId,
          category: 'imaging',
          reportStatus: 'final',
          issuedAt: '2026-08-01T10:00:00+08:00',
          observations: [
            { code: 'PULM-NODULE-1', display: '右肺上叶结节', status: 'final', valueQuantity: { value: 8, unit: 'mm' } },
          ],
          documentReference: { contentType: 'application/pdf', title: '8月胸部CT.pdf' },
        }),
      },
    )).json())
    // Report 3 is an unrelated report of the SAME patient
    const r3 = ingestExternalReportResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/evidence/external-reports/ingest',
      {
        method: 'POST',
        headers: authedHeaders(adminCookie, `fl-mem-r3-${randomUUID()}`),
        body: JSON.stringify({
          ingestionChannel: 'external-evidence-source',
          sourceSystem: 'pacs-a',
          fillerReportNo: 'CT-MEM-UNRELATED',
          patientId,
          category: 'imaging',
          reportStatus: 'final',
          issuedAt: '2026-08-15T10:00:00+08:00',
          observations: [],
          documentReference: { contentType: 'application/pdf', title: '无关报告.pdf' },
        }),
      },
    )).json())

    const obs1a = r1.data.observationIds[0]!
    const obs1b = r1.data.observationIds[1]!
    const obs2 = r2.data.observationIds[0]!
    const dr1Ref = `DiagnosticReport/${r1.data.diagnosticReportId!}`
    const doc1Ref = `DocumentReference/${r1.data.documentReferenceId!}`
    const dr2Ref = `DiagnosticReport/${r2.data.diagnosticReportId!}`
    const doc2Ref = `DocumentReference/${r2.data.documentReferenceId!}`
    const unrelatedDrRef = `DiagnosticReport/${r3.data.diagnosticReportId!}`
    const unrelatedDocRef = `DocumentReference/${r3.data.documentReferenceId!}`

    // 1. Unrelated DiagnosticReport on earlier side -> 409 FINDING_SOURCE_MEMBERSHIP_MISMATCH
    const badDrRes = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(doctorCookie, `fl-bad-dr-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obs1a,
        laterObservationId: obs2,
        earlierSourceRef: unrelatedDrRef,
        laterSourceRef: dr2Ref,
        decision: 'confirmed-same',
      }),
    })
    expect(badDrRes.status).toBe(409)
    expect(apiErrorSchema.parse(await badDrRes.json()).error.code).toBe('FINDING_SOURCE_MEMBERSHIP_MISMATCH')

    // 2. Unrelated DocumentReference on later side -> 409 FINDING_SOURCE_MEMBERSHIP_MISMATCH
    const badDocRes = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(doctorCookie, `fl-bad-doc-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obs1a,
        laterObservationId: obs2,
        earlierSourceRef: doc1Ref,
        laterSourceRef: unrelatedDocRef,
        decision: 'confirmed-same',
      }),
    })
    expect(badDocRes.status).toBe(409)
    expect(apiErrorSchema.parse(await badDocRes.json()).error.code).toBe('FINDING_SOURCE_MEMBERSHIP_MISMATCH')

    // 3. Swapped sources (obs1a paired with dr2Ref, obs2 paired with dr1Ref) -> 409 FINDING_SOURCE_MEMBERSHIP_MISMATCH
    const swappedRes = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(doctorCookie, `fl-swap-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obs1a,
        laterObservationId: obs2,
        earlierSourceRef: dr2Ref,
        laterSourceRef: dr1Ref,
        decision: 'confirmed-same',
      }),
    })
    expect(swappedRes.status).toBe(409)
    expect(apiErrorSchema.parse(await swappedRes.json()).error.code).toBe('FINDING_SOURCE_MEMBERSHIP_MISMATCH')

    // 4. Two observations from the EXACT SAME report via same DiagnosticReport -> 409 FINDING_LINK_SAME_REPORT_CONFLICT
    const sameDrRes = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(doctorCookie, `fl-same-dr-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obs1a,
        laterObservationId: obs1b,
        earlierSourceRef: dr1Ref,
        laterSourceRef: dr1Ref,
        decision: 'distinct',
      }),
    })
    expect(sameDrRes.status).toBe(409)
    expect(apiErrorSchema.parse(await sameDrRes.json()).error.code).toBe('FINDING_LINK_SAME_REPORT_CONFLICT')

    // 5. Two observations from the EXACT SAME report where one cites DiagnosticReport/dr1 and the other cites DocumentReference/doc1 -> ALSO 409 FINDING_LINK_SAME_REPORT_CONFLICT!
    const sameExamMixedRefRes = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(doctorCookie, `fl-same-mixed-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obs1a,
        laterObservationId: obs1b,
        earlierSourceRef: dr1Ref,
        laterSourceRef: doc1Ref,
        decision: 'distinct',
      }),
    })
    expect(sameExamMixedRefRes.status).toBe(409)
    expect(apiErrorSchema.parse(await sameExamMixedRefRes.json()).error.code).toBe('FINDING_LINK_SAME_REPORT_CONFLICT')

    // 6. Valid cross-period link (obs1a from doc1Ref -> obs2 from doc2Ref) succeeds!
    const validRes = await runtime.app.request(`/api/his/v1/patients/${patientId}/finding-links`, {
      method: 'POST',
      headers: authedHeaders(doctorCookie, `fl-valid-${randomUUID()}`),
      body: JSON.stringify({
        bodySiteConceptCode: '44029006',
        earlierObservationId: obs1a,
        laterObservationId: obs2,
        earlierSourceRef: doc1Ref,
        laterSourceRef: doc2Ref,
        decision: 'confirmed-same',
      }),
    })
    expect(validRes.status).toBe(200)
  })
})
