import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getSystemMessageText,
} from '@earendil-works/pi-ai'
import {
  agentActionApproveResponseSchema,
  agentActionListResponseSchema,
  agentActionProposeResponseSchema,
  agentWriteApprovalReadResponseSchema,
  agentWriteApprovalUpdateResponseSchema,
} from '@clinmesh/contracts/agent-actions'
import {
  agentSessionDetailSchema,
  LLM_RUNTIME_HEADERS,
} from '@clinmesh/contracts/agent-sessions'
import { listCareTeamAssignmentsResponseSchema } from '@clinmesh/contracts/care-team'
import { adoptClinicalChangesetResponseSchema, readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { ambientSessionSchema } from '@clinmesh/contracts/voice'
import { AmbientRepository } from '../src/modules/voice/infra/ambient-repository.ts'
import {
  PRACTITIONER_ROLE_HEADER,
  apiErrorSchema,
  clinicalCatalogSchema,
  doctorCaseDetailSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import {
  commandReceiptLookupSchema,
  getHisOperation,
  hisOperationCatalog,
} from '@clinmesh/contracts/his-operations'
import {
  createDefaultDeploymentPolicy,
  type DeploymentPolicy,
} from '@clinmesh/contracts/runtime-assembly'
import {
  createStaffAccountResponseSchema,
  staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { CustomMockResponder } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import {
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  AuditQuery,
  DEFAULT_ENABLED_MODULE_IDS,
  WorkspaceRepository,
  bindInProcessDelegatedSessionRequest,
  type ActorContext,
} from '../src/kernel/index.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import {
  createOperationClient,
  createProductionHisToolsBundle,
} from '../src/modules/agent-runtime/index.ts'
import {
  BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
  IDENTITY_PORT,
  provisionWorkspaceSystemActors,
  type BetterAuthPasswordHasher,
} from '../src/modules/identity/index.ts'
import {
  persona,
  startConsultationCase,
  StubSyntheaProvider,
} from './fixtures/consultation.ts'
import {
  commandHeaders,
  createTriagedCase,
  signIn,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const ORIGIN = 'http://localhost'
const DEMO_PASSWORD = 'Synthetic-Demo-Password-2026!'
const TARGET_MIGRATION = '0152_clinician-assistant-actor.sql'

const FAST_TEST_PASSWORD_HASHER: BetterAuthPasswordHasher = {
  hash: async password => `test-hash:${password}`,
  verify: async ({ hash, password }) => hash === `test-hash:${password}`,
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const consultationPersonaProvider: JsonChatCompletionsProvider = {
  async completeJson(input) {
    if (input.model === 'synthetic-consultation') {
      return {
        content: JSON.stringify({ reply: '头晕断断续续一周了，晨起站立时明显，无胸痛气促。' }),
        model: 'synthetic-consultation',
      }
    }
    return {
      content: JSON.stringify(persona),
      model: 'synthetic-persona',
    }
  },
}

async function createManagedRuntime(options: {
  readonly mockResponder?: CustomMockResponder
  readonly enabledModules?: NonNullable<Parameters<typeof createClinMeshRuntime>[0]['enabledModules']>
  readonly now?: () => Date
  readonly deploymentPolicy?: Partial<DeploymentPolicy>
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-9-'))
  const databasePath = join(dir, 'clinmesh.sqlite')
  const runtimeAssemblyPath = join(dir, 'runtime-assembly.json')
  const enabledModules: NonNullable<Parameters<typeof createClinMeshRuntime>[0]['enabledModules']> =
    options.enabledModules ?? [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal']
  const runtime = await createClinMeshRuntime({
    authBaseUrl: ORIGIN,
    authSecret: 'synthetic-w3-9-auth-secret-32-bytes-minimum',
    chatCompletionsProvider: consultationPersonaProvider,
    consultationModel: 'synthetic-consultation',
    cursorSecret: 'synthetic-w3-9-cursor-secret-32-bytes-minimum',
    dataGovernance: { runtimeAssemblyPath },
    databasePath,
    demoPassword: DEMO_PASSWORD,
    ...(options.deploymentPolicy === undefined
      ? {}
      : {
          deploymentPolicy: {
            ...createDefaultDeploymentPolicy('sandbox'),
            ...options.deploymentPolicy,
          },
        }),
    enabledModules,
    migrationMode: 'apply',
    ...(options.mockResponder === undefined ? {} : { mockResponder: options.mockResponder }),
    mockTokensPerSecond: 10_000,
    ...(options.now === undefined ? {} : { now: options.now }),
    outboxRetryDelayMs: 0,
    patientPersonaModel: 'synthetic-persona',
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [ORIGIN],
  })
  cleanups.push(async () => {
    await runtime.close()
    await rm(dir, { force: true, recursive: true })
  })
  return { dir, databasePath, runtime }
}

async function waitForSessionIdle(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  sessionId: string,
  cookie: string,
  practitionerRoleId?: string,
): Promise<z.infer<typeof agentSessionDetailSchema>> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const res = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      headers: {
        cookie,
        ...(practitionerRoleId === undefined ? {} : { [PRACTITIONER_ROLE_HEADER]: practitionerRoleId }),
      },
    })
    expect(res.status).toBe(200)
    const detail = agentSessionDetailSchema.parse(await res.json())
    if (detail.session.status === 'idle' || detail.session.status === 'error') {
      return detail
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for assistant session ${sessionId} to finish`)
}

async function setApprovalModes(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  adminCookie: string,
  operations: Record<string, 'per-item' | 'batch' | 'auto'>,
) {
  const readRes = await runtime.app.request('/api/his/v1/admin/agent-write-approval', {
    headers: {
      cookie: adminCookie,
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    },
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

function getLatestSessionIdForEmail(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  email: string,
): string {
  const row = z.object({ id: z.string().min(1) }).parse(
    runtime.database.driver.prepare(`
      SELECT s.id
      FROM session AS s
      JOIN user AS u ON u.id = s.user_id
      WHERE LOWER(u.email) = LOWER(?)
      ORDER BY s.created_at DESC
      LIMIT 1
    `).get(email),
  )
  return row.id
}

async function claimTriagedOutpatientCase(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  input: {
    readonly cookie: string
    readonly encounterId: string
    readonly encounterVersion: string
    readonly doctorTaskId: string
    readonly practitionerRoleId: string
  },
): Promise<void> {
  const claimRes = await runtime.app.request(
    `/api/his/v1/encounters/${input.encounterId}/actions/start-first-visit`,
    {
      method: 'POST',
      headers: {
        ...commandHeaders(input.cookie),
        [PRACTITIONER_ROLE_HEADER]: input.practitionerRoleId,
      },
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${input.encounterId}`]: input.encounterVersion,
          [`Task/${input.doctorTaskId}`]: '1',
        },
        input: {},
      }),
    },
  )
  expect(claimRes.status).toBe(200)
}

describe('Preview W3-9 (#775): 内置助手主体回填、委托会话与访问范围、网关固定规则及表单代填边界', () => {
  it('1. 0151 回填迁移幂等且三路径 canonicalStateHash 确定成立，同时验证沙箱安装与真实世界初始化均自动写入 actor-clinician-assistant', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-9-mig-'))
    cleanups.push(async () => rm(dir, { force: true, recursive: true }))

    const preDir = join(dir, 'pre-0152')
    await mkdir(preDir, { recursive: true })
    const allSql = (await readdir(DRIZZLE_DIR))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file))
      .toSorted()
    const preSql = allSql.filter(file => file < TARGET_MIGRATION)
    await Promise.all(preSql.map(file => copyFile(join(DRIZZLE_DIR, file), join(preDir, file))))

    const tsA = '2026-12-01T08:00:00.000Z'
    const tsB = '2026-12-02T09:30:00.000Z'

    const seedTwoWorkspaces = (
      db: ReturnType<typeof openClinMeshDatabase>,
      provisionNewActors: boolean,
    ) => {
      db.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000151' WHERE singleton = 1",
      ).run()
      const repo = new WorkspaceRepository(db)
      repo.install({
        createdAt: tsA,
        epoch: 'epoch-a',
        scenarioId: 'builtin-assistant-0151-a',
        scenarioRunId: 'run-a',
        workspaceId: 'ws-alpha',
        workspaceName: '内置助手回填工作区甲',
      })
      repo.install({
        createdAt: tsB,
        epoch: 'epoch-b',
        scenarioId: 'builtin-assistant-0151-b',
        scenarioRunId: 'run-b',
        workspaceId: 'ws-beta',
        workspaceName: '内置助手回填工作区乙',
      })
      if (provisionNewActors) {
        provisionWorkspaceSystemActors(db, { workspaceId: 'ws-alpha' })
        provisionWorkspaceSystemActors(db, { workspaceId: 'ws-beta' })
      } else {
        // 模拟 pre-0152 存量库：仅存在既有系统主体，尚未回填 actor-clinician-assistant
        for (const [wsId, createdAt] of [['ws-alpha', tsA], ['ws-beta', tsB]] as const) {
          for (const actorId of [
            'actor-lis-system',
            'actor-ris-system',
            'actor-pathology-system',
            'actor-system-background',
          ]) {
            db.driver.prepare(`
              INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
              VALUES (?, ?, 'system', 'active', ?)
              ON CONFLICT (workspace_id, actor_id) DO NOTHING
            `).run(wsId, actorId, createdAt)
          }
        }
      }
    }

    const readAssistantActors = (db: ReturnType<typeof openClinMeshDatabase>) =>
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
      `).all(BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID))

    const expectedRows = [
      {
        workspace_id: 'ws-alpha',
        actor_id: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
        kind: 'agent',
        status: 'active',
        created_at: tsA,
      },
      {
        workspace_id: 'ws-beta',
        actor_id: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
        kind: 'agent',
        status: 'active',
        created_at: tsB,
      },
    ]

    // 路径 1：全新建库 + 初始化原语
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
    cleanups.push(async () => { if (freshDb.driver.open) freshDb.close() })
    const freshMig = applyMigrations(freshDb)
    expect(freshMig.applied).toContain(TARGET_MIGRATION)
    expect(freshMig.schemaVersion).toBe(expectedSchemaVersion())
    seedTwoWorkspaces(freshDb, true)
    expect(readAssistantActors(freshDb)).toEqual(expectedRows)
    const freshHash = canonicalStateHash(freshDb)

    // 重复调用初始化原语幂等，不改变 canonicalStateHash
    provisionWorkspaceSystemActors(freshDb, { workspaceId: 'ws-alpha' })
    expect(canonicalStateHash(freshDb)).toBe(freshHash)
    freshDb.close()

    // 路径 2：pre-0152 旧库升级回填
    const legacyPath = join(dir, 'legacy.sqlite')
    const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    cleanups.push(async () => { if (legacyDb.driver.open) legacyDb.close() })
    expect(applyMigrations(legacyDb, preDir).schemaVersion).toBe(preSql.length)
    seedTwoWorkspaces(legacyDb, false)
    expect(readAssistantActors(legacyDb)).toEqual([])

    expect(applyMigrations(legacyDb)).toEqual({
      applied: [TARGET_MIGRATION, '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(applyMigrations(legacyDb)).toEqual({
      applied: [],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(readAssistantActors(legacyDb)).toEqual(expectedRows)
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
    const upgradedHash = canonicalStateHash(legacyDb)
    expect(upgradedHash).toBe(freshHash)

    // 已停用的内置助手主体不会被重复初始化原语错误重新启用
    legacyDb.driver.prepare(`
      UPDATE workspace_actor SET status = 'disabled'
      WHERE workspace_id = 'ws-beta' AND actor_id = ?
    `).run(BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID)
    provisionWorkspaceSystemActors(legacyDb, { workspaceId: 'ws-beta' })
    expect(z.object({ status: z.string() }).parse(legacyDb.driver.prepare(`
      SELECT status FROM workspace_actor
      WHERE workspace_id = 'ws-beta' AND actor_id = ?
    `).get(BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID)).status).toBe('disabled')
    // 恢复 active 后执行路径 3 备份与恢复对比
    legacyDb.driver.prepare(`
      UPDATE workspace_actor SET status = 'active'
      WHERE workspace_id = 'ws-beta' AND actor_id = ?
    `).run(BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID)

    // 路径 3：备份与恢复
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
    cleanups.push(async () => { if (restoredDb.driver.open) restoredDb.close() })
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)

    // 沙箱演示安装自动写入 actor-clinician-assistant
    const { runtime } = await createManagedRuntime()
    const sandboxAssistant = runtime.database.driver.prepare(`
      SELECT workspace_id, actor_id, kind, status
      FROM workspace_actor
      WHERE workspace_id = 'workspace-demo' AND actor_id = ?
    `).get(BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID)
    expect(sandboxAssistant).toEqual({
      workspace_id: 'workspace-demo',
      actor_id: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
      kind: 'agent',
      status: 'active',
    })

    // 真实世界空库初始化自动写入 actor-clinician-assistant
    const liveDbPath = join(dir, 'live-init.sqlite')
    const liveResult = await initializeLiveWorld({
      adminDisplayName: '林主任',
      adminEmail: 'director@hospital.example',
      adminPassword: 'LiveHospitalPassword2026!',
      databasePath: liveDbPath,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      workspaceId: 'workspace-live',
    })
    const liveDb = openClinMeshDatabase({ databasePath: liveResult.databasePath, busyTimeoutMs: 5_000 })
    cleanups.push(async () => { if (liveDb.driver.open) liveDb.close() })
    const liveAssistant = liveDb.driver.prepare(`
      SELECT workspace_id, actor_id, kind, status
      FROM workspace_actor
      WHERE workspace_id = 'workspace-live' AND actor_id = ?
    `).get(BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID)
    expect(liveAssistant).toEqual({
      workspace_id: 'workspace-live',
      actor_id: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
      kind: 'agent',
      status: 'active',
    })
  }, 45_000)

  it('受控助手收到检验字段错误后同轮重提，医生一次采纳整组', async () => {
    let caseId = ''
    let laboratory: Array<{ id: string; allowedIndicationCodes: string[] }> = []
    const results: string[] = []
    const { runtime } = await createManagedRuntime({ mockResponder: context => {
      const last = context.messages.findLast(m => m.role === 'toolResult')
      if (last?.role === 'toolResult') results.push(JSON.stringify(last.content))
      if (results.length >= 2) return fauxAssistantMessage([fauxText('请核对检验。')])
      const entries = laboratory.map((item, i) => {
        const rowId = 'lab-' + i
        return { rowId, fieldPath: 'investigation.items', operation: 'list-add',
          value: results.length === 0 ? { rowId, serviceId: item.id, indication: 'synthetic' }
            : { rowId, catalogItemId: item.id, indicationCode: item.allowedIndicationCodes[0]! } }
      })
      return fauxAssistantMessage([fauxToolCall('clinical_changeset_propose', {
        subjectKind: 'outpatient', subjectId: caseId, expectedRev: 0, turnId: 'lab',
        proposals: [{ groupKind: 'investigation-batch', investigationKind: 'laboratory', entries }],
      })], { stopReason: 'toolUse' })
    } })
    const started = await startConsultationCase(runtime, DEMO_PASSWORD)
    caseId = started.outpatientCaseId
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const practitionerRoleId = 'practitioner-role-outpatient-doctor'
    await claimTriagedOutpatientCase(runtime, { cookie, doctorTaskId: started.doctorTaskId, encounterId: started.encounterId,
      encounterVersion: started.encounterVersion, practitionerRoleId })
    const headers = { ...commandHeaders(cookie), [PRACTITIONER_ROLE_HEADER]: practitionerRoleId }
    const post = (url: string, body: unknown) => runtime.app.request(url, { method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID(), [LLM_RUNTIME_HEADERS.mode]: 'mock' }, body: JSON.stringify(body) })
    laboratory = clinicalCatalogSchema.parse(await (await runtime.app.request('/api/his/v1/catalogs/clinical', { headers })).json()).laboratory.slice(0, 2)
    expect(laboratory).toHaveLength(2)
    const created = agentSessionDetailSchema.parse(await (await post('/api/agents/sessions', { caseId, encounterId: started.encounterId })).json())
    const sessionId = created.session.sessionId
    expect((await post(`/api/agents/sessions/${sessionId}/messages`, { content: '请起草检验' })).status).toBe(202)
    await waitForSessionIdle(runtime, sessionId, cookie, practitionerRoleId)
    const read = await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`, { headers })
    const changeset = readClinicalChangesetResponseSchema.parse(await read.json()).changeset
    expect(results[0]).toContain('catalogItemId')
    expect(results[0]).toContain('indicationCode')
    expect(changeset?.rev).toBe(1)
    const group = changeset!.groups[0]!
    expect(group.agentDrafts).toHaveLength(2)
    const response = await post('/api/his/v1/clinical-changesets/actions/adopt', { input: { subjectKind: 'outpatient', subjectId: caseId,
      expectedRev: changeset!.rev, scope: 'section', draftIds: group.agentDrafts.map(draft => draft.draftId), groupId: group.groupId } })
    expect(response.status).toBe(200)
    expect(adoptClinicalChangesetResponseSchema.parse(await response.json()).data.adoptedEntries).toHaveLength(2)
  })

  it('受控助手引用专道定稿，原位采纳前后总账分别待核实和已核实', async () => {
    const value = '双肺呼吸音清'
    const ambientSource = { sessionId: '', seq: 0, streamId: randomUUID(), startMs: 10, endMs: 200 }
    let caseId = ''
    let proposed = false
    const { runtime } = await createManagedRuntime({ mockResponder: () => {
      if (proposed) return fauxAssistantMessage([fauxText('请在病历核对。')])
      proposed = true
      return fauxAssistantMessage([fauxToolCall('clinical_changeset_propose', {
        subjectKind: 'outpatient', subjectId: caseId, expectedRev: 0, turnId: 'exam',
        proposals: [{ groupKind: 'clinical-note', entries: [{ fieldPath: 'clinicalNote.physicalExamination', operation: 'set', value, ambientSource }] }],
      })], { stopReason: 'toolUse' })
    } })
    const started = await startConsultationCase(runtime, DEMO_PASSWORD)
    caseId = started.outpatientCaseId
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const practitionerRoleId = 'practitioner-role-outpatient-doctor'
    await claimTriagedOutpatientCase(runtime, { cookie, doctorTaskId: started.doctorTaskId, encounterId: started.encounterId,
      encounterVersion: started.encounterVersion, practitionerRoleId })
    const headers = { ...commandHeaders(cookie), [PRACTITIONER_ROLE_HEADER]: practitionerRoleId }
    const post = (url: string, body: unknown) => runtime.app.request(url, { method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID(), [LLM_RUNTIME_HEADERS.mode]: 'mock' }, body: JSON.stringify(body) })
    const session = await post('/api/his/v1/voice/ambient-scribe/start', { input: { caseId, revision: 0 } })
    ambientSource.sessionId = z.object({ data: ambientSessionSchema }).parse(await session.json()).data.sessionId
    const actor = await runtime.identity.resolveRequestActor(new Headers(headers), 'POST', '/api/his/v1/voice/ambient-scribe/start')
    new AmbientRepository(runtime.database.driver).saveSegment([actor.workspaceId, actor.epoch, ambientSource.sessionId], ambientSource.streamId,
      { id: 'exam', text: value, finalized: true, timing: { status: 'known', startMs: 10, endMs: 200 } }, true, '2026-08-24T01:00:00.010Z')
    const created = agentSessionDetailSchema.parse(await (await post('/api/agents/sessions', { caseId, encounterId: started.encounterId })).json())
    const sessionId = created.session.sessionId
    expect((await post(`/api/agents/sessions/${sessionId}/messages`, { content: `请从口述查体起草：${value}` })).status).toBe(202)
    await waitForSessionIdle(runtime, sessionId, cookie, practitionerRoleId)
    const read = await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`, { headers })
    const changeset = readClinicalChangesetResponseSchema.parse(await read.json()).changeset
    const draft = changeset?.groups[0]?.agentDrafts[0]
    expect(draft).toMatchObject({ value, ambientSource: { ...ambientSource, text: value, examLane: true, finalized: true } })
    const facts = async () => clinicalFactLedgerSchema.parse(await (await runtime.app.request(
      `/api/his/v1/outpatient/cases/${caseId}/clinical-fact-ledger`, { headers })).json()).facts
      .filter(fact => fact.provenance.sourceSystemId === 'clinmesh-ambient-scribe')
    expect(await facts()).toMatchObject([{ factId: draft!.reportedFactReferences![0]!.factId, eligibleForScoringAndRedLine: false }])
    expect((await post('/api/his/v1/clinical-changesets/actions/adopt', { input: { subjectKind: 'outpatient', subjectId: caseId,
      expectedRev: changeset!.rev, scope: 'entry', draftId: draft!.draftId } })).status).toBe(200)
    expect(await facts()).toMatchObject([{ eligibleForScoringAndRedLine: true, clinicianVerification: { verified: true } }])
  })

  it('2. 受控模型流经委托会话执行 clinical-changeset.read/propose、agent-action.propose（含问诊追问）与 care-team.list：请求零医生 Cookie 且回执与审计记录委托两列', async () => {
    const observedToolResults: Record<string, string> = {}
    let step = 0
    let targetCaseId = ''
    let targetEncounterId = ''
    let targetEncounterVersion = ''
    let targetTaskId = ''
    let targetTaskVersion = ''
    let targetConsultationVersion = 0
    let triageTemperatureSourceRef = ''
    let triageTemperatureVersionId = '1'

    const { runtime } = await createManagedRuntime({
      mockResponder: (context) => {
        step += 1
        const lastToolResult = context.messages.findLast(m => m.role === 'toolResult')
        if (lastToolResult?.role === 'toolResult') {
          const text = lastToolResult.content
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map(part => part.text)
            .join('\n')
          observedToolResults[lastToolResult.toolName] = text
        }
        if (step === 1) {
          return fauxAssistantMessage([
            fauxToolCall('care_team_list', {
              subjectKind: 'outpatient',
              subjectId: targetCaseId,
            }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 2) {
          return fauxAssistantMessage([
            fauxToolCall('clinical_changeset_read', {
              subjectKind: 'outpatient',
              subjectId: targetCaseId,
            }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 3) {
          // B5 检查：体格检查发现必须返回 422 PHYSICAL_EXAM_SOURCE_NOT_ALLOWED
          return fauxAssistantMessage([
            fauxToolCall('clinical_changeset_propose', {
              subjectKind: 'outpatient',
              subjectId: targetCaseId,
              expectedRev: 0,
              turnId: 'turn-pe-blocked',
              proposals: [{
                groupKind: 'clinical-note',
                entries: [{
                  fieldPath: 'clinicalNote.physicalExamination',
                  operation: 'set',
                  value: '双肺呼吸音清，未闻及干湿性啰音',
                  rationale: '测试拦截体格检查起草',
                }],
              }],
            }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 4) {
          // 合法临床草稿提出（附客观分诊生命体征来源引用）
          return fauxAssistantMessage([
            fauxToolCall('clinical_changeset_propose', {
              subjectKind: 'outpatient',
              subjectId: targetCaseId,
              expectedRev: 0,
              turnId: 'turn-chief-complaint',
              proposals: [{
                groupKind: 'clinical-note',
                entries: [{
                  fieldPath: 'clinicalNote.chiefComplaint',
                  operation: 'set',
                  value: '反复头晕 1 周，伴晨起站立明显',
                  rationale: '根据患者主诉与分诊记录整理',
                  sourceReferences: [{ reference: triageTemperatureSourceRef, versionId: triageTemperatureVersionId }],
                }],
              }],
            }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 5) {
          // 通过 agent-action.propose 提出问诊追问（默认 per-item 待审）
          return fauxAssistantMessage([
            fauxToolCall('agent_action_propose', {
              operationId: 'encounter.consultation.ask',
              input: {
                encounterId: targetEncounterId,
                encounterVersion: targetEncounterVersion,
                expectedConsultationVersion: targetConsultationVersion,
                message: '请问头晕发作时有无视物旋转、耳鸣或黑矇？',
                taskId: targetTaskId,
                taskVersion: targetTaskVersion,
              },
              expectedVersions: {},
              rationale: '补充前庭与体位性低血压鉴别病史',
            }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 6) {
          return fauxAssistantMessage([
            fauxToolCall('agent_action_list', {
              status: 'pending',
            }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('已完成照护团队核对、临床草稿提出与问诊追问提议。')])
      },
    })

    // 包装 OperationClient 拦截所有从内置助手发往 HIS 的请求，断言零 Cookie / Authorization
    const dispatchedRequests: Array<{
      method: string
      pathname: string
      cookie: string | null
      authorization: string | null
    }> = []
    runtime.agentRuntime.attachOperationClient(createOperationClient(async (request) => {
      const url = new URL(request.url)
      dispatchedRequests.push({
        method: request.method,
        pathname: url.pathname,
        cookie: request.headers.get('cookie'),
        authorization: request.headers.get('authorization'),
      })
      return runtime.app.fetch(request)
    }))

    const started = await startConsultationCase(runtime, DEMO_PASSWORD)
    targetCaseId = started.outpatientCaseId
    targetEncounterId = started.encounterId

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorSessionId = getLatestSessionIdForEmail(runtime, 'doctor@demo.clinmesh.local')
    await claimTriagedOutpatientCase(runtime, {
      cookie: doctorCookie,
      doctorTaskId: started.doctorTaskId,
      encounterId: started.encounterId,
      encounterVersion: started.encounterVersion,
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
    })
    const caseRes = await runtime.app.request(`/api/his/v1/doctor/cases/${targetCaseId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(caseRes.status).toBe(200)
    const caseDetail = doctorCaseDetailSchema.parse(await caseRes.json())
    targetEncounterVersion = caseDetail.encounter.versionId
    targetTaskId = caseDetail.taskId
    targetTaskVersion = caseDetail.taskVersion
    targetConsultationVersion = caseDetail.consultation!.version

    const triageObsRes = await runtime.app.request(
      `/fhir/R5/Observation?encounter=${encodeURIComponent(`Encounter/${targetEncounterId}`)}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(triageObsRes.status).toBe(200)
    const triageObsBundle = z.object({
      entry: z.array(z.object({
        resource: z.object({
          id: z.string().min(1),
          meta: z.object({ versionId: z.string().min(1) }).optional(),
        }),
      })).optional(),
    }).parse(await triageObsRes.json())
    expect((triageObsBundle.entry ?? []).length).toBeGreaterThan(0)
    triageTemperatureSourceRef = `Observation/${triageObsBundle.entry![0]!.resource.id}`
    triageTemperatureVersionId = triageObsBundle.entry![0]!.resource.meta?.versionId ?? '1'

    const created = agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: ORIGIN,
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
        },
        body: JSON.stringify({
          caseId: targetCaseId,
          encounterId: targetEncounterId,
        }),
      })).json(),
    )

    const sendRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '帮我读取照护团队与变更草稿，并提出病历主诉草稿和问诊追问。' }),
    })
    expect(sendRes.status).toBe(202)
    const completed = await waitForSessionIdle(
      runtime,
      created.session.sessionId,
      doctorCookie,
      'practitioner-role-outpatient-doctor',
    )
    expect(completed.session.status).toBe('idle')

    // 1. 断言所有新工具请求均未携带任何医生 Cookie 或 Authorization 凭据
    const expectedPaths = [
      '/api/his/v1/care-team/assignments',
      '/api/his/v1/clinical-changesets',
      '/api/his/v1/clinical-changesets/actions/propose',
      '/api/his/v1/agent-actions/proposals',
    ]
    for (const pathname of expectedPaths) {
      const matched = dispatchedRequests.filter(req => req.pathname === pathname)
      expect(matched.length, `expected dispatched request to ${pathname}`).toBeGreaterThan(0)
      for (const req of matched) {
        expect(req.cookie, `${req.method} ${req.pathname} must not forward doctor cookie`).toBeNull()
        expect(req.authorization, `${req.method} ${req.pathname} must not carry authorization`).toBeNull()
      }
    }

    // 2. 断言各工具业务返回符合契约（包括 B5 体格检查被拒与合法提出成功）
    const careTeamResult = listCareTeamAssignmentsResponseSchema.parse(JSON.parse(observedToolResults.care_team_list!))
    expect(careTeamResult.assignments.length).toBeGreaterThan(0)

    const rawChangesetRead = JSON.parse(observedToolResults.clinical_changeset_read!) as Record<string, unknown>
    expect(rawChangesetRead.expectedRev).toBe(0)
    expect(String(rawChangesetRead.nextStep)).toContain('expectedRev: 0')
    const changesetReadResult = readClinicalChangesetResponseSchema.parse({
      subjectKind: rawChangesetRead.subjectKind,
      subjectId: rawChangesetRead.subjectId,
      changeset: rawChangesetRead.changeset,
    })
    expect(changesetReadResult.changeset).toBeNull()

    // 第 3 步被 422 拦截，第 4 步成功覆盖 observedToolResults.clinical_changeset_propose
    const changesetAfter = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encodeURIComponent(targetCaseId)}`,
        { headers: { cookie: doctorCookie } },
      )).json(),
    )
    expect(changesetAfter.changeset).not.toBeNull()
    const noteGroup = changesetAfter.changeset!.groups.find(g => g.groupKind === 'clinical-note')
    expect(noteGroup?.agentDrafts).toHaveLength(1)
    expect(noteGroup?.agentDrafts[0]).toMatchObject({
      fieldPath: 'clinicalNote.chiefComplaint',
      proposedByActorId: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
      value: '反复头晕 1 周，伴晨起站立明显',
    })

    const proposedAction = agentActionProposeResponseSchema.parse(
      JSON.parse(observedToolResults.agent_action_propose!),
    )
    expect(proposedAction.data.proposal).toMatchObject({
      approvalMode: 'per-item',
      delegatedPractitionerRoleId: 'practitioner-role-outpatient-doctor',
      delegatedSessionId: doctorSessionId,
      delegatingActorId: 'actor-outpatient-doctor',
      operationId: 'encounter.consultation.ask',
      proposedByActorId: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
      status: 'pending',
    })

    const listedActions = agentActionListResponseSchema.parse(JSON.parse(observedToolResults.agent_action_list!))
    expect(listedActions.items.some(item => item.proposalId === proposedAction.data.proposal.proposalId)).toBe(true)

    // 医生可亲自批准内置助手提出的 per-item 问诊追问（不存在自审阻断）
    const approveRes = await runtime.app.request('/api/his/v1/agent-actions/proposals/actions/approve', {
      method: 'POST',
      headers: {
        ...commandHeaders(doctorCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
      },
      body: JSON.stringify({
        input: { proposalIds: [proposedAction.data.proposal.proposalId] },
      }),
    })
    expect(approveRes.status).toBe(200)
    const approved = agentActionApproveResponseSchema.parse(await approveRes.json())
    expect(approved.data.results[0]?.ok).toBe(true)
    expect(approved.data.results[0]?.proposal?.status).toBe('executed')

    // 3. 断言 command_receipt 与 audit_log 记录 actor-clinician-assistant 及委托两列（delegating_actor_id + delegated_session_id）
    const delegatedReceipts = z.array(z.object({
      actor_id: z.string(),
      delegated_session_id: z.string().nullable(),
      delegating_actor_id: z.string().nullable(),
      operation: z.string(),
    })).parse(
      runtime.database.driver.prepare(`
        SELECT actor_id, delegating_actor_id, delegated_session_id, operation
        FROM command_receipt
        WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
          AND actor_id = ?
        ORDER BY operation ASC
      `).all(BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID),
    )
    expect(delegatedReceipts.map(r => r.operation)).toEqual(
      expect.arrayContaining(['agent-action.propose', 'clinical-changeset.propose']),
    )
    for (const receipt of delegatedReceipts) {
      expect(receipt.delegating_actor_id).toBe('actor-outpatient-doctor')
      expect(receipt.delegated_session_id).toBe(doctorSessionId)
    }

    const delegatedAudits = z.array(z.object({
      actor_id: z.string(),
      delegated_session_id: z.string().nullable(),
      delegating_actor_id: z.string().nullable(),
      operation: z.string(),
      outcome: z.string(),
    })).parse(
      runtime.database.driver.prepare(`
        SELECT actor_id, delegating_actor_id, delegated_session_id, operation, outcome
        FROM audit_log
        WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
          AND actor_id = ?
      `).all(BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID),
    )
    expect(delegatedAudits.map(a => a.operation)).toEqual(
      expect.arrayContaining([
        'agent-action.list',
        'agent-action.propose',
        'care-team.list',
        'clinical-changeset.propose',
        'clinical-changeset.read',
      ]),
    )
    for (const entry of delegatedAudits) {
      expect(entry.delegating_actor_id).toBe('actor-outpatient-doctor')
      expect(entry.delegated_session_id).toBe(doctorSessionId)
    }
    expect(new AuditQuery(runtime.database).verifyChain({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
    }).ok).toBe(true)
  })

  it('3. 对话创建时锁定请求级执业岗位，医生在其他页面切换岗位不影响该对话；内置助手读取范围受锁定岗位访问裁决约束', async () => {
    const toolOutputs: Array<{ tool: string; text: string; isError: boolean }> = []
    let turnMode: 'read-own' | 'read-other' = 'read-own'
    let ownCaseId = ''
    let otherDoctorCaseId = ''
    let step = 0

    const { runtime } = await createManagedRuntime({
      mockResponder: (context) => {
        step += 1
        if (step > 1) {
          const lastToolResult = context.messages.findLast(m => m.role === 'toolResult')
          if (lastToolResult?.role === 'toolResult') {
            const text = lastToolResult.content
              .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
              .map(part => part.text)
              .join('\n')
            toolOutputs.push({
              tool: lastToolResult.toolName,
              text,
              isError: lastToolResult.isError === true,
            })
          }
        }
        if (turnMode === 'read-own') {
          if (step === 1) {
            return fauxAssistantMessage([
              fauxToolCall('tool_search', { query: 'doctor_case_get' }),
            ], { stopReason: 'toolUse' })
          }
          if (step === 2) {
            return fauxAssistantMessage([
              fauxToolCall('doctor_case_get', { caseId: ownCaseId }),
            ], { stopReason: 'toolUse' })
          }
          if (step === 3) {
            return fauxAssistantMessage([
              fauxToolCall('clinical_changeset_read', {
                subjectKind: 'outpatient',
                subjectId: ownCaseId,
              }),
            ], { stopReason: 'toolUse' })
          }
          if (step === 4) return fauxAssistantMessage([fauxToolCall('tool_search', { query: 'outpatient_previsit_read' })], { stopReason: 'toolUse' })
          if (step === 5) return fauxAssistantMessage([fauxToolCall('outpatient_previsit_read', { caseId: ownCaseId })], { stopReason: 'toolUse' })
          return fauxAssistantMessage([fauxText('已按锁定门诊医生岗位读取本人病例。')])
        }
        // turnMode === 'read-other': 尝试读取另一位医生已认领的病例（应被 ACCESS_JUDGMENT_PORT 拒绝）
        if (step === 1) {
          return fauxAssistantMessage([
            fauxToolCall('doctor_case_get', { caseId: otherDoctorCaseId }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 2) {
          return fauxAssistantMessage([
            fauxToolCall('clinical_changeset_read', {
              subjectKind: 'outpatient',
              subjectId: otherDoctorCaseId,
            }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 3) return fauxAssistantMessage([fauxToolCall('outpatient_previsit_read', { caseId: otherDoctorCaseId })], { stopReason: 'toolUse' })
        return fauxAssistantMessage([fauxText('越权病例读取已被拒绝。')])
      },
    })

    // 病例 1 由独立创建并激活的另一名门诊医生（独立 practitionerRoleId）认领；病例 2 由多岗位管理员账号的 outpatient-doctor 岗位认领
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const adminCtx = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', {
        headers: { cookie: adminCookie },
      })).json(),
    )
    const adminOutpatientRoleId = adminCtx.availableRoles.find(r => r.code === 'outpatient-doctor')!.id
    const adminAdminRoleId = adminCtx.availableRoles.find(r => r.code === 'administrator')!.id

    const case1 = await startConsultationCase(runtime, DEMO_PASSWORD)
    otherDoctorCaseId = case1.outpatientCaseId
    const case1DepartmentRow = z.object({ organization_id: z.string() }).parse(
      runtime.database.driver.prepare(`
        SELECT organization_id
        FROM care_team_assignment
        WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
          AND subject_kind = 'outpatient' AND subject_id = ? AND status = 'active'
        LIMIT 1
      `).get(case1.outpatientCaseId),
    )
    const demoScope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    if (!runtime.fhir.exists(demoScope, 'Organization', case1DepartmentRow.organization_id)) {
      runtime.fhir.create(demoScope, {
        resourceType: 'Organization',
        id: case1DepartmentRow.organization_id,
        active: true,
        name: '门诊内科',
        partOf: { reference: 'Organization/organization-clinmesh' },
      })
    }

    const createOtherDoctorRes = await runtime.app.request('/api/his/v1/identity/staff-accounts', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `idem-other-doc-${randomUUID()}`,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: adminAdminRoleId,
      },
      body: JSON.stringify({
        input: {
          displayName: '同事门诊医生',
          email: 'doctor-colleague-w39@demo.clinmesh.local',
          roleAssignments: [
            {
              departmentId: case1DepartmentRow.organization_id,
              roleCode: 'outpatient-doctor',
            },
          ],
        },
      }),
    })
    expect(createOtherDoctorRes.status).toBe(200)
    const createdOtherDoctor = createStaffAccountResponseSchema.parse(await createOtherDoctorRes.json()).data
    const activateOtherDoctorRes = await runtime.app.request('/api/auth/staff-activation/complete', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        activationCode: createdOtherDoctor.activationCode,
        password: DEMO_PASSWORD,
      }),
    })
    expect(activateOtherDoctorRes.status).toBe(200)
    staffActivationCompleteResponseSchema.parse(await activateOtherDoctorRes.json())
    const otherDoctorRoleId = createdOtherDoctor.roles[0]!.practitionerRoleId
    expect(otherDoctorRoleId).not.toBe(adminOutpatientRoleId)

    const otherDoctorCookie = await signIn(runtime, 'doctor-colleague-w39@demo.clinmesh.local', DEMO_PASSWORD)
    await claimTriagedOutpatientCase(runtime, {
      cookie: otherDoctorCookie,
      doctorTaskId: case1.doctorTaskId,
      encounterId: case1.encounterId,
      encounterVersion: case1.encounterVersion,
      practitionerRoleId: otherDoctorRoleId,
    })

    // 创建病例 2（挂号+分诊）并由 admin 的门诊医生岗位认领
    const triaged2 = await createTriagedCase(runtime, DEMO_PASSWORD)
    ownCaseId = triaged2.caseId
    await claimTriagedOutpatientCase(runtime, {
      cookie: adminCookie,
      doctorTaskId: triaged2.triage.doctorTaskId,
      encounterId: triaged2.registration.encounterId,
      encounterVersion: triaged2.triage.encounterVersion,
      practitionerRoleId: adminOutpatientRoleId,
    })

    // 在页面 1 以请求级岗位 adminOutpatientRoleId 创建不绑定单患者的助手对话（锁定该岗位）
    const created = agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: ORIGIN,
          [PRACTITIONER_ROLE_HEADER]: adminOutpatientRoleId,
        },
        body: JSON.stringify({ title: '多岗位锁定测试对话' }),
      })).json(),
    )
    expect(created.session.scope.roleCode).toBe('outpatient-doctor')

    // 医生在页面 2 将会话默认岗位切换为 administrator（不应影响页面 1 的已锁定对话）
    const switchRes = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: ORIGIN,
      },
      body: JSON.stringify({ practitionerRoleId: adminAdminRoleId }),
    })
    expect(switchRes.status).toBe(200)

    // 第 1 轮：即便未再传门诊岗位头（或其它页签已切到 administrator），该对话仍锁定在原门诊岗位并可读病例 2
    step = 0
    turnMode = 'read-own'
    const turn1Res = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: ORIGIN,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '读取我接诊的病例 2' }),
    })
    expect(turn1Res.status).toBe(202)
    await waitForSessionIdle(runtime, created.session.sessionId, adminCookie)

    const ownOutputs = toolOutputs.splice(0).filter(o => o.tool !== 'tool_search')
    expect(ownOutputs).toHaveLength(3)
    expect(ownOutputs.at(-1)?.tool).toBe('outpatient_previsit_read')
    expect(ownOutputs.filter(o => o.isError)).toEqual([])

    // 审计记录确认使用的是锁定的 adminOutpatientRoleId（而非切换后的 administrator）
    const lockedAudit = z.object({
      actor_id: z.string(),
      practitioner_role_id: z.string(),
      role_code: z.string(),
      delegating_actor_id: z.string(),
    }).parse(
      runtime.database.driver.prepare(`
        SELECT actor_id, practitioner_role_id, role_code, delegating_actor_id
        FROM audit_log
        WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
          AND actor_id = ? AND operation = 'clinical-changeset.read'
        ORDER BY sequence DESC
        LIMIT 1
      `).get(BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID),
    )
    expect(lockedAudit).toEqual({
      actor_id: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
      practitioner_role_id: adminOutpatientRoleId,
      role_code: 'outpatient-doctor',
      delegating_actor_id: 'actor-administrator',
    })

    // 第 2 轮：尝试读取另一医生已认领的病例 1 -> 被 ACCESS_JUDGMENT_PORT 以 403 ROLE_NOT_ALLOWED 拒绝
    step = 0
    turnMode = 'read-other'
    const turn2Res = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: ORIGIN,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '尝试读取他人病例 1' }),
    })
    expect(turn2Res.status).toBe(202)
    await waitForSessionIdle(runtime, created.session.sessionId, adminCookie)

    const otherOutputs = toolOutputs.splice(0)
    expect(otherOutputs).toHaveLength(3)
    expect(otherOutputs.at(-1)?.tool).toBe('outpatient_previsit_read')
    for (const out of otherOutputs) {
      expect(out.isError).toBe(true)
      expect(out.text).toContain('ROLE_NOT_ALLOWED')
    }
  })

  it('4. 医生登出、会话过期或委托岗位停用后，下一次委托调用立即被拒绝（401 AGENT_TOKEN_INVALID），已落盘草稿与未决提议保持完好供再次登录接手', async () => {
    let nowMs = Date.now()
    const { runtime } = await createManagedRuntime({
      now: () => new Date(nowMs),
    })

    const started = await startConsultationCase(runtime, DEMO_PASSWORD)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorSessionId = getLatestSessionIdForEmail(runtime, 'doctor@demo.clinmesh.local')
    await claimTriagedOutpatientCase(runtime, {
      cookie: doctorCookie,
      doctorTaskId: started.doctorTaskId,
      encounterId: started.encounterId,
      encounterVersion: started.encounterVersion,
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
    })
    const doctorCase = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, {
        headers: { cookie: doctorCookie },
      })).json(),
    )

    const buildDelegatedRequest = (
      method: 'GET' | 'POST',
      path: string,
      sessionId: string,
      body?: unknown,
      idempotencyKey?: string,
    ): Request => {
      const headers = new Headers({ accept: 'application/json' })
      if (idempotencyKey !== undefined) headers.set('idempotency-key', idempotencyKey)
      if (method !== 'GET') headers.set('content-type', 'application/json')
      const req = new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      bindInProcessDelegatedSessionRequest(req.headers, {
        actorId: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
        delegatedSessionId: sessionId,
        delegatingActorId: 'actor-outpatient-doctor',
        epoch: 'epoch-1',
        locationId: 'location-outpatient-clinic',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-outpatient-doctor',
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        roleCode: 'outpatient-doctor',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      })
      return req
    }

    // 先落盘一条临床草稿与一条待审第 ② 档提议
    const proposeChangesetRes = await runtime.app.fetch(buildDelegatedRequest(
      'POST',
      '/api/his/v1/clinical-changesets/actions/propose',
      doctorSessionId,
      {
        input: {
          subjectKind: 'outpatient',
          subjectId: started.outpatientCaseId,
          expectedRev: 0,
          turnId: 'turn-before-logout',
          proposals: [{
            groupKind: 'clinical-note',
            entries: [{
              fieldPath: 'clinicalNote.chiefComplaint',
              operation: 'set',
              value: '反复头晕 1 周',
              rationale: '登出前起草',
            }],
          }],
        },
      },
      `idem-cs-${randomUUID()}`,
    ))
    expect(proposeChangesetRes.status).toBe(200)

    const proposeActionRes = await runtime.app.fetch(buildDelegatedRequest(
      'POST',
      '/api/his/v1/agent-actions/proposals',
      doctorSessionId,
      {
        input: {
          operationId: 'encounter.consultation.ask',
          input: {
            encounterId: started.encounterId,
            encounterVersion: doctorCase.encounter.versionId,
            expectedConsultationVersion: doctorCase.consultation!.version,
            message: '是否有晕厥史？',
            taskId: doctorCase.taskId,
            taskVersion: doctorCase.taskVersion,
          },
          expectedVersions: {},
          rationale: '登出前提出的待审问诊追问',
        },
      },
      `idem-act-${randomUUID()}`,
    ))
    expect(proposeActionRes.status).toBe(200)
    const pendingProposalId = agentActionProposeResponseSchema.parse(await proposeActionRes.json()).data.proposal.proposalId

    // 场景 A：医生登出（POST /api/auth/sign-out）
    const signOutRes = await runtime.app.request('/api/auth/sign-out', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin: ORIGIN },
    })
    expect(signOutRes.status).toBe(200)

    const afterLogoutRead = await runtime.app.fetch(buildDelegatedRequest(
      'GET',
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encodeURIComponent(started.outpatientCaseId)}`,
      doctorSessionId,
    ))
    expect(afterLogoutRead.status).toBe(401)
    expect(apiErrorSchema.parse(await afterLogoutRead.json()).error.code).toBe('AGENT_TOKEN_INVALID')

    const afterLogoutPropose = await runtime.app.fetch(buildDelegatedRequest(
      'POST',
      '/api/his/v1/clinical-changesets/actions/propose',
      doctorSessionId,
      {
        input: {
          subjectKind: 'outpatient',
          subjectId: started.outpatientCaseId,
          expectedRev: 1,
          turnId: 'turn-after-logout',
          proposals: [{
            groupKind: 'clinical-note',
            entries: [{
              fieldPath: 'clinicalNote.assessment',
              operation: 'set',
              value: '登出后不应写入',
              rationale: '登出拦截测试',
            }],
          }],
        },
      },
      `idem-cs-after-logout-${randomUUID()}`,
    ))
    expect(afterLogoutPropose.status).toBe(401)
    expect(apiErrorSchema.parse(await afterLogoutPropose.json()).error.code).toBe('AGENT_TOKEN_INVALID')

    // 已落盘草稿与未决提议仍完整保留，供医生再次登录后处理
    const doctorCookie2 = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorSessionId2 = getLatestSessionIdForEmail(runtime, 'doctor@demo.clinmesh.local')
    const retainedChangeset = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encodeURIComponent(started.outpatientCaseId)}`,
        { headers: { cookie: doctorCookie2 } },
      )).json(),
    )
    expect(retainedChangeset.changeset?.groups.find(g => g.groupKind === 'clinical-note')?.agentDrafts).toHaveLength(1)
    const retainedProposals = agentActionListResponseSchema.parse(
      await (await runtime.app.request('/api/his/v1/agent-actions/proposals?status=pending', {
        headers: { cookie: doctorCookie2 },
      })).json(),
    )
    expect(retainedProposals.items.some(p => p.proposalId === pendingProposalId)).toBe(true)

    // 场景 B：会话过期（时钟推进超过 session.expires_at）
    const sessionExpiry = z.object({ expires_at: z.number().int() }).parse(
      runtime.database.driver.prepare('SELECT expires_at FROM session WHERE id = ?').get(doctorSessionId2),
    ).expires_at
    const validBeforeExpiry = await runtime.app.fetch(buildDelegatedRequest(
      'GET',
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      doctorSessionId2,
    ))
    expect(validBeforeExpiry.status).toBe(200)

    nowMs = sessionExpiry + 1_000
    const afterExpiry = await runtime.app.fetch(buildDelegatedRequest(
      'GET',
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      doctorSessionId2,
    ))
    expect(afterExpiry.status).toBe(401)
    expect(apiErrorSchema.parse(await afterExpiry.json()).error.code).toBe('AGENT_TOKEN_INVALID')

    // 恢复时间后有效，再测试场景 C：委托岗位被停用（practitioner_role_binding.active = 0）
    nowMs = sessionExpiry - 60_000
    expect((await runtime.app.fetch(buildDelegatedRequest(
      'GET',
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      doctorSessionId2,
    ))).status).toBe(200)

    runtime.database.driver.prepare(`
      UPDATE practitioner_role_binding
      SET active = 0
      WHERE workspace_id = 'workspace-demo' AND practitioner_role_id = 'practitioner-role-outpatient-doctor'
    `).run()
    const afterRoleDeactivated = await runtime.app.fetch(buildDelegatedRequest(
      'GET',
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      doctorSessionId2,
    ))
    expect(afterRoleDeactivated.status).toBe(401)
    expect(apiErrorSchema.parse(await afterRoleDeactivated.json()).error.code).toBe('AGENT_TOKEN_INVALID')
  })

  it('5. 跨切片集成（第 ② 档内置助手流）：真实委托会话在免审批模式下执行问诊追问，后台任务与回执读取复检不误拒，登出／过期／停用后均被拒', async () => {
    let nowMs = Date.now()
    let step = 0
    let targetEncounterId = ''
    let targetEncounterVersion = ''
    let targetTaskId = ''
    let targetTaskVersion = ''
    let targetConsultationVersion = 0
    let proposedResultText = ''
    let receiptResultText = ''

    const { runtime } = await createManagedRuntime({
      now: () => new Date(nowMs),
      mockResponder: (context) => {
        step += 1
        const lastToolResult = context.messages.findLast(m => m.role === 'toolResult')
        if (lastToolResult?.role === 'toolResult') {
          const text = lastToolResult.content
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map(part => part.text)
            .join('\n')
          if (lastToolResult.toolName === 'agent_action_propose') proposedResultText = text
          if (lastToolResult.toolName === 'command_receipt_get') receiptResultText = text
        }
        if (step === 1) {
          return fauxAssistantMessage([
            fauxToolCall('tool_search', { query: 'command_receipt_get' }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 2) {
          return fauxAssistantMessage([
            fauxToolCall('agent_action_propose', {
              operationId: 'encounter.consultation.ask',
              input: {
                encounterId: targetEncounterId,
                encounterVersion: targetEncounterVersion,
                expectedConsultationVersion: targetConsultationVersion,
                message: '请描述头晕每次持续多久？',
                taskId: targetTaskId,
                taskVersion: targetTaskVersion,
              },
              expectedVersions: {},
              rationale: '免审批模式下由内置助手提出问诊追问',
            }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 3) {
          const parsed = agentActionProposeResponseSchema.parse(JSON.parse(proposedResultText))
          return fauxAssistantMessage([
            fauxToolCall('command_receipt_get', {
              operationId: 'encounter.consultation.ask',
              idempotencyKey: parsed.data.proposal.executionIdempotencyKey,
            }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('免审批问诊追问已执行并读取回执。')])
      },
    })

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    await setApprovalModes(runtime, adminCookie, { 'encounter.consultation.ask': 'auto' })

    const started = await startConsultationCase(runtime, DEMO_PASSWORD)
    targetEncounterId = started.encounterId
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorSessionId = getLatestSessionIdForEmail(runtime, 'doctor@demo.clinmesh.local')
    await claimTriagedOutpatientCase(runtime, {
      cookie: doctorCookie,
      doctorTaskId: started.doctorTaskId,
      encounterId: started.encounterId,
      encounterVersion: started.encounterVersion,
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
    })
    const caseBefore = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    targetEncounterVersion = caseBefore.encounter.versionId
    targetTaskId = caseBefore.taskId
    targetTaskVersion = caseBefore.taskVersion
    targetConsultationVersion = caseBefore.consultation!.version

    const created = agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: ORIGIN,
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
        },
        body: JSON.stringify({
          caseId: started.outpatientCaseId,
          encounterId: started.encounterId,
        }),
      })).json(),
    )

    const sendRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '帮我追问患者头晕持续时间并查询执行回执' }),
    })
    expect(sendRes.status).toBe(202)
    await waitForSessionIdle(
      runtime,
      created.session.sessionId,
      doctorCookie,
      'practitioner-role-outpatient-doctor',
    )

    const proposed = agentActionProposeResponseSchema.parse(JSON.parse(proposedResultText))
    expect(proposed.data.proposal).toMatchObject({
      approvalMode: 'auto',
      delegatedSessionId: doctorSessionId,
      delegatingActorId: 'actor-outpatient-doctor',
      executionActorId: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
      operationId: 'encounter.consultation.ask',
      proposedByActorId: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
      status: 'executed',
    })

    // 通过内置助手委托会话读取自动执行的问诊回执成功（不误拒）
    const receiptLookup = commandReceiptLookupSchema.parse(JSON.parse(receiptResultText))
    expect(receiptLookup.status).toBe('completed')

    // 真实 SQLite 委托会话核验端口：后台任务复检在有效期内返回 active
    const identityPort = runtime.moduleHost.ports.resolve(IDENTITY_PORT)
    const bgActor: ActorContext = {
      actorId: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
      actorKind: 'agent',
      autoProposalId: proposed.data.proposal.proposalId,
      delegatedSessionId: doctorSessionId,
      delegatingActorId: 'actor-outpatient-doctor',
      epoch: 'epoch-1',
      locationId: 'location-outpatient-clinic',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-outpatient-doctor',
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      roleCode: 'outpatient-doctor',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    }
    expect(identityPort.doctorTaskContextStatus(bgActor)).toBe('active')
    expect(identityPort.modelTaskContextStatus(bgActor, ['consultation.ask-question'])).toBe('active')

    const callDelegatedReceiptRead = async () => {
      const req = new Request(
        `${ORIGIN}/api/his/v1/command-receipts?operationId=encounter.consultation.ask&idempotencyKey=${encodeURIComponent(proposed.data.proposal.executionIdempotencyKey)}`,
        { method: 'GET', headers: { accept: 'application/json' } },
      )
      bindInProcessDelegatedSessionRequest(req.headers, {
        actorId: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
        delegatedSessionId: doctorSessionId,
        delegatingActorId: 'actor-outpatient-doctor',
        epoch: 'epoch-1',
        locationId: 'location-outpatient-clinic',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-outpatient-doctor',
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        roleCode: 'outpatient-doctor',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      })
      return runtime.app.fetch(req)
    }

    expect((await callDelegatedReceiptRead()).status).toBe(200)

    // 1) 会话过期 -> 后台复检变 inactive 且回执读取被拒（401 AGENT_TOKEN_INVALID）
    const sessionExpiry = z.object({ expires_at: z.number().int() }).parse(
      runtime.database.driver.prepare('SELECT expires_at FROM session WHERE id = ?').get(doctorSessionId),
    ).expires_at
    nowMs = sessionExpiry + 5_000
    expect(identityPort.doctorTaskContextStatus(bgActor)).toBe('inactive')
    expect(identityPort.modelTaskContextStatus(bgActor, ['consultation.ask-question'])).toBe('inactive')
    const expiredReceiptRes = await callDelegatedReceiptRead()
    expect(expiredReceiptRes.status).toBe(401)
    expect(apiErrorSchema.parse(await expiredReceiptRes.json()).error.code).toBe('AGENT_TOKEN_INVALID')

    // 2) 恢复时间后停用委托岗位 -> 后台复检变 inactive 且回执读取被拒
    nowMs = sessionExpiry - 60_000
    expect(identityPort.doctorTaskContextStatus(bgActor)).toBe('active')
    runtime.database.driver.prepare(`
      UPDATE practitioner_role_binding SET active = 0
      WHERE workspace_id = 'workspace-demo' AND practitioner_role_id = 'practitioner-role-outpatient-doctor'
    `).run()
    expect(identityPort.doctorTaskContextStatus(bgActor)).toBe('inactive')
    expect((await callDelegatedReceiptRead()).status).toBe(401)

    // 3) 恢复岗位后医生登出 -> 后台复检变 inactive 且回执读取被拒
    runtime.database.driver.prepare(`
      UPDATE practitioner_role_binding SET active = 1
      WHERE workspace_id = 'workspace-demo' AND practitioner_role_id = 'practitioner-role-outpatient-doctor'
    `).run()
    expect(identityPort.doctorTaskContextStatus(bgActor)).toBe('active')
    expect((await runtime.app.request('/api/auth/sign-out', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin: ORIGIN },
    })).status).toBe(200)
    expect(identityPort.doctorTaskContextStatus(bgActor)).toBe('inactive')
    expect(identityPort.modelTaskContextStatus(bgActor, ['consultation.ask-question'])).toBe('inactive')
    expect((await callDelegatedReceiptRead()).status).toBe(401)
  })

  it('6. 网关第 2 步固定规则：关闭“签发外部智能体授权”部署策略不影响内置助手；写预览记录的预检操作被拒且不出现在新工具投影中（目录身份口径不变）', async () => {
    const { runtime } = await createManagedRuntime({
      deploymentPolicy: {
        externalAgentGrants: false,
      },
    })

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    // 确认关闭外部智能体授权策略已生效（外部签发被拒）
    const externalClientRes = await runtime.app.request('/api/agent/v1/clients', {
      method: 'POST',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({ name: '被策略拦截的外部智能体' }),
    })
    expect(externalClientRes.status).toBe(200)
    const createdClient = z.object({ agentClientId: z.uuid() }).parse(await externalClientRes.json())
    const deniedExternalGrant = await runtime.app.request('/api/agent/v1/grants', {
      method: 'POST',
      headers: {
        ...commandHeaders(adminCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      body: JSON.stringify({
        agentClientId: createdClient.agentClientId,
        operationIds: ['doctor.case.get'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        ttlSeconds: 300,
      }),
    })
    expect(deniedExternalGrant.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedExternalGrant.json()).error.code).toBe('DEPLOYMENT_POLICY_DISABLED')

    const started = await startConsultationCase(runtime, DEMO_PASSWORD)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorSessionId = getLatestSessionIdForEmail(runtime, 'doctor@demo.clinmesh.local')
    await claimTriagedOutpatientCase(runtime, {
      cookie: doctorCookie,
      doctorTaskId: started.doctorTaskId,
      encounterId: started.encounterId,
      encounterVersion: started.encounterVersion,
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
    })
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', DEMO_PASSWORD)
    const cashierSessionId = getLatestSessionIdForEmail(runtime, 'cashier@demo.clinmesh.local')

    const dispatchDelegated = async (input: {
      method: 'GET' | 'POST'
      path: string
      delegatingActorId: string
      delegatedSessionId: string
      practitionerId: string
      practitionerRoleId: string
      roleCode: 'outpatient-doctor' | 'cashier'
      locationId: string
      body?: unknown
      idempotencyKey?: string
    }) => {
      const headers = new Headers({ accept: 'application/json' })
      if (input.idempotencyKey !== undefined) headers.set('idempotency-key', input.idempotencyKey)
      if (input.method !== 'GET') headers.set('content-type', 'application/json')
      const req = new Request(`${ORIGIN}${input.path}`, {
        method: input.method,
        headers,
        ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      })
      bindInProcessDelegatedSessionRequest(req.headers, {
        actorId: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
        delegatedSessionId: input.delegatedSessionId,
        delegatingActorId: input.delegatingActorId,
        epoch: 'epoch-1',
        locationId: input.locationId,
        organizationId: 'organization-clinmesh',
        practitionerId: input.practitionerId,
        practitionerRoleId: input.practitionerRoleId,
        roleCode: input.roleCode,
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      })
      return runtime.app.fetch(req)
    }

    const doctorDelegatedBase = {
      delegatingActorId: 'actor-outpatient-doctor',
      delegatedSessionId: doctorSessionId,
      practitionerId: 'practitioner-outpatient-doctor',
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      roleCode: 'outpatient-doctor' as const,
      locationId: 'location-outpatient-clinic',
    }

    // 1) 关闭外部智能体授权策略时，内置助手的 query、只读 preview 与 propose 均正常放行
    expect((await dispatchDelegated({
      ...doctorDelegatedBase,
      method: 'GET',
      path: `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
    })).status).toBe(200)

    expect((await dispatchDelegated({
      ...doctorDelegatedBase,
      method: 'GET',
      path: `/api/his/v1/encounters/${started.encounterId}/completion`,
    })).status).toBe(200)

    expect((await dispatchDelegated({
      ...doctorDelegatedBase,
      method: 'POST',
      path: '/api/his/v1/clinical-changesets/actions/propose',
      idempotencyKey: `idem-policy-free-${randomUUID()}`,
      body: {
        input: {
          subjectKind: 'outpatient',
          subjectId: started.outpatientCaseId,
          expectedRev: 0,
          turnId: 'turn-policy-free',
          proposals: [{
            groupKind: 'clinical-note',
            entries: [{
              fieldPath: 'clinicalNote.chiefComplaint',
              operation: 'set',
              value: '关闭外部授权策略下仍可提出草稿',
              rationale: '策略独立性验证',
            }],
          }],
        },
      },
    })).status).toBe(200)

    // 2) 会写入预览记录的预检操作在第 2 步被拒绝（403 OPERATION_NOT_ALLOWED）
    const signPreviewDenied = await dispatchDelegated({
      ...doctorDelegatedBase,
      method: 'POST',
      path: `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/preview-sign`,
      idempotencyKey: `idem-sign-preview-${randomUUID()}`,
      body: { expectedVersions: {}, input: { expectedDraftVersion: 1 } },
    })
    expect(signPreviewDenied.status).toBe(403)
    expect(apiErrorSchema.parse(await signPreviewDenied.json()).error.code).toBe('OPERATION_NOT_ALLOWED')

    const paymentPreviewDenied = await dispatchDelegated({
      delegatingActorId: 'actor-cashier',
      delegatedSessionId: cashierSessionId,
      practitionerId: 'practitioner-cashier',
      practitionerRoleId: 'practitioner-role-cashier',
      roleCode: 'cashier',
      locationId: 'location-billing-window',
      method: 'POST',
      path: '/api/his/v1/payments/actions/preview',
      idempotencyKey: `idem-pay-preview-${randomUUID()}`,
      body: {
        expectedVersions: {},
        input: {
          caseId: started.outpatientCaseId,
          category: 'laboratory',
          chargeItemId: 'ci-dummy',
          simulatorRule: 'success',
          tenders: [{ method: 'cash', amountFen: 100 }],
        },
      },
    })
    expect(paymentPreviewDenied.status).toBe(403)
    expect(apiErrorSchema.parse(await paymentPreviewDenied.json()).error.code).toBe('OPERATION_NOT_ALLOWED')

    const refundPreviewDenied = await dispatchDelegated({
      delegatingActorId: 'actor-cashier',
      delegatedSessionId: cashierSessionId,
      practitionerId: 'practitioner-cashier',
      practitionerRoleId: 'practitioner-role-cashier',
      roleCode: 'cashier',
      locationId: 'location-billing-window',
      method: 'POST',
      path: '/api/his/v1/refunds/actions/preview',
      idempotencyKey: `idem-refund-preview-${randomUUID()}`,
      body: {
        expectedVersions: {},
        input: {
          paymentId: 'pay-dummy',
          amountFen: 100,
          expectedSourceVersion: 1,
          simulatorRule: 'success',
        },
      },
    })
    expect(refundPreviewDenied.status).toBe(403)
    expect(apiErrorSchema.parse(await refundPreviewDenied.json()).error.code).toBe('OPERATION_NOT_ALLOWED')

    // 直接写命令同样在第 2 步被固定规则拦截
    const signCancelDenied = await dispatchDelegated({
      ...doctorDelegatedBase,
      method: 'POST',
      path: `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/cancel-sign`,
      idempotencyKey: `idem-sign-cancel-${randomUUID()}`,
      body: { expectedVersions: {}, input: { previewId: 'preview-dummy' } },
    })
    expect(signCancelDenied.status).toBe(403)
    expect(apiErrorSchema.parse(await signCancelDenied.json()).error.code).toBe('OPERATION_NOT_ALLOWED')

    // 3) 内置助手新工具投影不含任何写预览操作，且操作目录本身的 identities 口径不变
    const doctorDelegatedTools = runtime.agentRuntime.agentSessions.getRoleDelegatedHisToolNames?.('outpatient-doctor') ?? []
    const cashierDelegatedTools = runtime.agentRuntime.agentSessions.getRoleDelegatedHisToolNames?.('cashier') ?? []

    expect(doctorDelegatedTools).toEqual(expect.arrayContaining([
      'clinical_changeset_read',
      'clinical_changeset_propose',
      'agent_action_propose',
      'agent_action_list',
      'care_team_list',
      'doctor_case_get',
      'outpatient_previsit_read',
      'encounter_completion_preview',
    ]))
    expect(doctorDelegatedTools).not.toContain('encounter_clinical_document_sign_preview')
    expect(doctorDelegatedTools).not.toContain('encounter_clinical_document_sign_cancel')
    expect(cashierDelegatedTools).not.toContain('payment_preview')
    expect(cashierDelegatedTools).not.toContain('refund_preview')
    expect(cashierDelegatedTools).not.toContain('insurance_preview')

    // 操作目录中写预览操作的 identities 保持 ['agent', 'human'] 不变
    const writePreviewOps = hisOperationCatalog.filter(op => op.mode === 'preview' && op.risk === 'write')
    expect(writePreviewOps.length).toBeGreaterThan(0)
    for (const op of writePreviewOps) {
      expect(getHisOperation(op.id).identities).toContain('agent')
    }
    expect(cashierCookie.length).toBeGreaterThan(0)
    expect(doctorCookie.length).toBeGreaterThan(0)
  })

  it('7. 表单代填边界与提示词清理：清除体格检查诱导提示词、拦截单轨工作面与体格检查代填，并保留未接入工作面的表单代填能力', async () => {
    // 1) 检查工具定义与参数 Schema 中不再包含诱导填写体格检查的提示词
    const toolsBundle = createProductionHisToolsBundle({
      getDispatcher: () => undefined,
      getSessionScope: () => undefined,
      onMutationCommitted: async () => undefined,
    })
    const stageTool = toolsBundle.uiBridgeTools.find(t => t.name === 'ui_stage_form_draft')
    expect(stageTool).toBeDefined()
    expect(stageTool!.description).not.toContain('既往史、体格检查、初步评估')
    expect(stageTool!.description).toContain('严禁起草或填写体格检查发现')
    expect(JSON.stringify(stageTool!.parameters)).not.toContain('现病史、体格检查')
    expect(JSON.stringify(stageTool!.parameters)).toContain('禁止填写体格检查')

    // 2) 运行时验证：单轨临床工作面（clinical-proposal 启用）拦截体格检查与单轨临床字段代填，但未接入表单仍可正常发起界面桥接
    let capturedSystemPrompt = ''
    const stageOutputs: Array<{ text: string; isError: boolean }> = []
    let step = 0
    let testMode: 'blocked-single-track' | 'blocked-pe' | 'non-enrolled-ok' = 'blocked-single-track'

    const { runtime } = await createManagedRuntime({
      mockResponder: (context) => {
        const systemMessage = context.messages.find(message => message.role === 'system')
        const promptText = systemMessage?.role === 'system' ? getSystemMessageText(systemMessage) : ''
        if (capturedSystemPrompt.length === 0 && promptText.length > 0) {
          capturedSystemPrompt = promptText
        }
        step += 1
        const lastToolResult = context.messages.findLast(m => m.role === 'toolResult')
        if (step > 1 && lastToolResult?.role === 'toolResult') {
          const text = lastToolResult.content
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map(part => part.text)
            .join('\n')
          stageOutputs.push({ text, isError: lastToolResult.isError === true })
        }
        if (testMode === 'blocked-single-track') {
          if (step === 1) {
            return fauxAssistantMessage([
              fauxToolCall('ui_stage_form_draft', {
                changes: [{ ref: '体格检查', value: '双肺呼吸音清' }],
              }),
            ], { stopReason: 'toolUse' })
          }
          if (step === 2) {
            return fauxAssistantMessage([
              fauxToolCall('ui_act_workspace', {
                steps: [{ ref: '现病史', action: 'setValue', args: ['单轨工作面应改走 clinical_changeset_propose'] }],
              }),
            ], { stopReason: 'toolUse' })
          }
          return fauxAssistantMessage([fauxText('已按边界提示改用待签批变更提议。')])
        }
        if (testMode === 'blocked-pe') {
          if (step === 1) {
            return fauxAssistantMessage([
              fauxToolCall('ui_act_workspace', {
                steps: [{ ref: '体格检查', action: 'setValue', args: ['双肺呼吸音清'] }],
              }),
            ], { stopReason: 'toolUse' })
          }
          return fauxAssistantMessage([fauxText('已按体格检查红线停止代填。')])
        }
        // 未接入单轨的普通表单允许正常发起 UI 桥接代填
        if (step === 1) {
          return fauxAssistantMessage([
            fauxToolCall('ui_stage_form_draft', {
              changes: [{ ref: '分诊补充备注', value: '患者主诉站立后头晕加重' }],
            }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('已完成未接入工作面的浏览器内表单预填。')])
      },
    })

    const started = await startConsultationCase(runtime, DEMO_PASSWORD)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorSession = agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: ORIGIN,
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
        },
        body: JSON.stringify({
          caseId: started.outpatientCaseId,
          encounterId: started.encounterId,
        }),
      })).json(),
    )

    const sendStageRes = await runtime.app.request(`/api/agents/sessions/${doctorSession.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '测试表单代填边界' }),
    })
    expect(sendStageRes.status).toBe(202)
    await waitForSessionIdle(
      runtime,
      doctorSession.session.sessionId,
      doctorCookie,
      'practitioner-role-outpatient-doctor',
    )

    // 助手系统提示已同步 B5 体格检查起草边界与 B4 表单代填边界
    const ctxSnapRes = await runtime.app.request(`/api/agents/sessions/${doctorSession.session.sessionId}/context`, {
      headers: {
        cookie: doctorCookie,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
      },
    })
    expect(ctxSnapRes.status).toBe(200)
    const ctxSnap = z.object({
      latestCall: z.object({ id: z.string().min(1) }).nullable(),
    }).parse(await ctxSnapRes.json())
    expect(ctxSnap.latestCall).not.toBeNull()
    const callDetailRes = await runtime.app.request(
      `/api/agents/sessions/${doctorSession.session.sessionId}/model-calls/${ctxSnap.latestCall!.id}`,
      {
        headers: {
          cookie: doctorCookie,
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
        },
      },
    )
    expect(callDetailRes.status).toBe(200)
    const effectivePrompt = capturedSystemPrompt.length > 0 ? capturedSystemPrompt : await callDetailRes.text()
    expect(effectivePrompt).toContain('体格检查起草红线')
    expect(effectivePrompt).toContain('表单代填边界')
    expect(effectivePrompt).toContain('已隐藏 `ui_stage_form_draft`')
    expect(effectivePrompt).toContain('clinical_changeset_propose')
    expect(effectivePrompt).toContain('agent_action_propose')

    // 独立第二条用户消息验证体格检查红线纵深拦截（避免被第一条消息触发的 ui-autofill 停机保护提前阻断）
    step = 0
    testMode = 'blocked-pe'
    const sendPeRes = await runtime.app.request(`/api/agents/sessions/${doctorSession.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '测试体格检查红线' }),
    })
    expect(sendPeRes.status).toBe(202)
    await waitForSessionIdle(
      runtime,
      doctorSession.session.sessionId,
      doctorCookie,
      'practitioner-role-outpatient-doctor',
    )

    // 单轨门诊医生会话不再暴露 ui_stage_form_draft；直接尝试调用返回 tool_unavailable 与停机引导，
    // 且 ui_act_workspace 对单轨临床字段与体格检查也在服务端被纵深拦截，未向前端下发挂起桥接请求。
    expect(stageOutputs).toHaveLength(3)
    expect(stageOutputs[0]?.isError).toBe(true)
    expect(stageOutputs[0]?.text).toContain('tool_unavailable')
    expect(stageOutputs[0]?.text).toContain('[LOOP-GUARD:STOP]')
    expect(stageOutputs[1]?.isError).toBe(true)
    expect(stageOutputs[1]?.text).toContain('FORM_AUTOFILL_DISABLED_FOR_SINGLE_TRACK_SURFACE')
    expect(stageOutputs[2]?.isError).toBe(true)
    expect(stageOutputs[2]?.text).toContain('PHYSICAL_EXAM_SOURCE_NOT_ALLOWED')

    // 未接入单轨的普通工作面（分诊护士）保留表单代填能力
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', DEMO_PASSWORD)
    const triageSession = agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: triageCookie,
          origin: ORIGIN,
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-triage-nurse',
        },
        body: JSON.stringify({ title: '分诊表单代填验证' }),
      })).json(),
    )

    step = 0
    stageOutputs.length = 0
    testMode = 'non-enrolled-ok'
    await runtime.app.request(`/api/agents/sessions/${triageSession.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: triageCookie,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-triage-nurse',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '帮我预填分诊补充备注' }),
    })

    // 轮询等待 UI 桥接请求挂起并由模拟浏览器回传成功
    let parkedRequestId: string | undefined
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && parkedRequestId === undefined) {
      const pollRes = await runtime.app.request(`/api/agents/sessions/${triageSession.session.sessionId}`, {
        headers: {
          cookie: triageCookie,
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-triage-nurse',
        },
      })
      const polled = agentSessionDetailSchema.parse(await pollRes.json())
      parkedRequestId = polled.pendingUiRequests?.[0]?.requestId
      if (parkedRequestId === undefined) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    expect(parkedRequestId).toBeDefined()

    const bridgeReplyRes = await runtime.app.request(
      `/api/agents/sessions/${triageSession.session.sessionId}/ui-bridge/${parkedRequestId!}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: triageCookie,
          origin: ORIGIN,
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-triage-nurse',
        },
        body: JSON.stringify({
          ok: true,
          resultJson: JSON.stringify({ appliedCount: 1, appliedRefs: ['分诊补充备注'], skippedHumanEdited: [] }),
        }),
      },
    )
    expect(bridgeReplyRes.status).toBe(200)
    await waitForSessionIdle(
      runtime,
      triageSession.session.sessionId,
      triageCookie,
      'practitioner-role-triage-nurse',
    )
    expect(stageOutputs).toHaveLength(1)
    expect(stageOutputs[0]?.isError).toBe(false)
    expect(stageOutputs[0]?.text).toContain('分诊补充备注')
  })
})
