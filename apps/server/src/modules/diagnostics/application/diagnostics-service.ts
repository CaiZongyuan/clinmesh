import type { ImagingStudyView } from '@clinmesh/contracts/imaging'
import { inpatientInvestigationAcknowledgeInputSchema } from '@clinmesh/contracts/inpatient-investigations'
import type { ActorContext, DomainEventBus, OutboxHandlerInput } from '../../../kernel/index.ts'
import {
  ImagingStudyReadError,
  type DiagnosticsExternalResolversPort,
  type DiagnosticsOutpatientHostPort,
  type DiagnosticsPort,
  type SlideTilePosition,
} from '../ports.ts'
import type { ClinicalRequestKernel } from './clinical-request-kernel.ts'
import type { DiagnosticsEventPublisher } from './diagnostics-events.ts'
import type { ExaminationRequestService } from './examination-request-service.ts'
import type { ImagingRequestService } from './imaging-request-service.ts'
import type { ImagingStudyReader } from './imaging-study-reader.ts'
import type { InpatientAngiography } from './inpatient-angiography.ts'
import type { InpatientInvestigations } from './inpatient-investigations.ts'
import type { OutpatientLaboratoryService } from './outpatient-laboratory-service.ts'
import type { PathologyRequestService } from './pathology-request-service.ts'
import type { PathologySlideReader } from './pathology-slide-reader.ts'

export interface DiagnosticsServiceOptions {
  readonly requests: ClinicalRequestKernel
  readonly laboratory: OutpatientLaboratoryService
  readonly examination: ExaminationRequestService
  readonly imaging: ImagingRequestService
  readonly imagingReader: ImagingStudyReader
  readonly pathology: PathologyRequestService
  readonly pathologyReader: PathologySlideReader
  readonly inpatientInvestigations?: InpatientInvestigations | undefined
  readonly inpatientAngiography?: InpatientAngiography | undefined
  readonly outpatientHost: DiagnosticsOutpatientHostPort
  readonly externalResolvers: DiagnosticsExternalResolversPort
  readonly events: DiagnosticsEventPublisher
}

/**
 * Facade implementing `DiagnosticsPort` for the L2 `diagnostics` module.
 * Coordinates shared `ClinicalRequestKernel`, outpatient laboratory, functional examination,
 * imaging request + study reader, pathology request + slide reader, and inpatient
 * investigations + coronary angiography, while publishing typed events on `DomainEventBus`.
 */
export class DiagnosticsService implements DiagnosticsPort {
  readonly #requests: ClinicalRequestKernel
  readonly #laboratory: OutpatientLaboratoryService
  readonly #examination: ExaminationRequestService
  readonly #imaging: ImagingRequestService
  readonly #imagingReader: ImagingStudyReader
  readonly #pathology: PathologyRequestService
  readonly #pathologyReader: PathologySlideReader
  readonly #inpatientInvestigations: InpatientInvestigations | undefined
  readonly #inpatientAngiography: InpatientAngiography | undefined
  readonly #outpatientHost: DiagnosticsOutpatientHostPort
  readonly #externalResolvers: DiagnosticsExternalResolversPort
  readonly #events: DiagnosticsEventPublisher

  constructor(options: DiagnosticsServiceOptions) {
    this.#requests = options.requests
    this.#laboratory = options.laboratory
    this.#examination = options.examination
    this.#imaging = options.imaging
    this.#imagingReader = options.imagingReader
    this.#pathology = options.pathology
    this.#pathologyReader = options.pathologyReader
    this.#inpatientInvestigations = options.inpatientInvestigations
    this.#inpatientAngiography = options.inpatientAngiography
    this.#outpatientHost = options.outpatientHost
    this.#externalResolvers = options.externalResolvers
    this.#events = options.events
  }

  get hasInpatientCapabilities(): boolean {
    return this.#inpatientInvestigations !== undefined && this.#inpatientAngiography !== undefined
  }

  attachEventBus(eventBus: DomainEventBus): void {
    this.#events.attach(eventBus)
  }

  detachEventBus(): void {
    this.#events.detach()
  }

  // ── Shared ClinicalRequestKernel helpers ────────────────────────────────────

  openRequestStatuses(context: ActorContext, caseId: string) {
    return this.#requests.openRequestStatuses(context, caseId)
  }

  assertDoctorCaseAccessible(context: ActorContext, caseId: string): void {
    if (this.#outpatientHost.assertDoctorCaseAccessible !== undefined) {
      this.#outpatientHost.assertDoctorCaseAccessible(context, caseId)
      return
    }
    this.#outpatientHost.requireDoctorCase(context, caseId)
  }

  // ── Outpatient Laboratory ───────────────────────────────────────────────────

  caseLaboratoryCatalog(
    context: ActorContext,
    caseId: string,
    input: { page: number; pageSize: number; query?: string },
  ) {
    return this.#laboratory.caseLaboratoryCatalog(context, caseId, input)
  }

  saveLaboratoryRequestDraft(input: Parameters<DiagnosticsPort['saveLaboratoryRequestDraft']>[0]) {
    return this.#laboratory.saveLaboratoryRequestDraft(input)
  }

  deleteLaboratoryRequestDraft(input: Parameters<DiagnosticsPort['deleteLaboratoryRequestDraft']>[0]) {
    return this.#laboratory.deleteLaboratoryRequestDraft(input)
  }

  issueLaboratoryRequest(input: Parameters<DiagnosticsPort['issueLaboratoryRequest']>[0]) {
    return this.#laboratory.issueLaboratoryRequest(input)
  }

  cancelLaboratoryRequest(input: Parameters<DiagnosticsPort['cancelLaboratoryRequest']>[0]) {
    return this.#laboratory.cancelLaboratoryRequest(input)
  }

  retryLaboratoryResultGeneration(input: Parameters<DiagnosticsPort['retryLaboratoryResultGeneration']>[0]) {
    return this.#laboratory.retryLaboratoryResultGeneration(input)
  }

  acknowledgeLaboratoryReport(input: Parameters<DiagnosticsPort['acknowledgeLaboratoryReport']>[0]) {
    return this.#laboratory.acknowledgeLaboratoryReport(input)
  }

  correctLaboratoryReport(input: Parameters<DiagnosticsPort['correctLaboratoryReport']>[0]) {
    return this.#laboratory.correctLaboratoryReport(input)
  }

  issueLaboratoryOrder(input: Parameters<DiagnosticsPort['issueLaboratoryOrder']>[0]) {
    return this.#laboratory.issueLaboratoryOrder(input)
  }

  // ── Functional Examination ──────────────────────────────────────────────────

  examinationServiceCatalog(context: ActorContext) {
    return this.#examination.serviceCatalog(context)
  }

  examinationState(context: ActorContext, caseId: string) {
    return this.#examination.state(context, caseId)
  }

  saveExaminationDraft(input: Parameters<DiagnosticsPort['saveExaminationDraft']>[0]) {
    return this.#examination.saveDraft(input)
  }

  deleteExaminationDraft(input: Parameters<DiagnosticsPort['deleteExaminationDraft']>[0]) {
    return this.#examination.deleteDraft(input)
  }

  issueExaminationRequest(input: Parameters<DiagnosticsPort['issueExaminationRequest']>[0]) {
    return this.#examination.issue({
      ...input,
      readyExamCodes: new Set(['ecg-12-lead', 'tte']),
    })
  }

  cancelExaminationRequest(input: Parameters<DiagnosticsPort['cancelExaminationRequest']>[0]) {
    return this.#examination.cancel(input)
  }

  retryExaminationRequest(input: Parameters<DiagnosticsPort['retryExaminationRequest']>[0]) {
    return this.#examination.retry(input)
  }

  acknowledgeExaminationReport(input: Parameters<DiagnosticsPort['acknowledgeExaminationReport']>[0]) {
    return this.#examination.acknowledge(input)
  }

  // ── Imaging Requests & Study Reader ─────────────────────────────────────────

  async imagingServiceCatalog(context: ActorContext) {
    const readyExamCodes = await this.#externalResolvers.imagingReadyExamCodes()
    return this.#imaging.serviceCatalog(context, readyExamCodes)
  }

  imagingState(context: ActorContext, caseId: string) {
    return this.#imaging.state(context, caseId)
  }

  saveImagingDraft(input: Parameters<DiagnosticsPort['saveImagingDraft']>[0]) {
    return this.#imaging.saveDraft(input)
  }

  deleteImagingDraft(input: Parameters<DiagnosticsPort['deleteImagingDraft']>[0]) {
    return this.#imaging.deleteDraft(input)
  }

  async issueImagingRequest(input: Parameters<DiagnosticsPort['issueImagingRequest']>[0]) {
    const readyExamCodes = await this.#externalResolvers.imagingReadyExamCodes()
    return this.#imaging.issue({ ...input, readyExamCodes })
  }

  cancelImagingRequest(input: Parameters<DiagnosticsPort['cancelImagingRequest']>[0]) {
    return this.#imaging.cancel(input)
  }

  retryImagingRequest(input: Parameters<DiagnosticsPort['retryImagingRequest']>[0]) {
    return this.#imaging.retry(input)
  }

  async acknowledgeImagingReport(input: Parameters<DiagnosticsPort['acknowledgeImagingReport']>[0]) {
    const studyAvailable = await this.#externalResolvers.imagingStudyAvailable(
      input.context.workspaceId,
      input.context.epoch,
      input.requestId,
    )
    return this.#imaging.acknowledge({ ...input, studyAvailable })
  }

  async correctImagingReport(input: Parameters<DiagnosticsPort['correctImagingReport']>[0]) {
    const resolution = await this.#externalResolvers.imagingResolveCorrection(
      input.context.workspaceId,
      input.context.epoch,
      input.requestId,
      input.reportRevision,
    )
    return this.#imaging.correct({ ...input, resolution })
  }

  async describeStudy(context: ActorContext, studyId: string): Promise<ImagingStudyView> {
    try {
      return await this.#imagingReader.describeStudy(context, studyId)
    } catch (error) {
      // 病理检查与放射检查共用同一个本院检查入口：不是放射检查时交给病理读取边界，放射读取的语句预算不变。
      const pathologyStudy = error instanceof ImagingStudyReadError && error.code === 'IMAGING_STUDY_NOT_FOUND'
        ? await this.#pathologyReader.describeStudy(context, studyId)
        : undefined
      if (pathologyStudy === undefined) throw error
      return pathologyStudy
    }
  }

  async readStudyBlock(
    context: ActorContext,
    studyId: string,
    position: { blockIndex: number; frameIndex: number; seriesIndex: number },
  ): Promise<Uint8Array> {
    return this.#imagingReader.readStudyBlock(context, studyId, position)
  }

  async describeImagingAsset(context: ActorContext, assetId: string) {
    return this.#imagingReader.describeAsset(context, assetId)
  }

  async readImagingAssetBlock(
    context: ActorContext,
    assetId: string,
    position: { blockIndex: number; frameIndex: number; seriesIndex: number },
  ): Promise<Uint8Array> {
    return this.#imagingReader.readAssetBlock(context, assetId, position)
  }

  // ── Pathology Requests & Slide Reader ───────────────────────────────────────

  async pathologyServiceCatalog(context: ActorContext, outpatientCaseId: string) {
    const offering = await this.#externalResolvers.pathologyOffering(context, { outpatientCaseId })
    return this.#pathology.serviceCatalog(context, offering.readyExamCodes, offering.sourceProcedures)
  }

  pathologyState(context: ActorContext, caseId: string) {
    return this.#pathology.state(context, caseId)
  }

  async savePathologyDraft(input: Parameters<DiagnosticsPort['savePathologyDraft']>[0]) {
    const offering = await this.#externalResolvers.pathologyOffering(input.context, { encounterId: input.encounterId })
    return this.#pathology.saveDraft({ ...input, sourceProcedures: offering.sourceProcedures })
  }

  deletePathologyDraft(input: Parameters<DiagnosticsPort['deletePathologyDraft']>[0]) {
    return this.#pathology.deleteDraft(input)
  }

  async issuePathologyRequest(input: Parameters<DiagnosticsPort['issuePathologyRequest']>[0]) {
    const offering = await this.#externalResolvers.pathologyOffering(input.context, { encounterId: input.encounterId })
    return this.#pathology.issue({
      ...input,
      readyExamCodes: offering.readyExamCodes,
      sourceProcedures: offering.sourceProcedures,
    })
  }

  cancelPathologyRequest(input: Parameters<DiagnosticsPort['cancelPathologyRequest']>[0]) {
    return this.#pathology.cancel(input)
  }

  retryPathologyRequest(input: Parameters<DiagnosticsPort['retryPathologyRequest']>[0]) {
    return this.#pathology.retry(input)
  }

  async acknowledgePathologyReport(input: Parameters<DiagnosticsPort['acknowledgePathologyReport']>[0]) {
    const studyAvailable = await this.#externalResolvers.pathologyStudyAvailable(
      input.context.workspaceId,
      input.context.epoch,
      input.requestId,
    )
    return this.#pathology.acknowledge({ ...input, studyAvailable })
  }

  async correctPathologyReport(input: Parameters<DiagnosticsPort['correctPathologyReport']>[0]) {
    const resolution = await this.#externalResolvers.pathologyResolveCorrection(
      input.context.workspaceId,
      input.context.epoch,
      input.requestId,
      input.reportRevision,
    )
    return this.#pathology.correct({ ...input, resolution })
  }

  async readStudyTile(context: ActorContext, studyId: string, position: SlideTilePosition): Promise<Uint8Array> {
    return this.#pathologyReader.readStudyTile(context, studyId, position)
  }

  async describePathologyAsset(context: ActorContext, assetId: string) {
    return this.#pathologyReader.describeAsset(context, assetId)
  }

  async readPathologyAssetTile(context: ActorContext, assetId: string, position: SlideTilePosition): Promise<Uint8Array> {
    return this.#pathologyReader.readAssetTile(context, assetId, position)
  }

  // ── Inpatient Investigations & Coronary Angiography ─────────────────────────

  async inpatientInvestigationCatalog(context: ActorContext) {
    const investigations = this.#requireInpatientInvestigations()
    const ready = await this.#externalResolvers.imagingReadyExamCodes()
    return investigations.catalog(context, ready)
  }

  inpatientInvestigationCatalogSync(context: ActorContext) {
    return this.#requireInpatientInvestigations().catalog(context, new Set())
  }

  readInpatientInvestigations(context: ActorContext, admissionId: string) {
    return this.#requireInpatientInvestigations().read(context, admissionId)
  }

  readInpatientInvestigationSnapshot(context: ActorContext, admissionId: string) {
    return this.#requireInpatientInvestigations().readSnapshot(context, admissionId)
  }

  async issueInpatientInvestigation(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const investigations = this.#requireInpatientInvestigations()
    const ready = await this.#externalResolvers.imagingReadyExamCodes()
    return investigations.issue(context, raw, idempotencyKey, ready)
  }

  actionInpatientInvestigation(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'send' | 'cancel' | 'retry',
  ) {
    return this.#requireInpatientInvestigations().action(context, raw, idempotencyKey, action)
  }

  async acknowledgeInpatientInvestigation(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const investigations = this.#requireInpatientInvestigations()
    const parsed = inpatientInvestigationAcknowledgeInputSchema.parse(raw)
    const request = investigations.request(context, parsed.admissionId, parsed.requestId)
    const studyAvailable = request.request_kind !== 'imaging'
      || await this.#externalResolvers.imagingStudyAvailable(
        context.workspaceId,
        context.epoch,
        parsed.requestId,
      )
    return investigations.acknowledge(context, parsed, idempotencyKey, studyAvailable)
  }

  listInpatientAngiographyReports(context: ActorContext, admissionId: string) {
    return this.#requireInpatientAngiography().list(context, admissionId)
  }

  async processInpatientAngiographyEvent(event: OutboxHandlerInput, context: ActorContext) {
    return this.#requireInpatientAngiography().process(event, context)
  }

  readInpatientAngiographyReports(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ) {
    return this.#requireInpatientAngiography().reports(context, admissionId)
  }

  #requireInpatientInvestigations(): InpatientInvestigations {
    if (this.#inpatientInvestigations === undefined) {
      throw new Error('InpatientInvestigations is not configured on DiagnosticsService')
    }
    return this.#inpatientInvestigations
  }

  #requireInpatientAngiography(): InpatientAngiography {
    if (this.#inpatientAngiography === undefined) {
      throw new Error('InpatientAngiography is not configured on DiagnosticsService')
    }
    return this.#inpatientAngiography
  }
}
