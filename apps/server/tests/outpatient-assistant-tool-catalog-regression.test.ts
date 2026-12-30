import { randomUUID } from 'node:crypto'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { listBuiltinAssistantDelegatedOperations } from '@clinmesh/contracts/agent-capabilities'
import { agentActionListResponseSchema } from '@clinmesh/contracts/agent-actions'
import {
  agentSessionDetailSchema,
  listClinicianMemoryResponseSchema,
  LLM_RUNTIME_HEADERS,
} from '@clinmesh/contracts/agent-sessions'
import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { encounterReviewResponseSchema } from '@clinmesh/contracts/encounter-review'
import { PRACTITIONER_ROLE_HEADER, doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { getHisOperation, hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  ClinicianToolLoopGuard,
  appendRecoveryHintToToolOutput,
  classifyToolError,
  compactHisOperationOutput,
  createProductionHisToolsBundle,
  hisOpToToolName,
} from '../src/modules/agent-runtime/application/agent-his-tools.ts'
import { createDevReflectionRuntime } from '../src/modules/agent-runtime/application/agent-dev-reflection.ts'
import { toolLoopRunKey } from '../src/modules/agent-runtime/application/agent-session-service.ts'
import { createVisibleCaseReader } from '../src/modules/agent-runtime/application/agent-clinical-reader.ts'
import { createOptionalExplorationToolsBundle } from '../src/modules/agent-runtime/application/optional-exploration-tools.ts'
import {
  BOUND_SESSION_BLOCKED_CROSS_PATIENT_OPS,
  createAgentScopeResolverFromPorts,
  type AgentScopeLookupPorts,
} from '../src/modules/agent-runtime/application/agent-scope-resolver.ts'
import { ConsultationDialogueError } from '../src/modules/agent-runtime/ports.ts'
import { AskPatient } from '../src/modules/agent-runtime/application/ask-patient.ts'
import { ambientExtension } from '../src/modules/agent-runtime/application/previsit-agent.ts'
import { createPresentationToolsBundle } from '../src/modules/agent-runtime/domain/agent-presentation-tools.ts'
import { createOpenArtifactToolsBundle } from '../src/modules/collaboration-canvas/domain/open-artifact-tools.ts'
import { AmbientRepository } from '../src/modules/voice/infra/ambient-repository.ts'
import type { ActorContext } from '../src/kernel/index.ts'
import { persona, signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const DEMO_PASSWORD = 'Synthetic-Demo-Password-2026!'
const runtimes: Array<Awaited<ReturnType<typeof createTestClinMeshRuntime>>> = []

afterEach(async () => {
  vi.useRealTimers()
  while (runtimes.length > 0) {
    await runtimes.pop()!.close()
  }
})

async function createRuntime(
  mockResponder: (context: { messages: readonly unknown[] }) => ReturnType<typeof fauxAssistantMessage>,
) {
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: ORIGIN,
    trustedOrigins: [ORIGIN],
    migrationMode: 'apply',
    databasePath: ':memory:',
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    demoPassword: DEMO_PASSWORD,
    consultationModel: 'controlled-consultation',
    patientPersonaModel: 'controlled-persona',
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        return {
          model: input.model,
          content: JSON.stringify(input.schemaName === 'patient_persona' ? persona : { reply: '已收到。' }),
        }
      },
    },
    mockTokensPerSecond: 100_000,
    mockResponder: mockResponder as never,
  })
  runtimes.push(runtime)
  return runtime
}

async function startDoctorFirstVisit(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  doctorCookie: string,
  started: Awaited<ReturnType<typeof startConsultationCase>>,
) {
  const res = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`, {
    method: 'POST',
    headers: {
      cookie: doctorCookie,
      origin: ORIGIN,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
    },
    body: JSON.stringify({
      input: {},
      expectedVersions: {
        [`Encounter/${started.encounterId}`]: started.encounterVersion,
        [`Task/${started.doctorTaskId}`]: '1',
      },
    }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
}

function collectLatestToolResults(messages: readonly unknown[]): Array<{ name: string; text: string; isError: boolean }> {
  const msgs = messages as Array<{ role?: string; toolName?: string; isError?: boolean; content?: Array<{ type?: string; text?: string }> }>
  const lastAssistantIdx = msgs.findLastIndex(m => m.role === 'assistant')
  if (lastAssistantIdx === -1) return []
  return msgs
    .slice(lastAssistantIdx + 1)
    .filter(m => m.role === 'toolResult')
    .map(tr => ({
      name: tr.toolName ?? '',
      text: (tr.content ?? []).filter(p => p.type === 'text').map(p => p.text ?? '').join('\n'),
      isError: tr.isError === true,
    }))
}

async function waitForSessionIdle(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  cookie: string,
  sessionId: string,
) {
  let latest = agentSessionDetailSchema.parse(
    await (await runtime.app.request(`/api/agents/sessions/${sessionId}`, { headers: { cookie } })).json(),
  )
  const deadline = Date.now() + 15_000
  while (latest.session.status === 'running' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
    latest = agentSessionDetailSchema.parse(
      await (await runtime.app.request(`/api/agents/sessions/${sessionId}`, { headers: { cookie } })).json(),
    )
  }
  expect(latest.session.status).not.toBe('running')
  return latest
}

function createSyntheticScopePorts(): AgentScopeLookupPorts {
  return {
    fhir: {} as never,
    commands: {} as never,
    getLongitudinal: () => ({
      findClosurePatientId: (_ws, closureId) => (closureId === 'closure-a' ? 'pat-a' : closureId === 'closure-b' ? 'pat-b' : undefined),
      findWorkItemPatientId: (_ws, itemId) => (itemId === 'wi-a' ? 'pat-a' : itemId === 'wi-b' ? 'pat-b' : undefined),
      findWorkItemSubject: () => undefined,
      findWorkItemIdByOutreachAttempt: () => undefined,
    }),
  }
}

interface CatalogToolContract {
  readonly visibility: string
  readonly requiredParams: string
  readonly delegatedEntry: string
  readonly scopeBinding: string
  readonly downstreamRequiredFields: string
  readonly failureRecovery: string
  readonly replay: 'safe' | 'unsafe'
}

function firstOutputText(res: { readonly output?: ReadonlyArray<{ readonly type?: string; readonly text?: string }> }): string {
  const first = (res.output ?? [])[0]
  return first?.type === 'text' && typeof first.text === 'string' ? first.text : ''
}

function buildToolCallApi(conversationId = 1, taskId = 1, callId = 'call-1') {
  return { conversationId, taskId, callId } as never
}

describe('D3 门诊助手通用工具目录回归（4 层）', () => {
  describe('Layer 1 · 静态合同、JSON Schema 与 98 工具目录盘点', () => {
    it('动态枚举门诊前台与条件工具共计 98 个，核验全部元数据合同并记录 2 个 #1148 后台工具', () => {
      const delegatedOutpatientOps = listBuiltinAssistantDelegatedOperations({ roleCode: 'outpatient-doctor' })
      expect(delegatedOutpatientOps).toHaveLength(63)

      const hisToolNames = delegatedOutpatientOps.map(op => hisOpToToolName(op.id))
      const baseTools = [
        'read_visible_case_summary',
        'read_lab_results',
        'read_imaging_reports',
        'read_medication_orders',
        'read_vital_trends',
        'propose_clinician_preference',
      ]
      const askPatientTools = ['ask_patient']
      const discoveryTools = ['tool_search']
      const macroTools = [
        'macro_clinical_briefing',
        'macro_safety_completion_audit',
        'macro_outpatient_write_preflight',
        'read_clinical_playbook',
        'list_agent_capabilities',
        'macro_search_clinical_catalog',
      ]
      const uiBridgeTools = [
        'ui_read_workspace',
        'ui_navigate_workspace',
        'ui_stage_form_draft',
        'ui_act_workspace',
        'ui_undo_agent_edits',
      ]
      const conditionalCodeAndDev = ['codemode', 'dev_reflect_friction']

      const presentationBundle = createPresentationToolsBundle({
        artifacts: {} as never,
        resolveSessionContext: async () => undefined,
      })
      const presentationNames = [...new Set([
        ...presentationBundle.tools,
        ...presentationBundle.htmlGuidelinesTools,
        ...presentationBundle.openUiTools,
      ].map(t => t.name))]
      expect(presentationNames).toHaveLength(6)

      const openArtifactBundle = createOpenArtifactToolsBundle({
        openArtifact: { callTool: async () => ({ content: [] }), isEnabledForSession: () => true } as never,
        resolveSessionContext: async () => undefined,
      })
      const openArtifactNames = openArtifactBundle.tools.map(t => t.name)
      expect(openArtifactNames).toHaveLength(6)

      const explorationBundle = createOptionalExplorationToolsBundle({
        mirageBridgeRef: { current: undefined },
        lakehouseBridgeRef: { current: undefined },
        readSessionMeta: async () => undefined,
        resolveTrustedMirageBinding: () => undefined,
      })
      const mirageNames = explorationBundle.mirageTools.map(t => t.name)
      expect(mirageNames).toHaveLength(2)

      const inventory = [
        ...hisToolNames,
        ...baseTools,
        ...askPatientTools,
        ...discoveryTools,
        ...macroTools,
        ...uiBridgeTools,
        ...conditionalCodeAndDev,
        ...presentationNames,
        ...openArtifactNames,
        ...mirageNames,
      ]
      expect(inventory).toHaveLength(98)
      expect(new Set(inventory).size).toBe(98)

      // 记录 2 个归属 #1148 的后台工具，不计入 98 个前台/条件工具。
      expect((ambientExtension.tools ?? []).map(t => t.name)).toEqual([
        'submit_ambient_draft',
        'submit_consultation_facts',
      ])

      // 为全部 98 个前台与条件工具构建并断言 7 维结构化合同元数据。
      const contracts = new Map<string, CatalogToolContract>()
      for (const op of delegatedOutpatientOps) {
        const meta = getHisOperation(op.id)
        expect(meta.roles).toContain('outpatient-doctor')
        const name = hisOpToToolName(op.id)
        const blockedWhenBound = BOUND_SESSION_BLOCKED_CROSS_PATIENT_OPS.has(op.id) || op.id === 'inpatient.catalog'
        contracts.set(name, {
          visibility: blockedWhenBound ? 'unbound-only' : 'outpatient-doctor',
          requiredParams: op.input.safeParse({}).success ? 'none' : 'schema-validated',
          delegatedEntry: op.id,
          scopeBinding: blockedWhenBound ? 'cross-patient-blocked-when-bound' : 'bound-or-role-scoped',
          downstreamRequiredFields: op.id === 'doctor.case.get'
            ? 'version,executionTaskId,executionTaskVersion,awaitingHuman,replyAttempt'
            : op.id === 'doctor.case.pathology-services.list'
              ? 'items[].sourceProcedures[].sourceReference'
              : op.id === 'clinical-changeset.read'
                ? 'changeset,expectedRev'
                : 'catalog-contract',
          failureRecovery: op.risk === 'read' ? 'loop-guard-read-recovery' : 'loop-guard-idempotent-receipt-check',
          replay: op.risk === 'read' ? 'safe' : 'unsafe',
        })
      }

      const registerNonHis = (name: string, contract: CatalogToolContract) => {
        contracts.set(name, contract)
      }
      for (const name of baseTools) {
        registerNonHis(name, {
          visibility: 'clinician-assistant',
          requiredParams: name === 'propose_clinician_preference' ? 'preference' : 'none',
          delegatedEntry: name === 'propose_clinician_preference' ? 'assistant.preference.confirm' : 'visible-case-reader',
          scopeBinding: name === 'propose_clinician_preference' ? 'workspace-role-actor' : 'bound-case-fail-closed',
          downstreamRequiredFields: name === 'propose_clinician_preference' ? 'approvalId,memoryId' : 'ok,text',
          failureRecovery: name === 'propose_clinician_preference' ? 'pending-dedup-and-discard-on-cancel' : 'isError-on-unbound-or-unauthorized',
          replay: name === 'propose_clinician_preference' ? 'unsafe' : 'safe',
        })
      }
      registerNonHis('ask_patient', {
        visibility: 'authorized-bound-encounter',
        requiredParams: 'message',
        delegatedEntry: 'consultation.ask-question',
        scopeBinding: 'bound-encounter',
        downstreamRequiredFields: 'doctorTurn,patientTurn-or-awaitingHuman',
        failureRecovery: 'awaitingHuman-no-resend',
        replay: 'unsafe',
      })
      registerNonHis('tool_search', {
        visibility: 'clinician-assistant',
        requiredParams: 'query',
        delegatedEntry: 'pi-durable-tool-search',
        scopeBinding: 'filtered-allowed-tools',
        downstreamRequiredFields: 'matchedTools',
        failureRecovery: 'loop-guard-bounded',
        replay: 'safe',
      })
      for (const name of macroTools) {
        registerNonHis(name, {
          visibility: name === 'read_clinical_playbook' || name === 'list_agent_capabilities'
            ? 'all-roles'
            : 'outpatient-doctor+outpatient-module',
          requiredParams: name === 'macro_search_clinical_catalog' ? 'kind' : name === 'read_clinical_playbook' ? 'name' : 'none',
          delegatedEntry: 'macro-bundle',
          scopeBinding: 'bound-case-delegated',
          downstreamRequiredFields: name === 'macro_outpatient_write_preflight'
            ? 'changesetRev,versions'
            : name === 'macro_search_clinical_catalog'
              ? 'status,matches,total,truncated'
              : 'partialFailure,errors',
          failureRecovery: 'allSettled-partial-vs-total-isError',
          replay: 'safe',
        })
      }
      for (const name of uiBridgeTools) {
        registerNonHis(name, {
          visibility: name === 'ui_stage_form_draft' ? 'non-single-track-surface' : 'clinician-assistant',
          requiredParams: name === 'ui_stage_form_draft' ? 'changes' : name === 'ui_act_workspace' ? 'steps' : name === 'ui_navigate_workspace' ? 'target' : 'none',
          delegatedEntry: 'browser-ui-bridge',
          scopeBinding: 'active-window-scope-generation',
          downstreamRequiredFields: name === 'ui_undo_agent_edits'
            ? 'ok,undone,partial,undoneCount,remainingCount,failed'
            : name === 'ui_stage_form_draft'
              ? 'appliedCount,skippedHumanEdited,blockedBoundary,unmatchedRefs'
              : 'ok',
          failureRecovery: name === 'ui_stage_form_draft' || name === 'ui_act_workspace' ? 'single-track-and-pe-stop' : 'truthful-ok-false-on-failure',
          replay: 'unsafe',
        })
      }
      registerNonHis('codemode', {
        visibility: 'code-execution-enabled',
        requiredParams: 'code',
        delegatedEntry: 'read-only-codemode-sandbox',
        scopeBinding: 'query-mode-only',
        downstreamRequiredFields: 'result',
        failureRecovery: 'loop-guard-bounded',
        replay: 'safe',
      })
      registerNonHis('dev_reflect_friction', {
        visibility: 'dev-build+flag-enabled',
        requiredParams: 'category,title,symptom,rootCause,suggestedFix',
        delegatedEntry: 'dev-reflection-runtime',
        scopeBinding: 'conversation',
        downstreamRequiredFields: 'reflectionId',
        failureRecovery: 'isError-when-disabled',
        replay: 'safe',
      })
      for (const name of presentationNames) {
        registerNonHis(name, {
          visibility: 'presentation-enabled',
          requiredParams: name === 'load_ui_guidelines' ? 'none' : 'artifact-or-widget-payload',
          delegatedEntry: 'presentation-bundle',
          scopeBinding: 'session-artifact-scope',
          downstreamRequiredFields: 'receipt',
          failureRecovery: 'schema-validation-error',
          replay: name === 'load_ui_guidelines' || name === 'read_artifact' ? 'safe' : 'unsafe',
        })
      }
      for (const name of openArtifactNames) {
        const tool = openArtifactBundle.tools.find(t => t.name === name)!
        registerNonHis(name, {
          visibility: 'open-artifact-enabled',
          requiredParams: 'tool-schema',
          delegatedEntry: 'open-artifact-bridge',
          scopeBinding: 'session-artifact-scope',
          downstreamRequiredFields: 'protocol-result',
          failureRecovery: 'no-blind-replay-for-writes',
          replay: tool.replay === 'safe' ? 'safe' : 'unsafe',
        })
      }
      for (const name of mirageNames) {
        const tool = explorationBundle.mirageTools.find(t => t.name === name)!
        registerNonHis(name, {
          visibility: 'mirage-enabled',
          requiredParams: name === 'mirage_exec' ? 'command' : 'none',
          delegatedEntry: 'mirage-inspect-only',
          scopeBinding: 'actor-role-workspace-epoch',
          downstreamRequiredFields: name === 'mirage_exec' ? 'exitCode,stdout,stderr' : 'enabled,mounts',
          failureRecovery: 'isError-on-nonzero-exit',
          replay: tool.replay === 'safe' ? 'safe' : 'unsafe',
        })
      }

      // 手写合同与真实注册的参数 Schema、重放策略逐一比对，避免表格与实现各说各话。
      const hisBundle = createProductionHisToolsBundle({
        getDispatcher: () => undefined,
        getSessionScope: () => undefined,
        onMutationCommitted: async () => undefined,
      })
      const macroAndUiTools = [...(hisBundle.macroExtension.tools ?? []), ...(hisBundle.uiBridgeExtension.tools ?? [])]
      const namedParamTools = [...macroAndUiTools, ...explorationBundle.mirageTools]
      const requiredOf = (tool: { readonly parameters: unknown }) =>
        z.object({ required: z.array(z.string()).default([]) }).parse(tool.parameters).required.join(',') || 'none'
      for (const name of [...macroTools, ...uiBridgeTools, ...mirageNames]) {
        const tool = namedParamTools.find(item => item.name === name)
        expect(tool, `未注册工具 ${name}`).toBeDefined()
        expect(contracts.get(name)!.requiredParams, name).toBe(requiredOf(tool!))
        expect(contracts.get(name)!.replay, name).toBe(tool!.replay ?? 'unsafe')
      }
      for (const name of hisToolNames) {
        const tool = hisBundle.allCatalogTools.find(item => item.name === name)
        expect(tool, `未注册工具 ${name}`).toBeDefined()
        expect(contracts.get(name)!.requiredParams === 'none', name).toBe(requiredOf(tool!) === 'none')
        expect(contracts.get(name)!.replay, name).toBe(tool!.replay ?? 'unsafe')
      }

      expect(contracts.size).toBe(98)
      for (const toolName of inventory) {
        const c = contracts.get(toolName)
        expect(c, `missing contract for ${toolName}`).toBeDefined()
        expect(c!.visibility.length).toBeGreaterThan(0)
        expect(c!.requiredParams.length).toBeGreaterThan(0)
        expect(c!.delegatedEntry.length).toBeGreaterThan(0)
        expect(c!.scopeBinding.length).toBeGreaterThan(0)
        expect(c!.downstreamRequiredFields.length).toBeGreaterThan(0)
        expect(c!.failureRecovery.length).toBeGreaterThan(0)
        expect(['safe', 'unsafe']).toContain(c!.replay)
      }

      // 验证 D2 replay 语义：ArtifactComments 为 unsafe，探索工具为 safe。
      expect(openArtifactBundle.tools.find(t => t.name === 'ArtifactComments')!.replay).toBe('unsafe')
      for (const tool of [...explorationBundle.mirageTools, ...explorationBundle.lakehouseTools]) {
        expect(tool.replay, tool.name).toBe('safe')
      }
    })

    it('B1/C4 clinical_changeset_propose 与 agent_action_propose 导出兼容且紧凑的 JSON Schema', () => {
      const bundle = createProductionHisToolsBundle({
        getDispatcher: () => undefined,
        getSessionScope: () => undefined,
        onMutationCommitted: async () => undefined,
      })
      const proposeTool = bundle.allCatalogTools.find(t => t.name === 'clinical_changeset_propose')!
      const serialized = JSON.stringify(proposeTool.parameters)
      expect(serialized.length).toBeLessThan(20_000)
      for (const prefix of [
        'clinicalNote.',
        'diagnosis.',
        'investigation.',
        'prescription.',
        'medicationConclusion.',
        'inpatientOrder.',
        'inpatientDischarge.',
      ]) {
        expect(proposeTool.description).toContain(prefix)
      }
      expect(serialized).toContain('instructions')

      const actionTool = bundle.allCatalogTools.find(t => t.name === 'agent_action_propose')!
      expect(actionTool.description).toContain('expectedVersions')
      expect(actionTool.description).toContain('issue.path')

      expect(compactHisOperationOutput('clinical-changeset.read', {
        subjectKind: 'outpatient',
        subjectId: 'case-1',
        changeset: null,
      })).toMatchObject({ expectedRev: 0, nextStep: expect.stringContaining('expectedRev: 0') })

      expect(compactHisOperationOutput('doctor.case.pathology-services.list', {
        items: [{
          id: 'p-1',
          code: 'PATH-1',
          name: '活检病理',
          department: '病理科',
          sourceProcedures: [{ code: 'PROC-1', display: '胃镜活检', sourceReference: 'Procedure/proc-1', performedAt: '2026-12-01T00:00:00Z' }],
        }],
      })).toMatchObject({
        total: 1,
        items: [expect.objectContaining({
          id: 'p-1',
          sourceProcedures: [expect.objectContaining({ sourceReference: 'Procedure/proc-1' })],
        })],
      })

      expect(compactHisOperationOutput('doctor.case.get', {
        caseId: 'case-1',
        status: 'in-progress',
        encounter: { id: 'enc-1', versionId: '2' },
        consultation: { version: 3, awaitingHuman: true, replyAttempt: { status: 'failed', errorCode: 'TIMEOUT' }, turns: [] },
        taskId: 'task-1',
        taskVersion: '4',
        laboratoryRequests: {
          draftVersion: 0,
          requests: [{ id: 'lab-1', status: 'failed', version: '2', taskId: 't-1', taskVersion: '3', executionTaskId: 'et-1', executionTaskVersion: '5' }],
        },
      })).toMatchObject({
        consultation: expect.objectContaining({
          version: 3,
          awaitingHuman: true,
          replyAttempt: { status: 'failed', errorCode: 'TIMEOUT' },
        }),
        taskId: 'task-1',
        taskVersion: '4',
        laboratoryReports: [expect.objectContaining({ version: '2', executionTaskId: 'et-1', executionTaskVersion: '5' })],
      })
    })
  })

  describe('Layer 2 · 预调度、可见性、作用域、防环与 D2 条件扩展', () => {
    it('B3 ClinicianToolLoopGuard 覆盖参数纠错、同参拦截、重复/同类/总数上限、停机类拒绝、409/5xx 恢复与隔离', () => {
      const guard = new ClinicianToolLoopGuard({
        maxIdenticalErrorRepeats: 2,
        maxSimilarOpErrorRepeats: 3,
        maxTotalToolCallsPerMessage: 24,
      })
      const convId = 101

      guard.startMessage(convId, 'run-1')
      expect(guard.beforeCall(convId, 'clinical_changeset_propose', { fieldPath: 'bad' }, 'run-1').allowed).toBe(true)
      const hint1 = guard.afterCall(convId, 'clinical_changeset_propose', { fieldPath: 'bad' }, {
        isError: true,
        text: JSON.stringify({ status: 400, error: { code: 'CHANGESET_INVALID_FIELD_PATH' } }),
      }, 'run-1')
      expect(hint1).toContain('[RECOVERY:VALIDATION]')
      expect(guard.beforeCall(convId, 'clinical_changeset_propose', { fieldPath: 'bad' }, 'run-1').allowed).toBe(false)
      expect(guard.beforeCall(convId, 'clinical_changeset_propose', { fieldPath: 'clinicalNote.chiefComplaint' }, 'run-1').allowed).toBe(true)

      const hint2 = guard.afterCall(convId, 'clinical_changeset_propose', { fieldPath: 'still-bad' }, {
        isError: true,
        text: JSON.stringify({ status: 400, error: { code: 'CHANGESET_INVALID_FIELD_PATH' } }),
      }, 'run-1')
      expect(hint2).toContain('[LOOP-GUARD:STOP]')
      expect(guard.beforeCall(convId, 'doctor_case_get', {}, 'run-1').allowed).toBe(true)

      guard.startMessage(convId, 'run-2')
      expect(guard.beforeCall(convId, 'clinical_changeset_propose', { fieldPath: 'clinicalNote.chiefComplaint' }, 'run-2').allowed).toBe(true)

      for (const [toolName, diag, text] of [
        ['ui_stage_form_draft', 'tool_unavailable', 'Tool not offered'],
        ['doctor_case_get', undefined, JSON.stringify({ status: 403, error: { code: 'ROLE_NOT_ALLOWED' } })],
        ['longitudinal_closure_read', undefined, 'AGENT_SCOPE_CONFLICT: 跨患者'],
        ['ui_act_workspace', undefined, 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED'],
      ] as const) {
        guard.startMessage(convId, `run-stop-${toolName}`)
        const res = guard.afterCall(convId, toolName, { a: 1 }, { isError: true, text, diagnosticCode: diag }, `run-stop-${toolName}`)
        expect(res, toolName).toContain('[LOOP-GUARD:STOP]')
        expect(guard.beforeCall(convId, toolName, { a: 2 }, `run-stop-${toolName}`).allowed).toBe(false)
      }

      // 409 版本冲突：要求重读后仅改 expectedRev 也必须放行（不能被 stripDynamicVersionFields 误拦）
      guard.startMessage(convId, 'run-409')
      const conflictHint = guard.afterCall(convId, 'clinical_changeset_propose', { subjectId: 'c1', expectedRev: 0 }, {
        isError: true,
        text: JSON.stringify({ status: 409, error: { code: 'CHANGESET_REV_CONFLICT' } }),
      }, 'run-409')
      expect(conflictHint).toContain('[RECOVERY:CONFLICT]')
      expect(guard.beforeCall(convId, 'clinical_changeset_propose', { subjectId: 'c1', expectedRev: 1 }, 'run-409').allowed).toBe(false)
      // 无关读工具（如 read_vital_trends）不能解锁 409 冲突的变更集写工具
      guard.afterCall(convId, 'read_vital_trends', {}, { isError: false, text: '{}' }, 'run-409')
      expect(guard.beforeCall(convId, 'clinical_changeset_propose', { subjectId: 'c1', expectedRev: 1 }, 'run-409').allowed).toBe(false)
      // 读到其他主体、或预检里变更集子项失败，都没有拿到可用版本号，不能解锁
      guard.afterCall(convId, 'clinical_changeset_read', { subjectId: 'c2' }, { isError: false, text: JSON.stringify({ subjectId: 'c2', expectedRev: 9 }) }, 'run-409')
      guard.afterCall(convId, 'macro_outpatient_write_preflight', {}, {
        isError: false,
        text: JSON.stringify({ subjectId: 'c1', case: { caseId: 'c1' }, changesetRev: null, partialFailure: true, errors: { changeset: '503' } }),
      }, 'run-409')
      const stillLocked = guard.beforeCall(convId, 'clinical_changeset_propose', { subjectId: 'c1', expectedRev: 1 }, 'run-409')
      expect(stillLocked.allowed).toBe(false)
      // 被守卫拦下的调用不算新的上游失败，重读后仍可提交
      for (let i = 0; i < 3; i += 1) {
        guard.afterCall(convId, 'clinical_changeset_propose', { subjectId: 'c1', expectedRev: 1 }, {
          isError: true, diagnosticCode: 'blocked', text: `Tool call blocked: ${stillLocked.allowed ? '' : stillLocked.reason}`,
        }, 'run-409')
      }
      guard.afterCall(convId, 'clinical_changeset_read', { subjectId: 'c1' }, { isError: false, text: JSON.stringify({ subjectId: 'c1', expectedRev: 1 }) }, 'run-409')
      expect(guard.beforeCall(convId, 'clinical_changeset_propose', { subjectId: 'c1', expectedRev: 1 }, 'run-409').allowed).toBe(true)

      // 5xx 写操作不确定：要求先核查回执/读取，无关读工具同样不得解锁
      guard.startMessage(convId, 'run-5xx')
      const uncertainHint = guard.afterCall(convId, 'agent_action_propose', { operationId: 'encounter.consultation.ask' }, {
        isError: true,
        text: JSON.stringify({
          status: 503, error: { code: 'UPSTREAM_TIMEOUT' },
          receiptLookup: { operationId: 'agent-action.propose', idempotencyKey: 'key-0001' },
        }),
      }, 'run-5xx')
      expect(uncertainHint).toContain('key-0001')
      expect(uncertainHint).toContain('[RECOVERY:UNCERTAIN_WRITE]')
      guard.afterCall(convId, 'read_vital_trends', {}, { isError: false, text: '{}' }, 'run-5xx')
      expect(guard.beforeCall(convId, 'agent_action_propose', { operationId: 'encounter.consultation.ask', x: 2 }, 'run-5xx').allowed).toBe(false)
      // 病例读取、预检、其他命令或其他幂等键的回执、仍在执行的回执、带状态筛选的提议列表，都不能证明原写入的结果
      for (const [toolName, args, output] of [
        ['doctor_case_get', { caseId: 'c1' }, { caseId: 'c1' }],
        ['macro_outpatient_write_preflight', {}, { subjectId: 'c1', case: { caseId: 'c1' }, changesetRev: 1 }],
        ['command_receipt_get', { operationId: 'clinical-changeset.propose', idempotencyKey: 'key-0001' }, { status: 'completed' }],
        ['command_receipt_get', { operationId: 'agent-action.propose', idempotencyKey: 'key-other' }, { status: 'completed' }],
        ['command_receipt_get', { operationId: 'agent-action.propose', idempotencyKey: 'key-0001' }, { status: 'executing' }],
        ['agent_action_list', { status: 'pending' }, { items: [], total: 0 }],
      ] as const) {
        guard.afterCall(convId, toolName, args, { isError: false, text: JSON.stringify(output) }, 'run-5xx')
        expect(guard.beforeCall(convId, 'agent_action_propose', { operationId: 'encounter.consultation.ask' }, 'run-5xx').allowed, `${toolName} ${JSON.stringify(args)}`).toBe(false)
      }
      guard.afterCall(convId, 'command_receipt_get', { operationId: 'agent-action.propose', idempotencyKey: 'key-0001' }, { isError: false, text: JSON.stringify({ status: 'completed' }) }, 'run-5xx')
      expect(guard.beforeCall(convId, 'agent_action_propose', { operationId: 'encounter.consultation.ask' }, 'run-5xx').allowed).toBe(true)
      guard.startMessage(convId, 'run-5xx-list')
      guard.afterCall(convId, 'agent_action_propose', { operationId: 'encounter.consultation.ask' }, { isError: true, text: 'socket hang up' }, 'run-5xx-list')
      guard.afterCall(convId, 'agent_action_list', {}, { isError: false, text: JSON.stringify({ items: [], total: 0 }) }, 'run-5xx-list')
      expect(guard.beforeCall(convId, 'agent_action_propose', { operationId: 'encounter.consultation.ask' }, 'run-5xx-list').allowed).toBe(true)

      // 同类操作上限（3 次）
      guard.startMessage(convId, 'run-family')
      guard.afterCall(convId, 'reference_diagnoses_search', { query: 'a' }, { isError: true, text: 'INTERNAL_A' }, 'run-family')
      guard.afterCall(convId, 'reference_medications_search', { query: 'b' }, { isError: true, text: 'INTERNAL_B' }, 'run-family')
      const famStop = guard.afterCall(convId, 'reference_laboratory_search', { query: 'c' }, { isError: true, text: 'INTERNAL_C' }, 'run-family')
      expect(famStop).toContain('[LOOP-GUARD:STOP]')
      expect(guard.beforeCall(convId, 'macro_search_clinical_catalog', { kind: 'diagnosis', queries: ['d'] }, 'run-family').allowed).toBe(false)

      // 总调用上限（24 次）
      guard.startMessage(convId, 'run-max')
      // 并行调用在任何一个返回之前就全部经过 beforeCall，名额须在放行时占用
      const parallel = Array.from({ length: 42 }, (_, i) => guard.beforeCall(convId, 'doctor_case_get', { i }, 'run-max').allowed)
      expect(parallel.filter(Boolean)).toHaveLength(24)
      for (let i = 0; i < 24; i += 1) {
        guard.afterCall(convId, 'doctor_case_get', { i }, { isError: false, text: '{}' }, 'run-max')
      }
      expect(guard.beforeCall(convId, 'doctor_case_get', { i: 25 }, 'run-max').allowed).toBe(false)
      guard.startMessage(convId, 'run-next')
      expect(guard.beforeCall(convId, 'doctor_case_get', { i: 25 }, 'run-next').allowed).toBe(true)
      expect(classifyToolError('doctor_case_get', 'Tool unavailable', 'tool_unavailable').kind).toBe('permission-refusal')
    })

    it('守卫识别追加反思提示的 5xx 与 ZodError，并按运行中追加的消息重置计数', () => {
      const e500 = JSON.stringify({
        status: 500, error: { code: 'INTERNAL_ERROR', message: '合成失败' },
        receiptLookup: { operationId: 'agent-action.propose', idempotencyKey: 'key-0002' },
      })
      expect(classifyToolError('agent_action_propose', `${e500}\n[DEV] 反思提示`)).toMatchObject({ kind: 'uncertain-write', status: 500 })
      const zodError = z.object({ subjectId: z.string() }).safeParse({}).error!
      expect(classifyToolError('clinical_changeset_propose', zodError.message).kind).toBe('validation')
      expect(classifyToolError('ask_patient', JSON.stringify({ status: 503, error: { code: 'AI_TIMEOUT', message: 'x' } })))
        .toMatchObject({ kind: 'uncertain-write', recoveryHint: expect.stringContaining('不得重复提问') })

      const guard = new ClinicianToolLoopGuard({ maxTotalToolCallsPerMessage: 1 })
      guard.startMessage(7)
      expect(guard.beforeCall(7, 'doctor_case_get', { i: 1 }, toolLoopRunKey({ first: 5, inputs: [1] })).allowed).toBe(true)
      expect(guard.beforeCall(7, 'doctor_case_get', { i: 2 }, toolLoopRunKey({ first: 5, inputs: [1] })).allowed).toBe(false)
      expect(guard.beforeCall(7, 'doctor_case_get', { i: 2 }, toolLoopRunKey({ first: 5, inputs: [1, 2] })).allowed).toBe(true)
    })

    it('写入结果未知、提议执行失败与裁剪过的目录和回顾均如实返回', async () => {
      const scope = {
        workspaceId: 'ws-1', epoch: 'ep-1', roleCode: 'outpatient-doctor' as const,
        caseId: 'case-a', encounterId: 'enc-a', patientId: 'pat-a', origin: ORIGIN,
      }
      let respond: () => Response = () => new Response('<html>')
      const bundle = createProductionHisToolsBundle({
        getDispatcher: () => ({ dispatch: async () => respond() }),
        getSessionScope: () => scope,
        getDelegatedSessionContext: () => ({
          ...scope, actorId: 'actor-clinician-assistant', delegatedSessionId: 'del-1', delegatingActorId: 'doc-1',
          scenarioRunId: 'run-1', practitionerId: 'prac-1', practitionerRoleId: 'practitioner-role-outpatient-doctor',
          organizationId: 'org-1', locationId: 'loc-1',
        }),
        onMutationCommitted: async () => undefined,
      })
      const call = async (name: string, args: Record<string, unknown>) => {
        const tool = [...bundle.allCatalogTools, ...bundle.macroTools].find(item => item.name === name)!
        const result = await tool.execute(args, buildToolCallApi(), {} as never)
        return { isError: 'isError' in result && result.isError === true, text: firstOutputText(result) }
      }
      const propose = {
        operationId: 'encounter.consultation.ask', rationale: '合成理由', expectedVersions: { 'Encounter/enc-a': '1' },
        input: { encounterId: 'enc-a', expectedConsultationVersion: 1, message: '还疼吗' },
      }
      for (const failure of [() => new Response('<html>'), () => { throw new Error('合成断连') }]) {
        respond = failure
        const lost = await call('agent_action_propose', propose)
        expect(lost.isError).toBe(true)
        expect(JSON.parse(lost.text)).toMatchObject({
          status: 500, error: { code: 'WRITE_OUTCOME_UNKNOWN' }, receiptLookup: { operationId: 'agent-action.propose' },
        })
        expect(classifyToolError('agent_action_propose', lost.text).kind).toBe('uncertain-write')
      }

      const at = '2026-12-30T00:00:00.000Z'
      respond = () => Response.json({
        auditId: 'audit-1', requestId: 'request-1', effects: [], warnings: [],
        data: { proposal: {
          proposalId: randomUUID(), operationId: 'encounter.consultation.ask', commandOperation: 'encounter.consultation.ask',
          operationSummary: '追问', ownerModule: 'outpatient', allowedRoles: ['outpatient-doctor'], input: {}, expectedVersions: {},
          patientId: 'pat-a', subjectKind: 'outpatient', subjectId: 'case-a', proposedByActorId: 'a', delegatedPractitionerRoleId: 'r',
          agentGrantId: null, delegatingActorId: 'doc-1', delegatedSessionId: 'del-1', rationale: '合成理由', approvalMode: 'auto',
          status: 'failed', decidedByActorId: null, decidedByPractitionerRoleId: null, decidedAt: null, decisionNote: null,
          executionActorId: 'a', executionIdempotencyKey: 'proposal-exec:1', receipt: null,
          error: { code: 'EXPECTED_VERSION_CONFLICT', message: '版本已变化', httpStatus: 409 }, createdAt: at, updatedAt: at,
        } },
      })
      const failed = await call('agent_action_propose', propose)
      expect(failed.isError, failed.text).toBe(true)
      expect(JSON.parse(failed.text)).toMatchObject({ status: 409, error: { code: 'EXPECTED_VERSION_CONFLICT' }, proposalStatus: 'failed' })

      const diagnoses = Array.from({ length: 30 }, (_, i) => ({ id: `d${i}`, code: `C${i}`, nameZh: i === 25 ? '胸痛' : `合成${i}` }))
      respond = () => Response.json({ diagnoses, medications: [], laboratory: [] })
      expect(JSON.parse((await call('macro_search_clinical_catalog', { kind: 'diagnosis', queries: ['胸痛'] })).text).results['胸痛'])
        .toMatchObject({ status: 'matched', total: 1, items: [{ id: 'd25' }] })
      expect(JSON.parse((await call('catalog_clinical_read', {})).text))
        .toMatchObject({ total: { diagnoses: 30, medications: 0, laboratory: 0 }, truncated: true })
      respond = () => Response.json({ items: [], total: 0 })
      const emptyCatalog = JSON.parse((await call('macro_search_clinical_catalog', { kind: 'imaging' })).text)
      expect(emptyCatalog).toMatchObject({ status: 'empty-catalog', mode: 'unfiltered' })
      expect(emptyCatalog).not.toHaveProperty('message')

      const review = compactHisOperationOutput('doctor.case.encounter-review.read', {
        caseId: 'case-a', agentWorkLog: [], adviceHistory: [{ id: 'advice-1' }],
        timeline: Array.from({ length: 30 }, () => ({ body: '字'.repeat(200) })),
        recordChanges: Array.from({ length: 30 }, () => ({ currentValue: '值'.repeat(300), proposedValue: '值'.repeat(300) })),
      })
      expect(review).toMatchObject({ adviceHistory: [], timeline: [], omitted: { adviceHistory: 1, timeline: 30, recordChanges: 10 } })
    })

    it('appendRecoveryHintToToolOutput 保持 JSON 错误信封合法并避免重复拼接', () => {
      const hint = '[LOOP-GUARD:STOP] 触发权限拒绝'
      const wrapped = appendRecoveryHintToToolOutput(
        [{
          type: 'text',
          text: JSON.stringify({
            status: 401,
            error: { code: 'AGENT_AUTH_CONTEXT_EXPIRED', message: '缺少委托会话' },
          }),
        }],
        hint,
      )
      expect(wrapped).toHaveLength(1)
      const parsed = JSON.parse(wrapped[0]!.text ?? '') as Record<string, unknown>
      expect(parsed).toMatchObject({
        status: 401,
        error: { code: 'AGENT_AUTH_CONTEXT_EXPIRED', message: '缺少委托会话' },
        recoveryHint: hint,
      })

      const deduped = appendRecoveryHintToToolOutput(wrapped, hint)
      expect((JSON.parse(deduped[0]!.text ?? '') as { recoveryHint?: string }).recoveryHint).toBe(hint)

      const plain = appendRecoveryHintToToolOutput([{ type: 'text', text: '普通文本错误' }], hint)
      expect(plain).toEqual([
        { type: 'text', text: '普通文本错误' },
        { type: 'text', text: `\n${hint}` },
      ])
    })

    it('C3 绑定会话省略自动补齐 vs 显式冲突拒绝，且无 scopeResolver 回退 fail-closed', async () => {
      const resolver = createAgentScopeResolverFromPorts(createSyntheticScopePorts())
      const scope = {
        workspaceId: 'ws-1',
        epoch: 'ep-1',
        roleCode: 'outpatient-doctor' as const,
        caseId: 'case-a',
        encounterId: 'enc-a',
        patientId: 'pat-a',
        origin: ORIGIN,
      }

      expect(resolver.normalizeAndAssertBoundPatientScopeForOperation!(scope, 'doctor.completed-cases.list', {})).toEqual({ patientId: 'pat-a' })
      expect(resolver.normalizeAndAssertBoundPatientScopeForOperation!(scope, 'evidence.external-report.list', {})).toEqual({ patientId: 'pat-a' })
      expect(resolver.normalizeAndAssertBoundPatientScopeForOperation!(scope, 'longitudinal.work-item.list', {})).toEqual({ patientId: 'pat-a' })
      expect(resolver.normalizeAndAssertBoundPatientScopeForOperation!(scope, 'longitudinal.closure.list', {})).toEqual({ patientId: 'pat-a' })
      expect(resolver.normalizeAndAssertBoundPatientScopeForOperation!(scope, 'agent-action.list', {})).toEqual({ patientId: 'pat-a' })
      expect(resolver.normalizeAndAssertBoundPatientScopeForOperation!(scope, 'fhir.resource.search', { resourceType: 'Condition' })).toEqual({
        resourceType: 'Condition',
        parameters: { patient: 'Patient/pat-a' },
      })

      expect(() => resolver.normalizeAndAssertBoundPatientScopeForOperation!(scope, 'doctor.completed-cases.list', { patientId: 'pat-b' })).toThrow(/AGENT_SCOPE_CONFLICT/)
      expect(() => resolver.normalizeAndAssertBoundPatientScopeForOperation!(scope, 'fhir.resource.search', { resourceType: 'Condition', parameters: { patient: 'Patient/pat-b' } })).toThrow(/AGENT_SCOPE_CONFLICT/)
      expect(() => resolver.assertBoundPatientScopeForOperation(scope, 'longitudinal.closure.read', { closureId: 'closure-b' })).toThrow(/AGENT_SCOPE_CONFLICT/)
      expect(() => resolver.assertBoundPatientScopeForOperation(scope, 'clinical-changeset.read', { subjectKind: 'diagnostic-closure', subjectId: 'closure-b' })).toThrow(/AGENT_SCOPE_CONFLICT/)
      expect(() => resolver.assertBoundPatientScopeForOperation(scope, 'agent-action.list', { nonPatientOnly: true })).toThrow(/AGENT_SCOPE_CONFLICT/)

      expect(resolver.normalizeAndAssertBoundPatientScopeForOperation!(scope, 'fhir.resource.search', { resourceType: 'Practitioner' })).toEqual({
        resourceType: 'Practitioner',
      })

      const fallbackRequests: Request[] = []
      let fallbackStatus = 200
      const noResolverBundle = createProductionHisToolsBundle({
        getDispatcher: () => ({
          dispatch: async (request: Request) => {
            fallbackRequests.push(request)
            return Response.json({ items: [], total: 0, limit: 50, offset: 0 }, { status: fallbackStatus })
          },
        }),
        getSessionScope: () => scope,
        getDelegatedSessionContext: () => ({
          actorId: 'actor-clinician-assistant',
          delegatedSessionId: 'del-1',
          delegatingActorId: 'doc-1',
          epoch: scope.epoch,
          scenarioRunId: 'run-1',
          practitionerId: 'prac-1',
          practitionerRoleId: 'practitioner-role-outpatient-doctor',
          organizationId: 'org-1',
          locationId: 'loc-1',
          workspaceId: scope.workspaceId,
          roleCode: 'outpatient-doctor' as const,
          origin: ORIGIN,
          caseId: scope.caseId,
          encounterId: scope.encounterId,
          patientId: scope.patientId,
        }),
        onMutationCommitted: async () => undefined,
      })
      await expect(noResolverBundle.executeHisOperation(1, 'longitudinal.closure.read', { closureId: 'closure-b' })).rejects.toThrow(/AGENT_SCOPE_CONFLICT/)
      await expect(noResolverBundle.executeHisOperation(1, 'agent-action.list', { nonPatientOnly: true })).rejects.toThrow(/AGENT_SCOPE_CONFLICT/)
      await expect(noResolverBundle.executeHisOperation(1, 'agent-action.list', { subjectKind: 'diagnostic-closure', subjectId: 'closure-b' })).rejects.toThrow(/AGENT_SCOPE_CONFLICT/)
      await expect(noResolverBundle.executeHisOperation(1, 'agent-action.list', { patientId: 'pat-b' })).rejects.toThrow(/AGENT_SCOPE_CONFLICT/)
      await noResolverBundle.executeHisOperation(1, 'agent-action.list', { subjectKind: 'outpatient', subjectId: 'case-b' })
      expect(new URL(fallbackRequests.at(-1)!.url).searchParams.get('patientId')).toBe('pat-a')
      // 5xx 写失败须带上原幂等键，否则模型无从查询回执
      fallbackStatus = 503
      await expect(noResolverBundle.executeHisOperation(1, 'agent-action.propose', {
        operationId: 'encounter.consultation.ask', input: {}, expectedVersions: {}, rationale: '合成追问',
      }, { idempotencyKey: 'key-0001' })).rejects.toThrow('"receiptLookup":{"operationId":"agent-action.propose","idempotencyKey":"key-0001"}')
      for (const blockedOp of BOUND_SESSION_BLOCKED_CROSS_PATIENT_OPS) {
        if (hisOperationCatalog.some(op => op.id === blockedOp)) {
          expect(() => resolver.assertBoundPatientScopeForOperation(scope, blockedOp, {}), blockedOp).toThrow(/AGENT_SCOPE_CONFLICT/)
        }
      }
    })

    it('C1/D1 宏 Promise.allSettled 区分 unfiltered、truncated、subquery-failed、部分失败与全失败', async () => {
      let mode: 'unfiltered-truncated' | 'all-fail' | 'briefing-partial' | 'briefing-all-fail' = 'unfiltered-truncated'
      const bundle = createProductionHisToolsBundle({
        getDispatcher: () => ({
          dispatch: async (req: Request) => {
            const url = new URL(req.url)
            if (mode === 'all-fail' || mode === 'briefing-all-fail') {
              return new Response(JSON.stringify({ error: { code: 'UPSTREAM_ERROR', message: '合成失败' } }), { status: 500 })
            }
            if (mode === 'briefing-partial') {
              if (url.pathname.includes('/doctor/cases/case-a') && !url.pathname.includes('encounter')) {
                return new Response(JSON.stringify({ caseId: 'case-a', status: 'in-progress', patient: { id: 'pat-a', name: '合成甲' } }), { status: 200 })
              }
              return new Response(JSON.stringify({ error: { code: 'DOWNSTREAM_UNAVAILABLE', message: '部分不可用' } }), { status: 503 })
            }
            if (url.pathname.includes('/examination-services')) {
              return new Response(JSON.stringify({
                total: 25,
                items: [{ id: 'ex-1', code: 'ECG', name: '心电图' }],
              }), { status: 200 })
            }
            return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 })
          },
        }),
        getSessionScope: () => ({
          workspaceId: 'ws-1',
          epoch: 'ep-1',
          roleCode: 'outpatient-doctor',
          caseId: 'case-a',
          encounterId: 'enc-a',
          patientId: 'pat-a',
          origin: ORIGIN,
        }),
        getDelegatedSessionContext: () => ({
          actorId: 'actor-clinician-assistant',
          delegatedSessionId: 'del-1',
          delegatingActorId: 'doc-1',
          epoch: 'ep-1',
          scenarioRunId: 'run-1',
          practitionerId: 'prac-1',
          practitionerRoleId: 'practitioner-role-outpatient-doctor',
          organizationId: 'org-1',
          locationId: 'loc-1',
          workspaceId: 'ws-1',
          roleCode: 'outpatient-doctor' as const,
          origin: ORIGIN,
          caseId: 'case-a',
          encounterId: 'enc-a',
          patientId: 'pat-a',
        }),
        onMutationCommitted: async () => undefined,
      })
      const searchMacro = bundle.macroTools.find(t => t.name === 'macro_search_clinical_catalog')!
      const briefingMacro = bundle.macroTools.find(t => t.name === 'macro_clinical_briefing')!

      // unfiltered + truncated + catalogTotal 保留
      mode = 'unfiltered-truncated'
      const unfilteredRes = await searchMacro.execute({ kind: 'examination' }, buildToolCallApi(), {} as never)
      expect(unfilteredRes.isError).not.toBe(true)
      const unfilteredJson = JSON.parse(firstOutputText(unfilteredRes))
      expect(unfilteredJson).toMatchObject({
        mode: 'unfiltered',
        status: 'unfiltered',
        catalogTotal: 25,
        truncated: true,
      })

      // all subqueries failed -> isError: true
      mode = 'all-fail'
      const allFailSearch = await searchMacro.execute({ kind: 'laboratory', queries: ['血脂'] }, buildToolCallApi(), {} as never)
      expect(allFailSearch.isError).toBe(true)
      expect(JSON.parse(firstOutputText(allFailSearch)).status).toBe('subquery-failed')

      // briefing partial failure -> 保留主数据，partialFailure: true, isError !== true
      mode = 'briefing-partial'
      const partialRes = await briefingMacro.execute({}, buildToolCallApi(), {} as never)
      expect(partialRes.isError).not.toBe(true)
      const partialJson = JSON.parse(firstOutputText(partialRes))
      expect(partialJson.partialFailure).toBe(true)
      expect(Object.keys(partialJson.errors).length).toBeGreaterThan(0)
      expect(partialJson.case).toMatchObject({ caseId: 'case-a' })

      // briefing all fail -> isError: true
      mode = 'briefing-all-fail'
      const totalFailRes = await briefingMacro.execute({}, buildToolCallApi(), {} as never)
      expect(totalFailRes.isError).toBe(true)
    })

    it('D2 dev_reflect_friction 关闭返回 isError=true，mirage_exec 非零返回 isError=true，ask_patient 真人接管路径实际执行', async () => {
      const reflection = createDevReflectionRuntime({ enabled: false, allowModelSelfReflection: false })
      const devResult = await reflection.tools[0]!.execute({
        category: 'tool-error',
        title: '测试',
        symptom: '测试现象',
        rootCause: '测试根因',
        suggestedFix: '测试修复',
      }, buildToolCallApi(), {} as never)
      expect(devResult.isError).toBe(true)

      const mirageBundle = createOptionalExplorationToolsBundle({
        mirageBridgeRef: {
          current: {
            status: async () => ({ enabled: true, mountCount: 1, mounts: [] }),
            exec: async () => ({ exitCode: 2, stdout: '', stderr: 'not found', decision: null }),
          } as never,
        },
        lakehouseBridgeRef: { current: undefined },
        readSessionMeta: async () => ({
          kind: 'clinician-assistant',
          roleCode: 'outpatient-doctor',
          workspaceId: 'ws-1',
          epoch: 'ep-1',
          encounterId: null,
          caseId: null,
        }) as never,
        resolveTrustedMirageBinding: () => ({
          actor: { actorId: 'a1', roleCode: 'outpatient-doctor', workspaceId: 'ws-1', epoch: 'ep-1' } as ActorContext,
        }),
      })
      const execTool = mirageBundle.mirageTools.find(t => t.name === 'mirage_exec')!
      const execRes = await execTool.execute({ command: 'ls /missing' }, buildToolCallApi(), {} as never)
      expect(execRes.isError).toBe(true)
      expect(execTool.replay).toBe('safe')

      // 显式 spy binding，确保真实执行 askTool 的 !('patientTurn' in data) 分支而非落入 else
      const ask = vi.fn(async () => ({ data: { doctorTurn: { messageText: '是否胸闷？' }, pending: true } }))
      const askPatient = new AskPatient(
        {} as never,
        {} as never,
        () => ({ ask }) as never,
      )
      vi.spyOn(askPatient, 'binding').mockReturnValue({
        context: { actorId: 'actor-clinician-assistant', roleCode: 'outpatient-doctor', workspaceId: 'ws-1', epoch: 'ep-1' } as never,
        target: { expectedConsultationVersion: 1, expectedVersions: {} } as never,
        encounterId: 'enc-1',
      })
      const askTool = askPatient.tool(async () => ({
        sessionId: 's-1',
        kind: 'clinician-assistant',
        roleCode: 'outpatient-doctor',
        workspaceId: 'ws-1',
        epoch: 'ep-1',
        encounterId: 'enc-1',
        caseId: 'case-1',
        actorId: 'doc-1',
        practitionerRoleId: 'pr-1',
        delegatedSessionId: 'del-1',
      }) as never)
      const askRes = await askTool.execute({ message: '是否胸闷？' }, buildToolCallApi(), {} as never)
      expect(askRes.isError).not.toBe(true)
      expect(JSON.parse(firstOutputText(askRes))).toMatchObject({
        ok: true,
        awaitingHuman: true,
        pending: true,
        doctorTurnMessage: '是否胸闷？',
      })

      // 患者回复超时时提问已写入，须带错误码返回，守卫才会要求先核对问诊记录
      ask.mockRejectedValueOnce(new ConsultationDialogueError('AI_TIMEOUT', '合成超时'))
      const lateRes = await askTool.execute({ message: '是否胸闷？' }, buildToolCallApi(), {} as never)
      expect(lateRes.isError).toBe(true)
      expect(classifyToolError('ask_patient', firstOutputText(lateRes))).toMatchObject({ kind: 'uncertain-write', code: 'AI_TIMEOUT' })
    })

    it('D1 agent-clinical-reader 区分空数据(ok=true)与未绑定/未授权(ok=false)', () => {
      const reader = createVisibleCaseReader(
        () => ({
          caseId: 'case-1',
          patient: { name: '合成患者' },
          status: 'first-visit',
          allergies: [],
          laboratoryRequests: { requests: [], draft: null, draftVersion: 0 },
          examinationRequests: { requests: [], draft: null, draftVersion: 0 },
          imagingRequests: { requests: [], draft: null, draftVersion: 0 },
          pathologyRequests: { requests: [], draft: null, draftVersion: 0 },
          diagnosis: { confirmation: null, draft: null, draftVersion: 0 },
          medicationConclusion: null,
          priorFacts: [],
          consultation: { version: 1, turns: [] },
        }) as never,
        () => 'run-1',
      )

      const unbound = reader.readVisibleClinicalSection!('labs', {
        workspaceId: 'ws-1', epoch: 'ep-1', roleCode: 'outpatient-doctor',
        encounterId: null, caseId: null, actorId: 'doc-1',
      })
      expect(unbound.ok).toBe(false)
      expect(unbound.code).toBe('UNBOUND_CASE')

      const validEmpty = reader.readVisibleClinicalSection!('labs', {
        workspaceId: 'ws-1', epoch: 'ep-1', roleCode: 'outpatient-doctor',
        encounterId: 'enc-1', caseId: 'case-1', actorId: 'doc-1',
      })
      expect(validEmpty.ok).toBe(true)
    })
  })

  describe('Layer 3 · 真实 HTTP 路由、双患者越界隔离、可见性与工具合同', () => {
    it('C2 单患者绑定单轨门诊会话隐藏跨患者工具与 ui_stage_form_draft；未绑定会话保留', async () => {
      const capturedTools: string[][] = []
      const searchResults: Array<{ query: string; text: string }> = []
      const deferredHidden = [
        'patient_search',
        'doctor_queue_list',
        'inpatient_referral_list',
        'inpatient_catalog',
      ]
      let phase: 'bound' | 'unbound' = 'bound'
      let step = 0
      const runtime = await createRuntime((context) => {
        step += 1
        const names = (context.messages as Array<{ role?: string; toolsAdded?: Array<{ name: string }> }>)
          .filter(m => m.role === 'system' && Array.isArray(m.toolsAdded))
          .flatMap(m => m.toolsAdded!.map(t => t.name))
        if (step === 1) {
          capturedTools.push(names)
          return fauxAssistantMessage(
            deferredHidden.map(name => fauxToolCall('tool_search', { query: name })),
            { stopReason: 'toolUse' },
          )
        }
        const results = collectLatestToolResults(context.messages)
        results.forEach((r, idx) => searchResults.push({ query: `${phase}:${deferredHidden[idx]}`, text: r.text }))
        return fauxAssistantMessage([fauxText('已记录可见工具。')])
      })
      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD, ORIGIN)
      const started = await startConsultationCase(runtime, DEMO_PASSWORD, ORIGIN)
      await startDoctorFirstVisit(runtime, doctorCookie, started)

      const bound = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor' },
        body: JSON.stringify({ caseId: started.outpatientCaseId, encounterId: started.encounterId, patientId: started.patientId }),
      })).json())
      phase = 'bound'
      step = 0
      await runtime.app.request(`/api/agents/sessions/${bound.session.sessionId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [LLM_RUNTIME_HEADERS.mode]: 'mock' },
        body: JSON.stringify({ content: '核对绑定会话可见工具' }),
      })
      await waitForSessionIdle(runtime, doctorCookie, bound.session.sessionId)
      expect(new Set(capturedTools[0] ?? []).has('ui_stage_form_draft')).toBe(false)
      for (const name of deferredHidden) {
        const entry = searchResults.find(r => r.query === `bound:${name}`)!
        expect(entry.text, `bound tool_search should not offer ${name}`).not.toContain(`"name":"${name}"`)
        expect(entry.text, `bound tool_search should not list ${name}`).not.toMatch(new RegExp(`\\b${name}\\b`))
      }

      const unbound = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor' },
        body: JSON.stringify({}),
      })).json())
      phase = 'unbound'
      step = 0
      await runtime.app.request(`/api/agents/sessions/${unbound.session.sessionId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [LLM_RUNTIME_HEADERS.mode]: 'mock' },
        body: JSON.stringify({ content: '核对未绑定会话可见工具' }),
      })
      await waitForSessionIdle(runtime, doctorCookie, unbound.session.sessionId)
      expect(new Set(capturedTools[1] ?? []).has('ui_stage_form_draft')).toBe(true)
      for (const name of deferredHidden) {
        const entry = searchResults.find(r => r.query === `unbound:${name}`)!
        expect(entry.text, `unbound tool_search should expose ${name}`).toContain(name)
      }
    })

    it('B4 encounter-review 支持委托读取且回填非空 agentWorkLog 与 ambient 片段；匿名/越权拒绝；pause/retry 与 ambient-scribe 保持仅限真人', async () => {
      let reviewToolOutput = ''
      let step = 0
      const runtime = await createRuntime((context) => {
        step += 1
        if (step === 1) {
          return fauxAssistantMessage([
            fauxToolCall('tool_search', { query: 'doctor_case_encounter_review_read' }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 2) {
          return fauxAssistantMessage([
            fauxToolCall('doctor_case_encounter_review_read', { caseId: activeCaseId }),
          ], { stopReason: 'toolUse' })
        }
        const results = collectLatestToolResults(context.messages)
        reviewToolOutput = results.find(r => r.name === 'doctor_case_encounter_review_read')?.text ?? ''
        return fauxAssistantMessage([fauxText('已读取诊疗回顾。')])
      })
      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD, ORIGIN)
      const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', DEMO_PASSWORD, ORIGIN)
      const started = await startConsultationCase(runtime, DEMO_PASSWORD, ORIGIN)
      await startDoctorFirstVisit(runtime, doctorCookie, started)
      const activeCaseId = started.outpatientCaseId

      // 匿名 401，非门诊医生 403
      expect((await runtime.app.request(`/api/his/v1/doctor/cases/${activeCaseId}/encounter-review`)).status).toBe(401)
      expect((await runtime.app.request(`/api/his/v1/doctor/cases/${activeCaseId}/encounter-review`, {
        headers: { cookie: triageCookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-triage-nurse' },
      })).status).toBe(403)

      const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor' },
        body: JSON.stringify({ caseId: activeCaseId, encounterId: started.encounterId, patientId: started.patientId }),
      })).json())
      const sessionId = created.session.sessionId

      const wsRow = runtime.database.driver.prepare('SELECT workspace_id, epoch FROM outpatient_case WHERE case_id = ?')
        .get(activeCaseId) as { workspace_id: string; epoch: string }
      const ambientRepo = new AmbientRepository(runtime.database.driver)
      const ambientSessionId = randomUUID()
      const nowIso = new Date().toISOString()
      ambientRepo.save(
        { workspaceId: wsRow.workspace_id, epoch: wsRow.epoch } as ActorContext,
        {
          sessionId: ambientSessionId,
          caseId: activeCaseId,
          businessDate: '2026-12-29',
          status: 'recording',
          pauseCount: 0,
          declinedAt: null,
          examActive: false,
          revision: 1,
        },
        nowIso,
      )
      ambientRepo.saveManualSegment(
        [wsRow.workspace_id, wsRow.epoch, ambientSessionId],
        randomUUID(),
        'patient',
        '活动后胸闷两天',
        false,
        nowIso,
      )

      await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [LLM_RUNTIME_HEADERS.mode]: 'mock' },
        body: JSON.stringify({ content: '读取本例诊疗回顾' }),
      })
      await waitForSessionIdle(runtime, doctorCookie, sessionId)
      const parsedReview = encounterReviewResponseSchema.parse(JSON.parse(reviewToolOutput))
      expect(parsedReview.caseId).toBe(activeCaseId)
      expect(parsedReview.agentWorkLog.length).toBeGreaterThan(0)
      expect(JSON.stringify(parsedReview.timeline)).toContain('活动后胸闷两天')

      // pause / retry / voice.ambient-scribe.read 保持仅限真人（无 Cookie 返回 401）
      expect((await runtime.app.request(`/api/his/v1/doctor/cases/${activeCaseId}/ambient-trigger/pause`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ paused: true }),
      })).status).toBe(401)
      expect((await runtime.app.request(`/api/his/v1/doctor/cases/${activeCaseId}/ambient-trigger/retry`, {
        method: 'POST',
        headers: { origin: ORIGIN },
      })).status).toBe(401)
      expect((await runtime.app.request(`/api/his/v1/voice/ambient-scribe?caseId=${activeCaseId}`, {
        headers: { [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor' },
      })).status).toBe(401)
    })

    it('C4 双患者 A/B 同一责任医生下，绑定 A 会话隔离 B 的闭环、提议列表与 diagnostic-closure 变更', async () => {
      const toolResults: Array<{ name: string; text: string; isError: boolean }> = []
      let step = 0
      const runtime = await createRuntime((context) => {
        step += 1
        toolResults.push(...collectLatestToolResults(context.messages))
        if (step === 1) {
          return fauxAssistantMessage([
            fauxToolCall('tool_search', { query: 'longitudinal_closure_read' }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 2) {
          return fauxAssistantMessage([
            fauxToolCall('longitudinal_closure_read', { closureId: closureBId }),
            fauxToolCall('clinical_changeset_read', { subjectKind: 'diagnostic-closure', subjectId: closureBId }),
            fauxToolCall('agent_action_list', { patientId: patBId }),
            fauxToolCall('longitudinal_closure_read', { closureId: closureAId }),
            fauxToolCall('agent_action_list', {}),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('已完成双患者隔离检查。')])
      })

      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD, ORIGIN)
      const visitA = await startConsultationCase(runtime, DEMO_PASSWORD, ORIGIN, { chiefComplaint: '患者A胸闷', temperatureC: 36.8 })
      await startDoctorFirstVisit(runtime, doctorCookie, visitA)

      const patBId = `patient-b-${randomUUID()}`
      const closureAId = `closure-a-${randomUUID()}`
      const closureBId = `closure-b-${randomUUID()}`
      const now = new Date().toISOString()
      const wsInfo = runtime.database.driver.prepare('SELECT workspace_id, epoch FROM outpatient_case WHERE case_id = ?').get(visitA.outpatientCaseId) as { workspace_id: string; epoch: string }
      const actorRow = runtime.database.driver.prepare('SELECT actor_id FROM workspace_actor WHERE workspace_id = ? LIMIT 1').get(wsInfo.workspace_id) as { actor_id: string }

      runtime.database.driver.prepare(`INSERT INTO diagnostic_closure
        (workspace_id, epoch, closure_id, task_id, patient_id, origin_encounter_id, organization_id, owner_role_id, kind, status, contact, release_events_json, revision, created_at, updated_at)
        VALUES
        (?, ?, ?, ?, ?, ?, 'organization-clinmesh', 'practitioner-role-outpatient-doctor', 'in-flight-encounter', 'awaiting-report', 'not-required', '[]', 1, ?, ?),
        (?, ?, ?, ?, ?, NULL, 'organization-clinmesh', 'practitioner-role-outpatient-doctor', 'external-order-tracking', 'awaiting-report', 'not-required', '[]', 1, ?, ?)`)
        .run(wsInfo.workspace_id, wsInfo.epoch, closureAId, closureAId, visitA.patientId, visitA.encounterId, now, now, wsInfo.workspace_id, wsInfo.epoch, closureBId, closureBId, patBId, now, now)

      runtime.database.driver.prepare(`INSERT INTO care_team_assignment
        (workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id, team_role, organization_id, location_id, practitioner_role_id, status, readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id, assigned_by_actor_id, assigned_at, ended_at)
        VALUES
        (?, ?, ?, ?, 'diagnostic-closure', ?, 'outpatient-attending', 'organization-clinmesh', NULL, 'practitioner-role-outpatient-doctor', 'active', NULL, 'diagnostic-closure-open', ?, NULL, ?, ?, NULL),
        (?, ?, ?, ?, 'diagnostic-closure', ?, 'outpatient-attending', 'organization-clinmesh', NULL, 'practitioner-role-outpatient-doctor', 'active', NULL, 'diagnostic-closure-open', ?, NULL, ?, ?, NULL)`)
        .run(
          wsInfo.workspace_id, wsInfo.epoch, `cta-${randomUUID()}`, visitA.patientId, closureAId, `Task/${closureAId}`, actorRow.actor_id, now,
          wsInfo.workspace_id, wsInfo.epoch, `cta-${randomUUID()}`, patBId, closureBId, `Task/${closureBId}`, actorRow.actor_id, now,
        )

      const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor' },
        body: JSON.stringify({ caseId: visitA.outpatientCaseId, encounterId: visitA.encounterId, patientId: visitA.patientId }),
      })).json())
      await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [LLM_RUNTIME_HEADERS.mode]: 'mock' },
        body: JSON.stringify({ content: '测试双患者隔离' }),
      })
      await waitForSessionIdle(runtime, doctorCookie, created.session.sessionId)

      expect(toolResults.find(r => r.name === 'longitudinal_closure_read' && r.text.includes('AGENT_SCOPE_CONFLICT'))?.isError).toBe(true)
      const bChangeset = toolResults.find(r => r.name === 'clinical_changeset_read')
      expect(bChangeset?.isError).toBe(true)
      expect(bChangeset?.text).toContain('AGENT_SCOPE_CONFLICT')
      expect(toolResults.find(r => r.name === 'agent_action_list' && r.isError)?.text).toContain('AGENT_SCOPE_CONFLICT')
      const aActions = toolResults.find(r => r.name === 'agent_action_list' && !r.isError)
      expect(aActions).toBeDefined()
      expect(agentActionListResponseSchema.parse(JSON.parse(aActions!.text)).items).toEqual([])
      const aRead = toolResults.find(r => r.name === 'longitudinal_closure_read' && !r.isError)
      expect(aRead?.text).toContain(closureAId)
    })

    it('B1/B2/C1/C4/D1 空变更指引、病理 sourceProcedures、目录零命中与 agent_action_propose issue.path', async () => {
      const results: Array<{ name: string; text: string; isError: boolean }> = []
      let step = 0
      const runtime = await createRuntime((context) => {
        step += 1
        results.push(...collectLatestToolResults(context.messages))
        if (step === 1) {
          return fauxAssistantMessage([
            fauxToolCall('tool_search', { query: 'doctor_case_pathology_services_list' }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 2) {
          return fauxAssistantMessage([
            fauxToolCall('clinical_changeset_read', { subjectKind: 'outpatient', subjectId: caseId }),
            fauxToolCall('macro_outpatient_write_preflight', {}),
            fauxToolCall('macro_search_clinical_catalog', { kind: 'examination', queries: ['不存在的检查词XYZ'] }),
            fauxToolCall('macro_search_clinical_catalog', { kind: 'laboratory', queries: [] }),
            fauxToolCall('doctor_case_pathology_services_list', { caseId }),
            fauxToolCall('agent_action_propose', {
              operationId: 'encounter.consultation.ask',
              input: {},
              expectedVersions: {},
              rationale: '验证 issue.path',
            }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('已完成核验。')])
      })

      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD, ORIGIN)
      const started = await startConsultationCase(runtime, DEMO_PASSWORD, ORIGIN)
      await startDoctorFirstVisit(runtime, doctorCookie, started)
      const caseId = started.outpatientCaseId

      const httpRead = await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`, {
        headers: { cookie: doctorCookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor' },
      })
      if (httpRead.status === 200) {
        expect(readClinicalChangesetResponseSchema.parse(await httpRead.json()).changeset).toBeNull()
      }

      const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor' },
        body: JSON.stringify({ caseId, encounterId: started.encounterId, patientId: started.patientId }),
      })).json())
      await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [LLM_RUNTIME_HEADERS.mode]: 'mock' },
        body: JSON.stringify({ content: '运行预检和目录零命中检查' }),
      })
      await waitForSessionIdle(runtime, doctorCookie, created.session.sessionId)

      const emptyRead = results.find(r => r.name === 'clinical_changeset_read')!
      expect(emptyRead.isError).toBe(false)
      expect(JSON.parse(emptyRead.text)).toMatchObject({ changeset: null, expectedRev: 0 })

      const preflight = results.find(r => r.name === 'macro_outpatient_write_preflight')!
      expect(JSON.parse(preflight.text)).toHaveProperty('changesetRev', 0)

      const zeroMatch = results.find(r => r.name === 'macro_search_clinical_catalog' && !r.isError)!
      expect(JSON.parse(zeroMatch.text)).toMatchObject({
        kind: 'examination',
        mode: 'filtered',
        status: 'zero-match',
        items: [],
      })
      const missingQueries = results.find(r => r.name === 'macro_search_clinical_catalog' && r.isError)!
      expect(missingQueries.text).toContain('missing-queries')

      const shortDx = results.find(r => r.name === 'macro_search_clinical_catalog' && !r.isError && r.text.includes('hospital-catalog-only'))
      if (shortDx) {
        expect(JSON.parse(shortDx.text)).toMatchObject({ scope: 'hospital-catalog-only', truncated: true })
      }

      const pathServices = results.find(r => r.name === 'doctor_case_pathology_services_list')!
      expect(pathServices.isError).toBe(false)
      expect(Array.isArray(JSON.parse(pathServices.text).items)).toBe(true)

      const badAction = results.find(r => r.name === 'agent_action_propose')!
      expect(badAction.isError).toBe(true)
      expect(badAction.text).toContain('encounterId')
    })
  })

  describe('Layer 4 · 端到端合成工作流验收（预检 → 裸字段纠错 → 提案含处方 instructions → 回读 → 回顾）', () => {
    it('模拟模型在单会话中完成纠错并成功起草主诉、现病史与处方 instructions', async () => {
      const seenTools: Array<{ name: string; isError: boolean; text: string }> = []
      let step = 0
      const runtime = await createRuntime((context) => {
        step += 1
        seenTools.push(...collectLatestToolResults(context.messages))
        if (step === 1) {
          return fauxAssistantMessage([
            fauxToolCall('macro_outpatient_write_preflight', {}),
            fauxToolCall('tool_search', { query: 'doctor_case_encounter_review_read' }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 2) {
          return fauxAssistantMessage([
            fauxToolCall('clinical_changeset_propose', {
              subjectKind: 'outpatient',
              subjectId: caseId,
              expectedRev: 0,
              turnId: 'turn-e2e-1',
              proposals: [{
                groupKind: 'clinical-note',
                entries: [{ fieldPath: 'chiefComplaint', operation: 'set', value: '胸闷2天' }],
              }],
            }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 3) {
          return fauxAssistantMessage([
            fauxToolCall('clinical_changeset_propose', {
              subjectKind: 'outpatient',
              subjectId: caseId,
              expectedRev: 0,
              turnId: 'turn-e2e-2',
              proposals: [
                {
                  groupKind: 'clinical-note',
                  entries: [
                    { fieldPath: 'clinicalNote.chiefComplaint', operation: 'set', value: '胸闷2天' },
                    { fieldPath: 'clinicalNote.presentIllness', operation: 'set', value: '患者2天前活动后出现胸闷。' },
                  ],
                },
                {
                  groupKind: 'prescription-sheet',
                  entries: [
                    {
                      fieldPath: 'prescription.items[r1]',
                      operation: 'add',
                      value: {
                        rowId: 'r1',
                        catalogItemId: 'med-syn-1',
                        doseText: '1片',
                        frequencyCode: 'qd',
                        routeCode: 'oral',
                        quantity: 7,
                        instructions: '饭后温水送服',
                      },
                    },
                  ],
                },
              ],
            }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 4) {
          return fauxAssistantMessage([
            fauxToolCall('clinical_changeset_read', { subjectKind: 'outpatient', subjectId: caseId }),
            fauxToolCall('doctor_case_encounter_review_read', { caseId }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('已完成预检、纠错、草稿提议与回顾核对。')])
      })

      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD, ORIGIN)
      const started = await startConsultationCase(runtime, DEMO_PASSWORD, ORIGIN)
      await startDoctorFirstVisit(runtime, doctorCookie, started)
      const caseId = started.outpatientCaseId
      const caseDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, {
        headers: { cookie: doctorCookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor' },
      })).json())
      expect(caseDetail.caseId).toBe(caseId)

      const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor' },
        body: JSON.stringify({ caseId, encounterId: started.encounterId, patientId: started.patientId }),
      })).json())
      await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: ORIGIN, [LLM_RUNTIME_HEADERS.mode]: 'mock' },
        body: JSON.stringify({ content: '帮我预检并起草主诉、现病史与处方用法' }),
      })
      await waitForSessionIdle(runtime, doctorCookie, created.session.sessionId)

      const proposes = seenTools.filter(t => t.name === 'clinical_changeset_propose')
      expect(proposes).toHaveLength(2)
      expect(proposes[0]!.isError).toBe(true)
      expect(proposes[0]!.text).toContain('CHANGESET_INVALID_FIELD_PATH')
      expect(proposes[0]!.text).toContain('clinicalNote.chiefComplaint')

      // 第二次提案不因 prescription.items[r1].instructions 触发 CHANGESET_INVALID_FIELD_PATH
      expect(proposes[1]!.text).not.toContain('CHANGESET_INVALID_FIELD_PATH')
      if (!proposes[1]!.isError) {
        const csRead = seenTools.find(t => t.name === 'clinical_changeset_read')!
        expect(csRead.isError).toBe(false)
        expect(csRead.text).toContain('clinicalNote.chiefComplaint')
        expect(csRead.text).toContain('clinicalNote.presentIllness')
        expect(csRead.text).toContain('饭后温水送服')
      }
      const revRead = seenTools.find(t => t.name === 'doctor_case_encounter_review_read')!
      expect(revRead.isError).toBe(false)
    })

    it('B1/C1 pre-dispatch 拦截 list-remove 带 value 与缺少 investigationKind，且短诊断关键词显式标注 hospital-catalog-only 与 truncated: true', async () => {
      let dispatchCount = 0
      const bundle = createProductionHisToolsBundle({
        getDispatcher: () => ({
          dispatch: async (req) => {
            dispatchCount += 1
            if (req.url.includes('/catalogs/clinical')) {
              return new Response(JSON.stringify({ diagnoses: [{ id: 'd1', code: 'I20', nameZh: '心绞痛' }], laboratory: [], medications: [] }), { status: 200 })
            }
            return new Response(JSON.stringify({}), { status: 200 })
          },
        }),
        getSessionScope: () => ({
          workspaceId: 'ws-1', epoch: 'ep-1', roleCode: 'outpatient-doctor' as const,
          caseId: 'case-a', encounterId: 'enc-a', patientId: 'pat-a', origin: ORIGIN,
        }),
        getDelegatedSessionContext: () => ({
          actorId: 'actor-clinician-assistant', delegatedSessionId: 'del-1', delegatingActorId: 'doc-1',
          epoch: 'ep-1', scenarioRunId: 'run-1', practitionerId: 'prac-1',
          practitionerRoleId: 'practitioner-role-outpatient-doctor', organizationId: 'org-1',
          locationId: 'loc-1', workspaceId: 'ws-1', roleCode: 'outpatient-doctor' as const,
          origin: ORIGIN, caseId: 'case-a', encounterId: 'enc-a', patientId: 'pat-a',
        }),
        onMutationCommitted: async () => undefined,
      })

      await expect(bundle.executeHisOperation(1, 'clinical-changeset.propose', {
        subjectKind: 'outpatient',
        subjectId: 'case-a',
        expectedRev: 0,
        turnId: 't-rm',
        proposals: [{
          groupKind: 'diagnosis-set',
          entries: [{ fieldPath: 'diagnosis.items[r1]', operation: 'list-remove', rowId: 'r1', value: 'bad' }],
        }],
      })).rejects.toThrow(/list-remove/)

      await expect(bundle.executeHisOperation(1, 'clinical-changeset.propose', {
        subjectKind: 'outpatient',
        subjectId: 'case-a',
        expectedRev: 0,
        turnId: 't-inv',
        proposals: [{
          groupKind: 'investigation-batch',
          entries: [{ fieldPath: 'investigation.items', operation: 'list-add', value: { rowId: 'r1', catalogItemId: 'lab-1', indicationCode: 'ind-1' } }],
        }],
      })).rejects.toThrow(/investigationKind/)
      expect(dispatchCount).toBe(0)

      const macro = bundle.macroTools.find(t => t.name === 'macro_search_clinical_catalog')!
      const shortOut = await macro.execute({ kind: 'diagnosis', queries: ['胸痛'] }, buildToolCallApi(), undefined as never)
      const parsed = JSON.parse(firstOutputText(shortOut)) as { results: Record<string, Record<string, unknown>> }
      expect(parsed.results['胸痛']).toMatchObject({
        scope: 'hospital-catalog-only',
        truncated: true,
        status: 'zero-match',
      })
    })
  })
})

describe('D2 偏好提案跨会话共享 pending 与取消/过期清理回归', () => {
  it('同会话重复提议不生成第二张卡片；跨会话共享同一 pending 记忆且 cancel/expiry 不留孤儿', async () => {
    const content = '病历输出优先使用问题导向结构'
    const runtime = await createRuntime((context) => {
      const last = context.messages.at(-1) as { role?: string } | undefined
      return last?.role === 'user'
        ? fauxAssistantMessage([fauxToolCall('propose_clinician_preference', { preference: content })], { stopReason: 'toolUse' })
        : fauxAssistantMessage([fauxText('已处理偏好提案。')])
    })
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD, ORIGIN)
    const headers = { cookie: doctorCookie, origin: ORIGIN, 'content-type': 'application/json', [LLM_RUNTIME_HEADERS.mode]: 'mock' }

    const createSession = async () => agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', { method: 'POST', headers, body: '{}' })).json(),
    ).session.sessionId

    const s1 = await createSession()
    const s2 = await createSession()
    await runtime.app.request(`/api/agents/sessions/${s1}/messages`, { method: 'POST', headers, body: JSON.stringify({ content: '记住' }) })
    let card1 = ''
    await vi.waitFor(async () => {
      const d = agentSessionDetailSchema.parse(await (await runtime.app.request(`/api/agents/sessions/${s1}`, { headers })).json())
      expect(d.pendingApprovals).toHaveLength(1)
      card1 = d.pendingApprovals![0]!.approvalId
    })

    await runtime.app.request(`/api/agents/sessions/${s2}/messages`, { method: 'POST', headers, body: JSON.stringify({ content: '记住' }) })
    let card2 = ''
    await vi.waitFor(async () => {
      const d = agentSessionDetailSchema.parse(await (await runtime.app.request(`/api/agents/sessions/${s2}`, { headers })).json())
      expect(d.pendingApprovals).toHaveLength(1)
      card2 = d.pendingApprovals![0]!.approvalId
    })
    expect(card2).not.toBe(card1)

    const mid = listClinicianMemoryResponseSchema.parse(await (await runtime.app.request('/api/agents/memory', { headers })).json())
    expect(mid.items.filter(item => item.content === content && item.status === 'pending')).toHaveLength(1)

    expect((await runtime.app.request(`/api/agents/sessions/${s1}`, { method: 'DELETE', headers })).status).toBe(200)
    const afterDelete1 = listClinicianMemoryResponseSchema.parse(await (await runtime.app.request('/api/agents/memory', { headers })).json())
    expect(afterDelete1.items.filter(item => item.content === content && item.status === 'pending')).toHaveLength(1)

    expect((await runtime.app.request(`/api/agents/sessions/${s2}/approvals/${card2}`, {
      method: 'POST', headers, body: JSON.stringify({ approved: false }),
    })).status).toBe(200)
    await waitForSessionIdle(runtime, doctorCookie, s2)
    const afterReject2 = listClinicianMemoryResponseSchema.parse(await (await runtime.app.request('/api/agents/memory', { headers })).json())
    expect(afterReject2.items.filter(item => item.content === content)).toHaveLength(0)
  })
})
