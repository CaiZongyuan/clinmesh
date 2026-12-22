import type { RecordClinicalFactVerificationBody } from '@clinmesh/contracts/clinical-fact-ledger'
import type {
  IngestExternalReportInput,
  ListClinicalFindingLinksQuery,
  ListExternalReportReceiptsQuery,
  RecordClinicalFindingLinkBody,
  RevokeClinicalFindingLinkBody,
} from '@clinmesh/contracts/external-reports'
import type {
  diseasePackCatalogQuerySchema,
  diseasePackToggleBodySchema,
  diseasePackToolAuthorizeBodySchema,
} from '@clinmesh/contracts/disease-pack'
import type {
  adminDiseasePackExamRunInputSchema,
} from '@clinmesh/contracts/disease-pack-exam'
import type {
  confirmIdentityQuarantineMergeBodySchema,
  ingestLocalSourceBatchRequestSchema,
  listIdentityQuarantineQuerySchema,
} from '@clinmesh/contracts/local-source-ingestion'
import type { DiagnosticReportFeedEnvelope } from '@clinmesh/contracts/narrow-ports'
import type { z } from 'zod'
import { ModuleDisabledError, type ActorContext } from '../../../kernel/index.ts'
import type { AccessJudgmentPort } from '../../identity/ports.ts'
import type {
  ClinicalEvidenceFactQueryFilter,
  ClinicalEvidenceInpatientHost,
  ClinicalEvidencePatientFactQueryFilter,
  ClinicalEvidencePort,
  DiseasePackDeclarationContext,
  DiseasePackDeclarationReadPort,
  DiseasePackExamScorerPort,
  DiseasePackGoldenBaselineProvider,
  ExecuteDiseasePackOperatorInput,
  ExternalEvidenceSourcePort,
  ExternalVisibleHistoryReader,
  InpatientSubjectResolverPort,
  OutpatientSubjectResolverPort,
  PrivateClinicalOperator,
} from '../ports.ts'
import type { ClinicalFactLedgerService } from './clinical-fact-ledger-service.ts'
import type { ClinicalFindingLinkService } from './clinical-finding-link-service.ts'
import { createDiseasePackDeclarationReadPort } from './disease-pack-declaration-read-service.ts'
import type { DiseasePackExamService } from './disease-pack-exam-service.ts'
import type { DiseasePackRuntimeService } from './disease-pack-runtime-service.ts'
import type { ExternalReportIngestionService } from './external-report-ingestion-service.ts'
import type { KnowledgePipelineService } from './knowledge-pipeline-service.ts'
import type { KnowledgeSemanticService } from './knowledge-semantic-service.ts'
import type { LocalSourceIngestionService } from './local-source-ingestion-service.ts'

export interface ClinicalEvidenceServiceOptions {
  readonly factLedger: ClinicalFactLedgerService
  readonly localIngestion: LocalSourceIngestionService
  readonly externalReports: ExternalReportIngestionService
  readonly findingLinks: ClinicalFindingLinkService
  readonly diseasePacks: DiseasePackRuntimeService
  readonly diseasePackExam: DiseasePackExamService
  readonly readSubjectBindings?: DiseasePackDeclarationReadPort['readSubjectBindings']
  readonly packDeclarations?: DiseasePackDeclarationReadPort | undefined
  readonly resolveAsOfForContext?: (context: DiseasePackDeclarationContext) => string
  readonly knowledgePipeline: KnowledgePipelineService
  readonly knowledgeSemantics: KnowledgeSemanticService
  readonly externalEvidenceSource: ExternalEvidenceSourcePort
  readonly inpatientHost?: ClinicalEvidenceInpatientHost | undefined
  readonly privateOperators?: readonly PrivateClinicalOperator[] | undefined
  readonly collectPatientDocuments?: (() => void) | undefined
}

/**
 * Facade implementing L2 `ClinicalEvidencePort` over the Clinical Fact Ledger,
 * External Report Ingestion, Cross-Period Finding Links, Disease Pack runtime/exam harness,
 * Local Source Ingestion, and Knowledge Pipeline services.
 */
export class ClinicalEvidenceService implements ClinicalEvidencePort {
  attachDocumentRecognition?: NonNullable<ClinicalEvidencePort['attachDocumentRecognition']>
  attachDocumentRecognizer?: NonNullable<ClinicalEvidencePort['attachDocumentRecognizer']>
  attachPatientMaterialReader?: NonNullable<ClinicalEvidencePort['attachPatientMaterialReader']>
  listVisitAttachments?: NonNullable<ClinicalEvidencePort['listVisitAttachments']>
  submittedMaterials?: NonNullable<ClinicalEvidencePort['submittedMaterials']>
  submitMaterial?: NonNullable<ClinicalEvidencePort['submitMaterial']>
  onExternalDocumentChanged?: NonNullable<ClinicalEvidencePort['onExternalDocumentChanged']>
  readonly factLedger: ClinicalFactLedgerService
  readonly localIngestion: LocalSourceIngestionService
  readonly externalReports: ExternalReportIngestionService
  readonly findingLinks: ClinicalFindingLinkService
  readonly diseasePacks: DiseasePackRuntimeService
  readonly diseasePackExam: DiseasePackExamService
  readonly packDeclarations: DiseasePackDeclarationReadPort
  readonly knowledgePipeline: KnowledgePipelineService
  readonly knowledgeSemantics: KnowledgeSemanticService
  readonly privateOperators: readonly PrivateClinicalOperator[]
  readonly collectPatientDocuments?: (() => void) | undefined
  #externalEvidenceSource: ExternalEvidenceSourcePort
  #inpatientHost: ClinicalEvidenceInpatientHost | undefined

  constructor(options: ClinicalEvidenceServiceOptions) {
    this.factLedger = options.factLedger
    this.localIngestion = options.localIngestion
    this.externalReports = options.externalReports
    this.findingLinks = options.findingLinks
    this.diseasePacks = options.diseasePacks
    this.diseasePackExam = options.diseasePackExam
    this.packDeclarations = options.packDeclarations ?? createDiseasePackDeclarationReadPort({
      readSubjectBindings: options.readSubjectBindings,
      registry: options.diseasePacks.registry,
      listEnabledEffectivePacks: (context, scope) => options.diseasePacks.listEnabledEffectivePacks(context, scope),
      ...(options.resolveAsOfForContext === undefined ? {} : { resolveAsOfForContext: options.resolveAsOfForContext }),
      resolvePackVocabularyForContext: (context, effective) => (
        options.diseasePacks.resolvePackVocabularyForContext(context, effective)
      ),
    })
    this.knowledgePipeline = options.knowledgePipeline
    this.knowledgeSemantics = options.knowledgeSemantics
    this.#externalEvidenceSource = options.externalEvidenceSource
    this.privateOperators = Object.freeze([...(options.privateOperators ?? [])])
    this.collectPatientDocuments = options.collectPatientDocuments
    this.#inpatientHost = options.inpatientHost
  }

  get reportedFacts() {
    return this.factLedger
  }

  get externalEvidenceSource(): ExternalEvidenceSourcePort {
    return this.#externalEvidenceSource
  }

  setExternalEvidenceSource(source: ExternalEvidenceSourcePort): void {
    this.#externalEvidenceSource = source
    this.factLedger.setExternalEvidenceSource(source)
  }

  setInpatientHost(host: ClinicalEvidenceInpatientHost | undefined): void {
    this.#inpatientHost = host
  }

  #requireInpatientHost(): ClinicalEvidenceInpatientHost {
    if (this.#inpatientHost === undefined) {
      throw new ModuleDisabledError(
        'clinical-evidence.inpatientHost',
        'inpatient',
        '模块 "inpatient" 未启用，无法访问住院临床证据视图',
      )
    }
    return this.#inpatientHost
  }

  attachOutpatientSubjectResolver(resolver: OutpatientSubjectResolverPort | undefined): void {
    this.factLedger.attachOutpatientSubjectResolver(resolver)
    this.diseasePacks.attachOutpatientSubjectResolver(resolver)
  }

  attachInpatientSubjectResolver(resolver: InpatientSubjectResolverPort | undefined): void {
    this.factLedger.attachInpatientSubjectResolver(resolver)
    this.diseasePacks.attachInpatientSubjectResolver(resolver)
    this.knowledgePipeline.attachInpatientSubjectResolver(resolver)
  }

  attachExternalVisibleHistoryReader(reader: ExternalVisibleHistoryReader | undefined): void {
    this.externalEvidenceSource.attachVisibleHistoryReader?.(reader)
  }

  attachExamScorer(scorer: DiseasePackExamScorerPort | undefined): void {
    this.diseasePackExam.attachExamScorer(scorer)
  }

  attachBaselineProvider(provider: DiseasePackGoldenBaselineProvider | undefined): void {
    this.diseasePackExam.attachBaselineProvider(provider)
  }

  attachAccessJudgment(port: AccessJudgmentPort | undefined): void {
    this.factLedger.attachAccessJudgment(port)
    this.findingLinks.attachAccessJudgment(port)
    this.externalReports.attachAccessJudgment(port)
  }

  verifyStartupActivePacks(): { readonly demotedPackIds: readonly string[]; readonly verifiedPackIds: readonly string[] } {
    if (this.diseasePackExam.attachedExamScorer === undefined) {
      return { demotedPackIds: [], verifiedPackIds: [] }
    }
    return this.diseasePackExam.verifyStartupActivePacks()
  }

  readPatientClinicalFactLedger(
    context: ActorContext,
    patientId: string,
    filter: ClinicalEvidencePatientFactQueryFilter,
  ) {
    return this.factLedger.readPatientLedger(context, patientId, filter)
  }

  ingestExternalReport(input: {
    readonly context: ActorContext
    readonly body: IngestExternalReportInput
    readonly idempotencyKey: string
  }) {
    return this.externalReports.ingestExternalReport(input)
  }

  reconcileOrder(...args: Parameters<ExternalReportIngestionService['reconcileOrder']>) {
    this.externalReports.reconcileOrder(...args)
  }

  orphanReceipt(...args: Parameters<ExternalReportIngestionService['orphanReceipt']>) {
    return this.externalReports.orphanReceipt(...args)
  }

  registerOrphanClaims(...args: Parameters<ExternalReportIngestionService['registerOrphanClaims']>) {
    return this.externalReports.registerOrphanClaims(...args)
  }

  registerOrderTracking(...args: Parameters<ExternalReportIngestionService['registerOrderTracking']>) {
    return this.externalReports.registerOrderTracking(...args)
  }

  matchFeedPatient(...args: Parameters<ExternalReportIngestionService['matchFeedPatient']>) {
    return this.externalReports.matchFeedPatient(...args)
  }

  ingestFromDiagnosticReportFeed(input: {
    readonly context: ActorContext
    readonly envelope: DiagnosticReportFeedEnvelope
    readonly idempotencyKey?: string | undefined
  }) {
    return this.externalReports.ingestFromDiagnosticReportFeed(input)
  }

  listExternalReportReceipts(
    context: ActorContext,
    query: ListExternalReportReceiptsQuery,
  ) {
    return this.externalReports.listExternalReportReceipts(context, query)
  }

  listClinicalFindingLinks(
    context: ActorContext,
    patientId: string,
    query: ListClinicalFindingLinksQuery,
  ) {
    return this.findingLinks.listFindingLinks(context, patientId, query)
  }

  recordClinicalFindingLink(input: {
    readonly context: ActorContext
    readonly patientId: string
    readonly body: RecordClinicalFindingLinkBody
    readonly idempotencyKey: string
  }) {
    return this.findingLinks.recordFindingLink(input)
  }

  revokeClinicalFindingLink(input: {
    readonly context: ActorContext
    readonly patientId: string
    readonly linkId: string
    readonly body: RevokeClinicalFindingLinkBody
    readonly idempotencyKey: string
  }) {
    return this.findingLinks.revokeFindingLink(input)
  }

  readOutpatientClinicalFactLedger(
    context: ActorContext,
    caseId: string,
    filter: ClinicalEvidenceFactQueryFilter,
  ) {
    return this.factLedger.readOutpatientLedger(context, caseId, filter)
  }

  recordOutpatientClinicalFactVerification(input: {
    context: ActorContext
    caseId: string
    body: RecordClinicalFactVerificationBody
    idempotencyKey: string
  }) {
    return this.factLedger.recordOutpatientVerification(input)
  }

  readInpatientClinicalFactLedger(
    context: ActorContext,
    admissionId: string,
    filter: ClinicalEvidenceFactQueryFilter,
  ) {
    return this.factLedger.readInpatientLedger(this.#requireInpatientHost(), context, admissionId, filter)
  }

  recordInpatientClinicalFactVerification(
    context: ActorContext,
    admissionId: string,
    body: RecordClinicalFactVerificationBody,
    idempotencyKey: string,
  ) {
    return this.factLedger.recordInpatientVerification(this.#requireInpatientHost(), {
      admissionId,
      body,
      context,
      idempotencyKey,
    })
  }

  ingestLocalBatch(input: {
    context: ActorContext
    body: z.infer<typeof ingestLocalSourceBatchRequestSchema>
    idempotencyKey: string
  }) {
    return this.localIngestion.ingestBatch(input)
  }

  listIdentityQuarantine(
    context: ActorContext,
    query: z.infer<typeof listIdentityQuarantineQuerySchema>,
  ) {
    return this.localIngestion.listQuarantineCandidates(context, query)
  }

  confirmIdentityQuarantineMerge(input: {
    context: ActorContext
    candidateId: string
    body: z.infer<typeof confirmIdentityQuarantineMergeBodySchema>
    idempotencyKey: string
  }) {
    return this.localIngestion.confirmMerge(input)
  }

  listDiseasePackCatalog(context: ActorContext, query: z.infer<typeof diseasePackCatalogQuerySchema> = {}) {
    const subject = query.subjectKind === undefined || query.subjectId === undefined ? undefined : { id: query.subjectId, kind: query.subjectKind }
    return this.diseasePacks.listCatalog(context, subject, subject?.kind === 'inpatient' ? this.#requireInpatientHost() : undefined)
  }

  executePackOperator(input: ExecuteDiseasePackOperatorInput) {
    return this.diseasePacks.executePackOperator(input)
  }

  runDiseasePackExamSuite(
    administrator: ActorContext,
    input: z.infer<typeof adminDiseasePackExamRunInputSchema>,
  ) {
    return this.diseasePackExam.runExamSuite(administrator, input)
  }

  readOutpatientDiseasePacks(context: ActorContext, caseId: string) {
    return this.diseasePacks.readOutpatientPacks(context, caseId)
  }

  toggleOutpatientDiseasePack(
    context: ActorContext,
    caseId: string,
    packId: string,
    body: z.infer<typeof diseasePackToggleBodySchema>,
    idempotencyKey: string,
  ) {
    return this.diseasePacks.toggleOutpatientPack(context, caseId, packId, body, idempotencyKey)
  }

  readOutpatientDiseasePackTaskReadiness(
    context: ActorContext,
    caseId: string,
    packId: string,
    taskId: string,
  ) {
    return this.diseasePacks.readOutpatientTaskReadiness(context, caseId, packId, taskId)
  }

  readOutpatientDiseasePackTaskFacts(
    context: ActorContext,
    caseId: string,
    packId: string,
    taskId: string,
  ) {
    return this.diseasePacks.readOutpatientTaskFacts(context, caseId, packId, taskId)
  }

  authorizeOutpatientDiseasePackTool(input: {
    context: ActorContext
    caseId: string
    packId: string
    rawBody: z.infer<typeof diseasePackToolAuthorizeBodySchema>
  }) {
    return this.diseasePacks.authorizePackToolInvocation({
      context: input.context,
      packId: input.packId,
      rawBody: input.rawBody,
      subjectId: input.caseId,
      subjectKind: 'outpatient',
    })
  }

  readOutpatientDiseasePackKnowledge(
    context: ActorContext,
    caseId: string,
    packId: string,
    query: Record<string, string>,
  ) {
    return this.knowledgeSemantics.readOutpatientKnowledge(context, caseId, packId, query)
  }

  readInpatientDiseasePacks(context: ActorContext, admissionId: string) {
    return this.diseasePacks.readInpatientPacks(this.#requireInpatientHost(), context, admissionId)
  }

  toggleInpatientDiseasePack(
    context: ActorContext,
    admissionId: string,
    packId: string,
    body: z.infer<typeof diseasePackToggleBodySchema>,
    idempotencyKey: string,
  ) {
    return this.diseasePacks.toggleInpatientPack(
      this.#requireInpatientHost(),
      context,
      admissionId,
      packId,
      body,
      idempotencyKey,
    )
  }

  readInpatientDiseasePackTaskReadiness(
    context: ActorContext,
    admissionId: string,
    packId: string,
    taskId: string,
  ) {
    return this.diseasePacks.readInpatientTaskReadiness(
      this.#requireInpatientHost(),
      context,
      admissionId,
      packId,
      taskId,
    )
  }

  readInpatientDiseasePackTaskFacts(
    context: ActorContext,
    admissionId: string,
    packId: string,
    taskId: string,
  ) {
    return this.diseasePacks.readInpatientTaskFacts(
      this.#requireInpatientHost(),
      context,
      admissionId,
      packId,
      taskId,
    )
  }

  authorizeInpatientDiseasePackTool(input: {
    context: ActorContext
    admissionId: string
    packId: string
    rawBody: z.infer<typeof diseasePackToolAuthorizeBodySchema>
  }) {
    return this.diseasePacks.authorizePackToolInvocation({
      context: input.context,
      inpatient: this.#requireInpatientHost(),
      packId: input.packId,
      rawBody: input.rawBody,
      subjectId: input.admissionId,
      subjectKind: 'inpatient',
    })
  }

  readInpatientDiseasePackKnowledge(
    context: ActorContext,
    admissionId: string,
    packId: string,
    query: Record<string, string>,
  ) {
    return this.knowledgeSemantics.readInpatientKnowledge(
      this.#requireInpatientHost(),
      context,
      admissionId,
      packId,
      query,
    )
  }

  readConceptVocabularyCatalog(context: ActorContext, query: Record<string, string>) {
    return this.knowledgeSemantics.readConceptVocabularyCatalog(context, query)
  }

  runKnowledgeClaimDraftPipeline(context: ActorContext, rawBody: unknown) {
    return this.knowledgePipeline.runDraftPipeline(context, rawBody)
  }

  buildGuidelineDiffReport(context: ActorContext, rawBody: unknown) {
    return this.knowledgePipeline.buildGuidelineDiffReport(context, rawBody)
  }

  adjudicateGuidelineConflict(context: ActorContext, rawBody: unknown) {
    return this.knowledgePipeline.adjudicateGuidelineConflict(context, rawBody)
  }

  buildConceptMappingImpactReport(context: ActorContext, rawBody: unknown) {
    return this.knowledgePipeline.buildConceptMappingImpactReport(context, rawBody)
  }

  searchGuidelinesWithSynonyms(context: ActorContext, rawBody: unknown) {
    return this.knowledgePipeline.searchGuidelinesWithSynonyms(context, rawBody)
  }
}
