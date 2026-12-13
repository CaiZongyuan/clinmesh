import { shanghaiBusinessDate } from '@clinmesh/contracts/scenario'
import type { PrevisitIntakePort, PrevisitItems } from '../ports.ts'
import { IntakeRepository } from '../infra/previsit.ts'
import type { DutyRosterPort } from '../../identity/ports.ts'
import { z } from 'zod'
import { resolveClinicalHistoryRequirements } from '@clinmesh/core/clinical-document'
import type { ClinicalReportedFactsPort } from '../../clinical-evidence/ports.ts'
import { IntakeConflict, cards, extract, screen, turnSchema, unasked, type Extraction, type Turn } from '../domain/previsit.ts'
import { cardSchema, intakeViewSchema, type IntakeInput, type IntakeView } from '@clinmesh/contracts/patient-channel'
import type { ActorContext, UnitOfWork } from '../../../kernel/index.ts'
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
  slot_kind: z.string(), respondent: z.enum(['self', 'family']), revision: z.int().positive(), rounds: z.int().min(0).max(8),
  status: z.enum(['active', 'submitted', 'bound', 'expired']), pending_card_json: z.string().transform(value => cardSchema.parse(JSON.parse(value))).nullable(), updated_at: z.iso.datetime({ offset: true }),
}).refine(row => row.channel_session_id === row.session_id && row.turns_json.length === row.rounds
  && Boolean(row.pending_card_json) === (row.status === 'active') && Boolean(row.case_id) === (row.status === 'bound')
  && row.turns_json.every((turn, index) => turn.answerId === `${row.session_id}-${index + 1}` && turn.answer.revision === index + 1
    && turn.card.id === turn.answer.cardId && turn.card.version === turn.answer.version))
const viewSchema = z.pipe(z.unknown(), z.transform(value => intakeViewSchema.parse(value)))

export class IntakeService implements PrevisitIntakePort {
  private readonly repository: IntakeRepository
  constructor(private readonly unit: UnitOfWork, private readonly cases: OutpatientCaseRepository,
    private readonly facts: ClinicalReportedFactsPort, private readonly duty: DutyRosterPort | undefined,
    private readonly departmentCode: (session: PatientChannelSession, departmentId: string) => string | undefined) {
    this.repository = new IntakeRepository(unit.database)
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
        category: fact.code.startsWith('allergy-') ? 'allergy' : fact.code.startsWith('medication-') ? 'medication' : 'bedside-questionnaire',
        itemCode: { code: fact.code, display: fact.label, system: 'urn:clinmesh:previsit' }, presence: fact.presence,
        value: { respondent: input.respondent, rawText: fact.quote, normalizedValue: null }, institutionScope: 'local',
        sourceReference: input.sourceReference, sourceVersion: input.sourceVersion,
        sourceItemKey: fact.code, effectiveAt: input.effectiveAt,
      })
    }
  }

  bindForCase(actor: ActorContext, caseId: string, now: string) {
    const effectiveAt = new Date(now).toISOString()
    for (const raw of this.cases.bindPrevisit(actor, caseId, now)) {
      const row = rowSchema.parse(raw)
      const plan = cards(row.respondent, row.turns_json[0]?.extracted[0]?.quote ?? '', row.packs_json)
      const remaining = plan.slice(row.turns_json.length).flatMap(unasked)
      this.registerFacts(actor, {
        patientId: row.patient_id, caseId, respondent: row.respondent, facts: remaining,
        sourceReference: `PrevisitIntake/${row.session_id}/encounter-bind`,
        sourceVersion: String(row.revision + 1), effectiveAt,
      })
    }
  }

  read(session: PatientChannelSession): IntakeView {
    const { row } = this.load(session)
    if (!row) return { status: 'identity', revision: 0 }
    if (!row.pending_card_json) return { status: 'submitted', urgent: !!row.flags_json.length }
    return { status: 'active', rounds: row.rounds, revision: row.revision, card: row.pending_card_json }
  }

  write(raw: ActorContext, recorder: ActorContext, session: PatientChannelSession, input: IntakeInput) {
    const { sessionId, patientId } = session
    const key = `previsit-${sessionId}-${input.revision}`
    const command = { input: { sessionId, input }, expectedVersions: {}, sourceModule: 'outpatient' as const }
    this.unit.commands.execute({ ...command, context: raw, operation: 'outpatient.previsit.answer', idempotencyKey: `${key}-raw`,
      dataSchema: z.strictObject({ sessionId: z.uuid() }) }, () => ({ data: { sessionId }, effects: [] }))
    return this.unit.commands.execute({ ...command, context: recorder, operation: 'outpatient.previsit.record',
      idempotencyKey: key, dataSchema: viewSchema }, () => {
      const { row, visit } = this.load(session)
      const now = new Date(this.unit.businessClock.now(recorder)).toISOString()
      if (input.action !== 'start') {
        if (!row?.pending_card_json || row.revision !== input.revision) throw new IntakeConflict()
        const turns = row.turns_json
        const flags = input.action === 'answer' ? screen(input, row.pending_card_json, turns) : []
        const turn: Turn | undefined = input.action === 'answer' ? { card: row.pending_card_json, answer: input,
          answerId: `${sessionId}-${input.revision}`, extracted: extract(row.pending_card_json, input), at: now } : undefined
        if (turn) turns.push(turn)
        const plan = cards(row.respondent, turns[0]?.extracted[0]?.quote ?? '', row.packs_json)
        const pending = flags.length ? undefined : turn && plan[turns.length]
        const remaining = plan.slice(turns.length).flatMap(unasked)
        const unresolved = [...turns.flatMap(item => item.extracted), ...remaining]
          .filter(item => item.presence === 'unknown' || item.presence === 'not-asked').map(item => item.label)
        const summary = turns.flatMap(item => item.extracted.filter(fact => fact.presence !== 'not-asked')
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
        const recipients = flags.length && shanghaiBusinessDate(now) !== visit.visitDate ? this.recipients(recorder, visit.departmentId, now) : []
        if (!this.repository.save(session, { turns, recipients, pending, unresolved, summary, flags, now, revision: input.revision })) throw new IntakeConflict()
        return { data: this.read(session), effects: [{ kind: 'updated' as const, reference: `PrevisitIntake/${sessionId}`, versionId: String(input.revision + 1) }] }
      }
      if (row) throw new IntakeConflict()
      const patient = this.unit.fhir.forModule('outpatient').read(recorder, 'Patient', patientId)
      const demographics = z.object({ gender: z.string().optional(), birthDate: z.iso.date().optional() }).parse(patient)
      const packs = ['general']
      const departmentCode = this.departmentCode(session, visit.departmentId)
      if (demographics.gender === 'female' && resolveClinicalHistoryRequirements({ ...demographics, departmentCode, visitDate: visit.visitDate, visitKind: 'unknown' }).showByDefault) packs.push('reproductive')
      if (/^(?:CARD|SURG|ORTH|PAIN)/i.test(departmentCode ?? '') || /cardio|surgery|orthop/.test(visit.departmentId)) packs.push('detailed')
      const plan = cards(input.respondent, '', packs)
      this.repository.create(session, { ...visit, packs, respondent: input.respondent, card: plan[0]!, now,
        unresolved: plan.flatMap(unasked).map(item => item.label) })
      return { data: this.read(session), effects: [{ kind: 'created' as const, reference: `PrevisitIntake/${sessionId}`, versionId: '1' }] }
    }).data
  }
}
