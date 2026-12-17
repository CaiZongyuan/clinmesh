import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { medicalSummary } from '../domain/previsit-plan.ts'
import { rowSchema } from './previsit.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { DoctorCaseHistoryDetailInput, DoctorCaseHistoryInput } from '@clinmesh/contracts/agent'
import {
  clinicalDocumentDraftContentSchema,
  type consultationReplyErrorCodeSchema,
  type DoctorQueueView,
} from '@clinmesh/contracts/his'
import type { z } from 'zod'
import type {
  ActorContext,
  CommandEffect,
  CommandTransaction,
  InTransactionHookTransactionView,
  RepositoryContext,
} from '../../../kernel/index.ts'
import type {
  OutpatientChangesetExecutorPort,
  OutpatientConsultationDialoguePort,
  OutpatientEncounterCompletionExtension,
  OutpatientLegacyDraftOwnershipGuard,
  OutpatientPort,
  OutpatientSubjectSummary,
  OutpatientUncommittedLegacyDrafts,
} from '../ports.ts'
import { hasPendingClinicalDocumentRevisionDraft, storedDiagnosisDraftContentSchema } from '../domain/outpatient-rules.ts'
import { ConsultationReplyAttempts } from './consultation-reply-attempts.ts'

class ConsultationDialogueUnavailableError extends Error {
  readonly code = 'CONSULTATION_REPLY_UNAVAILABLE' as const
  readonly status = 503 as const

  constructor(message = 'Patient dialogue generation is not configured') {
    super(message)
    this.name = 'ConsultationDialogueUnavailableError'
  }
}
import type { OutpatientCaseSourceService } from './outpatient-case-source-service.ts'
import type { OutpatientClinicalDocumentService } from './outpatient-clinical-document-service.ts'
import type { OutpatientConsultationService } from './outpatient-consultation-service.ts'
import type { OutpatientDiagnosisService } from './outpatient-diagnosis-service.ts'
import type { OutpatientRegistrationService } from './outpatient-registration-service.ts'
import type { OutpatientTriageService } from './outpatient-triage-service.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'

export interface OutpatientServiceOptions {
  readonly context: OutpatientWorkflowContext
  readonly caseSources: OutpatientCaseSourceService
  readonly registration: OutpatientRegistrationService
  readonly triage: OutpatientTriageService
  readonly consultation: OutpatientConsultationService
  readonly diagnoses: OutpatientDiagnosisService
  readonly clinicalDocuments: OutpatientClinicalDocumentService
  readonly consultationDialogue?: OutpatientConsultationDialoguePort | undefined
  readonly replyAttempts?: ConsultationReplyAttempts | undefined
}

/**
 * Thin façade implementing `OutpatientPort` for the L2 `outpatient` module.
 * Composes cohesive use-case services (registration, triage, consultation,
 * diagnosis, clinical documents, case-sources, and doctor recommendations).
 */
export class OutpatientService implements OutpatientPort {
  simulatePrevisit: OutpatientPort['simulatePrevisit'] = () => { throw new WorkflowError('WORKFLOW_CONFLICT', '当前未开启诊前仿真') }
  previsitItems?: OutpatientPort['previsitItems']
  readonly context: OutpatientWorkflowContext
  readonly caseSources: OutpatientCaseSourceService
  readonly registration: OutpatientRegistrationService
  readonly triage: OutpatientTriageService
  readonly consultation: OutpatientConsultationService
  readonly diagnoses: OutpatientDiagnosisService
  readonly clinicalDocuments: OutpatientClinicalDocumentService
  readonly #replyAttempts: ConsultationReplyAttempts
  #consultationDialogue: OutpatientConsultationDialoguePort | undefined

  constructor(options: OutpatientServiceOptions) {
    this.context = options.context
    this.caseSources = options.caseSources
    this.registration = options.registration
    this.triage = options.triage
    this.consultation = options.consultation
    this.diagnoses = options.diagnoses
    this.clinicalDocuments = options.clinicalDocuments
    this.#replyAttempts = options.replyAttempts ?? new ConsultationReplyAttempts(
      options.context.consultations,
      options.context.externalContext,
    )
    this.#consultationDialogue = options.consultationDialogue
  }

  attachConsultationDialogue(dialogue: OutpatientConsultationDialoguePort): void {
    this.consultation.cancelAttempt = dialogue.cancelAttempt
    this.#consultationDialogue = dialogue
  }

  onClinicalEvent(listener: (event: import('../ports.ts').OutpatientClinicalEventPayload) => void): () => void {
    return this.context.onClinicalEvent(listener)
  }

  setLegacyDraftOwnershipGuard(guard: OutpatientLegacyDraftOwnershipGuard | undefined): void {
    this.context.setLegacyDraftOwnershipGuard(guard)
  }

  setEncounterCompletionExtension(extension: OutpatientEncounterCompletionExtension | undefined): void {
    this.context.setEncounterCompletionExtension(extension)
  }

  createChangesetExecutor(): OutpatientChangesetExecutorPort {
    return {
      readOutpatientSignBaseline: (context, caseId) => (
        this.clinicalDocuments.readOutpatientSignBaseline(context, caseId)
      ),
      executeClinicalNoteGroup: (input) => (
        this.clinicalDocuments.executeChangesetClinicalNoteGroup(input)
      ),
      executeDiagnosisSetGroup: (input) => (
        this.diagnoses.executeChangesetDiagnosisSetGroup(input)
      ),
    }
  }

  hasPendingPrevisitRisk(actor: RepositoryContext, caseId: string) {
    return this.context.cases.hasPendingPrevisitRisk(actor, caseId)
  }

  readCasePendingSummary(context: ActorContext, caseId: string) {
    const documents = this.clinicalDocuments.structuredClinicalDocuments(context, caseId)
    const latestSigned = documents.at(-1)
    const clinicalDocumentDraft = this.context.documents.findStructuredDocumentDraft(context, caseId)
    const hasPendingDocumentDraft = clinicalDocumentDraft !== undefined && (
      latestSigned === undefined
      || hasPendingClinicalDocumentRevisionDraft(
        latestSigned.content,
        clinicalDocumentDraftContentSchema.parse(JSON.parse(clinicalDocumentDraft.content_json)),
      )
    )
    const diagnosisState = this.context.diagnoses.findDiagnosisState(context, caseId)
    const hasPendingDiagnosisDraft = diagnosisState?.draft_json !== null
      && diagnosisState?.draft_json !== undefined
      && storedDiagnosisDraftContentSchema.parse(JSON.parse(diagnosisState.draft_json)).entries.length > 0
    const medicationConclusion = this.context.medicationConclusion.evaluate(context, caseId)
    return {
      signedDocumentCount: documents.length,
      hasPendingDocumentDraft,
      hasPendingDiagnosisDraft,
      hasPendingMedicationDraft: medicationConclusion.hasPendingDraft,
      hasPendingPrevisitRisk: this.context.cases.hasPendingPrevisitRisk(context, caseId),
    }
  }

  resolveOutpatientSubjectSummary(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): OutpatientSubjectSummary | undefined {
    const row = this.context.cases.findCaseById(context, caseId)
    if (row === undefined) return undefined
    const encounter = this.context.fhir.readBatch(context, 'Encounter', [row.encounter_id]).get(row.encounter_id)
    const encounterStatus = typeof encounter?.status === 'string' ? encounter.status : undefined
    return {
      caseId: row.case_id,
      encounterId: row.encounter_id,
      ...(encounterStatus === undefined ? {} : { encounterStatus }),
      patientId: row.patient_id,
      status: row.status,
    }
  }

  resolveResponsibleDoctorRoleId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): string | undefined {
    return this.context.cases.findCaseResponsibility(context, caseId)?.practitioner_role_id
  }

  readSameVisitNoteBaseline(context: ActorContext, caseId: string) {
    const latest = this.clinicalDocuments.structuredClinicalDocuments(context, caseId).at(-1)
    if (!latest) return undefined
    const draft = this.context.documents.findStructuredDocumentDraft(context, caseId)
    return {
      assessment: latest.content.assessment,
      disposition: latest.content.disposition,
      auxiliaryExamination: latest.content.auxiliaryExamination ?? '',
      pendingDraft: draft !== undefined && hasPendingClinicalDocumentRevisionDraft(
        latest.content, clinicalDocumentDraftContentSchema.parse(JSON.parse(draft.content_json)),
      ),
    }
  }

  readUncommittedLegacyDrafts(
    context: ActorContext,
    caseId: string,
  ): OutpatientUncommittedLegacyDrafts {
    const docRow = this.context.documents.findStructuredDocumentDraft(context, caseId)
    const clinicalDocument = docRow === undefined
      ? undefined
      : clinicalDocumentDraftContentSchema.parse(JSON.parse(docRow.content_json))
    const diagRow = this.context.diagnoses.findDiagnosisState(context, caseId)
    const diagnosis = diagRow?.status === 'draft' && diagRow.draft_json !== null
      ? storedDiagnosisDraftContentSchema.parse(JSON.parse(diagRow.draft_json)).entries.map(entry => ({
          catalogItemId: entry.catalogItemId,
          role: entry.role,
          verificationStatus: entry.verificationStatus,
          ...(entry.note === undefined ? {} : { note: entry.note }),
        }))
      : undefined
    return {
      ...(clinicalDocument === undefined ? {} : { clinicalDocument }),
      ...(diagnosis === undefined || diagnosis.length === 0 ? {} : { diagnosis }),
    }
  }

  // ── Catalogs & Hospital Services ───────────────────────────────────────────

  registrationCatalog(context: ActorContext) {
    return this.registration.registrationCatalog(context)
  }

  clinicalCatalog(context: ActorContext) {
    return this.consultation.clinicalCatalog(context)
  }

  serviceCatalog(context: ActorContext, input: { page: number; pageSize: number; query?: string }) {
    return this.consultation.serviceCatalog(context, input)
  }

  orderHospitalService(input: Parameters<OutpatientConsultationService['orderHospitalService']>[0]) {
    return this.consultation.orderHospitalService(input)
  }

  completeHospitalService(input: Parameters<OutpatientConsultationService['completeHospitalService']>[0]) {
    return this.consultation.completeHospitalService(input)
  }

  // ── Registration & Patients ────────────────────────────────────────────────

  registrationQueue(context: ActorContext, pageSize: number, page = 1) {
    return this.registration.registrationQueue(context, pageSize, page)
  }

  createPatient(input: Parameters<OutpatientRegistrationService['createPatient']>[0]) {
    return this.registration.createPatient(input)
  }

  searchPatients(input: Parameters<OutpatientRegistrationService['searchPatients']>[0]) {
    return this.registration.searchPatients(input)
  }

  register(input: Parameters<OutpatientRegistrationService['register']>[0]) {
    return this.registration.register(input)
  }

  directIntake(input: Parameters<OutpatientRegistrationService['directIntake']>[0]) {
    return this.registration.directIntake(input)
  }

  replaySyntheticCases(input: Parameters<OutpatientRegistrationService['replaySyntheticCases']>[0]) {
    this.registration.replaySyntheticCases(input)
  }

  startSyntheticCase(input: Parameters<OutpatientRegistrationService['startSyntheticCase']>[0]) {
    return this.registration.startSyntheticCase(input)
  }

  applyMaterializeSyntheticOutpatientVisit(
    transaction: CommandTransaction,
    input: Parameters<OutpatientRegistrationService['applyMaterializeSyntheticOutpatientVisit']>[1],
  ) {
    return this.registration.applyMaterializeSyntheticOutpatientVisit(transaction, input)
  }

  applyStartSyntheticCase<Data>(
    transaction: CommandTransaction,
    input: Parameters<OutpatientRegistrationService['applyStartSyntheticCase']>[1],
    materialize: (transaction: CommandTransaction) => { data: Data; effects: CommandEffect[] },
  ) {
    return this.registration.applyStartSyntheticCase(transaction, input, materialize)
  }

  applyMaterializeSyntheticPatient(
    input: Parameters<OutpatientRegistrationService['applyMaterializeSyntheticPatient']>[0],
  ) {
    return this.registration.applyMaterializeSyntheticPatient(input)
  }

  // ── Triage ─────────────────────────────────────────────────────────────────

  triageQueue(
    context: ActorContext,
    pageSize: number,
    status: 'completed' | 'exception' | 'pending' = 'pending',
    page = 1,
  ) {
    return this.triage.triageQueue(context, pageSize, status, page)
  }

  recordTriage(input: Parameters<OutpatientTriageService['recordTriage']>[0]) {
    return this.triage.recordTriage(input)
  }

  // ── Doctor Workbench, Queue, History & Consultation ────────────────────────

  doctorQueue(context: ActorContext, pageSize: number, page = 1, view?: DoctorQueueView) {
    return this.consultation.doctorQueue(context, pageSize, page, view)
  }

  previsitSummary(context: ActorContext, caseId: string) {
    this.context.assertRole(context, ['outpatient-doctor'])
    this.context.externalContext.assertCurrentWorkspaceContext(context)
    this.context.assertCaseReadable(context, caseId)
    const visit = this.context.cases.findCaseInScenarioRun(context, caseId)
    if (!visit || ['awaiting-doctor', 'awaiting-triage'].includes(visit.status)) throw new WorkflowError('WORKFLOW_CONFLICT', '请先接诊')
    const sessions = this.context.cases.boundPrevisit(context, caseId, visit.patient_id).map(raw => {
      const row = rowSchema.parse(raw)
      const chat = row.packs_json.includes('conversation')
      const note = chat ? medicalSummary(row.turns_json, row.respondent) : undefined
      const summaryFacts = note?.summaryFacts
      const resolvedSummary = note?.text || row.summary
      return {
        roleplayMode: row.roleplay_mode ?? undefined,
        sessionId: row.session_id,
        respondent: row.respondent,
        flags: row.flags_json,
        summary: row.roleplay_mode === 'simulated-agent' && row.rounds === 1
          ? 'AI 预问诊不可用，仅展示合成人设开场原话。请当面补问。\n' + resolvedSummary
          : resolvedSummary,
        ...(note?.chiefComplaint ? { chiefComplaint: note.chiefComplaint } : {}),
        ...(summaryFacts && summaryFacts.length > 0 ? { facts: summaryFacts } : {}),
        rounds: row.rounds,
        unresolved: row.unresolved_json,
        sources: row.turns_json.flatMap((turn, index) => turn.extracted.filter(item => item.quote).map(item => ({
          answerId: turn.answerId, turn: index + 1, version: turn.card.version, question: turn.card.question,
          item: item.code, quote: item.quote, at: turn.at,
        }))),
      }
    })
    this.context.commands.auditRead(context, 'outpatient.previsit.read', { caseId }, 'success')
    const handoff = this.context.previsitTasks()?.handoff(context, { visitId: visit.registration_id, patientId: visit.patient_id })
    return previsitSummarySchema.parse({ sessions, ...(handoff && { handoff }) })
  }

  doctorCaseDetail(context: ActorContext, caseId: string) {
    return this.consultation.doctorCaseDetail(context, caseId)
  }

  doctorRecommendationMedications(context: ActorContext) {
    return this.consultation.doctorRecommendationMedications(context)
  }

  doctorCompletedCases(context: ActorContext, filters: Parameters<OutpatientConsultationService['doctorCompletedCases']>[1]) {
    return this.consultation.doctorCompletedCases(context, filters)
  }

  doctorCompletedCaseDetail(context: ActorContext, caseId: string) {
    return this.consultation.doctorCompletedCaseDetail(context, caseId)
  }

  doctorCaseHistory(context: ActorContext, currentCaseId: string, input: DoctorCaseHistoryInput) {
    return this.consultation.doctorCaseHistory(context, currentCaseId, input)
  }

  doctorCaseHistoryDetail(context: ActorContext, currentCaseId: string, input: DoctorCaseHistoryDetailInput) {
    return this.consultation.doctorCaseHistoryDetail(context, currentCaseId, input)
  }

  doctorRecommendationHistory(context: ActorContext, currentCaseId: string) {
    return this.consultation.doctorRecommendationHistory(context, currentCaseId)
  }

  startFirstVisit(input: Parameters<OutpatientConsultationService['startFirstVisit']>[0]) {
    return this.consultation.startFirstVisit(input)
  }

  startRevisit(input: Parameters<OutpatientConsultationService['startRevisit']>[0]) {
    return this.consultation.startRevisit(input)
  }

  priorConsultationAttempt(context: ActorContext, operation: 'ask' | 'retry', key: string) {
    return this.context.consultations.findReplyAttemptByIntent(context, context.actorId, operation, key)
  }

  humanRoleplay(context: ActorContext, caseId: string) {
    return this.consultation.humanRoleplay(context, caseId)
  }

  authorizeConsultation(context: ActorContext, encounterId: string, doctorSequence?: number, attemptId?: string) {
    return this.consultation.authorizeConsultation(context, encounterId, doctorSequence, attemptId)
  }

  casePersonaBinding(context: ActorContext, caseId: string) {
    return this.consultation.casePersonaBinding(context, caseId)
  }

  caseIdByEncounter(context: ActorContext, encounterId: string) {
    return this.consultation.caseIdByEncounter(context, encounterId)
  }

  appendDoctorConsultationTurn(input: Parameters<OutpatientConsultationService['appendDoctorConsultationTurn']>[0]) {
    return this.consultation.appendDoctorConsultationTurn(input)
  }

  appendPatientConsultationTurn(input: Parameters<OutpatientConsultationService['appendPatientConsultationTurn']>[0]) {
    return this.consultation.appendPatientConsultationTurn(input)
  }

  patientTurnAfter(context: ActorContext, encounterId: string, doctorSequence: number) {
    return this.consultation.patientTurnAfter(context, encounterId, doctorSequence)
  }

  lastUnansweredDoctorTurn(context: ActorContext, encounterId: string) {
    return this.consultation.lastUnansweredDoctorTurn(context, encounterId)
  }

  async askConsultationQuestion(input: Parameters<OutpatientConsultationDialoguePort['ask']>[0]) {
    if (this.#consultationDialogue === undefined) {
      throw new ConsultationDialogueUnavailableError()
    }
    return this.#consultationDialogue.ask(input)
  }

  async retryConsultationReply(input: Parameters<OutpatientConsultationDialoguePort['retryReply']>[0]) {
    if (this.#consultationDialogue === undefined) {
      throw new ConsultationDialogueUnavailableError()
    }
    return this.#consultationDialogue.retryReply(input)
  }

  // ── Diagnosis ──────────────────────────────────────────────────────────────

  saveDiagnosisDraft(input: Parameters<OutpatientDiagnosisService['saveDiagnosisDraft']>[0]) {
    return this.diagnoses.saveDiagnosisDraft(input)
  }

  applySaveDiagnosisDraft(
    transaction: CommandTransaction,
    input: Parameters<OutpatientDiagnosisService['applySaveDiagnosisDraft']>[1],
  ) {
    return this.diagnoses.applySaveDiagnosisDraft(transaction, input)
  }

  confirmDiagnosis(input: Parameters<OutpatientDiagnosisService['confirmDiagnosis']>[0]) {
    return this.diagnoses.confirmDiagnosis(input)
  }

  applyConfirmDiagnosis(
    transaction: CommandTransaction,
    input: Parameters<OutpatientDiagnosisService['applyConfirmDiagnosis']>[1],
  ) {
    return this.diagnoses.applyConfirmDiagnosis(transaction, input)
  }

  // ── Clinical Documents & Encounter Completion ──────────────────────────────

  encounterCompletionPreview(context: ActorContext, encounterId: string) {
    return this.clinicalDocuments.encounterCompletionPreview(context, encounterId)
  }

  completeEncounter(input: Parameters<OutpatientClinicalDocumentService['completeEncounter']>[0]) {
    return this.clinicalDocuments.completeEncounter(input)
  }

  saveFirstVisitDraft(input: Parameters<OutpatientClinicalDocumentService['saveFirstVisitDraft']>[0]) {
    return this.clinicalDocuments.saveFirstVisitDraft(input)
  }

  saveClinicalDocumentDraft(input: Parameters<OutpatientClinicalDocumentService['saveClinicalDocumentDraft']>[0]) {
    return this.clinicalDocuments.saveClinicalDocumentDraft(input)
  }

  confirmClinicalVisitKind(input: Parameters<OutpatientClinicalDocumentService['confirmClinicalVisitKind']>[0]) {
    return this.clinicalDocuments.confirmClinicalVisitKind(input)
  }

  previewStructuredClinicalDocumentSign(
    input: Parameters<OutpatientClinicalDocumentService['previewStructuredClinicalDocumentSign']>[0],
  ) {
    return this.clinicalDocuments.previewStructuredClinicalDocumentSign(input)
  }

  signStructuredClinicalDocument(
    input: Parameters<OutpatientClinicalDocumentService['signStructuredClinicalDocument']>[0],
  ) {
    return this.clinicalDocuments.signStructuredClinicalDocument(input)
  }

  cancelStructuredClinicalDocumentSign(
    input: Parameters<OutpatientClinicalDocumentService['cancelStructuredClinicalDocumentSign']>[0],
  ) {
    return this.clinicalDocuments.cancelStructuredClinicalDocumentSign(input)
  }

  saveRevisitDraft(input: Parameters<OutpatientClinicalDocumentService['saveRevisitDraft']>[0]) {
    return this.clinicalDocuments.saveRevisitDraft(input)
  }

  previewClinicalSign(input: Parameters<OutpatientClinicalDocumentService['previewClinicalSign']>[0]) {
    return this.clinicalDocuments.previewClinicalSign(input)
  }

  signAndComplete(input: Parameters<OutpatientClinicalDocumentService['signAndComplete']>[0]) {
    return this.clinicalDocuments.signAndComplete(input)
  }

  reviseClinicalDocument(input: Parameters<OutpatientClinicalDocumentService['reviseClinicalDocument']>[0]) {
    return this.clinicalDocuments.reviseClinicalDocument(input)
  }

  // ── Scenario Completion & Report Card Hooks ────────────────────────────────

  completeScenarioIfReady(context: ActorContext, now?: string) {
    return this.context.completeScenarioIfReady(context, now)
  }

  appendReportCardTurn(
    transaction: InTransactionHookTransactionView | undefined,
    context: ActorContext,
    caseId: string,
    input: { reportName: string; reportReference: string },
  ) {
    this.consultation.appendReportCardTurn(transaction, context, caseId, input)
  }

  findResponsibleEncounterPatientId(
    context: RepositoryContext,
    encounterId: string,
    practitionerRoleId: string,
  ): string | undefined {
    return this.context.cases.findResponsibleEncounterPatientId(context, encounterId, practitionerRoleId)
  }

  listResponsibleEncounterIds(
    context: RepositoryContext,
    practitionerRoleId: string,
  ): Set<string> {
    return this.context.cases.listResponsibleEncounterIds(context, practitionerRoleId)
  }

  findEncounterDepartmentId(
    context: RepositoryContext,
    encounterId: string,
  ): string | undefined {
    return this.context.cases.findEncounterDepartmentId(context, encounterId)
  }

  acceptConsultationReplyAttempt(input: Parameters<ConsultationReplyAttempts['accept']>[0]) {
    return this.#replyAttempts.accept(input)
  }

  finishConsultationReplyAttempt(
    context: ActorContext,
    attemptId: string,
    status: 'succeeded' | 'failed' | 'unknown' | 'blocked',
    errorCode: z.infer<typeof consultationReplyErrorCodeSchema> | null,
  ): void {
    this.#replyAttempts.finish(context, attemptId, status, errorCode)
  }

  reconcileConsultationReplyAttempts(): void {
    this.#replyAttempts.reconcileInterrupted()
  }
}
