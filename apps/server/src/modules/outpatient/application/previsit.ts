import type { PrevisitTaskPort } from '../../previsit/ports.ts'
import { intakeFacts } from '../domain/previsit-facts.ts'
import { patientReply } from './previsit-patient.ts'
import { chooseQuestion } from './previsit-question.ts'
import { buildControlledPrevisitOpenUi } from './previsit-openui.ts'
import { correctionCard, medicalSummary, remainingQuestions, reviewCard } from '../domain/previsit-plan.ts'
import { shanghaiBusinessDate } from '@clinmesh/contracts/scenario'
import type {
  PrevisitClinicalContextPort,
  PrevisitClinicalContextSnapshot,
  PrevisitIntakePort,
  PrevisitItems,
} from '../ports.ts'
import { IntakeRepository } from '../infra/previsit.ts'
import type { DutyRosterPort } from '../../identity/ports.ts'
import { z } from 'zod'
import { resolveClinicalHistoryRequirements } from '@clinmesh/core/clinical-document'
import type { ClinicalReportedFactsPort } from '../../clinical-evidence/ports.ts'
import { IntakeConflict, conversation, InvalidAnswer, extract, screen, turnSchema, unasked, type IntakeSuggestion, type Extraction, type Turn } from '../domain/previsit.ts'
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
import type { ActorContext, KernelModelExecutionPort, UnitOfWork } from '../../../kernel/index.ts'
import { IdentityError, type PatientChannelSession } from '../../identity/ports.ts'
import type { OutpatientCaseRepository } from '../infra/outpatient-case-repository.ts'

export { IntakeConflict }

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
  readonly department: string
  readonly voiceAllowed: boolean
  readonly registration?: PrevisitRegistrationContext | undefined
  readonly queue?: PrevisitQueueStatus | undefined
  readonly sandbox?: boolean | undefined
}

export class IntakeService implements PrevisitIntakePort {
  private readonly repository: IntakeRepository
  private readonly suggestions = new Map<string, { answer: string; choice: Promise<IntakeSuggestion | undefined> }>()
  private readonly activeSimulations = new Map<string, AbortController>()
  constructor(private readonly unit: UnitOfWork, private readonly cases: OutpatientCaseRepository,
    private readonly facts: ClinicalReportedFactsPort, private readonly duty: DutyRosterPort | undefined,
    private readonly departmentCode: (session: PatientChannelSession, departmentId: string) => string | undefined,
    private readonly context: (
      session: PatientChannelSession,
      visit: NonNullable<ReturnType<OutpatientCaseRepository['previsitRegistration']>>,
    ) => PrevisitDisplayContext,
    private readonly model: () => KernelModelExecutionPort | undefined,
    private readonly role: (session: PatientChannelSession) => PatientRoleCard | undefined,
    private readonly clinicalContext?: () => PrevisitClinicalContextPort | undefined,
    private readonly tasks?: () => PrevisitTaskPort | undefined) {
    this.repository = new IntakeRepository(unit.database)
  }

  private resolveSilentClinicalContext(
    session: PatientChannelSession,
    visit: NonNullable<ReturnType<OutpatientCaseRepository['previsitRegistration']>>,
    chiefComplaintText?: string,
  ): PrevisitClinicalContextSnapshot | undefined {
    const port = this.clinicalContext?.()
    if (!port) return undefined
    const departmentCode = this.departmentCode(session, visit.departmentId)
    const systemActor: ActorContext = {
      actorId: 'actor-previsit-intake-system',
      actorKind: 'system',
      roleCode: 'system-background',
      workspaceId: session.workspaceId,
      epoch: session.epoch,
      scenarioRunId: visit.scenarioRunId,
      organizationId: visit.departmentId,
    }
    try {
      return port.resolveContext({
        context: systemActor,
        patientId: session.patientId,
        departmentId: visit.departmentId,
        ...(departmentCode === undefined ? {} : { departmentCode }),
        ...(chiefComplaintText ? { chiefComplaintText } : {}),
      })
    } catch {
      return undefined
    }
  }

  private recipients(actor: ActorContext, organizationId: string, at: string) {
    if (!this.duty) return []
    const scope = { workspaceId: actor.workspaceId, epoch: actor.epoch, organizationId, at }
    return [...new Set([...this.duty.listOnDuty(scope).map(entry => entry.practitionerRoleId), ...this.duty.triageRoles(scope)])]
  }

  readonly items: PrevisitItems = {
    list: actor => {
      const practitionerRoleId = actor.practitionerRoleId
      if (!practitionerRoleId) return []
      const at = new Date(this.unit.businessClock.now(actor)).toISOString()
      const rows = this.repository.alerts(actor, shanghaiBusinessDate(at), practitionerRoleId)
      return rows.map(raw => rowSchema.parse(raw)).filter(row => this.recipients(actor, row.department_id, at).includes(practitionerRoleId))
        .map(row => ({ practitionerRoleId, kind: 'previsit-red-flag' as const, target: { reference: row.visit_id, revision: row.revision } }))
    },
    canAct: (actor, item) => actor.practitionerRoleId === item.practitionerRoleId && ['triage-nurse', 'outpatient-doctor'].includes(actor.roleCode),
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

  private registerFacts(actor: ActorContext, input: {
    patientId: string
    caseId: string
    respondent: 'self' | 'family'
    facts: readonly Extraction[]
    sourceReference: string
    sourceVersion: string
    effectiveAt: string
  }) {
    for (const fact of input.facts) {
      this.facts.registerInCurrentTransaction(actor, {
        patientId: input.patientId, subjectKind: 'outpatient', subjectId: input.caseId, sourceSystemId: 'clinmesh-previsit-intake',
        category: /^allergy(?:-|$)/.test(fact.code) ? 'allergy' : /^medication(?:-|$)/.test(fact.code) ? 'medication' : 'bedside-questionnaire',
        itemCode: { code: fact.code, display: fact.label, system: 'urn:clinmesh:previsit' }, presence: fact.presence,
        value: { respondent: input.respondent, rawText: fact.quote, normalizedValue: null }, institutionScope: 'local',
        sourceReference: input.sourceReference, sourceVersion: input.sourceVersion,
        sourceItemKey: fact.code, effectiveAt: input.effectiveAt,
      })
    }
  }

  bindForCase(actor: ActorContext, caseId: string, now: string) {
    // 医生抢先接诊时立即优雅中止该病例正在进行的后台 AI 模拟预问诊轮次
    this.activeSimulations.get(caseId)?.abort()
    this.activeSimulations.delete(caseId)
    const effectiveAt = new Date(now).toISOString()
    for (const raw of this.cases.bindPrevisit(actor, caseId, now)) {
      const row = rowSchema.parse(raw)
      const remaining = remainingQuestions(row.respondent, row.packs_json, row.turns_json).flatMap(unasked)
      this.registerFacts(actor, {
        patientId: row.patient_id, caseId, respondent: row.respondent, facts: remaining,
        sourceReference: `PrevisitIntake/${row.session_id}/encounter-bind`,
        sourceVersion: String(row.revision + 1), effectiveAt,
      })
    }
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
        urgent: !!row.flags_json.length,
        ...(includeHistory && display.sandbox && roleCard ? { sandbox: true } : {}),
      }
    }
    const review = includeHistory && row.packs_json.includes('conversation') ? medicalSummary(row.turns_json, row.respondent) : undefined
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
      ...(review ? {
        roleCard,
        history: conversation(row.turns_json),
        digest: review.digest,
        phrases: review.phrases,
        respondent: row.respondent,
        department: display.department,
        voiceAllowed: display.voiceAllowed,
        guidance: pendingCard.modelSelected ? 'model' as const : 'controlled' as const,
      } : {}),
    }
  }

  async suggest(session: PatientChannelSession, input: IntakeInput): Promise<IntakeSuggestion | undefined> {
    const runtime = this.model()
    if (input.action === 'start' || (input.action !== 'answer' && input.target) || !runtime?.consultationModel || !runtime.rawChatCompletions?.supportsUsageAccounting) return
    const { row, visit } = this.load(session)
    if (!row?.pending_card_json || row.revision !== input.revision || row.pending_card_json.kind === 'history'
      || !row.packs_json.includes('conversation')) return
    const card = input.action === 'answer' ? row.pending_card_json : correctionCard
    const response = input.action === 'answer' ? input : input.correction ? {
      action: 'answer' as const, cardId: card.id, version: card.version, revision: input.revision, value: input.correction,
    } : undefined
    if (!response || screen(response, card, row.turns_json).length) return
    let extracted: Extraction[]
    try { extracted = extract(card, response) } catch (error) {
      if (error instanceof InvalidAnswer) return // Reject and audit in the command.
      throw error
    }
    const answerId = `${session.sessionId}-${input.revision}`
    const answer = JSON.stringify(input)
    const current = this.suggestions.get(answerId)
    if (current) return current.answer === answer ? current.choice : undefined
    const turns = [...row.turns_json, { answerId, answer: response, card, at: row.updated_at, extracted }]
    const candidates = remainingQuestions(row.respondent, row.packs_json, turns).filter(item => item.kind !== 'history')
    if (candidates[0]?.id === 'now') return
    const spokenText = conversation(turns).map(entry => entry.answer).join('。')
    const clinicalContext = this.resolveSilentClinicalContext(session, visit, spokenText)
    const choice = chooseQuestion(runtime, session, turns, candidates, row.respondent, { clinicalContext })
    this.suggestions.set(answerId, { answer, choice })
    try { return await choice } finally { this.suggestions.delete(answerId) }
  }

  simulate(raw: ActorContext, recorder: ActorContext, session: PatientChannelSession, role: PatientRoleCard) {
    if (this.repository.hasVisit(session)) throw new IntakeConflict()
    const { visit } = this.load(session)
    const first = this.write(raw, recorder, session, { action: 'start', respondent: 'self', conversation: true, revision: 0 }, undefined, true)
    if (first.status !== 'active') throw new IntakeConflict()
    const runtime = this.model()
    const answer = intakeInputSchema.parse({ action: 'answer', cardId: first.card.id, version: first.card.version,
      value: role.openingStatement.replace(/\s+/g, ' ').trim(), revision: first.revision })
    const next = this.write(raw, recorder, session, answer, { observations: [], card: reviewCard }, true)
    if (next.status !== 'active') return
    if (!runtime?.consultationModel || !runtime.rawChatCompletions?.supportsUsageAccounting) {
      this.write(raw, recorder, session, { action: 'submit', revision: next.revision }, undefined, true)
      return
    }
    const abortController = new AbortController()
    this.activeSimulations.set(visit.caseId, abortController)
    const MAX_SIMULATED_ROUNDS = 4

    return async (
      runWithSession: (
        execute: (patient: ActorContext, system: ActorContext, current: PatientChannelSession) => void,
      ) => boolean,
    ) => {
      try {
        let currentRevision = next.revision
        let currentCard = next.card
        let rounds = next.rounds

        while (rounds < MAX_SIMULATED_ROUNDS && !abortController.signal.aborted) {
          const latestRow = rowSchema.optional().parse(this.repository.load(session))
          if (!latestRow || latestRow.status !== 'active' || latestRow.roleplay_mode !== 'simulated-agent' || !latestRow.pending_card_json) {
            return
          }
          currentRevision = latestRow.revision
          currentCard = latestRow.pending_card_json
          rounds = latestRow.rounds

          const candidates = remainingQuestions(latestRow.respondent, latestRow.packs_json, latestRow.turns_json)
            .filter(item => item.kind !== 'history')
          const history = conversation(latestRow.turns_json)
          const spokenText = history.map(entry => entry.answer).join('。')
          const clinicalContext = this.resolveSilentClinicalContext(session, visit, spokenText)

          const assistantSuggestion = await chooseQuestion(
            runtime,
            session,
            latestRow.turns_json,
            candidates,
            latestRow.respondent,
            { clinicalContext, abortSignal: abortController.signal },
          )
          if (abortController.signal.aborted) return

          // If Previsit Assistant converged to review after >= 2 rounds, stop cleanly.
          if (assistantSuggestion?.card.id === 'review' && rounds >= 2) break
          // If Previsit Assistant is unavailable after >= 2 completed rounds, finish cleanly without extra turns.
          if (!assistantSuggestion && rounds >= 2) break

          const askCard = assistantSuggestion?.card ?? currentCard
          const reply = await patientReply(runtime, session, role, {
            question: askCard.question,
            history,
            turnNumber: rounds + 1,
            abortSignal: abortController.signal,
          })
          if (abortController.signal.aborted || !reply) break

          const parsedAnswer = intakeInputSchema.safeParse({
            action: 'answer',
            revision: currentRevision,
            value: reply.text,
            cardId: askCard.id,
            version: askCard.version,
          })
          if (!parsedAnswer.success) break

          let stillActive = false
          const committed = runWithSession((patient, system, current) => {
            if (current.sessionId !== session.sessionId) return
            const activeRow = rowSchema.optional().parse(this.repository.load(current))
            if (!activeRow || activeRow.status !== 'active' || activeRow.roleplay_mode !== 'simulated-agent') return
            const updated = this.write(
              patient,
              system,
              current,
              parsedAnswer.data,
              undefined,
              true,
              askCard,
            )
            if (updated.status === 'active') {
              stillActive = true
              currentRevision = updated.revision
              currentCard = updated.card
              rounds = updated.rounds
            } else {
              rounds = MAX_SIMULATED_ROUNDS
            }
          })
          if (!committed || !stillActive || reply.done || !assistantSuggestion) break
        }

        if (abortController.signal.aborted) return
        runWithSession((patient, system, current) => {
          if (current.sessionId !== session.sessionId) return
          const activeRow = rowSchema.optional().parse(this.repository.load(current))
          if (!activeRow || activeRow.status !== 'active' || activeRow.roleplay_mode !== 'simulated-agent') return
          this.write(patient, system, current, { action: 'submit', revision: activeRow.revision }, undefined, true)
        })
      } finally {
        if (this.activeSimulations.get(visit.caseId) === abortController) {
          this.activeSimulations.delete(visit.caseId)
        }
      }
    }
  }

  write(
    raw: ActorContext,
    recorder: ActorContext,
    session: PatientChannelSession,
    input: IntakeInput,
    suggestion?: IntakeSuggestion,
    simulated = false,
    simulatedCardOverride?: import('@clinmesh/contracts/patient-channel').Card,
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
        const chat = row.packs_json.includes('conversation')
        if (input.action !== 'answer' && input.correction && !chat) throw new InvalidAnswer()
        const target = input.action !== 'answer' ? input.target : undefined
        const phrase = target && intakeFacts(turns).facts.get(target)
        if (target && (!phrase || input.action === 'answer' || !input.correction)) throw new InvalidAnswer()
        const card = input.action === 'answer'
          ? (simulated && simulatedCardOverride ? simulatedCardOverride : row.pending_card_json)
          : phrase
            ? { ...correctionCard, question: '第' + phrase.turn + '轮的“' + phrase.quote.slice(0, 60) + '”应改成什么？' }
            : correctionCard
        const answer = input.action === 'answer' ? input : input.correction ? {
          action: 'answer' as const, cardId: card.id, version: card.version, revision: input.revision, value: input.correction,
        } : undefined
        if (chat && input.action !== 'submit' && turns.length >= 60) throw new InvalidAnswer()
        const flags = answer ? screen(answer, card, turns) : []
        const turn: Turn | undefined = answer ? { card, answer, target,
          answerId: `${sessionId}-${input.revision}`, extracted: extract(card, answer), at: now } : undefined
        if (turn) {
          if (suggestion) turn.observations = suggestion.observations
          turns.push(turn)
        }
        const plan = remainingQuestions(row.respondent, row.packs_json, turns)
        const rawPending = flags.length || input.action === 'submit' ? undefined
          : chat && turns.length >= 60 ? reviewCard : suggestion?.card ?? plan[0] ?? (chat ? reviewCard : undefined)
        const controlledOpenUi = chat && rawPending && !suggestion && !rawPending.openuiProgram && rawPending.id !== 'review'
          ? buildControlledPrevisitOpenUi(rawPending, turns)
          : undefined
        const pending = rawPending && controlledOpenUi ? { ...rawPending, ...controlledOpenUi } : rawPending
        const remaining = plan.flatMap(unasked)
        const unresolved = [...turns.flatMap(item => item.extracted), ...remaining]
          .filter(item => item.presence === 'unknown' || item.presence === 'not-asked').map(item => item.label)
        const note = chat ? medicalSummary(turns, row.respondent) : undefined
        if (note) unresolved.push(...note.unknown)
        const summary = note?.text ?? turns.flatMap(item => item.extracted.filter(fact => fact.presence !== 'not-asked')
          .map(fact => `${fact.label} ${fact.quote}`)).join('；')
        if (turn) {
          this.registerFacts(recorder, {
            patientId, caseId: visit.caseId, respondent: row.respondent, facts: turn.extracted,
            sourceReference: `PrevisitIntake/${sessionId}/turn/${turns.length}`,
            sourceVersion: String(turn.card.version), effectiveAt: now,
          })
        }
        if (!pending && remaining.length > 0) {
          this.registerFacts(recorder, {
            patientId, caseId: visit.caseId, respondent: row.respondent, facts: remaining,
            sourceReference: `PrevisitIntake/${sessionId}/submission`,
            sourceVersion: String(input.revision + 1), effectiveAt: now,
          })
        }
        const recipients = flags.length ? this.recipients(recorder, visit.departmentId, now) : []
        if (!this.repository.save(session, { turns, recipients, pending, unresolved, summary, flags, now, revision: input.revision })) throw new IntakeConflict()
        const tasks = this.tasks?.()
        if (turn) tasks?.record(session, now, typeof turn.answer.value === 'string' ? turn.answer.value : JSON.stringify(turn.answer.value))
        if (input.action === 'submit') tasks?.submit(recorder, { visitId: session.scopeId, patientId }, now)
        return { data: this.read(session, false), effects: [{ kind: 'updated' as const, reference: `PrevisitIntake/${sessionId}`, versionId: String(input.revision + 1) }] }
      }
      if (row) throw new IntakeConflict()
      this.tasks?.()?.record(session, now)
      const packs = [input.conversation ? 'conversation' : 'general']
      if (!input.conversation) {
        const patient = this.unit.fhir.forModule('outpatient').read(recorder, 'Patient', patientId)
        const demographics = z.object({ gender: z.string().optional(), birthDate: z.iso.date().optional() }).parse(patient)
        const departmentCode = this.departmentCode(session, visit.departmentId)
        if (demographics.gender === 'female' && resolveClinicalHistoryRequirements({ ...demographics, departmentCode, visitDate: visit.visitDate, visitKind: 'unknown' }).showByDefault) packs.push('reproductive')
        if (/^(?:CARD|SURG|ORTH|PAIN)/i.test(departmentCode ?? '') || /cardio|surgery|orthop/.test(visit.departmentId)) packs.push('detailed')
      }
      const plan = remainingQuestions(input.respondent, packs, [])
      this.repository.create(session, { ...visit, packs,
        roleplayMode: simulated ? 'simulated-agent' : this.role(session) ? 'human-roleplay' : null, respondent: input.respondent, card: plan[0]!, now,
        unresolved: plan.flatMap(unasked).map(item => item.label) })
      return { data: this.read(session, false), effects: [{ kind: 'created' as const, reference: `PrevisitIntake/${sessionId}`, versionId: '1' }] }
    })
    return this.read(session)
  }
}
