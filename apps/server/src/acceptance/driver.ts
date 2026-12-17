import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PRACTITIONER_ROLE_HEADER, sessionContextSchema } from '@clinmesh/contracts/his'
import { documentReceiptSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import type { VisitFact } from '@clinmesh/contracts/visit-facts'
import { readServerStartupConfig } from '../config.ts'
import { isServerDevelopmentMode } from '../kernel/deployment-policy.ts'
import { getPresetDefaultEnabledModuleIds } from '../kernel/index.ts'
import { CLINICAL_EVIDENCE_PORT, VISIT_FACTS_PORT } from '../modules/clinical-evidence/ports.ts'
import type { BetterAuthPasswordHasher } from '../modules/identity/index.ts'
import { PREVISIT_TASK_PORT } from '../modules/previsit/ports.ts'
import { createClinMeshRuntime } from '../runtime.ts'
import type { AcceptanceCase } from './schema.ts'
import {
  DEFAULT_PREVISIT_TASK_HTTP_PATH,
  adaptPrevisitHandoff,
  adaptPrevisitTurnOutput,
  buildVisibleRecordsFromSetup,
  type NormalizedAttachment,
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
        ...(config.modelUsageControl && { modelUsageControl: config.modelUsageControl }),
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
  const preset = 'previsit-only' as const
  const enabledModules = unavailable
    ? getPresetDefaultEnabledModuleIds({ preset }).filter(id => id !== 'agent-runtime')
    : getPresetDefaultEnabledModuleIds({ preset })

  const runtime = await createClinMeshRuntime({
    ...(unavailable ? {} : modelOptions),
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
        email: 'registrar@demo.clinmesh.local',
        password: SYNTHETIC_DEMO_PASSWORD,
      }),
    })
    if (signInResponse.status !== 200) {
      throw new Error(`挂号员登录失败（HTTP ${signInResponse.status}）`)
    }
    const registrarCookie = signInResponse.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    const authCtxRes = await app.request('/api/auth/context', { headers: { cookie: registrarCookie } })
    if (authCtxRes.status !== 200) {
      throw new Error(`读取登录上下文失败（HTTP ${authCtxRes.status}）`)
    }
    const authCtx = sessionContextSchema.parse(await authCtxRes.json())
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: registrarCookie }))

    const patientId = randomUUID()
    const visitId = randomUUID()
    runtime.fhir.create(actor, {
      resourceType: 'Patient',
      id: patientId,
      active: true,
      name: [{ text: `验收患者-${testCase.id}` }],
    })

    const visitDate = formatShanghaiDate(runtime.businessClock.now(actor))
    const registration = buildRegistrationFromCase(testCase, visitDate)
    const tasks = runtime.resolvePort(PREVISIT_TASK_PORT)
    const scope = { visitId, patientId }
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

    const issueRes = await app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: {
        ...jsonHeaders,
        cookie: registrarCookie,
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
    const attachments: NormalizedAttachment[] = []
    const uploadedDocuments: Array<{ id: string; title?: string; doc?: string }> = []

    const initialRes = await app.request(taskPath, { headers: patientHeaders })
    if (initialRes.status !== 200) {
      throw new Error(`读取预问诊初始状态失败（HTTP ${initialRes.status}）`)
    }
    let view = previsitTaskViewSchema.parse(await initialRes.json())
    turns.push(adaptPrevisitTurnOutput(view, 0))

    const factsPort = runtime.resolvePort(VISIT_FACTS_PORT)
    for (const [index, turnSpec] of (testCase.turns ?? []).entries()) {
      const turnNumber = index + 1
      if (turnSpec.upload) {
        const evidencePort = runtime.resolvePort(CLINICAL_EVIDENCE_PORT)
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
        attachments.push({ doc: docName, documentId: receipt.documentId, status: 'pending-verification' })
        uploadedDocuments.push({ id: receipt.documentId, title: docName, doc: docName })
      }

      if (turnSpec.say !== undefined) {
        patientUtterances.set(turnNumber, turnSpec.say)
        const msgRes = await app.request(taskPath, {
          method: 'POST',
          headers: patientHeaders,
          body: JSON.stringify({ action: 'message', revision: view.revision, text: turnSpec.say }),
        })
        if (msgRes.status !== 200) {
          throw new Error(`第 ${turnNumber} 轮发送患者原话失败（HTTP ${msgRes.status}）`)
        }
        view = previsitTaskViewSchema.parse(await msgRes.json())
        const output = adaptPrevisitTurnOutput(view, turnNumber)
        turns.push(output)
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

    const materials = visitFacts.clues.map(clue => ({
      title: clue.title,
      uploaded: false,
    }))

    return {
      turns,
      patientUtterances,
      documentFindings,
      visitFacts,
      factHistory,
      handoff,
      attachments,
      materials,
      visibleRecords: buildVisibleRecordsFromSetup(testCase.setup, uploadedDocuments),
    }
  } finally {
    await runtime.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
}
