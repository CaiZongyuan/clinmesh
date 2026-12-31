import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { CASE_SIMULATION_PORT } from '../modules/case-simulation/ports.ts'
import { doctorQueueSchema, PRACTITIONER_ROLE_HEADER, sessionContextSchema } from '@clinmesh/contracts/his'
import { documentReceiptSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import type { VisitFact } from '@clinmesh/contracts/visit-facts'
import { readServerStartupConfig } from '../config.ts'
import { OpenAIChatCompletionsClient, type JsonChatCompletionsProvider } from '../infrastructure/ai/openai-chat-completions.ts'
import { DEPLOYMENT_POLICY_PORT, isServerDevelopmentMode } from '../kernel/deployment-policy.ts'
import { getPresetDefaultEnabledModuleIds } from '../kernel/index.ts'
import { CLINICAL_EVIDENCE_PORT, VISIT_FACTS_PORT } from '../modules/clinical-evidence/ports.ts'
import type { BetterAuthPasswordHasher } from '../modules/identity/index.ts'
import { PREVISIT_TASK_PORT } from '../modules/previsit/ports.ts'
import { createClinMeshRuntime, type ClinMeshSliceRuntime } from '../runtime.ts'
import { registerGeneral, chestComplaint, driveDoctor } from './doctor-driver.ts'
import type { AcceptanceCase } from './schema.ts'
import {
  DEFAULT_PREVISIT_TASK_HTTP_PATH,
  adaptPrevisitHandoff,
  adaptRecordedTurn,
  adaptPrevisitTurnOutput,
  buildVisibleRecordsFromSetup,
  type VisibleDocument,
  type NormalizedPrevisitRunObservation,
  type NormalizedPrevisitTurnOutput,
} from './turn-output-adapter.ts'

export interface AcceptanceStartup {
  environment: NodeJS.ProcessEnv
  startDirectory: string
}

// 仅转交模型服务所需的配置。临时数据库、身份与患者请求独立于开发服务。
export function readAcceptanceModelOptions(startup?: AcceptanceStartup) {
  try {
    const { config, environment } = readServerStartupConfig(startup?.environment ?? process.env, startup?.startDirectory)
    if (config.ai?.apiKey.trim()) {
      return {
        ai: config.ai,
        // 冻结用例连同开场均只允许一次上游请求，保留部署的额度和开关。
        modelUsageControl: { enabled: true, requests: null, ...config.modelUsageControl, automaticRetries: false },
        ...(config.modelPricing && { modelPricing: config.modelPricing }),
        llmAllowPrivateHosts: config.llmAllowPrivateHosts,
        onPremLlmEndpoints: config.onPremLlmEndpoints,
        isDevelopmentMode: isServerDevelopmentMode(environment.NODE_ENV),
      }
    }
  } catch {
    // 启动配置校验错误可能带有原始输入，禁止写入日志和验收报告。
    throw new Error('服务端模型配置或启动配置无效，请检查开发服务端启动配置')
  }
  throw new Error('缺少服务端模型配置，请按开发服务端合同配置 CLINMESH_AI_* 后再运行')
}

export interface DrivePrevisitCaseOptions {
  readonly testCase: AcceptanceCase
  readonly attempt: number
  readonly modelOptions: ReturnType<typeof readAcceptanceModelOptions> | undefined
  readonly passwordHasher?: BetterAuthPasswordHasher | undefined
}

const ORIGIN = 'http://localhost'
const SYNTHETIC_DEMO_PASSWORD = 'Synthetic-Acceptance-Runner-1047!'

function formatShanghaiDate(now: string | number): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(now))
}

function buildRegistrationFromCase(testCase: AcceptanceCase, visitDate: string) {
  const reg = testCase.setup?.registration
  if (!reg) return undefined
  return {
    hospital: reg.hospital,
    department: reg.dept,
    slotLabel: reg.visit,
    room: reg.room,
    visitDate,
  }
}

export async function drivePrevisitCaseOverHttp(
  options: DrivePrevisitCaseOptions,
): Promise<NormalizedPrevisitRunObservation> {
  const { testCase, attempt, modelOptions, passwordHasher } = options
  const taskPath = DEFAULT_PREVISIT_TASK_HTTP_PATH
  const unavailable = testCase.setup?.model === 'unavailable'
  if (!unavailable && !modelOptions) throw new Error('缺少服务端模型配置')
  const tempRoot = mkdtempSync(join(tmpdir(), `clinmesh-accept-${testCase.id}-${attempt}-`))
  const golden = testCase.group === 'E2E'
  const doctor = testCase.group === 'DR'
  const preset = golden || doctor ? 'full-hospital' : 'previsit-only'
  const enabledModules = unavailable
    ? getPresetDefaultEnabledModuleIds({ preset }).filter(id => id !== 'agent-runtime')
    : getPresetDefaultEnabledModuleIds({ preset })

  let failure: string | undefined
  let lastComplaint: string | undefined
  let client: OpenAIChatCompletionsClient | undefined
  const getClient = () => (client ??= new OpenAIChatCompletionsClient({
    ...modelOptions!.ai,
    assertEndpointAllowed: url => runtime.resolvePort(DEPLOYMENT_POLICY_PORT)
      .assertLlmEndpointAllowed({ baseUrl: url?.toString() ?? modelOptions!.ai.baseUrl }),
  }))
  const provider: JsonChatCompletionsProvider | undefined = !unavailable && modelOptions
    ? (doctor
        ? {
            supportsUsageAccounting: true,
            supportsRequestControl: true,
            async completeJson(input) {
              if (failure) throw new Error(failure)
              try {
                if (input.schemaName === 'doctor_recommendations') {
                  lastComplaint = z.object({ chiefComplaint: z.string().optional() }).parse(input.userPayload).chiefComplaint
                }
                return await getClient().completeJson({ ...input, model: 'gpt-5.6-luna', maxAttempts: 1, reasoningEffort: 'medium' })
              } catch (error) {
                failure = input.schemaName + ' 模型调用失败 ' + (error instanceof Error ? error.name : 'unknown')
                if (error instanceof Error && 'code' in error && typeof error.code === 'string') failure += ' ' + error.code
                throw error
              }
            },
          }
        : {
            supportsUsageAccounting: true,
            supportsRequestControl: true,
            completeJson: input => getClient().completeJson(input),
          })
    : undefined
  const runtime = await createClinMeshRuntime({
    ...(golden && { previsitSimulationMode: 'dialogue' as const }),
    ...(provider && { chatCompletionsProvider: provider }),
    ...(unavailable ? {} : modelOptions),
    ...((golden || doctor) && { consultationModel: 'gpt-5.6-luna' }),
    databasePath: join(tempRoot, 'acceptance.sqlite'),
    migrationMode: 'apply',
    demoPassword: SYNTHETIC_DEMO_PASSWORD,
    authBaseUrl: ORIGIN,
    trustedOrigins: [ORIGIN],
    authSecret: 'synthetic-acceptance-runner-auth-secret-1047',
    cursorSecret: 'synthetic-acceptance-runner-cursor-secret-1047',
    ...(passwordHasher !== undefined ? { passwordHasher, databaseSynchronous: 'OFF' as const } : {}),
    dataGovernance: { runtimeDataDir: tempRoot, syncOnBoot: false },
    skipStartupExamVerification: true,
    assembly: { preset, enabledModules },
  })

  try {
    const { app } = runtime
    const jsonHeaders = { origin: ORIGIN, 'content-type': 'application/json' }

    const signInResponse = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        email: golden ? 'doctor@demo.clinmesh.local' : 'registrar@demo.clinmesh.local',
        password: SYNTHETIC_DEMO_PASSWORD,
      }),
    })
    if (signInResponse.status !== 200) {
      throw new Error(`验收账号登录失败（HTTP ${signInResponse.status}）`)
    }
    const staffCookie = signInResponse.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    const authCtxRes = await app.request('/api/auth/context', { headers: { cookie: staffCookie } })
    if (authCtxRes.status !== 200) {
      throw new Error(`读取登录上下文失败（HTTP ${authCtxRes.status}）`)
    }
    const authCtx = sessionContextSchema.parse(await authCtxRes.json())
    if (golden) return await driveGoldenPrevisit(runtime, testCase.id, staffCookie, authCtx.actor.practitionerRoleId)
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: staffCookie }))

    const visitDate = formatShanghaiDate(runtime.businessClock.now(actor))
    const registered = doctor && (testCase.id === 'DR-01' || testCase.id === 'DR-03')
      ? await registerGeneral(runtime, staffCookie, visitDate, authCtx.actor.practitionerRoleId) : undefined
    async function doctorVisit() {
      const result = await driveDoctor(runtime, testCase.id, SYNTHETIC_DEMO_PASSWORD, registered)
      if (failure) result.diffs.push({ rule: 'EXPECT', path: 'model', message: failure })
      if (testCase.id === 'DR-03' && lastComplaint !== chestComplaint) {
        result.diffs.push({ rule: 'EXPECT', path: 'chiefComplaint', message: '最新建议未使用手写主诉' })
      }
      return { ...result, chiefComplaint: lastComplaint }
    }
    if (doctor && testCase.id !== 'DR-01') {
      const result = await doctorVisit()
      return { doctor: result, visitFacts: result.visitFacts, turns: [], patientUtterances: new Map(),
        documentFindings: new Map(), visibleRecords: buildVisibleRecordsFromSetup(undefined), attachments: [], materials: [] }
    }
    const patientId = registered?.patientId ?? randomUUID()
    const visitId = registered?.registrationId ?? randomUUID()
    const tasks = runtime.resolvePort(PREVISIT_TASK_PORT)
    const scope = { visitId, patientId }
    if (!registered) {
      runtime.fhir.create(actor, {
        resourceType: 'Patient',
        id: patientId,
        active: true,
        name: [{ text: `验收患者-${testCase.id}` }],
      })

      const registration = buildRegistrationFromCase(testCase, visitDate)
      const setup = testCase.setup
      tasks.create(actor, {
        ...scope, visitDate, registration,
        intake: {
          respondent: setup?.actor === 'proxy' ? 'family' : 'self',
          visit: setup?.visit ?? 'first',
          doctor: setup?.registration?.doctor,
          visible: setup?.visible,
          hidden: setup?.hidden,
        },
      })
    }

    const issueRes = await app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: {
        ...jsonHeaders,
        cookie: staffCookie,
        'idempotency-key': randomUUID(),
        ...(authCtx.actor.practitionerRoleId ? { [PRACTITIONER_ROLE_HEADER]: authCtx.actor.practitionerRoleId } : {}),
      },
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visitId } }),
    })
    if (issueRes.status !== 200) {
      throw new Error(`签发患者通道入口失败（HTTP ${issueRes.status}）`)
    }
    const { entryToken, data: { sessionId } } = issueEntryResponseSchema.parse(await issueRes.json())

    const exchangeRes = await app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ entryToken }),
    })
    if (exchangeRes.status !== 200) {
      throw new Error(`兑换患者会话失败（HTTP ${exchangeRes.status}）`)
    }
    const patientCookie = exchangeRes.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    const patientHeaders = {
      ...jsonHeaders,
      cookie: patientCookie,
      'x-patient-page': sessionId,
    }

    const turns: NormalizedPrevisitTurnOutput[] = []
    const patientUtterances = new Map<number, string>()
    const documentFindings = new Map<string, string>()
    const evidencePort = runtime.resolvePort(CLINICAL_EVIDENCE_PORT)
    const uploadedDocuments = new Map<string, VisibleDocument>()

    const initialRes = await app.request(taskPath, { headers: patientHeaders })
    if (initialRes.status !== 200) {
      throw new Error(`读取预问诊初始状态失败（HTTP ${initialRes.status}）`)
    }
    let view = previsitTaskViewSchema.parse(await initialRes.json())
    const openRes = await app.request(taskPath, {
      method: 'POST', headers: patientHeaders,
      body: JSON.stringify({ action: 'open', revision: view.revision }),
    })
    if (!openRes.ok) throw new Error(`预问诊开场失败（HTTP ${openRes.status}）`)
    view = previsitTaskViewSchema.parse(await openRes.json())
    const opening = adaptPrevisitTurnOutput(view, 0)
    turns.push(opening)

    const factsPort = runtime.resolvePort(VISIT_FACTS_PORT)
    const caseTurns: AcceptanceCase['turns'] = doctor ? [{ say: chestComplaint }] : testCase.turns
    for (const [index, turnSpec] of (caseTurns ?? []).entries()) {
      if (opening.openingMode !== (unavailable ? 'degraded' : 'model')) break
      const turnNumber = index + 1
      if (turnSpec.upload) {
        const docName = turnSpec.upload.doc
        evidencePort.attachPatientMaterialReader?.(input =>
          input.registrationId === visitId
            ? { title: docName, finding: `${docName} 识别文本`, institution: '外院', date: visitDate, page: turnSpec.upload!.pages }
            : undefined,
        )
        const uploadRes = await app.request('/api/patient-channel/documents/material', {
          method: 'POST',
          headers: {
            ...patientHeaders,
            'idempotency-key': randomUUID(),
          },
        })
        if (uploadRes.status !== 200) {
          throw new Error(`第 ${turnNumber} 轮上传资料失败（HTTP ${uploadRes.status}）`)
        }
        const receipt = documentReceiptSchema.parse(await uploadRes.json())
        documentFindings.set(receipt.documentId, `${docName} 识别文本`)
        uploadedDocuments.set(receipt.documentId, {
          id: receipt.documentId, version: receipt.version, name: docName, date: visitDate, source: '外院', origin: 'external',
        })
      }

      if (turnSpec.say !== undefined) {
        patientUtterances.set(turnNumber, turnSpec.say)
        const viaGuide = turnSpec.via === 'suggestion-if-offered'
          && (view.latestTurn ?? view.opening)?.guides.includes(turnSpec.say)
        const msgRes = await app.request(taskPath, {
          method: 'POST',
          headers: patientHeaders,
          body: JSON.stringify({ action: 'message', revision: view.revision, text: turnSpec.say, ...(viaGuide && { source: 'guide' }) }),
        })
        if (msgRes.status !== 200) {
          throw new Error(`第 ${turnNumber} 轮发送患者原话失败（HTTP ${msgRes.status}）`)
        }
        const priorFacts = view.visitFacts
        view = previsitTaskViewSchema.parse(await msgRes.json())
        if (view.messages.at(-1)?.source !== (viaGuide ? 'guide' : undefined)) {
          throw new Error(`第 ${turnNumber} 轮患者消息来源不符`)
        }
        const output = adaptPrevisitTurnOutput(view, turnNumber)
        turns.push({ ...output, priorFacts })
        if (output.modelUnavailable !== unavailable) break
      }
    }

    const submitRes = await app.request(taskPath, {
      method: 'POST',
      headers: patientHeaders,
      body: JSON.stringify({ action: 'submit', revision: view.revision }),
    })
    if (submitRes.status !== 200) {
      throw new Error(`交出预问诊任务失败（HTTP ${submitRes.status}）`)
    }

    const visitFacts = factsPort.read(actor, scope) ?? { version: 0, facts: [], clues: [] }
    const factHistory: VisitFact[] = []
    for (let v = 1; v <= visitFacts.version; v += 1) {
      const snapshot = factsPort.read(actor, scope, v)
      if (snapshot) factHistory.push(...snapshot.facts)
    }

    const rawHandoff = tasks.handoff(actor, scope)
    if (!rawHandoff) throw new Error('提交后缺少预问诊交接包')
    const handoff = adaptPrevisitHandoff(rawHandoff, turns)
    const { fallbacks, processing } = tasks.turnDiagnostics(actor, scope)

    const materials = visitFacts.clues.map(clue => ({
      title: clue.title,
      uploaded: false,
    }))

    if (!evidencePort.listVisitAttachments) throw new Error('预问诊缺少就诊资料读取能力')
    const attachments = evidencePort.listVisitAttachments(actor, scope).map(row => {
      const uploaded = uploadedDocuments.get(row.documentId)
      return { ...row, doc: uploaded?.version === row.version ? uploaded.name : undefined }
    })

    return {
      ...(registered && !turns.some(t => t.modelUnavailable) && {
        doctor: await doctorVisit(),
      }),
      turns: turns.map(turn => ({ ...turn, fallbackReason: fallbacks.get(turn.turn), processing: processing.get(turn.turn) })),
      visitDate,
      patientUtterances,
      documentFindings,
      visitFacts,
      factHistory,
      handoff,
      attachments,
      materials,
      visibleRecords: buildVisibleRecordsFromSetup(testCase.setup, [...uploadedDocuments.values()]),
    }
  } finally {
    await runtime.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

async function driveGoldenPrevisit(runtime: ClinMeshSliceRuntime, id: string, cookie: string, roleId?: string)
  : Promise<NormalizedPrevisitRunObservation> {
  const draftId = id === 'E2E-01' ? 'chest-a' : id === 'E2E-02' ? 'chest-b' : undefined
  if (!draftId) throw new Error('未绑定黄金案例')
  const headers = { cookie, origin: ORIGIN, 'content-type': 'application/json',
    ...(roleId && { [PRACTITIONER_ROLE_HEADER]: roleId }) }
  const { actor } = await runtime.identity.resolveSessionContext(new Headers(headers))
  const selection = {
    draftId, version: '2026-12-15.r1', runId: randomUUID(),
    previsitMode: 'ai', participation: 'human', handoff: 'automatic',
  }
  const prepared = await runtime.app.request('/api/sim/v1/synthetic-cases/golden-pack/prepare', {
    method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { expectedEpoch: actor.epoch, journey: 'coronary-outpatient', selection } }),
  })
  if (!prepared.ok) throw new Error(`黄金案例准备失败（HTTP ${prepared.status}）`)
  const { data } = authoredCasePackPrepareResponseSchema.parse(await prepared.json())
  const caseId = data.cases.find(entry => entry.draftId === draftId)?.case?.caseId
  const visitId = data.handoff?.registrationId
  if (!caseId || !visitId) throw new Error('黄金案例未完成挂号')
  // 准备接口的等待时间有上限，完整多轮对话可能在响应后才结束。
  await runtime.resolvePort(CASE_SIMULATION_PORT).waitForPrevisit?.(caseId)
  const queue = await runtime.app.request('/api/his/v1/doctor/queue?view=waiting', { headers })
  if (!queue.ok) throw new Error(`读取候诊队列失败（HTTP ${queue.status}）`)
  const visit = doctorQueueSchema.parse(await queue.json()).items.find(item => item.caseId === data.handoff?.outpatientCaseId)
  if (!visit) throw new Error('未找到本次黄金案例候诊记录')
  const scope = { visitId, patientId: visit.patient.id }
  const tasks = runtime.resolvePort(PREVISIT_TASK_PORT)
  const handoff = tasks.handoff(actor, scope)
  if (!handoff) throw new Error('自动预问诊未交出')
  // 自动预问诊开始前已提交随身资料。独立从本次就诊读取可见原件，不能用模型返回的卡片作为依据。
  const submitted = runtime.resolvePort(CLINICAL_EVIDENCE_PORT).submittedMaterials?.({
    workspaceId: actor.workspaceId, epoch: actor.epoch, patientId: scope.patientId, scopeKind: 'previsit', scopeId: visitId,
  })
  const documents = submitted?.flatMap(record => record.type === 'document' ? [{ ...record, version: 1 }] : [])
  const outputs = tasks.simulationTurns(actor, scope)
  const { fallbacks, processing } = tasks.turnDiagnostics(actor, scope)
  const turns = outputs.map((output, index) => ({
    ...adaptRecordedTurn(output, index + 1), fallbackReason: fallbacks.get(index + 1), processing: processing.get(index + 1),
  }))
  return {
    turns, visitFacts: handoff.visitFacts, handoff: adaptPrevisitHandoff(handoff, turns),
    patientUtterances: new Map(handoff.messages.map(message => [message.turn, message.text])),
    documentFindings: new Map(), visibleRecords: buildVisibleRecordsFromSetup(undefined, documents), attachments: [], materials: [],
  }
}
