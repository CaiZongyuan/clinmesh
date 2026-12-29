import type { PrevisitTaskPort } from '../../previsit/ports.ts'
import { createHmac } from 'node:crypto'
import type { ApiConflict, DiagnosisConfirmation, DiagnosisDraftEntry, EncounterCompletionItem } from '@clinmesh/contracts/his'
import { referenceConceptSnapshotSchema } from '@clinmesh/contracts/reference-data'
import type {
  ActorContext,
  AgentActionProposalSubjectLifecyclePort,
  CommandEffect,
  CommandExecutor,
  ExpectedVersionConflictError,
  FhirRepository,
  PaymentGatePolicy,
  RepositoryContext,
} from '../../../kernel/index.ts'
import type { BillingPort } from '../../billing/ports.ts'
import type { CdsPort } from '../../cds/ports.ts'
import type { DiagnosticsPort } from '../../diagnostics/ports.ts'
import type {
  AccessJudgmentPort,
  CareTeamWritePort,
  SubjectAccessDecision,
} from '../../identity/ports.ts'
import type { PharmacyPort } from '../../pharmacy/ports.ts'
import {
  confirmedDiagnosisConditionSchema,
  deriveOutpatientCaseStatusFromPrescriptions,
  findUnresolvedReturnedPrescriptionIds,
  primaryDiagnosisState,
  consultationTurnDto,
  extractAllergyCodes,
  extractAllergyWarnings,
  extractPractitionerDisplayName,
  filterActiveMedicationAllergies,
  outpatientCaseStatusSchema,
  type OutpatientCaseRow,
  type OutpatientCaseStatus,
} from '../domain/outpatient-rules.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { OutpatientCaseRepository } from '../infra/outpatient-case-repository.ts'
import type { OutpatientConsultationRepository } from '../infra/outpatient-consultation-repository.ts'
import type { OutpatientDiagnosisRepository } from '../infra/outpatient-diagnosis-repository.ts'
import type { OutpatientDocumentRepository } from '../infra/outpatient-document-repository.ts'
import type {
  OutpatientCatalogItemRow,
  OutpatientCatalogPort,
  OutpatientClinicalEventPayload,
  OutpatientEncounterCompletionExtension,
  OutpatientExternalContextPort,
  OutpatientLegacyDraftGroupKind,
  OutpatientLegacyDraftOwnershipGuard,
  OutpatientMedicationConclusionExtensionPort,
  OutpatientMedicationConclusionPort,
  OutpatientReportClosureExtensionPort,
  OutpatientReportClosurePort,
} from '../ports.ts'
import { consultationReplyProjectionFromRepo } from './consultation-reply-attempts.ts'

export interface OutpatientWorkflowContextOptions {
  readonly accessJudgment?: AccessJudgmentPort | undefined
  readonly agentActionProposalLifecycle?: AgentActionProposalSubjectLifecyclePort | undefined
  readonly billing: BillingPort
  readonly previsitTasks?: () => PrevisitTaskPort | undefined
  readonly bindPrevisit?: ((context: ActorContext, caseId: string, now: string) => void) | undefined
  readonly careTeamWrite?: CareTeamWritePort | undefined
  readonly catalog: OutpatientCatalogPort
  readonly cases: OutpatientCaseRepository
  readonly cds: CdsPort
  readonly commands: CommandExecutor
  readonly consultations: OutpatientConsultationRepository
  readonly diagnoses: OutpatientDiagnosisRepository
  readonly diagnostics: DiagnosticsPort
  readonly documents: OutpatientDocumentRepository
  readonly effectivePaymentGatePolicy?: PaymentGatePolicy | undefined
  readonly externalContext: OutpatientExternalContextPort
  readonly fhir: FhirRepository
  readonly now: () => Date
  readonly pharmacy: PharmacyPort
  readonly tokenSecret: string
}

/**
 * Shared outpatient application context & invariant helpers.
 * Contains ZERO raw SQL — delegates strictly to `modules/outpatient/infra/*`,
 * kernel `FhirRepository`, and L1/L2 dependency ports.
 */
export class OutpatientWorkflowContext {
  #accessJudgment: AccessJudgmentPort | undefined
  #agentActionProposalLifecycle: AgentActionProposalSubjectLifecyclePort | undefined
  #billing: BillingPort
  readonly previsitTasks: () => PrevisitTaskPort | undefined
  readonly #bindPrevisit: ((context: ActorContext, caseId: string, now: string) => void) | undefined
  #careTeamWrite: CareTeamWritePort | undefined
  readonly catalog: OutpatientCatalogPort
  readonly cases: OutpatientCaseRepository
  #cds: CdsPort
  readonly commands: CommandExecutor
  readonly consultations: OutpatientConsultationRepository
  readonly diagnoses: OutpatientDiagnosisRepository
  #diagnostics: DiagnosticsPort
  readonly documents: OutpatientDocumentRepository
  readonly #effectivePaymentGatePolicy: PaymentGatePolicy
  readonly externalContext: OutpatientExternalContextPort
  readonly fhir: FhirRepository
  #hasBilling = true
  readonly #clinicalEventListeners = new Set<(event: OutpatientClinicalEventPayload) => void>()
  #hasCds = true
  #hasDiagnostics = true
  #hasPharmacy = true
  #encounterCompletionExtension: OutpatientEncounterCompletionExtension | undefined
  #legacyDraftOwnershipGuard: OutpatientLegacyDraftOwnershipGuard | undefined
  #medicationConclusionExtension: OutpatientMedicationConclusionExtensionPort | undefined
  readonly now: () => Date
  #pharmacy: PharmacyPort
  #reportClosureExtension: OutpatientReportClosureExtensionPort | undefined
  readonly #tokenSecret: string
  readonly medicationConclusion: OutpatientMedicationConclusionPort
  readonly reportClosure: OutpatientReportClosurePort

  constructor(options: OutpatientWorkflowContextOptions) {
    this.#accessJudgment = options.accessJudgment
    this.#agentActionProposalLifecycle = options.agentActionProposalLifecycle
    this.#billing = options.billing
    this.previsitTasks = options.previsitTasks ?? (() => undefined)
    this.#bindPrevisit = options.bindPrevisit
    this.#careTeamWrite = options.careTeamWrite
    this.catalog = options.catalog
    this.cases = options.cases
    this.#cds = options.cds
    this.commands = options.commands
    this.consultations = options.consultations
    this.diagnoses = options.diagnoses
    this.#diagnostics = options.diagnostics
    this.documents = options.documents
    this.#effectivePaymentGatePolicy = options.effectivePaymentGatePolicy ?? 'required'
    this.externalContext = options.externalContext
    this.fhir = options.fhir
    this.now = options.now
    this.#pharmacy = options.pharmacy
    this.#tokenSecret = options.tokenSecret

    this.medicationConclusion = {
      evaluate: (context, caseId) => {
        const extension = this.#medicationConclusionExtension?.evaluate(context, caseId)
        if (this.#hasPharmacy) {
          const status = this.#pharmacy.medicationCompletionStatus(context, caseId)
          const hasActivePrescription = status.hasIssuedPrescription || extension?.hasActivePrescription === true
          const hasNoMedicationConclusion = !hasActivePrescription
            && (status.hasNoMedicationConclusion || extension?.hasNoMedicationConclusion === true)
          return {
            enforced: status.prescriptionConclusionSupported || extension?.recorded === true,
            hasActivePrescription,
            hasNoMedicationConclusion,
            hasPendingDraft: status.hasDraft || extension?.hasPendingDraft === true,
            recorded: status.hasIssuedPrescription
              || status.hasNoMedicationConclusion
              || extension?.recorded === true,
            source: extension?.recorded === true
              ? (extension.source ?? 'external-approved-order')
              : 'pharmacy-internal',
          }
        }
        if (extension !== undefined) {
          return {
            enforced: extension.enforceWhenPharmacyDisabled ?? true,
            hasActivePrescription: extension.hasActivePrescription === true,
            hasNoMedicationConclusion: extension.hasNoMedicationConclusion === true,
            hasPendingDraft: extension.hasPendingDraft ?? false,
            recorded: extension.recorded,
            source: extension.source ?? 'external-approved-order',
          }
        }
        return {
          enforced: false,
          hasActivePrescription: false,
          hasNoMedicationConclusion: false,
          hasPendingDraft: false,
          recorded: true,
          source: 'pharmacy-disabled',
        }
      },
    }

    this.reportClosure = {
      evaluate: (context, caseId, signing = false) => {
        const extension = this.#reportClosureExtension?.evaluate(context, caseId)
        const sameVisit = this.requiresSameVisitReview(context, caseId)
        if (this.#hasDiagnostics) {
          const statuses = this.#diagnostics.openRequestStatuses(context, caseId)
          const canReview = signing && statuses.includes('reported')
            && this.#diagnostics.pendingSameVisitReview(context, caseId) !== undefined
          const allBuiltInClosed = (!sameVisit || statuses.length > 0)
            && statuses.every(status => status === 'acknowledged' || (canReview && status === 'reported'))
          const firstUnacknowledged = this.#diagnostics.firstUnacknowledgedRequestKind(context, caseId)
          const pendingDraftTarget = this.#diagnostics.pendingInvestigationDraftTarget(context, caseId)
          if (extension?.hasUnclosedClosureTask === true) {
            return {
              allClosed: false,
              firstUnclosedKind: extension.firstUnclosedKind ?? firstUnacknowledged ?? 'laboratory',
              ...(pendingDraftTarget === undefined ? {} : { pendingDraftTarget }),
              source: extension.source ?? 'closure-task-extension',
            }
          }
          if (!sameVisit && !allBuiltInClosed && (canReview || !statuses.includes('reported')) && extension?.inFlightClosureSatisfied === true) {
            return {
              allClosed: true,
              handoffCount: extension.handoffCount,
              ...(pendingDraftTarget === undefined ? {} : { pendingDraftTarget }),
              source: extension.source ?? 'closure-task-extension',
            }
          }
          return {
            allClosed: allBuiltInClosed,
            ...(allBuiltInClosed ? {} : { firstUnclosedKind: firstUnacknowledged ?? 'laboratory' }),
            ...(pendingDraftTarget === undefined ? {} : { pendingDraftTarget }),
            source: 'diagnostics-internal',
          }
        }
        if (extension?.hasUnclosedClosureTask === true) {
          return {
            allClosed: false,
            firstUnclosedKind: extension.firstUnclosedKind ?? 'laboratory',
            source: extension.source ?? 'closure-task-extension',
          }
        }
        return {
          allClosed: !sameVisit,
          source: 'diagnostics-disabled',
        }
      },
    }
  }

  get accessJudgment(): AccessJudgmentPort | undefined {
    return this.#accessJudgment
  }

  get agentActionProposalLifecycle(): AgentActionProposalSubjectLifecyclePort | undefined {
    return this.#agentActionProposalLifecycle
  }

  get billing(): BillingPort {
    return this.#billing
  }

  bindPrevisit(context: ActorContext, caseId: string, now: string): void {
    const tasks = this.previsitTasks()
    if (tasks) {
      const visit = this.cases.findCaseInScenarioRun(context, caseId)
      if (visit) tasks.receive(context, { visitId: visit.registration_id, patientId: visit.patient_id }, now)
    }
    if (this.#bindPrevisit !== undefined) {
      this.#bindPrevisit(context, caseId, now)
      return
    }
    this.cases.bindPrevisit(context, caseId, now)
  }

  get careTeamWrite(): CareTeamWritePort | undefined {
    return this.#careTeamWrite
  }

  get cds(): CdsPort {
    return this.#cds
  }

  get diagnostics(): DiagnosticsPort {
    return this.#diagnostics
  }

  get hasBilling(): boolean {
    return this.#hasBilling
  }

  get hasCds(): boolean {
    return this.#hasCds
  }

  get hasDiagnostics(): boolean {
    return this.#hasDiagnostics
  }

  visitInvestigations(context: ActorContext, caseId: string, includeExaminations = true) {
    const laboratoryRequests = this.hasDiagnostics ? this.diagnostics.laboratoryState(context, caseId) : undefined
    return {
      ...(laboratoryRequests === undefined ? {} : { laboratoryRequests }),
      ...(!this.hasDiagnostics || !includeExaminations ? {} : {
        examinationRequests: this.diagnostics.examinationState(context, caseId),
        imagingRequests: this.diagnostics.imagingState(context, caseId),
        pathologyRequests: this.diagnostics.pathologyState(context, caseId),
      }),
    }
  }

  requiresReportUpdate(
    context: ActorContext,
    compositionId: string,
    investigations: ReturnType<OutpatientWorkflowContext['visitInvestigations']>,
  ) {
    const requests = [
      ...(investigations.laboratoryRequests?.requests ?? []),
      ...(investigations.examinationRequests?.requests ?? []),
      ...(investigations.imagingRequests?.requests ?? []),
      ...(investigations.pathologyRequests?.requests ?? []),
    ]
    const reportIds = requests.flatMap(request => {
      if (!request.report || request.status === 'cancelled') return []
      return [request.report, ...request.previousReports].map(report => report.diagnosticReportId)
    })
    return this.fhir.compositionPrecedesFirstReport(context, compositionId, reportIds)
  }

  get hasPharmacy(): boolean {
    return this.#hasPharmacy
  }

  get effectivePaymentGatePolicy(): PaymentGatePolicy {
    return this.#effectivePaymentGatePolicy
  }

  get requiresLocalPayment(): boolean {
    return this.#hasBilling && this.#effectivePaymentGatePolicy === 'required'
  }

  get pharmacy(): PharmacyPort {
    return this.#pharmacy
  }

  get encounterCompletionExtension(): OutpatientEncounterCompletionExtension | undefined {
    return this.#encounterCompletionExtension
  }

  setEncounterCompletionExtension(extension: OutpatientEncounterCompletionExtension | undefined): void {
    this.#encounterCompletionExtension = extension
  }

  setLegacyDraftOwnershipGuard(guard: OutpatientLegacyDraftOwnershipGuard | undefined): void {
    this.#legacyDraftOwnershipGuard = guard
  }

  assertLegacyDraftWritable(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
    groupKind: OutpatientLegacyDraftGroupKind,
    operationId: string,
    bypass?: boolean,
  ): void {
    if (bypass === true) return
    this.#legacyDraftOwnershipGuard?.assertLegacyDraftWritable({
      context,
      caseId,
      groupKind,
      operationId,
    })
  }

  factLedger: import('../../clinical-evidence/ports.ts').ClinicalEvidenceFactLedgerPort | undefined
  packSelection: import('../../clinical-evidence/ports.ts').PackSelectionPort | undefined

  attachPorts(ports: {
    readonly factLedger?: OutpatientWorkflowContext['factLedger']
    readonly packSelection?: import('../../clinical-evidence/ports.ts').PackSelectionPort | undefined
    readonly accessJudgment?: AccessJudgmentPort | undefined
    readonly agentActionProposalLifecycle?: AgentActionProposalSubjectLifecyclePort | undefined
    readonly billing?: BillingPort
    readonly careTeamWrite?: CareTeamWritePort | undefined
    readonly cds?: CdsPort
    readonly diagnostics?: DiagnosticsPort
    readonly hasBilling?: boolean
    readonly hasCds?: boolean
    readonly hasDiagnostics?: boolean
    readonly hasPharmacy?: boolean
    readonly medicationConclusionExtension?: OutpatientMedicationConclusionExtensionPort | undefined
    readonly pharmacy?: PharmacyPort
    readonly reportClosureExtension?: OutpatientReportClosureExtensionPort | undefined
  }): void {
    if ('factLedger' in ports) this.factLedger = ports.factLedger
    if ('packSelection' in ports) this.packSelection = ports.packSelection
    if ('accessJudgment' in ports) {
      this.#accessJudgment = ports.accessJudgment
    }
    if ('agentActionProposalLifecycle' in ports) {
      this.#agentActionProposalLifecycle = ports.agentActionProposalLifecycle
    }
    if (ports.billing !== undefined) this.#billing = ports.billing
    if ('careTeamWrite' in ports) {
      this.#careTeamWrite = ports.careTeamWrite
    }
    if (ports.cds !== undefined) this.#cds = ports.cds
    if (ports.diagnostics !== undefined) this.#diagnostics = ports.diagnostics
    if (ports.hasBilling !== undefined) this.#hasBilling = ports.hasBilling
    if (ports.hasCds !== undefined) this.#hasCds = ports.hasCds
    if (ports.hasDiagnostics !== undefined) this.#hasDiagnostics = ports.hasDiagnostics
    if (ports.hasPharmacy !== undefined) this.#hasPharmacy = ports.hasPharmacy
    if (ports.pharmacy !== undefined) this.#pharmacy = ports.pharmacy
    if ('medicationConclusionExtension' in ports) {
      this.#medicationConclusionExtension = ports.medicationConclusionExtension
    }
    if ('reportClosureExtension' in ports) {
      this.#reportClosureExtension = ports.reportClosureExtension
    }
  }

  hashToken(value: string): string {
    return createHmac('sha256', this.#tokenSecret).update(value).digest('hex')
  }

  actorContextHash(context: ActorContext): string {
    return this.hashToken(JSON.stringify([
      context.workspaceId,
      context.epoch,
      context.scenarioRunId,
      context.actorId,
      context.roleCode,
      context.practitionerId ?? null,
      context.practitionerRoleId ?? null,
      context.organizationId ?? null,
      context.locationId ?? null,
    ]))
  }

  virtualTime(context: ActorContext): string {
    return this.externalContext.virtualTime(context)
  }

  assertRole(context: ActorContext, roles: readonly string[]): void {
    if (!roles.includes(context.roleCode)) {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'The active Practitioner Role cannot perform this action')
    }
  }

  requiredPractitionerRoleId(context: ActorContext): string {
    if (context.practitionerRoleId === undefined) {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'An active Practitioner Role is required')
    }
    return context.practitionerRoleId
  }

  assertExpectedVersions(expectedVersions: Record<string, string>, references: string[]): void {
    const missing = references.filter(reference => expectedVersions[reference] === undefined)
    if (missing.length > 0) {
      throw new WorkflowError(
        'WORKFLOW_CONFLICT',
        `Expected versions are required for ${missing.join(', ')}`,
      )
    }
  }

  expectedVersionWorkflowError(
    error: ExpectedVersionConflictError,
    options: {
      code: WorkflowError['code']
      currentStatus: NonNullable<ApiConflict['currentStatus']>
      message: string
      owner: ApiConflict['owner']
      resource: string
    },
  ): WorkflowError {
    return new WorkflowError(options.code, options.message, {
      currentStatus: options.currentStatus,
      ...(error.currentVersion === undefined ? {} : { currentVersion: error.currentVersion }),
      expectedVersion: error.expectedVersion,
      owner: options.owner,
      resource: error.reference ?? options.resource,
    })
  }

  activeCaseByPatient(context: ActorContext, patientId: string) {
    const candidates = this.cases.listNonCompletedCasesByPatient(context, patientId)
    if (candidates.length === 0) return undefined
    const encounters = this.fhir.readBatch(context, 'Encounter', candidates.map(item => item.encounter_id))
    for (const candidate of candidates) {
      const encounter = encounters.get(candidate.encounter_id)
      if (encounter?.status === 'completed' && this.#reportClosureExtension?.wasHandedOff?.(context, candidate.encounter_id)) continue
      const isEffectivelyFinished = encounter?.status === 'completed'
        && !['awaiting-medication-payment', 'awaiting-dispense'].includes(candidate.status)
        && (!this.#hasPharmacy || (
          !this.pharmacy.hasActiveUndispensedPrescription(context, candidate.case_id)
          && !this.hasUnresolvedReturnedPrescription(context, candidate.case_id)
          && (
            this.pharmacy.hasNoMedicationConclusion(context, candidate.case_id)
            || this.pharmacy.listCasePrescriptionStatuses(context, candidate.case_id)
              .some(item => !item.withdrawn && (item.status === 'dispensed' || item.category === 'external'))
          )
        ))
        && (!this.requiresLocalPayment || !this.billing.hasBillableNonRegistrationCharge(context, candidate.case_id))
      if (!isEffectivelyFinished) {
        return candidate
      }
    }
    return undefined
  }

  requireDoctorCase(context: ActorContext, caseId: string): void {
    this.assertRole(context, ['outpatient-doctor'])
    const found = this.cases.findCaseById(context, caseId)
    if (found === undefined || found.doctor_task_id === null) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
    }
    const patients = this.fhir.readBatch(context, 'Patient', [found.patient_id])
    const encounters = this.fhir.readBatch(context, 'Encounter', [found.encounter_id])
    const tasks = this.fhir.readBatch(context, 'Task', [found.doctor_task_id])
    if (
      !patients.has(found.patient_id)
      || !encounters.has(found.encounter_id)
      || !tasks.has(found.doctor_task_id)
    ) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
    }
  }

  caseByEncounter(context: ActorContext, encounterId: string): OutpatientCaseRow {
    const row = this.cases.findCaseByEncounter(context, encounterId)
    if (row === undefined) throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter was not found')
    return row
  }

  caseById(context: ActorContext, caseId: string): OutpatientCaseRow {
    const row = this.cases.findCaseById(context, caseId)
    if (row === undefined) throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
    return row
  }

  assignCaseResponsibility(context: ActorContext, caseId: string, assignedAt: string): void {
    const practitionerRoleId = this.requiredPractitionerRoleId(context)
    this.cases.insertCaseResponsibilityIfAbsent(context, {
      caseId,
      practitionerRoleId,
      assignedAt,
    })
    const owner = this.cases.findCaseResponsibility(context, caseId)
    if (owner?.practitioner_role_id !== practitionerRoleId) {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'The outpatient case belongs to another doctor')
    }
  }

  evaluateCaseAccess(
    context: ActorContext,
    caseId: string,
    patientId?: string,
  ): SubjectAccessDecision {
    if (this.#accessJudgment !== undefined) {
      return this.#accessJudgment.evaluateSubjectAccess(context, {
        subjectKind: 'outpatient',
        subjectId: caseId,
        ...(patientId === undefined ? {} : { patientId }),
      })
    }
    const owner = this.cases.findCaseResponsibility(context, caseId)
    if (owner === undefined) {
      return {
        canRead: context.roleCode === 'outpatient-doctor',
        canWrite: false,
        canClaim: context.roleCode === 'outpatient-doctor',
        handoffReadonly: false,
        source: context.roleCode === 'outpatient-doctor' ? 'unit-pool' : 'denied',
      }
    }
    const owns = context.practitionerRoleId !== undefined && owner.practitioner_role_id === context.practitionerRoleId
    return {
      canRead: owns,
      canWrite: owns,
      canClaim: false,
      handoffReadonly: false,
      source: owns ? 'personal-responsibility' : 'denied',
    }
  }

  hasCaseResponsibility(context: ActorContext, caseId: string): boolean {
    return this.evaluateCaseAccess(context, caseId).canWrite
  }

  assertCaseResponsibility(context: ActorContext, caseId: string, patientId?: string): SubjectAccessDecision {
    if (this.#accessJudgment !== undefined) {
      return this.#accessJudgment.assertSubjectWrite(context, {
        subjectKind: 'outpatient',
        subjectId: caseId,
        ...(patientId === undefined ? {} : { patientId }),
      })
    }
    const practitionerRoleId = this.requiredPractitionerRoleId(context)
    const owner = this.cases.findCaseResponsibility(context, caseId)
    if (owner?.practitioner_role_id !== practitionerRoleId) {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'The outpatient case belongs to another doctor')
    }
    return {
      canRead: true,
      canWrite: true,
      canClaim: false,
      handoffReadonly: false,
      source: 'personal-responsibility',
    }
  }

  assertCasePersonalOwner(context: ActorContext, caseId: string, patientId?: string): SubjectAccessDecision {
    if (this.#accessJudgment !== undefined) {
      const decision = this.#accessJudgment.evaluateSubjectAccess(context, {
        subjectKind: 'outpatient',
        subjectId: caseId,
        ...(patientId === undefined ? {} : { patientId }),
      })
      if (decision.source !== 'personal-responsibility' || decision.handoffReadonly) {
        throw new WorkflowError('ROLE_NOT_ALLOWED', '当前执业岗位无权修改该病例或住院记录')
      }
      return decision
    }
    return this.assertCaseResponsibility(context, caseId, patientId)
  }

  assertCaseReadable(context: ActorContext, caseId: string, patientId?: string): SubjectAccessDecision {
    if (this.#accessJudgment !== undefined) {
      return this.#accessJudgment.assertSubjectRead(context, {
        subjectKind: 'outpatient',
        subjectId: caseId,
        ...(patientId === undefined ? {} : { patientId }),
      })
    }
    const decision = this.evaluateCaseAccess(context, caseId, patientId)
    if (!decision.canRead) {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'The outpatient case belongs to another doctor')
    }
    return decision
  }

  assertCaseClaimableOrWritable(context: ActorContext, caseId: string, patientId?: string): SubjectAccessDecision {
    if (this.#accessJudgment !== undefined) {
      return this.#accessJudgment.assertOutpatientClaimOrWrite(context, {
        caseId,
        ...(patientId === undefined ? {} : { patientId }),
      })
    }
    const decision = this.evaluateCaseAccess(context, caseId, patientId)
    if (!decision.canWrite && !decision.canClaim) {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'The outpatient case belongs to another doctor')
    }
    return decision
  }

  assertCaseResponsibilityIfAssigned(context: ActorContext, caseId: string): void {
    this.assertCaseReadable(context, caseId)
  }

  onClinicalEvent(listener: (event: OutpatientClinicalEventPayload) => void): () => void {
    this.#clinicalEventListeners.add(listener)
    return () => {
      this.#clinicalEventListeners.delete(listener)
    }
  }

  emitClinicalEvent(event: OutpatientClinicalEventPayload): void {
    for (const listener of this.#clinicalEventListeners) {
      try {
        listener(event)
      } catch {
        // Non-blocking clinical event listeners never fail the owning command.
      }
    }
  }

  requiresSameVisitReview(context: ActorContext, caseId: string): boolean {
    return this.cases.findSubjectBinding(context, caseId)?.visit_type_id === 'visit-specialist-cad'
  }

  assertOutpatientOrderPrerequisites(
    context: ActorContext,
    caseId: string,
    purpose: 'investigation' | 'prescription' | 'no-medication',
  ): void {
    if (!this.consultations.hasConsultation(context, caseId)) return
    if (this.documents.findSignedDocumentRoot(context, caseId) === undefined) {
      throw new WorkflowError(
        'CLINICAL_DOCUMENT_UNSIGNED',
        '正式开立医嘱或确认用药结论前，须先完成首版结构化门诊病历正式电子签名。',
      )
    }
    const primary = primaryDiagnosisState(this.confirmedDiagnoses(context, caseId)?.entries)
    if (primary === 'missing' || (purpose === 'prescription' && primary !== 'confirmed')) {
      throw new WorkflowError(
        'DIAGNOSIS_UNCONFIRMED',
        purpose === 'investigation'
          ? '开立检查前须先记录一条未排除的主诊断。'
          : purpose === 'no-medication'
            ? '确认无需用药前须先记录一条未排除的主诊断。'
            : primary === 'preliminary'
              ? '主诊断仍为初步'
              : '确认用药结论前须有已确认的主诊断。',
      )
    }
    if (
      (purpose === 'prescription' || purpose === 'no-medication')
      && this.requiresSameVisitReview(context, caseId)
      && !this.reportClosure.evaluate(context, caseId).allClosed
    ) {
      throw new WorkflowError('WORKFLOW_CONFLICT', '本次就诊的必要报告尚未全部回报并确认已阅，请复核每份报告的最新版本。')
    }
  }

  resolvedDiagnosisSelection(
    context: ActorContext,
    entry: DiagnosisDraftEntry,
  ): DiagnosisDraftEntry {
    const { referenceConcept: _untrustedReference, ...draftEntry } = entry
    const reference = this.catalog.diagnosisReferenceById(context, entry.catalogItemId)
    if (reference !== undefined) {
      return {
        ...draftEntry,
        referenceConcept: referenceConceptSnapshotSchema.parse({
          code: reference.code,
          display: reference.display,
          id: reference.id,
          sourceLocator: reference.sourceLocator,
          system: reference.system,
          version: reference.version,
        }),
      }
    }
    const catalog = this.catalog.findActiveDiagnosisById(context, entry.catalogItemId)
    if (catalog === undefined) {
      throw new WorkflowError('CATALOG_CONFLICT', 'The diagnosis catalog item is unavailable')
    }
    return {
      ...draftEntry,
      referenceConcept: referenceConceptSnapshotSchema.parse({
        code: catalog.code,
        display: catalog.name_zh,
        id: catalog.item_id,
        sourceLocator: 'operational:diagnosis_catalog',
        system: catalog.code_system,
        version: String(catalog.version),
      }),
    }
  }

  assertNoIndependentDiagnosisOwner(context: ActorContext, caseId: string): void {
    if (this.diagnoses.findDiagnosisState(context, caseId) !== undefined) {
      throw new WorkflowError(
        'WORKFLOW_CONFLICT',
        'The independent diagnosis state already owns diagnosis editing',
      )
    }
  }

  assertNoLegacyDiagnosisOwner(context: ActorContext, caseId: string): void {
    if (this.documents.findLegacyClinicalDraft(context, caseId, 'revisit') !== undefined) {
      throw new WorkflowError(
        'WORKFLOW_CONFLICT',
        'The legacy revisit draft already owns diagnosis editing',
      )
    }
  }

  assertNoIndependentPrescriptionOwner(context: ActorContext, caseId: string): void {
    if (this.#hasPharmacy && this.pharmacy.hasPrescriptionDraftState(context, caseId)) {
      throw new WorkflowError(
        'WORKFLOW_CONFLICT',
        'The independent prescription state already owns prescription editing',
      )
    }
  }

  assertNoLegacyPrescriptionOwner(context: ActorContext, caseId: string): void {
    if (this.documents.findLegacyClinicalDraft(context, caseId, 'revisit') !== undefined) {
      throw new WorkflowError(
        'WORKFLOW_CONFLICT',
        'The legacy revisit draft already owns prescription editing',
      )
    }
  }

  catalogItem(
    context: ActorContext,
    itemId: string,
    kind: 'department' | 'laboratory' | 'medication' | 'visit-type',
  ): OutpatientCatalogItemRow {
    const row = this.catalog.findActiveOutpatientItem(context, itemId, kind)
    if (row === undefined) throw new WorkflowError('CATALOG_CONFLICT', 'The catalog item is unavailable')
    return row
  }

  consultationState(context: ActorContext, caseId: string) {
    return this.consultations.findConsultationState(context, caseId)
  }

  hasConsultation(context: ActorContext, caseId: string): boolean {
    return this.consultations.hasConsultation(context, caseId)
  }

  consultationSnapshot(context: ActorContext, caseId: string) {
    const consultation = this.consultationState(context, caseId)
    if (consultation === undefined) return undefined
    const turns = this.consultations.listConsultationTurns(context, caseId).map(consultationTurnDto)
    const lastDoctorTurn = turns.findLast(turn => turn.kind === 'text' && turn.speaker === 'doctor')
    const human = consultation.mode !== 'simulated-agent'
    const replyAttempt = human || lastDoctorTurn === undefined
      ? undefined
      : consultationReplyProjectionFromRepo(this.consultations, context, lastDoctorTurn.id)
    return {
      turns,
      version: consultation.version,
      mode: consultation.mode,
      ...(human ? { awaitingHuman: true as const } : {}),
      ...(replyAttempt === undefined ? {} : { replyAttempt }),
    }
  }

  diagnosisState(context: ActorContext, caseId: string) {
    return this.diagnoses.findDiagnosisState(context, caseId)
  }

  confirmedDiagnoses(context: ActorContext, caseId: string): DiagnosisConfirmation | undefined {
    const confirmation = this.diagnoses.findLatestConfirmation(context, caseId)
    return confirmation === undefined ? undefined : this.#projectDiagnosisConfirmation(context, confirmation, true)
  }

  diagnosisHistory(context: ActorContext, caseId: string): DiagnosisConfirmation[] {
    const confirmations = this.diagnoses.listConfirmations(context, caseId)
    return confirmations.map((confirmation, index) => (
      this.#projectDiagnosisConfirmation(context, confirmation, index === confirmations.length - 1)
    ))
  }

  #projectDiagnosisConfirmation(
    context: ActorContext,
    confirmation: NonNullable<ReturnType<OutpatientDiagnosisRepository['findLatestConfirmation']>>,
    isLatest: boolean,
  ): DiagnosisConfirmation {
    const entryRows = this.diagnoses.listEntriesForConfirmation(context, confirmation.confirmation_id)
    return {
      confirmedAt: confirmation.confirmed_at,
      confirmedByDisplay: this.resolvePractitionerRoleDisplayName(context, confirmation.confirmed_by_practitioner_role_id)
        ?? confirmation.confirmed_by_practitioner_role_id,
      entries: entryRows.map(row => {
        // 历史修订的 Condition 在被取代时会更新为 v2 entered-in-error，故非最新修订通过 vread v1 还原当时快照；
        // 当前最新修订直接 read 最新版本，保持后续修订的乐观锁 conditionVersion 一致。
        const resource = isLatest
          ? this.fhir.read(context, 'Condition', row.condition_id)
          : this.fhir.vread(context, 'Condition', row.condition_id, '1')
        const condition = confirmedDiagnosisConditionSchema.parse(resource)
        const coding = condition.code.coding[0]!
        const note = condition.note?.[0]?.text
        return {
          catalogItemId: row.catalog_item_id,
          code: coding.code,
          conditionId: row.condition_id,
          conditionVersion: resource.meta?.versionId ?? '1',
          display: coding.display,
          ...(note === undefined ? {} : { note }),
          evidence: row.coding_snapshot_json.evidence,
          role: row.role,
          verificationStatus: condition.verificationStatus.coding[0]!.code,
          system: coding.system,
        }
      }),
      id: confirmation.confirmation_id,
      provenanceId: confirmation.provenance_id,
      revisionNumber: confirmation.revision_number,
      ...(confirmation.supersedes_confirmation_id === null
        ? {}
        : { supersedesConfirmationId: confirmation.supersedes_confirmation_id }),
    }
  }

  #patientAllergies(context: ActorContext, patientId: string) {
    const parameters = new URLSearchParams({
      _count: '100',
      patient: `Patient/${patientId}`,
    })
    return filterActiveMedicationAllergies(this.fhir.search(context, 'AllergyIntolerance', parameters).resources)
  }

  patientAllergyCodes(context: ActorContext, patientId: string): Set<string> {
    return extractAllergyCodes(this.#patientAllergies(context, patientId))
  }

  patientAllergyWarnings(context: ActorContext, patientId: string): Array<{ code: string; display: string }> {
    return extractAllergyWarnings(this.#patientAllergies(context, patientId))
  }

  /** 解析当前工作区根医院 Organization 引用（sandbox 优先 organization-clinmesh，live 取根医院机构）。 */
  resolveHospitalOrganizationReference(
    fhir: Pick<FhirRepository, 'exists' | 'listActiveByType'>,
    context: ActorContext,
  ): string {
    if (fhir.exists(context, 'Organization', 'organization-clinmesh')) {
      return 'Organization/organization-clinmesh'
    }
    const organizations = fhir.listActiveByType(context, 'Organization')
    const rootOrg = organizations.find(resource => (
      resource.active !== false && resource.partOf === undefined
    )) ?? organizations.find(resource => resource.active !== false)
    if (rootOrg !== undefined) {
      return `Organization/${rootOrg.id}`
    }
    if (context.organizationId !== undefined && fhir.exists(context, 'Organization', context.organizationId)) {
      return `Organization/${context.organizationId}`
    }
    throw new WorkflowError('CATALOG_CONFLICT', 'The active workspace does not have a configured hospital organization')
  }

  resolvePractitionerRoleDisplayName(context: RepositoryContext, practitionerRoleId: string): string | undefined {
    const roleMap = this.fhir.readBatch(context, 'PractitionerRole', [practitionerRoleId])
    const roleResource = roleMap.get(practitionerRoleId)
    if (roleResource === undefined) return undefined
    const practitioner = roleResource.practitioner as { display?: unknown; reference?: unknown } | undefined
    if (typeof practitioner?.display === 'string' && practitioner.display.trim().length > 0) {
      return practitioner.display.trim()
    }
    const pracId = typeof practitioner?.reference === 'string' && practitioner.reference.startsWith('Practitioner/')
      ? practitioner.reference.slice('Practitioner/'.length)
      : undefined
    if (pracId === undefined) return undefined
    const pracResource = this.fhir.readBatch(context, 'Practitioner', [pracId]).get(pracId)
    return extractPractitionerDisplayName(roleResource, pracResource)
  }

  get reportClosureExtension() { return this.#reportClosureExtension }

  hasUnresolvedReturnedPrescription(
    context: ActorContext,
    caseId: string,
    precomputedExtensionItems?: readonly EncounterCompletionItem[],
  ): boolean {
    const extensionItems = precomputedExtensionItems
      ?? this.#encounterCompletionExtension?.evaluateCompletionConditions(context, caseId)
      ?? []
    if (extensionItems.some(
      item => item.code === 'medication-conclusion-recorded' && item.status === 'incomplete',
    )) {
      return true
    }
    if (!this.#hasPharmacy) return false
    const snapshot = this.pharmacy.readReturnedPrescriptionResolutionSnapshot?.(context, caseId)
    if (snapshot !== undefined) {
      const resolveStatus = (prescriptionId: string) => {
        if (this.#encounterCompletionExtension?.getPrescriptionReturnChangesetStatus !== undefined) {
          return this.#encounterCompletionExtension.getPrescriptionReturnChangesetStatus(
            context,
            caseId,
            prescriptionId,
          )
        }
        return this.#encounterCompletionExtension?.isPrescriptionReturnResolvedByChangeset?.(
          context,
          caseId,
          prescriptionId,
        ) === true
          ? 'resolved' as const
          : 'untracked' as const
      }
      return findUnresolvedReturnedPrescriptionIds({
        ...snapshot,
        resolveChangesetStatus: resolveStatus,
      }).length > 0
    }
    const latestReturnedId = this.pharmacy.findLatestUnresolvedReturnedPrescriptionId?.(context, caseId)
    if (latestReturnedId === undefined) {
      return this.pharmacy.findLatestUnresolvedReturnedPrescriptionId === undefined
        && (this.pharmacy.hasUnresolvedReturnedPrescription?.(context, caseId) ?? false)
    }
    if (
      this.#encounterCompletionExtension?.isPrescriptionReturnResolvedByChangeset?.(
        context,
        caseId,
        latestReturnedId,
      ) === true
    ) {
      return false
    }
    return true
  }

  reconcileCaseStatusAfterPrescriptionChange(
    context: ActorContext,
    caseId: string,
    updatedAt: string,
    options?: { readonly paidPrescriptionId?: string | null | undefined },
  ): OutpatientCaseStatus | undefined {
    const row = this.cases.findCaseById(context, caseId)
    if (row === undefined) return undefined
    const parsedStatus = outpatientCaseStatusSchema.safeParse(row.status)
    if (!parsedStatus.success) return undefined
    const encounter = this.fhir.read(context, 'Encounter', row.encounter_id)
    const encounterStatus: 'in-progress' | 'completed' = encounter.status === 'completed' ? 'completed' : 'in-progress'
    const hasConsultation = this.consultations.hasConsultation(context, caseId)
    const rawPrescriptions = this.#hasPharmacy
      ? this.pharmacy.listCasePrescriptionStatuses(context, caseId)
      : []
    const prescriptions = rawPrescriptions.map(prescription => (
      options?.paidPrescriptionId != null
      && prescription.prescriptionId === options.paidPrescriptionId
      && !prescription.withdrawn
      && prescription.status === 'signed'
        ? { category: prescription.category, status: 'paid' as const }
        : { category: prescription.category, status: prescription.status }
    ))
    const nextStatus = deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: parsedStatus.data,
      encounterStatus,
      hasConsultation,
      requiresLocalPayment: this.requiresLocalPayment,
      hasNoMedicationConclusion: this.#hasPharmacy && this.pharmacy.hasNoMedicationConclusion(context, caseId),
      hasUnresolvedReturnedPrescription: this.hasUnresolvedReturnedPrescription(context, caseId),
      prescriptions,
    })
    if (nextStatus !== parsedStatus.data) {
      this.cases.updateCaseStatus(context, {
        caseId,
        status: nextStatus,
        updatedAt,
      })
    }
    return nextStatus
  }

  completeScenarioIfReady(
    context: ActorContext,
    now?: string,
  ): { status: 'active' | 'completed'; effects: CommandEffect[] } {
    const remaining = this.cases.countIncompleteCasesInScenarioRun(context)
    if (
      remaining > 0
      || this.#reportClosureExtension?.hasOpenWork?.(context)
      || this.externalContext.hasActiveInpatientWork(context)
      || (this.#hasBilling && this.billing.hasPendingCancellationRefunds(context))
    ) {
      return { status: 'active', effects: [] }
    }
    const completed = this.externalContext.markScenarioRunCompleted(
      context,
      now ?? this.virtualTime(context),
    )
    return {
      status: 'completed',
      effects: completed
        ? [{ kind: 'updated', reference: `ScenarioRun/${context.scenarioRunId}`, versionId: '2' }]
        : [],
    }
  }
}
