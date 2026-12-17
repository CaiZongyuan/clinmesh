import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PRACTITIONER_ROLE_HEADER, sessionContextSchema } from '@clinmesh/contracts/his'
import { documentReceiptSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitTaskViewSchema, type PrevisitOrganization } from '@clinmesh/contracts/previsit-task'
import type { VisitFact, VisitFacts, VisitFactWrite } from '@clinmesh/contracts/visit-facts'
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
  buildModelConfigHeaders,
  buildPrevisitMessageRequestBody,
  buildVisibleRecordsFromSetup,
  type AcceptanceModelConfig,
  type NormalizedAttachment,
  type NormalizedPrevisitRunObservation,
  type NormalizedPrevisitTurnOutput,
} from './turn-output-adapter.ts'

export interface ControlledTurnHookContext {
  readonly testCase: AcceptanceCase
  readonly attempt: number
  readonly turn: number
  readonly text: string
  readonly sessionId: string
  readonly readFacts: () => VisitFacts
  readonly writeFacts: (
    changes: VisitFactWrite['changes'],
    clues?: VisitFactWrite['clues'],
  ) => VisitFacts
  readonly organize: (input: PrevisitOrganization) => void
}

/**
 * 测试专用受控模型流钩子：在 T09 合入前用于自测验证真实患者通道 HTTP 驱动、
 * VisitFacts / PrevisitHandoff 持久化与报告生成；生产真实模型运行不传入此钩子。
 */
export type ControlledPrevisitTurnHook = (
  ctx: ControlledTurnHookContext,
) => Promise<unknown> | unknown

export interface DrivePrevisitCaseOptions {
  readonly testCase: AcceptanceCase
  readonly attempt: number
  readonly model: AcceptanceModelConfig
  readonly passwordHasher?: BetterAuthPasswordHasher | undefined
  readonly controlledTurnHook?: ControlledPrevisitTurnHook | undefined
  readonly taskHttpPath?: string | undefined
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
  const { testCase, attempt, model, passwordHasher, controlledTurnHook } = options
  const taskPath = options.taskHttpPath ?? DEFAULT_PREVISIT_TASK_HTTP_PATH
  const tempRoot = mkdtempSync(join(tmpdir(), `clinmesh-accept-${testCase.id}-${attempt}-`))
  const preset = 'previsit-only' as const
  const enabledModules = testCase.setup?.model === 'unavailable'
    ? getPresetDefaultEnabledModuleIds({ preset }).filter(id => id !== 'agent-runtime')
    : getPresetDefaultEnabledModuleIds({ preset })

  const runtime = await createClinMeshRuntime({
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
      throw new Error(`挂号员登录失败（HTTP ${signInResponse.status}）：${await signInResponse.text()}`)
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
    tasks.create(actor, { ...scope, visitDate, ...(registration ? { registration } : {}) })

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
      throw new Error(`签发患者通道入口失败（HTTP ${issueRes.status}）：${await issueRes.text()}`)
    }
    const { entryToken, data: { sessionId } } = issueEntryResponseSchema.parse(await issueRes.json())

    const exchangeRes = await app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ entryToken }),
    })
    if (exchangeRes.status !== 200) {
      throw new Error(`兑换患者会话失败（HTTP ${exchangeRes.status}）：${await exchangeRes.text()}`)
    }
    const patientCookie = exchangeRes.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    const modelHeaders = testCase.setup?.model === 'unavailable' ? {} : buildModelConfigHeaders(model)
    const patientHeaders = {
      ...jsonHeaders,
      ...modelHeaders,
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
      throw new Error(`读取预问诊初始状态失败（HTTP ${initialRes.status}）：${await initialRes.text()}`)
    }
    const initialBody: unknown = await initialRes.json()
    let revision = previsitTaskViewSchema.safeParse(initialBody).success
      ? previsitTaskViewSchema.parse(initialBody).revision
      : 0
    turns.push(adaptPrevisitTurnOutput(initialBody, 0))

    const factsPort = runtime.resolvePort(VISIT_FACTS_PORT)
    const writeFacts = (changes: VisitFactWrite['changes'], clues?: VisitFactWrite['clues']): VisitFacts => {
      const current = factsPort.read(actor, scope) ?? { version: 0, facts: [], clues: [] }
      return runtime.database.driver.transaction(() =>
        factsPort.writeInCurrentTransaction(
          actor,
          scope,
          {
            expectedVersion: current.version,
            changes,
            ...(clues !== undefined ? { clues } : {}),
          },
          source => {
            if (source.kind === 'patient') return patientUtterances.get(source.turn)
            if (source.kind === 'document') return documentFindings.get(source.documentId)
            return undefined
          },
        ),
      )()
    }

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
          throw new Error(`第 ${turnNumber} 轮上传资料失败（HTTP ${uploadRes.status}）：${await uploadRes.text()}`)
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
          body: JSON.stringify(buildPrevisitMessageRequestBody({ revision, text: turnSpec.say })),
        })
        if (msgRes.status !== 200) {
          throw new Error(`第 ${turnNumber} 轮发送患者原话失败（HTTP ${msgRes.status}）：${await msgRes.text()}`)
        }
        const responseBody: unknown = await msgRes.json()
        const parsedView = previsitTaskViewSchema.safeParse(responseBody)
        if (parsedView.success) {
          revision = parsedView.data.revision
        } else if (typeof responseBody === 'object' && responseBody !== null && 'revision' in responseBody && typeof responseBody.revision === 'number') {
          revision = responseBody.revision
        } else {
          revision += 1
        }

        const adaptedRaw = controlledTurnHook !== undefined
          ? await controlledTurnHook({
            testCase,
            attempt,
            turn: turnNumber,
            text: turnSpec.say,
            sessionId,
            readFacts: () => factsPort.read(actor, scope) ?? { version: 0, facts: [], clues: [] },
            writeFacts,
            organize: input => {
              tasks.organize(actor, scope, input)
              revision += 1
            },
          })
          : responseBody

        turns.push(adaptPrevisitTurnOutput(adaptedRaw, turnNumber))
      }
    }

    const submitRes = await app.request(taskPath, {
      method: 'POST',
      headers: patientHeaders,
      body: JSON.stringify({ action: 'submit', revision }),
    })
    if (submitRes.status !== 200) {
      throw new Error(`交出预问诊任务失败（HTTP ${submitRes.status}）：${await submitRes.text()}`)
    }

    const visitFacts = factsPort.read(actor, scope) ?? { version: 0, facts: [], clues: [] }
    const factHistory: VisitFact[] = []
    for (let v = 1; v <= visitFacts.version; v += 1) {
      const snapshot = factsPort.read(actor, scope, v)
      if (snapshot) factHistory.push(...snapshot.facts)
    }

    const rawHandoff = tasks.handoff(actor, scope)
    const allIntents = [...new Set(turns.flatMap(t => t.intents))]
    const questionTurns = [...new Set(turns.flatMap(t => t.patientQuestions.map(q => q.turn)))]
    const handoff = adaptPrevisitHandoff(rawHandoff, {
      ...(allIntents.length > 0 ? { intents: allIntents } : {}),
      ...(questionTurns.length > 0 ? { questionTurns } : {}),
    })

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
      ...(handoff ? { handoff } : {}),
      attachments,
      materials,
      visibleRecords: buildVisibleRecordsFromSetup(testCase.setup, uploadedDocuments),
    }
  } finally {
    await runtime.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
}
