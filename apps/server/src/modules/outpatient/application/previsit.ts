import type { PatientPersonaContent } from '@clinmesh/contracts/scenario'
import { previsitTaskInputSchema } from '@clinmesh/contracts/previsit-task'
import type { AuthorizePrevisitAction, PrevisitTaskAction, PrevisitTaskPort } from '../../previsit/ports.ts'
import { buildPrevisitForbiddenTerms, openingReply, rawTurn } from '../../previsit/ports.ts'
import { patientReply } from './previsit-patient.ts'
import type { PrevisitClinicalContextPort, PrevisitIntakePort } from '../ports.ts'
import { IntakeRepository } from '../infra/previsit.ts'
import { z } from 'zod'
import { IntakeConflict, conversation, InvalidAnswer, turnSchema, type IntakeSuggestion, type Turn } from '../domain/previsit.ts'
import {
  cardSchema,
  intakeInputSchema,
  intakeViewSchema,
  type IntakeInput,
  type IntakeView,
  type PatientRoleCard,
  type PrevisitQueueStatus,
  type PrevisitRegistrationContext,
} from '@clinmesh/contracts/patient-channel'
import { CommandConflictError, type ActorContext, type KernelModelExecutionPort, type UnitOfWork } from '../../../kernel/index.ts'
import { IdentityError, type PatientChannelSession } from '../../identity/ports.ts'
import type { OutpatientCaseRepository } from '../infra/outpatient-case-repository.ts'

export { IntakeConflict }

// 含预置开场。最后一轮仍处理患者回答，但只允许整理交接。
const MAX_SIMULATED_ROUNDS = 16

const json = <Value>(schema: z.ZodType<Value>) => z.string().transform(value => schema.parse(JSON.parse(value)))
const strings = json(z.array(z.string().min(1)))
export const rowSchema = z.strictObject({
  workspace_id: z.string(), epoch: z.string(), channel_session_id: z.uuid(), visit_kind: z.literal('registration'),
  packs_json: strings, revisit: z.union([z.literal(0), z.literal(1)]), roleplay_mode: z.enum(['simulated-agent', 'human-roleplay']).nullable(),
  static_done: z.union([z.literal(0), z.literal(1)]), turns_json: json(z.array(turnSchema)), flags_json: strings,
  notified_roles_json: strings, unresolved_json: strings, summary: z.string(), case_id: z.string().nullable(),
  session_id: z.uuid(), patient_id: z.string(), visit_id: z.string(), visit_date: z.iso.date(), department_id: z.string(),
  slot_kind: z.string(), respondent: z.enum(['self', 'family']), revision: z.int().positive(), rounds: z.int().min(0).max(64),
  status: z.enum(['active', 'submitted', 'bound', 'expired']), pending_card_json: z.string().transform(value => cardSchema.parse(JSON.parse(value))).nullable(), updated_at: z.iso.datetime({ offset: true }),
}).refine(row => row.channel_session_id === row.session_id && row.turns_json.length === row.rounds
  && Boolean(row.pending_card_json) === (row.status === 'active') && Boolean(row.case_id) === (row.status === 'bound')
  && row.turns_json.every((turn, index) => turn.answerId === `${row.session_id}-${index + 1}` && turn.answer.revision === index + 1
    && turn.card.id === turn.answer.cardId && turn.card.version === turn.answer.version))
const viewSchema = z.pipe(z.unknown(), z.transform(value => intakeViewSchema.parse(value)))

export interface PrevisitDisplayContext {
  readonly departmentCode?: string | undefined
  readonly clinicCode?: string | undefined
  readonly department: string
  readonly voiceAllowed: boolean
  readonly registration?: PrevisitRegistrationContext | undefined
  readonly queue?: PrevisitQueueStatus | undefined
  readonly sandbox?: boolean | undefined
}

export class IntakeService implements PrevisitIntakePort {
  private readonly repository: IntakeRepository
  private readonly activeSimulations = new Map<string, AbortController>()
  constructor(private readonly unit: UnitOfWork, private readonly cases: OutpatientCaseRepository,
    private readonly context: (
      session: PatientChannelSession,
      visit: NonNullable<ReturnType<OutpatientCaseRepository['previsitRegistration']>>,
    ) => PrevisitDisplayContext,
    private readonly model: () => KernelModelExecutionPort | undefined,
    private readonly role: (session: PatientChannelSession) => PatientRoleCard | undefined,
    private readonly clinicalContext: () => PrevisitClinicalContextPort | undefined,
    private readonly tasks?: () => PrevisitTaskPort | undefined) {
    this.repository = new IntakeRepository(unit.database)
  }

  private load(session: PatientChannelSession) {
    const visit = this.cases.previsitRegistration(session)
    const row = rowSchema.optional().parse(this.repository.load(session))
    if (!visit || visit.patientId !== session.patientId || (row && (row.session_id !== session.sessionId || row.patient_id !== session.patientId
      || row.visit_id !== session.scopeId || visit.visitDate !== row.visit_date || visit.departmentId !== row.department_id || visit.slot !== row.slot_kind))) {
      throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
    }
    return { row, visit }
  }

  // 既有门诊病历和专病依据使用已绑定的逐轮索引。只投影任务已接受的原话和助手字段。
  recordPatientTurn: Parameters<PrevisitTaskPort['bindPatientTurn']>[0] = (session, view, text, reply, now, simulated) => {
    const { visit, row } = this.load(session)
    const revision = row?.revision ?? 1
    const card = row?.pending_card_json ?? textCard(view.opening?.reply ?? openingReply(), revision)
    const answer = intakeInputSchema.safeParse({ action:'answer', revision, cardId:card.id, version:card.version, value:text })
    if (!answer.success || answer.data.action !== 'answer' || revision > 60) return
    if (!row) {
      this.repository.create(session, { ...visit, packs:['conversation'], roleplayMode: simulated ? 'simulated-agent' : this.role(session) ? 'human-roleplay' : null,
        respondent:reply.speakingFor && reply.speakingFor !== 'self' ? 'family' : 'self', card, now, unresolved:[] })
    }
    const turns = row?.turns_json ?? []
    turns.push({card, answer:answer.data, answerId:session.sessionId+'-'+revision, extracted:[], at:now,
      ...(reply.chiefComplaint && {chiefComplaint:reply.chiefComplaint})})
    if (!this.repository.save(session,{turns,revision,now,pending:textCard(reply.reply,revision+1,reply.mode==='model'),
      unresolved:[],summary:reply.summary ?? reply.chiefComplaint ?? ''})) throw new IntakeConflict()
  }

  recordSubmission = (session: PatientChannelSession, now: string) => {
    const row = rowSchema.optional().parse(this.repository.load(session))
    if (!row || row.status !== 'active') return
    if (!this.repository.save(session, {
      turns: row.turns_json, revision: row.revision, now, pending: undefined, unresolved: [], summary: row.summary,
    })) throw new IntakeConflict()
  }

  bindForCase(actor: ActorContext, caseId: string, now: string) {
    // 医生抢先接诊时立即优雅中止该病例正在进行的后台 AI 模拟预问诊轮次
    this.activeSimulations.get(caseId)?.abort()
    this.activeSimulations.delete(caseId)
    this.cases.bindPrevisit(actor, caseId, now)
  }

  read(session: PatientChannelSession, includeHistory = true): IntakeView {
    const { row, visit } = this.load(session)
    const roleCard = includeHistory ? this.role(session) : undefined
    const display = this.context(session, visit)
    if (!row) {
      return {
        status: 'identity',
        revision: 0,
        ...(roleCard ? { roleCard } : {}),
        ...(includeHistory && display.registration ? { registration: display.registration } : {}),
        ...(includeHistory && display.queue ? { queue: display.queue } : {}),
        ...(includeHistory && display.sandbox ? { sandbox: true } : {}),
      }
    }
    if (!row.pending_card_json) {
      return {
        status: 'submitted',
        urgent: false,
        ...(includeHistory && display.sandbox && roleCard ? { sandbox: true } : {}),
      }
    }
    const pendingCard = row.pending_card_json
    return {
      status: 'active',
      rounds: row.rounds,
      revision: row.revision,
      card: pendingCard,
      ...(includeHistory && pendingCard.openuiProgram ? {
        openuiProgram: pendingCard.openuiProgram,
        ...(pendingCard.openuiLibraryVersion ? { openuiLibraryVersion: pendingCard.openuiLibraryVersion } : {}),
      } : {}),
      ...(includeHistory && display.registration ? { registration: display.registration } : {}),
      ...(includeHistory && display.queue ? { queue: display.queue } : {}),
      ...(includeHistory && display.sandbox ? { sandbox: true } : {}),
      ...(includeHistory ? {
        roleCard,
        history: conversation(row.turns_json),
        digest: conversation(row.turns_json).map(turn => turn.answer).join('\n').slice(-8192),
        phrases: [],
        respondent: row.respondent,
        department: display.department,
        voiceAllowed: display.voiceAllowed,
        guidance: pendingCard.modelSelected ? 'model' as const : 'controlled' as const,
      } : {}),
    }
  }

  forbiddenTerms(session: PatientChannelSession, visit: NonNullable<ReturnType<OutpatientCaseRepository['previsitRegistration']>>, text: string) {
    const snapshot = this.clinicalContext()?.resolveContext({
      context: { workspaceId: session.workspaceId, epoch: session.epoch, scenarioRunId: visit.scenarioRunId,
        actorId: 'actor-previsit-intake-system', actorKind: 'system', roleCode: 'system-background' },
      patientId: session.patientId, departmentId: visit.departmentId,
    })
    return buildPrevisitForbiddenTerms(snapshot, { verified: session.verified, patientSpokenText: text })
  }

  async suggest(
    session: PatientChannelSession, input: IntakeInput,
  ): Promise<IntakeSuggestion | undefined> {
    if (input.action === 'start') return
    const { row, visit } = this.load(session)
    if (row?.revision !== input.revision) return
    const text = input.action === 'answer' ? input.value : input.correction
    if (typeof text !== 'string' || !row.pending_card_json) return
    if (input.action === 'answer' && (input.cardId !== row.pending_card_json.id || input.version !== row.pending_card_json.version)) return
    try {
      const { departmentCode, clinicCode, registration } = this.context(session, visit)
      return await this.tasks?.()?.suggest(session, text, row.respondent, {
        registration, departmentCode, clinicCode, revisit: visit.revisit,
        forbiddenTerms: this.forbiddenTerms(session, visit, text),
      })
    } catch {
      return undefined
    }
  }

  prepareFeedback(session: PatientChannelSession, role: PatientPersonaContent) {
    const tasks = this.tasks?.()
    if (!tasks || this.repository.hasVisit(session)) throw new IntakeConflict()
    const { visit } = this.load(session)
    if (tasks.view(session).messages.length || this.activeSimulations.has(visit.caseId)) throw new IntakeConflict()
    // 仅使用患者角色卡中可披露的字段。资料原件继续由独立资料通道交给医生。
    const excerpt = (value: string, max: number) => {
      const line = value.replace(/\s+/g, ' ').trim()
      return line.length <= max ? line : line.slice(0, max - 1) + '…'
    }
    const chiefComplaint = excerpt(role.chiefComplaint, 240)
    const summary = [
      excerpt(role.symptomExperience, 1600),
      '病史及相关情况：' + excerpt(role.knownHistorySummary, 1200),
      '用药自述：' + excerpt(role.medicationMemory, 900),
    ].join('\n')
    const text = [chiefComplaint, summary].join(' ').replaceAll('\n', ' ')
    tasks.begin(session, true, { chiefComplaint, summary })
    const view = tasks.view(session)
    // 原话在挂号事务内受理。即使接诊快于模型，也能读到来源和初步摘要。
    const send = tasks.prepareAction(session, {
      action: 'message', text, revision: view.revision, expectedFactsVersion: view.visitFacts.version,
    }, 'direct-summary')
    if (!send) throw new InvalidAnswer()
    return async (authorize: AuthorizePrevisitAction) => {
      const controller = new AbortController()
      this.activeSimulations.set(visit.caseId, controller)
      try {
        if (!tasks.view(session).receipt) await send(authorize, { signal: controller.signal, directSummary: true })
      } finally {
        if (this.activeSimulations.get(visit.caseId) === controller) this.activeSimulations.delete(visit.caseId)
      }
    }
  }

  simulate(session: PatientChannelSession, role: PatientPersonaContent) {
    const tasks = this.tasks?.()
    if (!tasks || this.repository.hasVisit(session)) throw new IntakeConflict()
    const { visit } = this.load(session)
    if (tasks.view(session).messages.length || this.activeSimulations.has(visit.caseId)) throw new IntakeConflict()
    tasks.begin(session, true)
    const runtime = this.model()
    return async (authorize: AuthorizePrevisitAction) => {
      const controller = new AbortController()
      const { signal } = controller
      this.activeSimulations.set(visit.caseId, controller)
      // 与 H5 读取患者凭证等价，受理原话前核验挂号；提交时再次走模拟通道。
      const prepare = (input: PrevisitTaskAction, key: string) => {
        let run: ReturnType<PrevisitTaskPort['prepareAction']>
        authorize((_raw, current) => { run = tasks.prepareAction(current, input, key) })
        if (!run) throw new InvalidAnswer()
        return run
      }
      try {
        let view = tasks.view(session)
        if (view.receipt) return
        if (!view.opened && !view.messages.length) {
          const open = prepare({
            action: 'open', revision: view.revision, expectedFactsVersion: view.visitFacts.version,
          }, 'simulation-open')
          view = await open(authorize, { signal })
        }
        let text = role.openingStatement.replace(/\s+/g, ' ').trim()
        let done = false
        let patientFailed = false
        let recoveredOnce = false
        for (let round = 1; round <= MAX_SIMULATED_ROUNDS; round++) {
          if (signal.aborted || view.receipt) return
          const input = previsitTaskInputSchema.parse({
            action: 'message', text, revision: view.revision, expectedFactsVersion: view.visitFacts.version,
            ...((view.latestTurn ?? view.opening)?.guides.includes(text) && { source: 'guide' }),
          })
          if (input.action !== 'message') throw new InvalidAnswer()
          const send = prepare(input, 'simulation-message-' + round)
          const simulationPhase = done ? 'declined' : round === MAX_SIMULATED_ROUNDS ? 'limit' : undefined
          let accepted: string | undefined
          try {
            view = await send(authorize, { signal, simulationPhase, onAccepted: id => { accepted = id } })
          } catch (error) {
            if (signal.aborted) return
            if (!(error instanceof CommandConflictError)) throw error
            // 同患者页中断后的对账。仅交出本次已受理的原话，不重发已完成的回答。
            const latest = tasks.view(session)
            if (latest.receipt) return
            if (latest.revision !== input.revision || !accepted
              || !latest.pendingMessages?.some(item => item.utteranceId === accepted)) throw error
            view = latest
            patientFailed = true
            break
          }
          const turn = view.latestTurn
          if (signal.aborted || view.receipt) return
          if (!turn || turn.urgentInPerson || turn.wrapUp || simulationPhase) break
          // 仅回答页面实际展示的降级追问，禁止反复自动补答同一缺口。
          if (turn.modelUnavailable) {
            if (!turn.nextTarget || recoveredOnce) break
            recoveredOnce = true
          }
          const reply = runtime && await patientReply(runtime, session, role, view, signal)
          if (signal.aborted) return
          if (!reply) {
            patientFailed = true
            break
          }
          text = reply.text
          done = reply.done
        }
        if (signal.aborted || view.receipt) return
        const submit = prepare({
          action: 'submit', revision: view.revision, expectedFactsVersion: view.visitFacts.version,
        }, 'simulation-submit-' + view.revision)
        await submit(authorize, { signal, patientFailed })
      } finally {
        if (this.activeSimulations.get(visit.caseId) === controller) this.activeSimulations.delete(visit.caseId)
      }
    }
  }

  write(
    raw: ActorContext,
    recorder: ActorContext,
    session: PatientChannelSession,
    input: IntakeInput,
    suggestion?: IntakeSuggestion,
  ) {
    const { sessionId, patientId } = session
    const key = `previsit-${sessionId}-${input.revision}`
    const command = { input: { sessionId, input }, expectedVersions: {}, sourceModule: 'outpatient' as const }
    this.unit.commands.execute({ ...command, context: raw, operation: 'outpatient.previsit.answer', idempotencyKey: `${key}-raw`,
      dataSchema: z.strictObject({ sessionId: z.uuid() }) }, () => ({ data: { sessionId }, effects: [] }))
    this.unit.commands.execute({ ...command, context: recorder, operation: 'outpatient.previsit.record',
      idempotencyKey: key, dataSchema: viewSchema }, () => {
      const { row, visit } = this.load(session)
      const now = new Date(this.unit.businessClock.now(recorder)).toISOString()
      if (input.action !== 'start') {
        if (!row?.pending_card_json || row.revision !== input.revision) throw new IntakeConflict()
        const turns = row.turns_json
        const card = input.action === 'answer' ? row.pending_card_json : { ...row.pending_card_json, id: 'correction', item: 'correction' }
        const answer = input.action === 'answer' ? input : input.correction ? {
          action: 'answer' as const, cardId: card.id, version: card.version, revision: input.revision, value: input.correction,
        } : undefined
        if (answer && (answer.cardId !== card.id || answer.version !== card.version ||
          typeof answer.value !== 'string' || turns.length >= 60)) throw new InvalidAnswer()
        const text = typeof answer?.value === 'string' ? answer.value : undefined
        if (answer && text) {
          const turn: Turn = { card, answer, answerId: `${sessionId}-${input.revision}`, extracted: [], at: now }
          turns.push(turn)
        }
        const tasks = this.tasks?.()
        const response = text ? tasks?.record(recorder, session, now, text, suggestion) ?? rawTurn() : rawTurn()
        const pending = input.action === 'submit' ? undefined : textCard(response.reply, input.revision + 1, response.mode === 'model')
        if (pending && response.presentation) pending.presentation = response.presentation
        const chiefComplaint = response.chiefComplaint
        if (chiefComplaint && turns.at(-1)) turns[turns.length - 1]!.chiefComplaint = chiefComplaint
        const summary = !text ? row.summary : response.summary ?? (chiefComplaint
          ? [chiefComplaint, text].join('\n')
          : conversation(turns).map(turn => turn.answer).join('\n'))
        if (!this.repository.save(session, { turns, pending, unresolved: [], summary, now, revision: input.revision })) throw new IntakeConflict()
        if (input.action === 'submit') tasks?.submit(recorder, { visitId: session.scopeId, patientId }, now)
        return { data: this.read(session, false), effects: [{ kind: 'updated' as const, reference: `PrevisitIntake/${sessionId}`, versionId: String(input.revision + 1) }] }
      }
      if (row) throw new IntakeConflict()
      this.tasks?.()?.begin(session, false)
      const packs = ['conversation']
      const card = textCard(openingReply(input.respondent), 1)
      this.repository.create(session, { ...visit, packs,
        roleplayMode: this.role(session) ? 'human-roleplay' : null, respondent: input.respondent, card, now,
        unresolved: [] })
      return { data: this.read(session, false), effects: [{ kind: 'created' as const, reference: `PrevisitIntake/${sessionId}`, versionId: '1' }] }
    })
    return this.read(session)
  }
}

const LEGACY_CARD_DISALLOWED_RE = /(?:javascript\s*:|data\s*:\s*text\/html|\b(?:eval|alert|fetch)\s*\(|\bon\w+\s*=)/i

function stripLegacyCardControlChars(value: string): string {
  let result = ''
  for (let index = 0; index < value.length; index += 1) {
    result += value.charCodeAt(index) <= 0x1f ? ' ' : value[index]!
  }
  return result
}

function toLegacyCardQuestion(raw: string, fallback = openingReply()): string {
  const normalized = stripLegacyCardControlChars(raw)
    .replace(/[<>`{}]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!normalized) return fallback
  let truncated = ''
  for (const ch of normalized) {
    if (truncated.length + ch.length > 240) break
    truncated += ch
  }
  truncated = truncated.trim()
  if (!truncated || LEGACY_CARD_DISALLOWED_RE.test(truncated)) {
    return fallback
  }
  return truncated
}

function textCard(question: string, version: number, modelSelected = false) {
  return cardSchema.parse({
    id: version === 1 ? 'complaint' : 'conversation',
    item: version === 1 ? 'complaint' : 'conversation',
    modelSelected,
    kind: 'text',
    version,
    question: toLegacyCardQuestion(question),
    options: [],
    groups: [],
  })
}
