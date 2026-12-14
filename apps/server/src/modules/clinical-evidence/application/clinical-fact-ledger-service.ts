import { PatientDocumentStore } from '../infra/patient-document-store.ts'
import { matchesOriginal } from './doctor-documents.ts'
import { clinicalReportedFactInputSchema, patientClinicalFactVerificationInputSchema, type PatientClinicalFactVerificationInput, type ClinicalReportedFactInput, type ClinicalReportedFactReference } from '@clinmesh/contracts/clinical-reported-fact'
import {
  clinicalFactCategorySchema,
  clinicalFactLedgerFilterQuerySchema,
  clinicalFactVerificationResponseSchema,
  DEFAULT_CLINICAL_FACT_HOSPITAL_ID,
  DEFAULT_CLINICAL_FACT_MAPPING_VERSION,
  patientClinicalFactSubjectKindSchema,
  type ClinicalFactCategory,
  type ClinicalFactLedger,
  type ClinicalFactSubjectKind,
  type ClinicalFactVerificationRecord,
  type ClinicalFactVerificationResponse,
  type PatientClinicalFactSubjectKind,
  type RecordClinicalFactVerificationBody,
} from '@clinmesh/contracts/clinical-fact-ledger'
import { bedsideQuestionnaireSnapshotSchema, clinicalRiskAssessmentValuesSchema } from '@clinmesh/contracts/clinical-scores'
import { investigationResultContentSchema } from '@clinmesh/contracts/scenario'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  applyApprovedExactConceptMappingToCandidate,
  diagnosticReportVersionKey,
  evaluateClinicalFactLedger,
  normalizeBedsideItemCode,
  observationVersionKey,
  resolveCanonicalItemCode,
  synthesizeUnaskedQuestionnaireCandidates,
  transcribeBedsideQuestionnaireFacts,
  transcribeLocalFhirFacts,
  transcribeVisibleSourceHistoryFacts,
  type ActivePackPromptItemInput,
  type FhirAllergyIntoleranceLike,
  type FhirCodeableConceptLike,
  type FhirConditionLike,
  type FhirDiagnosticReportLike,
  type FhirMedicationLike,
  type FhirObservationLike,
  type FhirProcedureLike,
  type TranscribedClinicalFactCandidate,
} from '@clinmesh/core/clinical-fact-ledger'
import { isAtOrBeforeCutoff, parseIsoTimestampMs } from '@clinmesh/core/as-of-cutoff'
import { PUBLIC_CONCEPT_VOCABULARY } from '@clinmesh/core/concept-vocabulary'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { canonicalJsonHash, resolveActorKind } from '../../../kernel/index.ts'
import type {
  ActorContext,
  ClinMeshDatabase,
  CommandExecutor,
  FhirRepository,
  RepositoryContext,
} from '../../../kernel/index.ts'
import type { ConceptMappingPort } from '../../hospital-catalog/index.ts'
import type { AccessJudgmentPort } from '../../identity/ports.ts'
import { ClinicalFactLedgerError } from '../domain/errors.ts'
import { ClinicalEvidenceRepository, type ClinicalFactVerificationDbRow } from '../infra/clinical-evidence-repository.ts'
import { ClinicalReportedFactRepository } from '../infra/clinical-reported-fact-repository.ts'
import type {
  LongitudinalEvidenceSubjectResolverPort,
  DsapInpatientHost,
  DsapOutpatientContext,
  ExternalEvidenceQueryResult,
  ExternalEvidenceSourcePort,
  ExternalIngestedObservationRecord,
  ExternalVisibleHistoryReader,
  InpatientSubjectResolverPort,
  OutpatientSubjectResolverPort,
} from '../ports.ts'
import { createInternalExternalEvidenceSourceProvider } from './external-evidence-source.ts'

export { ClinicalFactLedgerError }

const ingestedFhirObservationSchema = z.object({
  resourceType: z.literal('Observation'),
  id: z.string(),
  meta: z.object({ versionId: z.string().optional() }).loose().optional(),
  status: z.string(),
}).loose()

const medicationCodingSchema = z.object({
  code: z.string().optional(),
  display: z.string().optional(),
  system: z.string().optional(),
}).loose()
const medicationConceptSchema = z.object({
  coding: z.array(medicationCodingSchema).optional(),
  text: z.string().optional(),
}).loose()
const ledgerMedicationSchema = z.object({
  id: z.string(),
  medication: z.object({
    concept: medicationConceptSchema.optional(),
    reference: z.object({ display: z.string().optional(), reference: z.string().optional() }).loose().optional(),
  }).loose().optional(),
  resourceType: z.enum(['MedicationRequest', 'MedicationAdministration', 'MedicationDispense']),
  status: z.string(),
}).loose()
const catalogDrugConceptConfigSchema = z.object({
  drugConcept: z.object({ code: z.string().min(1), display: z.string().optional(), system: z.string().min(1) }).loose().optional(),
}).loose()
const medicationResourceCodeSchema = z.object({ code: medicationConceptSchema.optional() }).loose()

const ingestedProvenancePayloadSchema = z.object({
  resourceType: z.literal('Provenance'),
  id: z.string().min(1),
  target: z.array(z.object({ reference: z.string().min(1) }).strict()).min(1),
  recorded: z.string().min(1),
  sourceSystemId: z.string().min(1),
  hospitalId: z.string().min(1),
  batchId: z.string().min(1),
  ingestedAt: z.string().min(1),
  mappingVersion: z.string().min(1),
  orderedAt: z.string().nullable(),
  externalReportId: z.string().min(1),
  specimenBarcode: z.string().nullable(),
  adapterFormat: z.enum(['clinmesh-sim-lis-v2', 'clinmesh-his-fhir-v1']),
  meta: z.object({
    versionId: z.string().min(1),
    lastUpdated: z.string().min(1),
  }).strict(),
}).strict()

export interface ClinicalFactLedgerQueryOptions {
  asOf?: string | undefined
  itemCodes?: readonly string[] | undefined
  categories?: readonly ClinicalFactCategory[] | undefined
  includeSuperseded?: boolean | undefined
}

export type ActivePackPromptsResolver = (
  context: ActorContext,
  subject: { kind: ClinicalFactSubjectKind; id: string; patientId: string },
  baseLedger: ClinicalFactLedger,
  asOf: string,
) => ActivePackPromptItemInput[]

export interface ClinicalFactLedgerReadPort {
  listPatientEcgExaminationReports?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>, patientId: string,
  ): ReadonlyArray<{ readonly diagnosticReportId: string; readonly contentJson: string }>
  findOutpatientCasePatientId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): string | undefined
  findOutpatientCaseSourceId?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): string | undefined
  findOutpatientCaseArrivedAt(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): string | undefined
  findInpatientAdmissionSourceCaseId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): string | undefined
  /** Includes inactive items so historical orders still resolve. */
  listMedicationCatalogItems(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): ReadonlyArray<{
    readonly config_json: string
    readonly item_id: string
    readonly name_zh: string
  }>
  listPatientAllergyHistoryRows(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly content_json: string
    readonly deleted: number
    readonly last_updated: string
    readonly resource_id: string
    readonly version_id: number
  }>
  listActivePatientFhirHistoryRows(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    resourceType: string,
    patientId: string,
  ): ReadonlyArray<{
    readonly content_json: string
    readonly last_updated: string
    readonly resource_id: string
    readonly version_id: number
  }>
  listPatientLaboratoryRequests(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly authored_at: string
    readonly diagnostic_report_id: string | null
    readonly request_id: string
    readonly service_request_id: string
  }>
  listPatientLaboratoryReportRevisions(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly diagnostic_report_id: string
    readonly request_id: string
    readonly revision_of_diagnostic_report_id: string
  }>
  listPatientInpatientVitalRevisions(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly admission_id: string
    readonly observation_id: string
    readonly revision: number
  }>
  listClosedLabServiceRequestIds(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
    asOf: string,
  ): readonly string[]
  listActiveLaboratoryPanelSnapshots(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly authored_at: string
    readonly request_kind: string
    readonly service_request_id: string
    readonly service_snapshot_json: string
  }>
  listPlannedInpatientSurgeries(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly planned_procedure_json: string
    readonly request_id: string
    readonly requested_at: string
  }>
  listEffectiveInpatientDischarges(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
    asOf: string,
  ): ReadonlyArray<{
    readonly event_id: string
    readonly virtual_time: string
  }>
  listPatientClinicalRiskAssessments(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly assessment_json: string
    readonly case_id: string
    readonly observation_id: string
    readonly observation_version: string
    readonly recorded_at: string
    readonly revision: number
  }>
  listPatientBedsideQuestionnaireRevisions?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<Parameters<typeof transcribeBedsideQuestionnaireFacts>[0]['revisions']> | undefined
  listPatientBedsideQuestionnaireAnswers(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly answers_json: string
    readonly recorded_at: string
    readonly revision: number
    readonly subject_id: string
    readonly subject_kind: ClinicalFactSubjectKind
  }>
}

export interface ClinicalFactLedgerServiceOptions {
  activePromptsResolver?: ActivePackPromptsResolver
  commands: CommandExecutor
  conceptMappings?: Pick<ConceptMappingPort, 'resolveApprovedExactTarget' | 'resolveApprovedExactTargets'>
  database: ClinMeshDatabase
  externalEvidenceSource?: ExternalEvidenceSourcePort
  fhir: FhirRepository
  inpatientSubjectResolver?: InpatientSubjectResolverPort
  outpatientContext: DsapOutpatientContext
  accessJudgment?: AccessJudgmentPort | undefined
  outpatientSubjectResolver?: OutpatientSubjectResolverPort
  readPort?: ClinicalFactLedgerReadPort
}

const patientSexSchema = z.enum(['male', 'female', 'other', 'unknown'])

const PATIENT_LEDGER_ALLOWED_ROLES = [
  'outpatient-doctor',
  'inpatient-doctor',
  'ward-nurse',
  'triage-nurse',
  'followup-nurse',
  'pharmacist',
] as const

function parseCommaList(raw: string | readonly string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const entries = (Array.isArray(raw) ? raw : [raw])
    .flatMap(chunk => chunk.split(','))
    .map(token => token.trim())
    .filter(token => token.length > 0)
  return entries.length > 0 ? entries : undefined
}

export function parseClinicalFactLedgerFilterParams(raw: {
  asOf?: string | undefined
  itemCodes?: string | readonly string[] | undefined
  categories?: string | readonly string[] | undefined
  includeSuperseded?: boolean | string | undefined
}): ClinicalFactLedgerQueryOptions {
  let includeSuperseded: boolean | undefined
  if (typeof raw.includeSuperseded === 'boolean') {
    includeSuperseded = raw.includeSuperseded
  } else if (typeof raw.includeSuperseded === 'string') {
    const normalized = raw.includeSuperseded.trim().toLowerCase()
    if (normalized === 'true' || normalized === '1') includeSuperseded = true
    else if (normalized === 'false' || normalized === '0') includeSuperseded = false
    else throw new ClinicalFactLedgerError('INVALID_INPUT', 'Invalid includeSuperseded boolean value', 400)
  }

  const itemCodes = parseCommaList(raw.itemCodes)
  const rawCategories = parseCommaList(raw.categories)
  const categories = rawCategories ? z.array(clinicalFactCategorySchema).parse(rawCategories) : undefined

  const checkedFilter = clinicalFactLedgerFilterQuerySchema.parse({
    ...(raw.asOf !== undefined ? { asOf: raw.asOf } : {}),
    ...(itemCodes ? { itemCodes: itemCodes.join(',') } : {}),
    ...(categories ? { categories: categories.join(',') } : {}),
    ...(includeSuperseded !== undefined ? { includeSuperseded } : {}),
  })

  return {
    ...(checkedFilter.asOf !== undefined ? { asOf: checkedFilter.asOf } : {}),
    ...(itemCodes !== undefined ? { itemCodes } : {}),
    ...(categories !== undefined ? { categories } : {}),
    ...(includeSuperseded !== undefined ? { includeSuperseded } : {}),
  }
}

export function buildFactQueryFromHttp(queries: {
  single: Record<string, string | undefined>
  multi: (key: string) => string[] | undefined
}): ClinicalFactLedgerQueryOptions {
  const allowed = new Set(['asOf', 'itemCodes', 'categories', 'includeSuperseded'])
  for (const key of Object.keys(queries.single)) {
    if (!allowed.has(key)) {
      throw new ClinicalFactLedgerError('INVALID_INPUT', `Unsupported query parameter: ${key}`, 400)
    }
  }
  return parseClinicalFactLedgerFilterParams({
    ...(queries.single['asOf'] !== undefined ? { asOf: queries.single['asOf'] } : {}),
    ...(queries.multi('itemCodes')?.length ? { itemCodes: queries.multi('itemCodes') } : {}),
    ...(queries.multi('categories')?.length ? { categories: queries.multi('categories') } : {}),
    ...(queries.single['includeSuperseded'] !== undefined ? { includeSuperseded: queries.single['includeSuperseded'] } : {}),
  })
}

const fhirCodingCodeSchema = z.object({
  code: z.string().optional(),
}).loose()

const fhirCodeableConceptSchema = z.object({
  coding: z.array(fhirCodingCodeSchema).optional(),
}).loose()

const allergyIntoleranceHistoryPayloadSchema = z.object({
  category: z.array(z.string()).optional(),
  clinicalStatus: fhirCodeableConceptSchema.optional(),
  code: fhirCodeableConceptSchema.optional(),
  id: z.string().optional(),
  meta: z.object({ lastUpdated: z.string().optional() }).loose().optional(),
  patient: z.object({ reference: z.string().optional() }).loose().optional(),
  recordedDate: z.string().optional(),
  resourceType: z.literal('AllergyIntolerance').optional(),
  subject: z.object({ reference: z.string().optional() }).loose().optional(),
  verificationStatus: fhirCodeableConceptSchema.optional(),
}).loose()

export class ClinicalFactLedgerService {
  readonly #documents: PatientDocumentStore
  readonly #reported: ClinicalReportedFactRepository
  #longitudinalResolver: LongitudinalEvidenceSubjectResolverPort | undefined
  #activePromptsResolver: ActivePackPromptsResolver | undefined
  readonly #commands: CommandExecutor
  readonly #conceptMappings: Pick<ConceptMappingPort, 'resolveApprovedExactTarget' | 'resolveApprovedExactTargets'> | undefined
  readonly #evidence: ClinicalEvidenceRepository
  #externalEvidenceSource: ExternalEvidenceSourcePort
  readonly #fhir: FhirRepository
  #accessJudgment: AccessJudgmentPort | undefined
  #inpatientSubjectResolver: InpatientSubjectResolverPort | undefined
  readonly #outpatient: DsapOutpatientContext
  #outpatientSubjectResolver: OutpatientSubjectResolverPort | undefined
  readonly #readPort: ClinicalFactLedgerReadPort | undefined

  constructor(options: ClinicalFactLedgerServiceOptions) {
    this.#documents = new PatientDocumentStore(options.database)
    this.#reported = new ClinicalReportedFactRepository(options.database)
    this.#accessJudgment = options.accessJudgment
    this.#activePromptsResolver = options.activePromptsResolver
    this.#commands = options.commands
    this.#conceptMappings = options.conceptMappings
    this.#evidence = new ClinicalEvidenceRepository(options.database)
    this.#externalEvidenceSource = options.externalEvidenceSource
      ?? createInternalExternalEvidenceSourceProvider({ repository: this.#evidence })
    this.#fhir = options.fhir
    this.#inpatientSubjectResolver = options.inpatientSubjectResolver
    this.#outpatient = options.outpatientContext
    this.#outpatientSubjectResolver = options.outpatientSubjectResolver
    this.#readPort = options.readPort
  }

  attachLongitudinalSubjectResolver(resolver: LongitudinalEvidenceSubjectResolverPort | undefined): void {
    this.#longitudinalResolver = resolver
  }

  #assertSubjectBinding(context: ActorContext, kind: ClinicalFactSubjectKind, id: string, patientId: string): void {
    const resolvedPatient = kind === 'patient' ? id
      : kind === 'outpatient' ? this.#findOutpatientCasePatientId(context, id)
        : kind === 'inpatient' ? this.#inpatientSubjectResolver?.resolveInpatientSubject(context, id)?.patientId
          : this.#longitudinalResolver?.resolveSubject(context, kind, id)?.patientId
    if (resolvedPatient !== patientId || !this.#fhir.exists(context, 'Patient', patientId)) {
      throw new ClinicalFactLedgerError('CLINICAL_FACT_SUBJECT_MISMATCH', '无法确认事实主体与患者归属', 422)
    }
  }

  registerInCurrentTransaction(context: ActorContext, input: ClinicalReportedFactInput) {
    if (!this.#evidence.isInTransaction()) {
      throw new ClinicalFactLedgerError('CLINICAL_FACT_TRANSACTION_REQUIRED', '事实登记必须在命令事务内执行', 409)
    }
    const parsed = clinicalReportedFactInputSchema.parse(input)
    this.#assertSubjectBinding(context, parsed.subjectKind, parsed.subjectId, parsed.patientId)
    const existing = this.#reported.findBySource(context, parsed)
    if (existing !== undefined) {
      const { reportedFactId: _id, registeredByActorId: _actor, registeredAt: _at, ...original } = existing
      if (canonicalJsonHash(original) !== canonicalJsonHash(parsed)) {
        throw new ClinicalFactLedgerError('CLINICAL_REPORTED_FACT_CONFLICT', '同一出处版本条目内容冲突', 409)
      }
      return existing
    }
    if (parsed.supersedesReportedFactId !== null) {
      const previous = this.#reported.findById(context, parsed.supersedesReportedFactId)
      if (previous === undefined || previous.patientId !== parsed.patientId
        || this.#reported.hasSuccessor(context, previous.reportedFactId)) {
        throw new ClinicalFactLedgerError('CLINICAL_REPORTED_FACT_CONFLICT', '取代关系无效、跨患者或已经分叉', 409)
      }
    }
    const fact = {
      ...parsed, reportedFactId: uuidv7(), registeredByActorId: context.actorId,
      registeredAt: new Date(this.#outpatient.virtualTime(context)).toISOString(),
    }
    this.#reported.insert(context, fact)
    return fact
  }

  verifyInCurrentTransaction(
    context: ActorContext,
    subject: { kind: ClinicalFactSubjectKind; id: string; patientId: string },
    references: readonly ClinicalReportedFactReference[],
  ): void {
    if (!this.#evidence.isInTransaction()) {
      throw new ClinicalFactLedgerError('CLINICAL_FACT_TRANSACTION_REQUIRED', '事实核验必须在命令事务内执行', 409)
    }
    this.#assertVerificationActor(context)
    this.#assertSubjectBinding(context, subject.kind, subject.id, subject.patientId)
    if (this.#accessJudgment === undefined) throw new ClinicalFactLedgerError('ROLE_NOT_ALLOWED', '访问裁决未就绪', 403)
    this.#accessJudgment.assertSubjectWrite(context, { subjectKind: subject.kind, subjectId: subject.id, patientId: subject.patientId })
    const now = this.#outpatient.virtualTime(context)
    const facts = this.#reported.list(context, subject.patientId)
    for (const reference of references) {
      const fact = facts.find(row => row.reportedFactId === reference.factId)
      if (fact === undefined || fact.subjectKind !== subject.kind || fact.subjectId !== subject.id) {
        throw new ClinicalFactLedgerError('CLINICAL_FACT_SUBJECT_MISMATCH', '草稿事实不属于本患者和主体', 422)
      }
      if (fact.sourceReference !== reference.sourceReference || fact.sourceVersion !== reference.sourceVersion
        || facts.some(row => row.supersedesReportedFactId === fact.reportedFactId
          && isAtOrBeforeCutoff(row.registeredAt, now) && isAtOrBeforeCutoff(row.effectiveAt, now))) {
        throw new ClinicalFactLedgerError('CLINICAL_FACT_VERSION_CONFLICT', '草稿引用的事实出处版本已变化', 409)
      }
      const result = this.#persistVerification(context, subject, { factId: fact.reportedFactId, expectedSourceVersion: reference.sourceVersion }, now, 'draft')
      this.#commands.recordAuditEventInCurrentTransaction(context, 'clinical-fact.draft-verified', {
        subjectKind: subject.kind, subjectId: subject.id, reference, verification: result.data.verification,
      }, 'success')
    }
  }

  #assertVerificationActor(context: ActorContext): void {
    if (resolveActorKind(context) !== 'human' || !['outpatient-doctor', 'inpatient-doctor'].includes(context.roleCode)
      || context.practitionerRoleId === undefined) {
      throw new ClinicalFactLedgerError('ROLE_NOT_ALLOWED', '事实采信仅允许有请求级岗位的人类医生', 403)
    }
  }

  get externalEvidenceSource(): ExternalEvidenceSourcePort {
    return this.#externalEvidenceSource
  }

  setExternalEvidenceSource(source: ExternalEvidenceSourcePort): void {
    this.#externalEvidenceSource = source
  }

  attachAccessJudgment(accessJudgment: AccessJudgmentPort | undefined): void {
    this.#accessJudgment = accessJudgment
  }

  attachOutpatientSubjectResolver(resolver: OutpatientSubjectResolverPort | undefined): void {
    this.#outpatientSubjectResolver = resolver
  }

  attachInpatientSubjectResolver(resolver: InpatientSubjectResolverPort | undefined): void {
    this.#inpatientSubjectResolver = resolver
  }

  attachExternalVisibleHistoryReader(reader: ExternalVisibleHistoryReader | undefined): void {
    this.#externalEvidenceSource.attachVisibleHistoryReader?.(reader)
  }

  setActivePromptsResolver(resolver: ActivePackPromptsResolver): void {
    this.#activePromptsResolver = resolver
  }

  #findOutpatientCasePatientId(context: RepositoryContext, caseId: string): string | undefined {
    return this.#outpatientSubjectResolver?.resolveOutpatientSubject(context, caseId)?.patientId
      ?? this.#readPort?.findOutpatientCasePatientId(context, caseId)
  }

  readOutpatientLedger(
    context: ActorContext,
    caseId: string,
    options?: ClinicalFactLedgerQueryOptions,
  ): ClinicalFactLedger {
    const auditInput = { caseId, ...options }
    try {
      this.#outpatient.requireDoctorCase(context, caseId)
      if (this.#outpatient.assertCaseReadable !== undefined) {
        this.#outpatient.assertCaseReadable(context, caseId)
      } else {
        this.#outpatient.assertCaseResponsibility(context, caseId)
      }
      const patientId = this.#findOutpatientCasePatientId(context, caseId)
      if (patientId === undefined) {
        throw new ClinicalFactLedgerError('OUTPATIENT_CASE_NOT_FOUND', `Outpatient case ${caseId} was not found`, 404)
      }
      const asOf = options?.asOf ?? this.#outpatient.virtualTime(context)
      const ledger = this.buildInternalLedger(
        context,
        { kind: 'outpatient', id: caseId, patientId },
        { ...options, asOf },
      )
      this.#commands.auditRead(context, 'doctor.case.clinical-fact-ledger.read', auditInput, 'success')
      return ledger
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'doctor.case.clinical-fact-ledger.read', auditInput, 'failed')
      } catch {
        /* preserve original error */
      }
      throw error
    }
  }

  readInpatientLedger(
    inpatient: DsapInpatientHost,
    context: ActorContext,
    admissionId: string,
    options?: ClinicalFactLedgerQueryOptions,
  ): ClinicalFactLedger {
    const auditInput = { admissionId, ...options }
    try {
      inpatient.assertReadRole(context, ['inpatient-doctor'])
      const binding = inpatient.readAdmissionBinding(context, admissionId)
      const asOf = options?.asOf ?? inpatient.virtualTime(context)
      const ledger = this.buildInternalLedger(
        context,
        { kind: 'inpatient', id: admissionId, patientId: binding.patientId },
        { ...options, asOf },
      )
      inpatient.commands.auditRead(context, 'inpatient.clinical-fact-ledger.read', auditInput, 'success')
      return ledger
    } catch (error) {
      try {
        inpatient.commands.auditRead(context, 'inpatient.clinical-fact-ledger.read', auditInput, 'failed')
      } catch {
        /* preserve original error */
      }
      throw error
    }
  }

  readPatientLedger(
    context: ActorContext,
    patientId: string,
    options?: ClinicalFactLedgerQueryOptions & {
      readonly subjectKind?: PatientClinicalFactSubjectKind | undefined
      readonly subjectId?: string | undefined
    },
  ): ClinicalFactLedger {
    const subjectKind = options?.subjectKind === undefined
      ? 'patient'
      : patientClinicalFactSubjectKindSchema.parse(options.subjectKind)
    const subjectId = options?.subjectId ?? patientId
    const auditInput = {
      patientId,
      subjectKind,
      subjectId,
      ...(options?.asOf === undefined ? {} : { asOf: options.asOf }),
      ...(options?.categories === undefined ? {} : { categories: options.categories }),
      ...(options?.includeSuperseded === undefined ? {} : { includeSuperseded: options.includeSuperseded }),
      ...(options?.itemCodes === undefined ? {} : { itemCodes: options.itemCodes }),
    }
    try {
      this.#outpatient.assertRole(context, PATIENT_LEDGER_ALLOWED_ROLES)
      if (this.#accessJudgment === undefined) {
        throw new ClinicalFactLedgerError('ROLE_NOT_ALLOWED', '访问判定服务未就绪，拒绝读取临床事实总账', 403)
      }
      this.#accessJudgment.assertPatientRead(context, patientId)
      if (!this.#fhir.exists(context, 'Patient', patientId)) {
        throw new ClinicalFactLedgerError('PATIENT_NOT_FOUND', `Patient/${patientId} was not found`, 404)
      }
      if (subjectKind !== 'patient' || subjectId !== patientId) {
        this.#assertSubjectBinding(context, subjectKind, subjectId, patientId)
        this.#accessJudgment.assertSubjectRead(context, { subjectKind, subjectId, patientId })
      }
      const asOf = options?.asOf ?? this.#outpatient.virtualTime(context)
      const ledger = this.buildInternalLedger(
        context,
        { kind: subjectKind, id: subjectId, patientId },
        { ...options, asOf },
      )
      this.#commands.auditRead(context, 'evidence.patient.clinical-fact-ledger.read', auditInput, 'success')
      return ledger
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'evidence.patient.clinical-fact-ledger.read', auditInput, 'failed')
      } catch {
        /* preserve original error */
      }
      throw error
    }
  }

  recordPatientVerification(input: { context: ActorContext; body: PatientClinicalFactVerificationInput; idempotencyKey: string }): ClinicalFactVerificationResponse {
    const body = patientClinicalFactVerificationInputSchema.parse(input.body)
    const subject = { kind: body.subjectKind, id: body.subjectId, patientId: body.patientId }
    return this.#commands.execute({
      context: input.context, input: body, operation: 'evidence.patient.clinical-fact-verification.record',
      idempotencyKey: input.idempotencyKey, expectedVersions: {}, dataSchema: clinicalFactVerificationResponseSchema.shape.data,
      authorize: () => {
        this.#assertVerificationActor(input.context)
        this.#assertSubjectBinding(input.context, subject.kind, subject.id, subject.patientId)
        if (this.#accessJudgment === undefined) throw new ClinicalFactLedgerError('ROLE_NOT_ALLOWED', '访问裁决未就绪', 403)
        this.#accessJudgment.assertSubjectWrite(input.context, { subjectKind: subject.kind, subjectId: subject.id, patientId: subject.patientId })
      },
    }, () => this.#persistVerification(input.context, subject, body, this.#outpatient.virtualTime(input.context)))
  }

  recordOutpatientVerification(input: {
    context: ActorContext
    caseId: string
    body: RecordClinicalFactVerificationBody
    idempotencyKey: string
  }): ClinicalFactVerificationResponse {
    return this.#commands.execute({
      authorize: () => {
        this.#assertVerificationActor(input.context)
        this.#outpatient.requireDoctorCase(input.context, input.caseId)
        this.#outpatient.assertCaseResponsibility(input.context, input.caseId)
      },
      context: input.context,
      dataSchema: clinicalFactVerificationResponseSchema.shape.data,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: { caseId: input.caseId, ...input.body },
      operation: 'doctor.case.clinical-fact-verification.record',
    }, () => {
      const patientId = this.#findOutpatientCasePatientId(input.context, input.caseId)
      if (patientId === undefined) {
        throw new ClinicalFactLedgerError('OUTPATIENT_CASE_NOT_FOUND', `Outpatient case ${input.caseId} was not found`, 404)
      }
      const now = this.#outpatient.virtualTime(input.context)
      return this.#persistVerification(
        input.context,
        { kind: 'outpatient', id: input.caseId, patientId },
        input.body,
        now,
      )
    })
  }

  recordInpatientVerification(
    inpatient: DsapInpatientHost,
    input: {
      context: ActorContext
      admissionId: string
      body: RecordClinicalFactVerificationBody
      idempotencyKey: string
    },
  ): ClinicalFactVerificationResponse {
    return inpatient.commands.execute({
      authorize: () => {
        this.#assertVerificationActor(input.context)
        inpatient.assertRole(input.context, ['inpatient-doctor'])
        inpatient.admissionBinding(input.context, input.admissionId)
      },
      context: input.context,
      dataSchema: clinicalFactVerificationResponseSchema.shape.data,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: { admissionId: input.admissionId, ...input.body },
      operation: 'inpatient.clinical-fact-verification.record',
    }, () => {
      const binding = inpatient.admissionBinding(input.context, input.admissionId)
      const now = inpatient.virtualTime(input.context)
      return this.#persistVerification(
        input.context,
        { kind: 'inpatient', id: input.admissionId, patientId: binding.patientId },
        input.body,
        now,
      )
    })
  }

  #persistVerification(
    context: ActorContext,
    subject: { kind: ClinicalFactSubjectKind; id: string; patientId: string },
    body: RecordClinicalFactVerificationBody,
    now: string,
    origin: 'draft' | 'standalone' = 'standalone',
  ) {
    const preLedger = this.buildInternalLedger(context, subject, {
      asOf: now,
      includeSuperseded: false,
    })
    const targetFact = preLedger.facts.find(f => f.factId === body.factId)
    if (!targetFact) {
      throw new ClinicalFactLedgerError(
        'CLINICAL_FACT_NOT_FOUND',
        `Active clinical fact ${body.factId} was not found for patient ${subject.patientId}`,
        404,
      )
    }
    if (targetFact.provenance.recordType === 'ClinicalReportedFact') {
      const reported = this.#reported.findById(context, targetFact.factId)
      if (reported === undefined || reported.patientId !== subject.patientId) {
        throw new ClinicalFactLedgerError('CLINICAL_FACT_SUBJECT_MISMATCH', '事实不属于本患者', 422)
      }
      if (origin === 'standalone' && reported.sourceSystemId === 'clinmesh-ambient-scribe'
        && reported.itemCode.system === 'urn:clinmesh:ambient-scribe' && reported.itemCode.code === 'exam') {
        throw new ClinicalFactLedgerError('PHYSICAL_EXAM_SOURCE_NOT_ALLOWED', '请在病历查体字段核对原句后采纳', 422)
      }
      this.#assertSubjectBinding(context, reported.subjectKind, reported.subjectId, reported.patientId)
      if (this.#accessJudgment === undefined) throw new ClinicalFactLedgerError('ROLE_NOT_ALLOWED', '访问裁决未就绪', 403)
      this.#accessJudgment.assertSubjectWrite(context, {
        subjectKind: reported.subjectKind, subjectId: reported.subjectId, patientId: reported.patientId,
      })
      if (reported.subjectKind !== subject.kind || reported.subjectId !== subject.id) {
        throw new ClinicalFactLedgerError('CLINICAL_FACT_SUBJECT_MISMATCH', '事实不属于请求主体', 422)
      }
    }
    if (
      body.expectedSourceVersion !== undefined
      && body.expectedSourceVersion !== targetFact.provenance.recordVersion
    ) {
      throw new ClinicalFactLedgerError(
        'CLINICAL_FACT_VERSION_CONFLICT',
        `Clinical fact ${body.factId} expected source version ${body.expectedSourceVersion}, actual ${targetFact.provenance.recordVersion}`,
        409,
      )
    }

    const verificationId = uuidv7()
    const decision = body.decision ?? 'verified'
    const sourceReference = targetFact.provenance.recordType === 'ClinicalReportedFact' || targetFact.provenance.recordId.includes('/')
      ? targetFact.provenance.recordId
      : `${targetFact.provenance.recordType}/${targetFact.provenance.recordId}`

    this.#evidence.insertClinicalFactVerification(context, {
      actorId: context.actorId,
      decision,
      factId: targetFact.factId,
      itemCode: targetFact.itemCode.code,
      note: body.note ?? null,
      patientId: subject.patientId,
      practitionerId: context.practitionerId ?? null,
      practitionerRoleId: context.practitionerRoleId ?? null,
      sourceReference,
      sourceVersion: targetFact.provenance.recordVersion,
      subjectId: subject.id,
      subjectKind: subject.kind,
      verificationId,
      verifiedAt: now,
    })

    const refreshedLedger = this.buildInternalLedger(context, subject, {
      asOf: now,
      includeSuperseded: false,
    })
    const refreshedFact = refreshedLedger.facts.find(f => f.factId === targetFact.factId) ?? targetFact

    const verification: ClinicalFactVerificationRecord = {
      verificationId,
      subjectKind: subject.kind,
      subjectId: subject.id,
      patientId: subject.patientId,
      factId: targetFact.factId,
      itemCode: targetFact.itemCode.code,
      sourceReference,
      sourceVersion: targetFact.provenance.recordVersion,
      decision,
      note: body.note ?? null,
      verifiedAt: now,
      verifiedByActorId: context.actorId,
      verifiedByPractitionerId: context.practitionerId ?? null,
      verifiedByPractitionerRoleId: context.practitionerRoleId ?? null,
    }

    return {
      data: {
        verification,
        fact: refreshedFact,
      },
      effects: [
        {
          kind: 'created' as const,
          reference: `ClinicalFactVerification/${verificationId}`,
          versionId: '1',
        },
      ],
      warnings: [],
    }
  }

  canMemoizePreviewReads(): boolean {
    return this.#externalEvidenceSource.provider === 'internal'
  }

  buildInternalLedger(
    context: ActorContext,
    subject: { kind: ClinicalFactSubjectKind; id: string; patientId: string },
    options?: ClinicalFactLedgerQueryOptions & { asOf: string },
  ): ClinicalFactLedger {
    const asOf = options?.asOf ?? new Date().toISOString()
    if (!this.canMemoizePreviewReads()) {
      return this.#buildInternalLedger(context, subject, { ...options, asOf })
    }
    return this.#commands.memoizePreviewRead(this, JSON.stringify(['ledger', context, subject, options, asOf]),
      () => this.#buildInternalLedger(context, subject, { ...options, asOf }))
  }

  #buildInternalLedger(
    context: ActorContext,
    subject: { kind: ClinicalFactSubjectKind; id: string; patientId: string },
    options: ClinicalFactLedgerQueryOptions & { asOf: string },
  ): ClinicalFactLedger {
    const asOf = options.asOf
    const patientResource = this.#safeReadPatient(context, subject.patientId)
    const rawGender = typeof patientResource?.['gender'] === 'string' ? patientResource['gender'] : undefined
    const parsedGender = patientSexSchema.safeParse(rawGender)
    const patientSex = parsedGender.success ? parsedGender.data : null

    const externalEvidence = this.#queryExternalEvidenceForSubject(context, subject, asOf)
    const serviceRequests = this.#searchAllFhirIdsForPatient(context, 'ServiceRequest', subject.patientId)
    const localCandidates = this.#loadLocalFhirCandidates(context, subject.patientId, serviceRequests, asOf, externalEvidence)
    const orderedCandidates = this.#loadOrderedWorkupAndProcedureCandidates(context, subject.patientId, asOf, serviceRequests)
    const encounterContextCandidates = this.#loadDischargeAndEncounterContextCandidates(context, subject, asOf)
    const visibleCandidates = this.#transcribeVisibleHistoryRecords(externalEvidence)
    const bedsideCandidates = this.#loadBedsideQuestionnaireCandidates(context, subject.patientId)
    const evidence = this.#evidence.listPatientFactEvidence(context, subject.patientId)
    const verifications = this.#mapClinicianVerifications(evidence.verifications)
    // Recheck the current source on every projection, including patient-wide reads.
    // Archive, replacement and a later supplement cannot inherit a clinician's verification.
    const originals = new Map<string, boolean>()
    const reportedFacts = evidence.reportedFacts.filter(fact => {
      if (fact.sourceSystemId !== 'clinmesh-external-manual-entry' || !fact.sourceReference.startsWith('DocumentReference/')) return true
      if (fact.sourceVersion !== '1') return false
      const id = fact.sourceReference.slice('DocumentReference/'.length)
      if (!originals.has(id)) {
        const documents = this.#documents.list({ workspaceId: context.workspaceId, epoch: context.epoch, patientId: subject.patientId })
        const row = documents.find(item => item.document_id === id)
        originals.set(id, !!row && row.expires_at > Date.now() && !documents.some(item => item.supplements === id)
          && matchesOriginal(row, this.#fhir.tryRead(context, 'DocumentReference', id), subject.patientId, 1))
      }
      return originals.get(id)
    })

    const baseCandidates = this.#applyApprovedExactConceptMappings(
      context,
      [
        ...localCandidates,
        ...orderedCandidates,
        ...encounterContextCandidates,
        ...visibleCandidates,
        ...bedsideCandidates,
        ...reportedFacts.map(fact => applyApprovedExactConceptMappingToCandidate({
          factId: fact.reportedFactId, category: fact.category, itemCode: fact.itemCode, value: fact.value,
          method: null, specimenOrSite: null, orderedAt: null, effectiveAt: fact.effectiveAt,
          reportedAt: fact.registeredAt, ingestedAt: fact.registeredAt,
          provenance: { recordType: 'ClinicalReportedFact', recordId: fact.sourceReference,
            recordVersion: fact.sourceVersion, sourceSystemId: fact.sourceSystemId,
            reportedFact: { subjectKind: fact.subjectKind, subjectId: fact.subjectId, sourceItemKey: fact.sourceItemKey,
              registeredByActorId: fact.registeredByActorId, registeredAt: fact.registeredAt } },
          institutionScope: fact.institutionScope, recordStatus: 'final' as const, presence: fact.presence,
          supersedesFactId: fact.supersedesReportedFactId, verificationStatus: 'provisional' as const,
          mappingVersion: DEFAULT_CLINICAL_FACT_MAPPING_VERSION,
          ...(typeof fact.value.normalizedValue === 'object' && fact.value.normalizedValue !== null && 'unit' in fact.value.normalizedValue
            ? { sourceQuantityForQc: { numericValue: fact.value.normalizedValue.value, rawUnit: fact.value.normalizedValue.unit } } : {}),
        }, { mappingVersion: DEFAULT_CLINICAL_FACT_MAPPING_VERSION, targetConceptCode: resolveCanonicalItemCode(fact.itemCode.code) })),
      ],
      asOf,
    )
    const evaluationUnfiltered = {
      hospitalId: DEFAULT_CLINICAL_FACT_HOSPITAL_ID,
      patientId: subject.patientId,
      patientSex,
      subjectKind: subject.kind,
      subjectId: subject.id,
      evaluatedAsOf: asOf,
      includeSuperseded: options?.includeSuperseded ?? false,
      candidates: baseCandidates,
      verifications,
    }
    const filterProps = {
      ...(options?.itemCodes ? { filterItemCodes: options.itemCodes } : {}),
      ...(options?.categories ? { filterCategories: options.categories } : {}),
    }

    if (this.#activePromptsResolver === undefined) {
      return evaluateClinicalFactLedger({ ...evaluationUnfiltered, ...filterProps })
    }

    const baseLedger = evaluateClinicalFactLedger(evaluationUnfiltered)
    const promptItems = this.#activePromptsResolver(context as ActorContext, subject, baseLedger, asOf)
    if (promptItems.length === 0) {
      return evaluateClinicalFactLedger({ ...evaluationUnfiltered, ...filterProps })
    }

    const recordedCodes = new Set(
      baseLedger.facts
        .filter(c => c.category === 'bedside-questionnaire')
        .map(c => normalizeBedsideItemCode(c.itemCode.code)),
    )
    const unaskedCandidates = synthesizeUnaskedQuestionnaireCandidates({
      evaluatedAt: asOf,
      items: promptItems,
      recordedCodes,
      subjectId: subject.id,
      subjectKind: subject.kind,
    })
    if (unaskedCandidates.length === 0) {
      return evaluateClinicalFactLedger({ ...evaluationUnfiltered, ...filterProps })
    }

    return evaluateClinicalFactLedger({
      ...evaluationUnfiltered,
      ...filterProps,
      candidates: [...baseCandidates, ...unaskedCandidates],
    })
  }

  /** 按历史 `asOf` 时点检索患者所有有效已确认药物过敏编码（Zod 校验 + 游标分页，Fail-Closed 拦截未来或异常时间戳版本）。 */
  activeMedicationAllergyCodesAt(
    context: RepositoryContext,
    patientId: string,
    asOf: string,
  ): Set<string> {
    const historyRows = this.#readPort !== undefined
      ? this.#readPort.listPatientAllergyHistoryRows(context, patientId)
      : this.#fallbackFhirHistoryRows(context, 'AllergyIntolerance', patientId).map(row => ({
          ...row,
          deleted: 0,
        }))

    type AllergyPayload = z.infer<typeof allergyIntoleranceHistoryPayloadSchema>
    const latestByResourceId = new Map<string, { content: AllergyPayload; deleted: boolean }>()
    const firstRecordedByResourceId = new Map<string, string | undefined>()
    const seenResourceIds = new Set<string>()
    for (const row of historyRows) {
      seenResourceIds.add(row.resource_id)
      const parsed = allergyIntoleranceHistoryPayloadSchema.parse(JSON.parse(row.content_json) as unknown)
      const recordedDate = parsed.recordedDate
      if (!firstRecordedByResourceId.has(row.resource_id)) {
        firstRecordedByResourceId.set(row.resource_id, recordedDate)
      }
      const recordedChanged = row.version_id > 1
        && recordedDate !== undefined
        && recordedDate !== firstRecordedByResourceId.get(row.resource_id)
      const effectiveTimestamp = (row.version_id === 1 || recordedChanged) && recordedDate !== undefined
        ? recordedDate
        : row.last_updated
      if (!isAtOrBeforeCutoff(effectiveTimestamp, asOf)) {
        continue
      }
      latestByResourceId.set(row.resource_id, {
        content: parsed,
        deleted: row.deleted === 1,
      })
    }

    for (const entry of this.#searchAllFhirIdsForPatient(context, 'AllergyIntolerance', patientId)) {
      if (seenResourceIds.has(entry.id)) continue
      const parsed = allergyIntoleranceHistoryPayloadSchema.parse(entry.resource)
      const effectiveTimestamp = parsed.recordedDate ?? parsed.meta?.lastUpdated
      if (!isAtOrBeforeCutoff(effectiveTimestamp, asOf)) {
        continue
      }
      latestByResourceId.set(entry.id, { content: parsed, deleted: false })
    }

    const extractStatusCode = (concept: z.infer<typeof fhirCodeableConceptSchema> | undefined): string | undefined => (
      concept?.coding?.find(candidate => typeof candidate.code === 'string')?.code
    )

    const codes = new Set<string>()
    for (const entry of latestByResourceId.values()) {
      if (entry.deleted) continue
      if (!(entry.content.category?.includes('medication') ?? false)) continue
      if (extractStatusCode(entry.content.clinicalStatus) !== 'active') continue
      if (extractStatusCode(entry.content.verificationStatus) !== 'confirmed') continue
      for (const candidate of entry.content.code?.coding ?? []) {
        if (typeof candidate.code === 'string') {
          codes.add(candidate.code)
        }
      }
    }
    return codes
  }

  #safeReadPatient(context: RepositoryContext, patientId: string): Record<string, unknown> | null {
    try {
      return this.#fhir.read(context, 'Patient', patientId) as Record<string, unknown>
    } catch {
      return null
    }
  }

  #searchAllFhirIdsForPatient(
    context: RepositoryContext,
    resourceType: Parameters<FhirRepository['search']>[1],
    patientId: string,
  ): Array<{ id: string; resource: Record<string, unknown> }> {
    const results: Array<{ id: string; resource: Record<string, unknown> }> = []
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    while (true) {
      const params = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
      if (cursor) params.set('_cursor', cursor)
      const bundle = this.#fhir.search(context, resourceType, params)
      for (const res of bundle.resources) {
        const record = res as Record<string, unknown>
        if (typeof record['id'] === 'string') {
          results.push({ id: record['id'], resource: record })
        }
      }
      const nextCursor = bundle.nextCursor
      if (!nextCursor) break
      if (seenCursors.has(nextCursor)) {
        throw new Error(`Repeated FHIR search cursor detected for ${resourceType} (${patientId})`)
      }
      seenCursors.add(nextCursor)
      cursor = nextCursor
    }
    return results
  }

  #resourceBelongsToPatient(resource: Record<string, unknown>, patientRef: string): boolean {
    const subject = resource['subject']
    if (typeof subject === 'object' && subject !== null && (subject as { reference?: unknown }).reference === patientRef) {
      return true
    }
    const patient = resource['patient']
    if (typeof patient === 'object' && patient !== null && (patient as { reference?: unknown }).reference === patientRef) {
      return true
    }
    return false
  }

  #fallbackFhirHistoryRows(
    context: RepositoryContext,
    resourceType: Parameters<FhirRepository['search']>[1],
    patientId: string,
  ): Array<{
    readonly content_json: string
    readonly last_updated: string
    readonly resource_id: string
    readonly version_id: number
  }> {
    const entries = this.#searchAllFhirIdsForPatient(context, resourceType, patientId)
      .sort((a, b) => a.id.localeCompare(b.id))
    const rows: Array<{
      readonly content_json: string
      readonly last_updated: string
      readonly resource_id: string
      readonly version_id: number
    }> = []
    for (const entry of entries) {
      const versions = this.#fhir.history(context, resourceType, entry.id).toReversed()
      for (const version of versions) {
        const versionNum = Number.parseInt(version.meta?.versionId ?? '1', 10)
        rows.push({
          content_json: JSON.stringify(version),
          last_updated: version.meta?.lastUpdated ?? '',
          resource_id: entry.id,
          version_id: Number.isFinite(versionNum) && versionNum > 0 ? versionNum : 1,
        })
      }
    }
    return rows
  }

  #loadFhirHistoryForPatient(
    context: RepositoryContext,
    resourceType: Parameters<FhirRepository['search']>[1],
    patientId: string,
  ): Record<string, unknown>[] {
    const read = () => this.#readPatientHistory(context, resourceType, patientId)
    return this.canMemoizePreviewReads() && this.#readPort !== undefined
      ? this.#commands.memoizePreviewFhirHistory(context, patientId, resourceType, read)
      : read()
  }

  #readPatientHistory(
    context: RepositoryContext,
    resourceType: Parameters<FhirRepository['search']>[1],
    patientId: string,
  ): Record<string, unknown>[] {
    const patientRef = `Patient/${patientId}`
    const historyRows = this.#readPort !== undefined
      ? this.#readPort.listActivePatientFhirHistoryRows(context, resourceType, patientId)
      : this.#fallbackFhirHistoryRows(context, resourceType, patientId)

    const resources: Record<string, unknown>[] = []
    const seenResourceIds = new Set<string>()
    for (const row of historyRows) {
      const parsed = fhirResourceSchema.parse(JSON.parse(row.content_json))
      if (!this.#resourceBelongsToPatient(parsed as Record<string, unknown>, patientRef)) {
        continue
      }
      seenResourceIds.add(row.resource_id)
      const existingMeta = parsed.meta
      resources.push({
        ...parsed,
        meta: {
          ...existingMeta,
          versionId: String(row.version_id),
          lastUpdated: existingMeta?.lastUpdated ?? row.last_updated,
        },
      })
    }

    // Fallback for any current FHIR resource lacking a fhir_history row
    for (const entry of this.#searchAllFhirIdsForPatient(context, resourceType, patientId)) {
      if (seenResourceIds.has(entry.id)) continue
      if (!this.#resourceBelongsToPatient(entry.resource, patientRef)) continue
      resources.push(entry.resource)
    }
    return resources
  }

  #loadLocalFhirCandidates(
    context: RepositoryContext,
    patientId: string,
    serviceRequests: readonly { id: string; resource: Record<string, unknown> }[],
    asOf?: string,
    prefetchedExternalEvidence?: ExternalEvidenceQueryResult,
  ): TranscribedClinicalFactCandidate[] {
    const rawObservations = this.#loadFhirHistoryForPatient(context, 'Observation', patientId) as unknown as FhirObservationLike[]
    const eligibleIngested = prefetchedExternalEvidence === undefined
      ? this.listEligibleIngestedObservations(context, patientId, asOf)
      : prefetchedExternalEvidence.status === 'ready'
        ? this.#filterEligibleIngestedObservations(prefetchedExternalEvidence.ingestedObservations, asOf)
        : []
    const eligibleKeys = new Set(
      eligibleIngested.map(entry => observationVersionKey(entry.observation.id, entry.observation.meta?.versionId)),
    )
    const allIngestedKeys = asOf !== undefined
      ? this.#listAllIngestedObservationVersionKeys(context, patientId)
      : undefined
    const observations = allIngestedKeys === undefined
      ? [...rawObservations]
      : rawObservations.filter(obs => {
          const key = observationVersionKey(obs.id, obs.meta?.versionId)
          return !allIngestedKeys.has(key) || eligibleKeys.has(key)
        })
    const diagnosticReports = this.#loadFhirHistoryForPatient(context, 'DiagnosticReport', patientId) as unknown as FhirDiagnosticReportLike[]
    const conditions = this.#loadFhirHistoryForPatient(context, 'Condition', patientId) as unknown as FhirConditionLike[]
    const allergyIntolerances = this.#loadFhirHistoryForPatient(context, 'AllergyIntolerance', patientId) as unknown as FhirAllergyIntoleranceLike[]
    const medicationRequests = this.#loadFhirHistoryForPatient(context, 'MedicationRequest', patientId)
    const medicationAdmins = this.#loadFhirHistoryForPatient(context, 'MedicationAdministration', patientId)
    const medicationDispenses = this.#loadFhirHistoryForPatient(context, 'MedicationDispense', patientId)
    const procedures = this.#loadFhirHistoryForPatient(context, 'Procedure', patientId) as unknown as FhirProcedureLike[]

    const orderedAtByObservationId: Record<string, string> = {}
    const orderedAtByReportId: Record<string, string> = {}
    const orderedAtByRequestRef: Record<string, string> = {}
    const sourceSystemIdByObservationId: Record<string, string> = {}
    const ingestedAtByObservationId: Record<string, string> = {}

    const existingObsVersionKeys = new Set(
      observations.map(obs => observationVersionKey(obs.id, obs.meta?.versionId)),
    )
    for (const entry of eligibleIngested) {
      const obsId = entry.observation.id
      const obsVer = entry.observation.meta?.versionId ?? '1'
      const versionKey = observationVersionKey(obsId, obsVer)
      if (!existingObsVersionKeys.has(versionKey)) {
        observations.push(entry.observation)
        existingObsVersionKeys.add(versionKey)
      }
      const existingIngestedAt = ingestedAtByObservationId[versionKey]
      const existingMs = parseIsoTimestampMs(existingIngestedAt)
      const candidateMs = parseIsoTimestampMs(entry.ingestedAt)
      const isEarlier = existingIngestedAt === undefined
        || (candidateMs !== null && (existingMs === null || candidateMs < existingMs))
      if (isEarlier) {
        ingestedAtByObservationId[versionKey] = entry.ingestedAt
        sourceSystemIdByObservationId[versionKey] = entry.sourceSystemId
      } else if (sourceSystemIdByObservationId[versionKey] === undefined) {
        sourceSystemIdByObservationId[versionKey] = entry.sourceSystemId
      }
      if (entry.orderedAt && (isEarlier || orderedAtByObservationId[versionKey] === undefined)) {
        orderedAtByObservationId[versionKey] = entry.orderedAt
      }
    }

    for (const sr of serviceRequests) {
      if (typeof sr.resource['authoredOn'] === 'string') {
        orderedAtByRequestRef[`ServiceRequest/${sr.id}`] = sr.resource['authoredOn']
      }
    }

    const labReqRows = this.#readPort?.listPatientLaboratoryRequests(context, patientId) ?? []

    const requestIds: string[] = []
    for (const row of labReqRows) {
      requestIds.push(row.request_id)
      orderedAtByRequestRef[`ServiceRequest/${row.service_request_id}`] = row.authored_at
      if (row.diagnostic_report_id) {
        orderedAtByReportId[row.diagnostic_report_id] = row.authored_at
      }
    }

    const supersedesReportId: Record<string, string> = {}
    if (requestIds.length > 0) {
      const revRows = this.#readPort?.listPatientLaboratoryReportRevisions(context, patientId) ?? []
      for (const rev of revRows) {
        supersedesReportId[rev.diagnostic_report_id] = rev.revision_of_diagnostic_report_id
        const authored = labReqRows.find(r => r.request_id === rev.request_id)?.authored_at
        if (authored) orderedAtByReportId[rev.diagnostic_report_id] = authored
      }
    }

    const supersedesReportVersionKey: Record<string, string> = {}
    const sourceSystemIdByReportKey: Record<string, string> = {}
    const ingestedAtByReportKey: Record<string, string> = {}
    const institutionScopeByReportKey: Record<string, 'local' | 'external'> = {}
    if (diagnosticReports.length > 0) {
      const receiptRows = this.#evidence.listExternalReportReceiptsByPatient(context, patientId)
      const receiptById = new Map(receiptRows.map(row => [row.receipt_id, row]))
      for (const row of receiptRows) {
        const reportKey = diagnosticReportVersionKey(row.diagnostic_report_id, String(row.diagnostic_report_version))
        sourceSystemIdByReportKey[reportKey] = row.source_system
        ingestedAtByReportKey[reportKey] = row.received_at
        institutionScopeByReportKey[reportKey] = row.ingestion_channel === 'external-evidence-source'
          ? 'external'
          : 'local'
        if (row.service_request_id !== null) {
          const srOrderedAt = orderedAtByRequestRef[`ServiceRequest/${row.service_request_id}`]
          if (srOrderedAt !== undefined && orderedAtByReportId[row.diagnostic_report_id] === undefined) {
            orderedAtByReportId[row.diagnostic_report_id] = srOrderedAt
          }
        }
        if (row.supersedes_receipt_id !== null) {
          const superseded = receiptById.get(row.supersedes_receipt_id)
          if (superseded !== undefined) {
            supersedesReportVersionKey[reportKey] = diagnosticReportVersionKey(
              superseded.diagnostic_report_id,
              String(superseded.diagnostic_report_version),
            )
          }
        }
      }
    }

    const supersedesObservationId: Record<string, string> = {}
    const vitalRevRows = this.#readPort?.listPatientInpatientVitalRevisions(context, patientId) ?? []
    let prevVitalAdmission: string | null = null
    let prevVitalObsId: string | null = null
    for (const row of vitalRevRows) {
      if (row.admission_id === prevVitalAdmission && prevVitalObsId && prevVitalObsId !== row.observation_id) {
        supersedesObservationId[row.observation_id] = prevVitalObsId
      }
      prevVitalAdmission = row.admission_id
      prevVitalObsId = row.observation_id
    }

    const specimenLabelById: Record<string, string> = {}
    const specimenIds = new Set<string>()
    for (const obs of observations) {
      const ref = obs.specimen?.reference
      if (ref && !obs.specimen?.display) {
        specimenIds.add(ref.replace(/^Specimen\//, ''))
      }
    }
    for (const report of diagnosticReports) {
      for (const spec of report.specimen ?? []) {
        if (spec.reference && !spec.display) {
          specimenIds.add(spec.reference.replace(/^Specimen\//, ''))
        }
      }
    }
    for (const [specimenId, resource] of this.#fhir.readSpecimensForLabels(context, [...specimenIds])) {
      const specimen = resource as { type?: { text?: string; coding?: Array<{ display?: string }> } }
      const label = specimen.type?.text ?? specimen.type?.coding?.[0]?.display
      if (label) specimenLabelById[specimenId] = label
    }

    const ecgRows = diagnosticReports.length === 0 ? [] : this.#readPort?.listPatientEcgExaminationReports?.(context, patientId) ?? []
    const ecgContentByReportId: NonNullable<Parameters<typeof transcribeLocalFhirFacts>[0]['ecgContentByReportId']> = Object.fromEntries(
      ecgRows.flatMap(row => {
        const content = investigationResultContentSchema.safeParse(JSON.parse(row.contentJson))
        return content.success ? [[diagnosticReportVersionKey(row.diagnosticReportId, '1'), { conclusion: content.data.conclusion, leads: content.data.results
          .filter(result => ['st-t-anterior', 'st-t-inferior', 'st-t-lateral'].includes(result.code))
          .map(result => ({ code: result.code, value: typeof result.value === 'string' ? result.value : '', interpretation: result.interpretation })) }]] : []
      }),
    )
    const candidates = transcribeLocalFhirFacts({
      ecgContentByReportId,
      observations,
      diagnosticReports,
      conditions,
      allergyIntolerances,
      medications: this.#resolveMedicationConcepts(context, [...medicationRequests, ...medicationAdmins, ...medicationDispenses]),
      procedures,
      orderedAtByObservationId,
      orderedAtByReportId,
      orderedAtByRequestRef,
      specimenLabelById,
      supersedesObservationId,
      supersedesReportId,
      supersedesReportVersionKey,
      sourceSystemIdByObservationId,
      sourceSystemIdByReportKey,
      ingestedAtByObservationId,
      ingestedAtByReportKey,
      institutionScopeByReportKey,
    })
    const vitalRevisions = new Map(vitalRevRows.map(row => [row.observation_id, row.revision]))
    for (const candidate of candidates) {
      const revision = vitalRevisions.get(candidate.provenance.recordId)
      if (revision !== undefined && candidate.sourceContext !== undefined) candidate.sourceContext.vitalRevision = revision
    }
    return candidates
  }

  /** R5 orders reference Medication/<catalogItemId>; record the catalog drug concept, else the Medication resource code. */
  #resolveMedicationConcepts(context: RepositoryContext, resources: readonly Record<string, unknown>[]): FhirMedicationLike[] {
    const medications = resources.map(resource => ledgerMedicationSchema.parse(resource))
    const ids = new Set<string>()
    for (const medication of medications) {
      const reference = medication.medication?.reference?.reference
      if (medication.medication?.concept === undefined && reference?.startsWith('Medication/')) {
        ids.add(reference.slice('Medication/'.length))
      }
    }
    if (ids.size === 0) return medications
    const concepts = this.#medicationCatalogConcepts(context)
    const missing = [...ids].filter(id => !concepts.has(id))
    for (const [id, resource] of this.#fhir.readBatch(context, 'Medication', missing)) {
      const code = medicationResourceCodeSchema.parse(resource).code
      if (code !== undefined) concepts.set(id, code)
    }
    return medications.map((medication) => {
      const reference = medication.medication?.reference?.reference
      if (medication.medication?.concept !== undefined || !reference?.startsWith('Medication/')) return medication
      const medicationId = reference.slice('Medication/'.length)
      const concept = concepts.get(medicationId)
      return concept === undefined ? medication : { ...medication, medication: { ...medication.medication, concept } }
    })
  }

  #medicationCatalogConcepts(context: RepositoryContext): Map<string, FhirCodeableConceptLike> {
    const concepts = new Map<string, FhirCodeableConceptLike>()
    for (const row of this.#readPort?.listMedicationCatalogItems(context) ?? []) {
      const parsed = catalogDrugConceptConfigSchema.safeParse(JSON.parse(row.config_json))
      const drugConcept = parsed.success ? parsed.data.drugConcept : undefined
      if (drugConcept === undefined) continue
      concepts.set(row.item_id, {
        coding: [{ code: drugConcept.code, display: row.name_zh, system: drugConcept.system }],
        text: row.name_zh,
      })
    }
    return concepts
  }

  #listAllIngestedObservationVersionKeys(context: RepositoryContext, patientId: string): Set<string> {
    const observationJsons = this.#evidence.listIngestedObservationJsonsByPatient(context, patientId)
    const keys = new Set<string>()
    for (const rawJson of observationJsons) {
      const obs = ingestedFhirObservationSchema.parse(JSON.parse(rawJson))
      keys.add(observationVersionKey(obs.id, obs.meta?.versionId))
    }
    return keys
  }

  listEligibleIngestedObservations(
    context: RepositoryContext,
    patientId: string,
    asOf?: string,
  ): ReadonlyArray<{
    observation: FhirObservationLike & {
      referenceRange?: ReadonlyArray<{ low?: { value?: number }; high?: { value?: number } }>
      interpretation?: ReadonlyArray<{ coding?: ReadonlyArray<{ code?: string; display?: string }> }>
    }
    sourceSystemId: string
    ingestedAt: string
    orderedAt: string | null
  }> {
    const queryResult = this.#externalEvidenceSource.queryPatientEvidence({
      context: { workspaceId: context.workspaceId, epoch: context.epoch },
      scope: 'ingested-only',
      subject: { kind: 'patient', id: patientId, patientId },
      ...(asOf === undefined ? {} : { asOf }),
    })
    if (queryResult.status !== 'ready') {
      return []
    }
    return this.#filterEligibleIngestedObservations(queryResult.ingestedObservations, asOf)
  }

  #filterEligibleIngestedObservations(
    rows: readonly ExternalIngestedObservationRecord[],
    asOf?: string,
  ): ReadonlyArray<{
    observation: FhirObservationLike & {
      referenceRange?: ReadonlyArray<{ low?: { value?: number }; high?: { value?: number } }>
      interpretation?: ReadonlyArray<{ coding?: ReadonlyArray<{ code?: string; display?: string }> }>
    }
    sourceSystemId: string
    ingestedAt: string
    orderedAt: string | null
  }> {
    type EligibleEntry = {
      observation: FhirObservationLike & {
        referenceRange?: ReadonlyArray<{ low?: { value?: number }; high?: { value?: number } }>
        interpretation?: ReadonlyArray<{ coding?: ReadonlyArray<{ code?: string; display?: string }> }>
      }
      sourceSystemId: string
      ingestedAt: string
      orderedAt: string | null
    }
    const dedupedByProvenanceId = new Map<string, { entry: EligibleEntry; ingestedMs: number; recordId: string }>()
    for (const row of rows) {
      if (asOf !== undefined) {
        const ingestedEligible = isAtOrBeforeCutoff(row.ingestedAt, asOf)
        const batchCompletedEligible = isAtOrBeforeCutoff(row.completedAt, asOf)
        const quarantineEligible = row.resolutionStatus === 'confirmed-merged'
          ? isAtOrBeforeCutoff(row.resolvedAt, asOf)
          : isAtOrBeforeCutoff(row.quarantineCreatedAt, asOf)
        if (!ingestedEligible || !batchCompletedEligible || !quarantineEligible) {
          continue
        }
      }
      const obs = ingestedFhirObservationSchema.parse(
        JSON.parse(row.fhirObservationJson),
      ) as unknown as EligibleEntry['observation']
      const prov = ingestedProvenancePayloadSchema.parse(JSON.parse(row.provenanceJson))
      const ingestedAt = row.ingestedAt
      const ingestedMs = parseIsoTimestampMs(ingestedAt) ?? Number.NaN
      const orderedAt = prov.orderedAt ?? null
      const existing = dedupedByProvenanceId.get(prov.id)
      if (existing === undefined) {
        dedupedByProvenanceId.set(prov.id, {
          entry: {
            observation: obs,
            sourceSystemId: row.sourceSystemId,
            ingestedAt,
            orderedAt,
          },
          ingestedMs,
          recordId: row.ingestionRecordId,
        })
      } else {
        const isEarlier = !Number.isNaN(ingestedMs)
          && (Number.isNaN(existing.ingestedMs) || ingestedMs < existing.ingestedMs)
        if (isEarlier) {
          existing.entry.ingestedAt = ingestedAt
          existing.ingestedMs = ingestedMs
          if (orderedAt !== null) {
            existing.entry.orderedAt = orderedAt
          }
        } else if (existing.entry.orderedAt === null && orderedAt !== null) {
          existing.entry.orderedAt = orderedAt
        }
      }
    }

    return [...dedupedByProvenanceId.values()]
      .sort((a, b) => {
        if (!Number.isNaN(a.ingestedMs) && !Number.isNaN(b.ingestedMs) && a.ingestedMs !== b.ingestedMs) {
          return a.ingestedMs - b.ingestedMs
        }
        return a.recordId.localeCompare(b.recordId)
      })
      .map(item => item.entry)
  }

  #queryExternalEvidenceForSubject(
    context: ActorContext,
    subject: { kind: ClinicalFactSubjectKind; id: string; patientId: string },
    asOf?: string,
  ): ExternalEvidenceQueryResult {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    let includeVisibleHistory = true
    let sourceCaseId: string | undefined
    let revisitSourceCaseId: string | undefined

    if (subject.kind === 'outpatient') {
      if (this.#outpatientSubjectResolver !== undefined) {
        const outpatientSubject = this.#outpatientSubjectResolver.resolveOutpatientSubject(scope, subject.id)
        if (outpatientSubject === undefined || outpatientSubject.patientId !== subject.patientId) {
          includeVisibleHistory = false
        } else {
          revisitSourceCaseId = outpatientSubject.revisitSourceCaseId
        }
      } else {
        const readPatientId = this.#readPort?.findOutpatientCasePatientId(scope, subject.id)
        if (readPatientId === undefined || readPatientId !== subject.patientId) {
          includeVisibleHistory = false
        } else {
          revisitSourceCaseId = this.#readPort?.findOutpatientCaseSourceId?.(scope, subject.id)
        }
      }
    } else if (subject.kind === 'inpatient') {
      sourceCaseId = this.#inpatientSubjectResolver?.resolveInpatientSubject(scope, subject.id)?.sourceCaseId
        ?? this.#readPort?.findInpatientAdmissionSourceCaseId(scope, subject.id)
    }

    return this.#externalEvidenceSource.queryPatientEvidence({
      context: scope,
      scope: includeVisibleHistory ? 'all' : 'ingested-only',
      subject: {
        kind: subject.kind,
        id: subject.id,
        patientId: subject.patientId,
        ...(sourceCaseId === undefined ? {} : { sourceCaseId }),
        ...(revisitSourceCaseId === undefined ? {} : { revisitSourceCaseId }),
      },
      ...(asOf === undefined ? {} : { asOf }),
    })
  }

  #transcribeVisibleHistoryRecords(
    queryResult: ExternalEvidenceQueryResult,
  ): TranscribedClinicalFactCandidate[] {
    if (queryResult.status !== 'ready' || queryResult.visibleHistoryRecords.length === 0) {
      return []
    }

    return transcribeVisibleSourceHistoryFacts({
      entries: queryResult.visibleHistoryRecords.map(entry => ({
        entryId: entry.entryId,
        sourceReference: entry.sourceReference,
        resourceType: entry.resourceType,
        clinicalDate: entry.clinicalDate,
        title: entry.title,
        clinical: entry.clinical,
      })),
    })
  }

  #loadOrderedWorkupAndProcedureCandidates(
    context: RepositoryContext,
    patientId: string,
    asOf: string,
    srList: readonly { id: string; resource: Record<string, unknown> }[],
  ): TranscribedClinicalFactCandidate[] {
    const candidates: TranscribedClinicalFactCandidate[] = []
    const emittedRequestKeys = new Set<string>()
    const closedServiceRequestIds = new Set(
      this.#readPort?.listClosedLabServiceRequestIds(context, patientId, asOf) ?? [],
    )

    const pushRequestCandidate = (input: {
      category: 'laboratory' | 'examination' | 'procedure'
      code: string
      display: string
      effectiveAt: string
      recordId: string
      system: string
    }) => {
      const dedupKey = `${input.recordId}:${input.code}`
      if (emittedRequestKeys.has(dedupKey)) return
      emittedRequestKeys.add(dedupKey)
      candidates.push({
        category: input.category,
        effectiveAt: input.effectiveAt,
        factId: `his-fhir:ServiceRequest:${input.recordId}:1:${input.code}`,
        ingestedAt: input.effectiveAt,
        institutionScope: 'local',
        itemCode: {
          code: input.code,
          display: input.display,
          system: input.system,
        },
        mappingVersion: 'clinmesh-fact-map-v1',
        method: null,
        orderedAt: input.effectiveAt,
        presence: 'present',
        provenance: {
          recordId: input.recordId,
          recordType: 'ServiceRequest',
          recordVersion: '1',
          sourceSystemId: 'clinmesh-his-fhir',
        },
        recordStatus: 'final',
        reportedAt: null,
        specimenOrSite: null,
        supersedesFactId: null,
        value: {
          normalizedValue: {
            code: input.code,
            display: input.display,
            system: input.system,
          },
          rawText: `已开立${input.display}`,
        },
        verificationStatus: 'provisional',
      })
    }

    for (const sr of srList) {
      const parsed = z.object({
        authoredOn: z.string().optional(),
        category: z.array(z.object({
          coding: z.array(z.object({ code: z.string().optional(), display: z.string().optional(), system: z.string().optional() }).loose()).optional(),
          text: z.string().optional(),
        }).loose()).optional(),
        code: z.object({
          coding: z.array(z.object({ code: z.string().optional(), display: z.string().optional(), system: z.string().optional() }).loose()).optional(),
          concept: z.object({
            coding: z.array(z.object({ code: z.string().optional(), display: z.string().optional(), system: z.string().optional() }).loose()).optional(),
            text: z.string().optional(),
          }).loose().optional(),
          text: z.string().optional(),
        }).loose().optional(),
        id: z.string().min(1),
        meta: z.object({ lastUpdated: z.string().optional() }).loose().optional(),
        status: z.string().optional(),
      }).loose().safeParse(sr.resource)
      if (!parsed.success || parsed.data.status !== 'active' || closedServiceRequestIds.has(parsed.data.id)) continue
      const authoredAt = parsed.data.authoredOn ?? parsed.data.meta?.lastUpdated ?? asOf
      const codings = [
        ...(parsed.data.code?.concept?.coding ?? []),
        ...(parsed.data.code?.coding ?? []),
      ].filter((c): c is { code: string; display?: string; system?: string } => typeof c.code === 'string' && c.code.length > 0)
      if (codings.length > 0) {
        const preferredCoding =
          codings.find(c => resolveCanonicalItemCode(c.code) !== c.code)
          ?? codings.find(c => /loinc\.org|wst-886|laboratory-panel-cn|reference/.test(c.system ?? ''))
          ?? codings[0]!
        const canonicalCode = resolveCanonicalItemCode(preferredCoding.code)
        const categoryText = (parsed.data.category ?? [])
          .flatMap(cat => [cat.text, ...(cat.coding ?? []).flatMap(c => [c.code, c.display, c.system])])
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        const systemText = codings.map(c => c.system ?? '').join(' ').toLowerCase()
        const vocabNode = PUBLIC_CONCEPT_VOCABULARY.nodes.find(
          node => node.code === canonicalCode || codings.some(c => node.code === c.code || (node.synonyms ?? []).includes(c.code)),
        )
        const vocabCategory: 'laboratory' | 'examination' | 'procedure' | undefined =
          vocabNode?.domain === 'examination' || vocabNode?.domain === 'procedure' || vocabNode?.domain === 'laboratory'
            ? vocabNode.domain
            : undefined
        const inferredCategory: 'laboratory' | 'examination' | 'procedure' =
          /363679005|imaging|examination/.test(categoryText) || /examination-service|imaging-service/.test(systemText)
            ? 'examination'
            : /surgical|procedure|387713003/.test(categoryText) || /surgery|procedure|icd-9-cm/.test(systemText)
              ? 'procedure'
              : /laboratory/.test(categoryText) || /laboratory-service/.test(systemText)
                ? 'laboratory'
                : vocabCategory ?? 'laboratory'
        const itemDisplay = preferredCoding.display ?? parsed.data.code?.concept?.text ?? parsed.data.code?.text ?? canonicalCode
        pushRequestCandidate({
          category: inferredCategory,
          code: canonicalCode,
          display: itemDisplay,
          effectiveAt: authoredAt,
          recordId: parsed.data.id,
          system: preferredCoding.system ?? 'urn:clinmesh:order',
        })
      }
    }

    // Also project active laboratory panel component codes from frozen service snapshots so panel orders satisfy rule-out checks.
    const activePanelRows = this.#readPort?.listActiveLaboratoryPanelSnapshots(context, patientId) ?? []
    const panelSnapshotSchema = z.object({
      reportDefinition: z.object({
        results: z.array(z.object({
          referenceConcept: z.object({
            code: z.string().min(1),
            display: z.string().optional(),
            system: z.string().optional(),
          }).loose().optional(),
        }).loose()).optional(),
      }).loose().optional(),
    }).loose()
    for (const row of activePanelRows) {
      if (closedServiceRequestIds.has(row.service_request_id) || !isAtOrBeforeCutoff(row.authored_at, asOf)) continue
      const parsedSnapshot = panelSnapshotSchema.safeParse(JSON.parse(row.service_snapshot_json) as unknown)
      if (!parsedSnapshot.success) continue
      const compCategory: 'laboratory' | 'examination' = row.request_kind === 'examination' || row.request_kind === 'imaging'
        ? 'examination'
        : 'laboratory'
      for (const comp of parsedSnapshot.data.reportDefinition?.results ?? []) {
        const refConcept = comp.referenceConcept
        if (!refConcept) continue
        const canonicalCode = resolveCanonicalItemCode(refConcept.code)
        pushRequestCandidate({
          category: compCategory,
          code: canonicalCode,
          display: refConcept.display ?? canonicalCode,
          effectiveAt: row.authored_at,
          recordId: row.service_request_id,
          system: refConcept.system ?? 'http://loinc.org',
        })
      }
    }

    const plannedSurgeries = this.#readPort?.listPlannedInpatientSurgeries(context, patientId) ?? []
    for (const row of plannedSurgeries) {
      const proc = z.object({
        coding: z.object({ code: z.string(), display: z.string(), system: z.string() }).optional(),
        code: z.string().optional(),
        display: z.string().optional(),
        system: z.string().optional(),
      }).loose().safeParse(JSON.parse(row.planned_procedure_json))
      if (!proc.success) continue
      const code = proc.data.coding?.code ?? proc.data.code
      const display = proc.data.coding?.display ?? proc.data.display ?? '计划手术'
      const system = proc.data.coding?.system ?? proc.data.system ?? 'urn:clinmesh:procedure'
      if (code !== undefined && code.trim().length > 0) {
        pushRequestCandidate({
          category: 'procedure',
          code: code.trim(),
          display,
          effectiveAt: row.requested_at,
          recordId: row.request_id,
          system,
        })
      }
    }

    return candidates
  }

  #loadDischargeAndEncounterContextCandidates(
    context: RepositoryContext,
    subject: { kind: ClinicalFactSubjectKind; id: string; patientId: string },
    asOf: string,
  ): TranscribedClinicalFactCandidate[] {
    const candidates: TranscribedClinicalFactCandidate[] = []

    const dischargeRows = this.#readPort?.listEffectiveInpatientDischarges(context, subject.patientId, asOf) ?? []
    for (const row of dischargeRows) {
      candidates.push({
        category: 'procedure',
        effectiveAt: row.virtual_time,
        factId: `his-fhir:DischargeEvent:${row.event_id}:1:18842-5`,
        ingestedAt: row.virtual_time,
        institutionScope: 'local',
        itemCode: {
          code: '18842-5',
          display: '住院出院时间/出院小结',
          system: 'http://loinc.org',
        },
        mappingVersion: 'clinmesh-fact-map-v1',
        method: null,
        orderedAt: null,
        presence: 'present',
        provenance: {
          recordId: row.event_id,
          recordType: 'DischargeEvent',
          recordVersion: '1',
          sourceSystemId: 'clinmesh-his-fhir',
        },
        recordStatus: 'final',
        reportedAt: row.virtual_time,
        specimenOrSite: null,
        supersedesFactId: null,
        value: {
          normalizedValue: row.virtual_time,
          rawText: `出院时间 ${row.virtual_time}`,
        },
        verificationStatus: 'confirmed',
      })
    }

    if (subject.kind === 'outpatient') {
      const arrivedAt = this.#outpatientSubjectResolver?.resolveOutpatientSubject(context, subject.id)?.arrivedAt
        ?? this.#readPort?.findOutpatientCaseArrivedAt(context, subject.id)
      if (arrivedAt !== undefined) {
        const recordId = `outpatient-encounter-context:${subject.id}`
        candidates.push({
          category: 'procedure',
          effectiveAt: arrivedAt,
          factId: `his-fhir:EncounterContext:${recordId}:1:outpatient-encounter-context`,
          ingestedAt: arrivedAt,
          institutionScope: 'local',
          itemCode: {
            code: 'outpatient-encounter-context',
            display: '当前门诊接诊上下文',
            system: 'urn:clinmesh:encounter-context',
          },
          mappingVersion: 'clinmesh-fact-map-v1',
          method: null,
          orderedAt: null,
          presence: 'present',
          provenance: {
            recordId,
            recordType: 'EncounterContext',
            recordVersion: '1',
            sourceSystemId: 'clinmesh-his-fhir',
          },
          recordStatus: 'final',
          reportedAt: arrivedAt,
          specimenOrSite: null,
          supersedesFactId: null,
          value: {
            normalizedValue: subject.id,
            rawText: `门诊接诊 ${subject.id}`,
          },
          verificationStatus: 'confirmed',
        })
      }
    }

    return candidates
  }

  #loadBedsideQuestionnaireCandidates(
    context: RepositoryContext,
    patientId: string,
  ): TranscribedClinicalFactCandidate[] {
    const typedRevisions = this.#readPort?.listPatientBedsideQuestionnaireRevisions?.(context, patientId)
    if (typedRevisions !== undefined) {
      return typedRevisions.flatMap(revisions => transcribeBedsideQuestionnaireFacts({ revisions }))
    }
    const rows = this.#readPort?.listPatientClinicalRiskAssessments(context, patientId) ?? []

    const byCaseId = new Map<string, Array<(typeof rows)[number]>>()
    for (const row of rows) {
      const list = byCaseId.get(row.case_id)
      if (list) list.push(row)
      else byCaseId.set(row.case_id, [row])
    }

    const answerRows = this.#readPort?.listPatientBedsideQuestionnaireAnswers(context, patientId) ?? []
    const revisionsBySubject = new Map<string, Parameters<typeof transcribeBedsideQuestionnaireFacts>[0]['revisions'][number][]>()
    for (const [caseId, caseRows] of byCaseId) {
      const answerSubject = answerRows.find(row => row.subject_id === caseId && (row.subject_kind === 'outpatient' || row.subject_kind === 'inpatient'))
      const subjectKey = answerSubject === undefined ? `legacy:${caseId}` : `${answerSubject.subject_kind}:${caseId}`
      revisionsBySubject.set(subjectKey, caseRows.map(row => ({
        revisionId: `${caseId}-rev-${row.revision}`,
        revisionNumber: row.revision,
        recordedAt: row.recorded_at,
        observationId: row.observation_id,
        observationVersion: row.observation_version,
        values: clinicalRiskAssessmentValuesSchema.parse(JSON.parse(row.assessment_json)),
      })))
    }
    for (const row of answerRows) {
      const snapshot = bedsideQuestionnaireSnapshotSchema.parse(JSON.parse(row.answers_json))
      const parsedAnswers = snapshot.answers
      const subjectKey = `${row.subject_kind}:${row.subject_id}`
      const revisions = revisionsBySubject.get(subjectKey) ?? []
      revisions.push({
        ...('changedCodes' in snapshot ? { changedCodes: snapshot.changedCodes, riskObservationId: snapshot.riskObservationId, riskWritten: snapshot.riskWritten } : {}),
        extraAnswers: parsedAnswers.map(answer => ({
          code: normalizeBedsideItemCode(answer.code),
          ...(answer.presence === undefined ? {} : { presence: answer.presence }),
          value: answer.booleanValue ?? answer.numberValue ?? answer.textValue ?? null,
        })),
        observationId: `questionnaire-${row.subject_kind}:${row.subject_id}-rev-${row.revision}`,
        observationVersion: String(row.revision),
        recordedAt: row.recorded_at,
        revisionId: `${row.subject_kind}:${row.subject_id}-q-rev-${row.revision}`,
        revisionNumber: row.revision,
      })
      revisionsBySubject.set(subjectKey, revisions)
    }
    return [...revisionsBySubject.values()].flatMap(revisions => transcribeBedsideQuestionnaireFacts({ revisions }))
  }

  #mapClinicianVerifications(rows: readonly ClinicalFactVerificationDbRow[]): ClinicalFactVerificationRecord[] {
    return rows.map(row => ({
      verificationId: row.verification_id,
      subjectKind: row.subject_kind,
      subjectId: row.subject_id,
      patientId: row.patient_id,
      factId: row.fact_id,
      itemCode: row.item_code,
      sourceReference: row.source_reference,
      sourceVersion: row.source_version,
      decision: row.decision,
      note: row.note,
      verifiedAt: row.verified_at,
      verifiedByActorId: row.actor_id,
      verifiedByPractitionerId: row.practitioner_id,
      verifiedByPractitionerRoleId: row.practitioner_role_id,
    }))
  }

  #applyApprovedExactConceptMappings(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    candidates: readonly TranscribedClinicalFactCandidate[],
    asOf: string,
  ): TranscribedClinicalFactCandidate[] {
    if (this.#conceptMappings === undefined || candidates.length === 0) {
      return [...candidates]
    }
    if (this.#conceptMappings.resolveApprovedExactTargets !== undefined) {
      const matches = this.#conceptMappings.resolveApprovedExactTargets(context, {
        asOfDate: asOf,
        queries: candidates.map(candidate => ({
          sourceCode: candidate.itemCode.code,
          ...(candidate.itemCode.system.trim().length > 0 ? { sourceSystem: candidate.itemCode.system } : {}),
        })),
      })
      return candidates.map((candidate, index) => {
        const matched = matches[index]
        if (matched === undefined) {
          return candidate
        }
        return applyApprovedExactConceptMappingToCandidate(candidate, {
          mappingVersion: matched.mappingVersion,
          targetConceptCode: matched.targetConceptCode,
        })
      })
    }
    return candidates.map(candidate => {
      const matched = this.#conceptMappings!.resolveApprovedExactTarget(context, {
        asOfDate: asOf,
        sourceCode: candidate.itemCode.code,
        ...(candidate.itemCode.system.trim().length > 0 ? { sourceSystem: candidate.itemCode.system } : {}),
      })
      if (matched === undefined) {
        return candidate
      }
      return applyApprovedExactConceptMappingToCandidate(candidate, {
        mappingVersion: matched.mappingVersion,
        targetConceptCode: matched.targetConceptCode,
      })
    })
  }
}
