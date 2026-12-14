import { createHmac } from 'node:crypto'
import type { ApiConflict, DiagnosisConfirmation, DiagnosisDraftEntry } from '@clinmesh/contracts/his'
import { referenceConceptSnapshotSchema } from '@clinmesh/contracts/reference-data'
import type {
  ActorContext,
  CommandEffect,
  CommandExecutor,
  ExpectedVersionConflictError,
  FhirRepository,
  RepositoryContext,
} from '../../../kernel/index.ts'
import type { BillingPort } from '../../billing/ports.ts'
import type { CdsPort } from '../../cds/ports.ts'
import type { DiagnosticsPort } from '../../diagnostics/ports.ts'
import type { PharmacyPort } from '../../pharmacy/ports.ts'
import {
  confirmedDiagnosisConditionSchema,
  consultationTurnDto,
  extractAllergyCodes,
  extractAllergyWarnings,
  extractPractitionerDisplayName,
  filterActiveMedicationAllergies,
  type OutpatientCaseRow,
} from '../domain/outpatient-rules.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { OutpatientCaseRepository } from '../infra/outpatient-case-repository.ts'
import type { OutpatientConsultationRepository } from '../infra/outpatient-consultation-repository.ts'
import type { OutpatientDiagnosisRepository } from '../infra/outpatient-diagnosis-repository.ts'
import type { OutpatientDocumentRepository } from '../infra/outpatient-document-repository.ts'
import type {
  OutpatientCatalogItemRow,
  OutpatientCatalogPort,
  OutpatientExternalContextPort,
} from '../ports.ts'
import { consultationReplyProjectionFromRepo } from './consultation-reply-attempts.ts'
import type { OutpatientEventPublisher } from './outpatient-events.ts'

export interface OutpatientWorkflowContextOptions {
  readonly billing: BillingPort
  readonly catalog: OutpatientCatalogPort
  readonly cases: OutpatientCaseRepository
  readonly cds: CdsPort
  readonly commands: CommandExecutor
  readonly consultations: OutpatientConsultationRepository
  readonly diagnoses: OutpatientDiagnosisRepository
  readonly diagnostics: DiagnosticsPort
  readonly documents: OutpatientDocumentRepository
  readonly events: OutpatientEventPublisher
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
export function resolveClinicalDepartmentScope(organizationId: string | undefined): string | undefined {
  return organizationId?.startsWith('department-') ? organizationId : undefined
}

export class OutpatientWorkflowContext {
  #billing: BillingPort
  readonly catalog: OutpatientCatalogPort
  readonly cases: OutpatientCaseRepository
  #cds: CdsPort
  readonly commands: CommandExecutor
  readonly consultations: OutpatientConsultationRepository
  readonly diagnoses: OutpatientDiagnosisRepository
  #diagnostics: DiagnosticsPort
  readonly documents: OutpatientDocumentRepository
  readonly events: OutpatientEventPublisher
  readonly externalContext: OutpatientExternalContextPort
  readonly fhir: FhirRepository
  readonly now: () => Date
  #pharmacy: PharmacyPort
  readonly #tokenSecret: string

  constructor(options: OutpatientWorkflowContextOptions) {
    this.#billing = options.billing
    this.catalog = options.catalog
    this.cases = options.cases
    this.#cds = options.cds
    this.commands = options.commands
    this.consultations = options.consultations
    this.diagnoses = options.diagnoses
    this.#diagnostics = options.diagnostics
    this.documents = options.documents
    this.events = options.events
    this.externalContext = options.externalContext
    this.fhir = options.fhir
    this.now = options.now
    this.#pharmacy = options.pharmacy
    this.#tokenSecret = options.tokenSecret
  }

  get billing(): BillingPort {
    return this.#billing
  }

  get cds(): CdsPort {
    return this.#cds
  }

  get diagnostics(): DiagnosticsPort {
    return this.#diagnostics
  }

  get pharmacy(): PharmacyPort {
    return this.#pharmacy
  }

  attachPorts(ports: {
    readonly billing?: BillingPort
    readonly cds?: CdsPort
    readonly diagnostics?: DiagnosticsPort
    readonly pharmacy?: PharmacyPort
  }): void {
    if (ports.billing !== undefined) this.#billing = ports.billing
    if (ports.cds !== undefined) this.#cds = ports.cds
    if (ports.diagnostics !== undefined) this.#diagnostics = ports.diagnostics
    if (ports.pharmacy !== undefined) this.#pharmacy = ports.pharmacy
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
      const isEffectivelyFinished = encounter?.status === 'completed'
        && !['awaiting-medication-payment', 'awaiting-dispense'].includes(candidate.status)
        && this.pharmacy.hasNoMedicationConclusion(context, candidate.case_id)
        && !this.pharmacy.hasActiveUndispensedPrescription(context, candidate.case_id)
        && !this.billing.hasBillableNonRegistrationCharge(context, candidate.case_id)
      if (!isEffectivelyFinished) {
        return candidate
      }
    }
    return undefined
  }

  assertDoctorDepartmentAccess(context: ActorContext, caseId: string): void {
    if (context.roleCode !== 'outpatient-doctor') return
    const departmentScope = resolveClinicalDepartmentScope(context.organizationId)
    if (departmentScope === undefined) return
    const deptRow = this.cases.findCaseDepartmentAndVisitDate(context, caseId)
    if (deptRow.department_id !== departmentScope) {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'The outpatient case belongs to another department')
    }
  }

  requireDoctorCase(context: ActorContext, caseId: string): void {
    this.assertRole(context, ['outpatient-doctor'])
    const found = this.cases.findCaseById(context, caseId)
    if (found === undefined || found.doctor_task_id === null) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
    }
    this.assertDoctorDepartmentAccess(context, caseId)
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
    this.assertDoctorDepartmentAccess(context, row.case_id)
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
    this.assertCaseResponsibility(context, caseId)
  }

  hasCaseResponsibility(context: ActorContext, caseId: string): boolean {
    if (context.practitionerRoleId === undefined) return false
    const owner = this.cases.findCaseResponsibility(context, caseId)
    return owner !== undefined && owner.practitioner_role_id === context.practitionerRoleId
  }

  assertCaseResponsibility(context: ActorContext, caseId: string): void {
    const practitionerRoleId = this.requiredPractitionerRoleId(context)
    const owner = this.cases.findCaseResponsibility(context, caseId)
    if (owner?.practitioner_role_id !== practitionerRoleId) {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'The outpatient case belongs to another doctor')
    }
  }

  assertOutpatientOrderPrerequisites(context: ActorContext, caseId: string, allowWorkingDiagnosis = false): void {
    if (!this.consultations.hasConsultation(context, caseId)) return
    if (this.documents.findSignedDocumentRoot(context, caseId) === undefined) {
      throw new WorkflowError(
        'CLINICAL_DOCUMENT_UNSIGNED',
        '正式开立医嘱或确认用药结论前，须先完成首版结构化门诊病历正式电子签名。',
      )
    }
    if (!this.diagnoses.hasConfirmedPrimaryDiagnosis(context, caseId, allowWorkingDiagnosis)) {
      throw new WorkflowError(
        'DIAGNOSIS_UNCONFIRMED',
        allowWorkingDiagnosis ? '正式开立检查前，须先记录一条未排除的主诊断。' : '正式开具处方前，须有一条确诊主诊断。',
      )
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
      throw new WorkflowError('CATALOG_CONFLICT', `The diagnosis catalog item is unavailable: ${entry.catalogItemId}`)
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
    if (this.pharmacy.hasPrescriptionDraftState(context, caseId)) {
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

  consultationState(context: ActorContext, caseId: string): { version: number } | undefined {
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
    const replyAttempt = lastDoctorTurn === undefined
      ? undefined
      : consultationReplyProjectionFromRepo(this.consultations, context, lastDoctorTurn.id)
    return {
      turns,
      version: consultation.version,
      ...(replyAttempt === undefined ? {} : { replyAttempt }),
    }
  }

  diagnosisState(context: ActorContext, caseId: string) {
    return this.diagnoses.findDiagnosisState(context, caseId)
  }

  confirmedDiagnoses(context: ActorContext, caseId: string): DiagnosisConfirmation | undefined {
    const confirmation = this.diagnoses.findLatestConfirmation(context, caseId)
    return confirmation === undefined ? undefined : this.#projectDiagnosisConfirmation(context, confirmation)
  }

  diagnosisHistory(context: ActorContext, caseId: string): DiagnosisConfirmation[] {
    return this.diagnoses.listConfirmations(context, caseId)
      .map(confirmation => this.#projectDiagnosisConfirmation(context, confirmation))
  }

  #projectDiagnosisConfirmation(context: ActorContext, confirmation: NonNullable<ReturnType<OutpatientDiagnosisRepository['findLatestConfirmation']>>): DiagnosisConfirmation {
    return {
      confirmedAt: confirmation.confirmed_at,
      confirmedByDisplay: this.resolvePractitionerRoleDisplayName(context, confirmation.confirmed_by_practitioner_role_id)
        ?? confirmation.confirmed_by_practitioner_role_id,
      entries: this.diagnoses.listEntriesForConfirmation(context, confirmation.confirmation_id).map(row => {
        const resource = this.fhir.vread(context, 'Condition', row.condition_id, '1')
        const condition = confirmedDiagnosisConditionSchema.parse(resource)
        const coding = condition.code.coding[0]!
        const note = condition.note?.[0]?.text
        return {
          catalogItemId: row.catalog_item_id, code: coding.code, conditionId: row.condition_id,
          conditionVersion: resource.meta?.versionId ?? '1', display: coding.display,
          ...(note === undefined ? {} : { note }), role: row.role, system: coding.system,
          verificationStatus: row.verification_status,
          referenceConcept: referenceConceptSnapshotSchema.parse(JSON.parse(row.coding_snapshot_json)),
        }
      }),
      id: confirmation.confirmation_id, provenanceId: confirmation.provenance_id,
      revisionNumber: confirmation.revision_number,
      ...(confirmation.supersedes_confirmation_id === null ? {} : { supersedesConfirmationId: confirmation.supersedes_confirmation_id }),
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

  completeScenarioIfReady(
    context: ActorContext,
    now?: string,
  ): { status: 'active' | 'completed'; effects: CommandEffect[] } {
    const remaining = this.cases.countIncompleteCasesInScenarioRun(context)
    if (
      remaining > 0
      || this.externalContext.hasActiveInpatientWork(context)
      || this.billing.hasPendingCancellationRefunds(context)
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
