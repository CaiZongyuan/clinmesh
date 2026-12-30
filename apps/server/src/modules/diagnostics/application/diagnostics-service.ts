import { pendingReportReviewSchema, type PendingReportReview } from '@clinmesh/contracts/clinical-proposal'
import { outpatientReportStatus, sameVisitReportViewSchema } from '@clinmesh/contracts/his'
import type { CommandExecutor } from '../../../kernel/index.ts'
import type { DiagnosticsRepository } from '../infra/diagnostics-repository.ts'
import { DiagnosticsError, DIAGNOSTICS_REPORT_VIEWED_HOOK, type DiagnosticsContextPort } from '../ports.ts'
import type { ImagingExamCode, ImagingStudyView } from '@clinmesh/contracts/imaging'
import { inpatientInvestigationAcknowledgeInputSchema } from '@clinmesh/contracts/inpatient-investigations'
import type { PathologyExamCode, PathologySourceProcedure } from '@clinmesh/contracts/pathology'
import type { ActorContext, CommandTransaction, OutboxHandlerInput, RepositoryContext } from '../../../kernel/index.ts'
import {
  ImagingStudyReadError,
  type ClinicalRequestKind,
  type DiagnosticsCatalogRow,
  type DiagnosticsExternalResolversPort,
  type DiagnosticsLegacyDraftOwnershipGuard,
  type DiagnosticsOutpatientHostPort,
  type DiagnosticsPort,
  type DiagnosticsReportReviewAuthorizer,
  type DiagnosticsUncommittedInvestigationDraft,
  type SlideTilePosition,
} from '../ports.ts'
import type { ClinicalRequestKernel } from './clinical-request-kernel.ts'
import type { ExaminationRequestService } from './examination-request-service.ts'
import type { ImagingRequestService } from './imaging-request-service.ts'
import type { ImagingStudyReader } from './imaging-study-reader.ts'
import type { InpatientAngiography } from './inpatient-angiography.ts'
import type { InpatientInvestigations } from './inpatient-investigations.ts'
import type { OutpatientLaboratoryService } from './outpatient-laboratory-service.ts'
import type { PathologyRequestService } from './pathology-request-service.ts'
import type { PathologySlideReader } from './pathology-slide-reader.ts'

export interface DiagnosticsServiceOptions {
  readonly commands: CommandExecutor
  readonly contextPort: DiagnosticsContextPort
  readonly repository: DiagnosticsRepository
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
}

/**
 * Facade implementing `DiagnosticsPort` for the L2 `diagnostics` module.
 * Coordinates shared `ClinicalRequestKernel`, outpatient laboratory, functional examination,
 * imaging request + study reader, pathology request + slide reader, and inpatient
 * investigations + coronary angiography.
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

  readonly #options: DiagnosticsServiceOptions
  constructor(options: DiagnosticsServiceOptions) {
    this.#options = options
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
  }

  get hasInpatientCapabilities(): boolean {
    return this.#inpatientInvestigations !== undefined && this.#inpatientAngiography !== undefined
  }

  setLegacyDraftOwnershipGuard(guard: DiagnosticsLegacyDraftOwnershipGuard | undefined): void {
    this.#laboratory.setLegacyDraftOwnershipGuard(guard)
    this.#examination.setLegacyDraftOwnershipGuard(guard)
    this.#imaging.setLegacyDraftOwnershipGuard(guard)
    this.#pathology.setLegacyDraftOwnershipGuard(guard)
  }

  registerReportReviewAuthorizer(authorizer: DiagnosticsReportReviewAuthorizer): () => void {
    return this.#requests.registerReportReviewAuthorizer(authorizer)
  }

  readUncommittedInvestigationDraft(
    context: ActorContext,
    caseId: string,
    kind: ClinicalRequestKind,
  ): DiagnosticsUncommittedInvestigationDraft | undefined {
    switch (kind) {
      case 'laboratory':
        return this.#laboratory.readUncommittedDraft(context, caseId)
      case 'examination':
        return this.#examination.readUncommittedDraft(context, caseId)
      case 'imaging':
        return this.#imaging.readUncommittedDraft(context, caseId)
      case 'pathology':
        return this.#pathology.readUncommittedDraft(context, caseId)
    }
  }

  imagingReadyExamCodes(): Promise<ReadonlySet<ImagingExamCode>> {
    return this.#externalResolvers.imagingReadyExamCodes()
  }

  ensureBaselineServices(): void {
    this.#examination.ensureServices()
    this.#imaging.ensureServices()
    this.#pathology.ensureServices()
  }

  // ── Shared ClinicalRequestKernel helpers ────────────────────────────────────

  supersededReportId(context: ActorContext, reportId: string) {
    return this.#requests.supersededReportId(context, reportId)
  }

  readReviewReport(context: ActorContext, reportId: string, version: number) {
    const request = this.#requests.currentReportRequest(context, reportId)
    if (!request) return undefined
    const { kind, requestId, serviceRequestId } = request
    const service = kind === 'laboratory' ? this.#laboratory : kind === 'imaging' ? this.#imaging
      : kind === 'examination' ? this.#examination : this.#pathology
    const report = service.readReviewReport(context, requestId, reportId, serviceRequestId)
    return report?.diagnosticReportId === reportId && report.diagnosticReportVersion === String(version) ? report : undefined
  }

  attachReportClock(clock: DiagnosticsContextPort['reportClock']) {
    this.#options.contextPort.reportClock = clock
  }

  timeAdvances(context: ActorContext, caseId: string) {
    return this.#options.contextPort.reportClock?.history(context, caseId) ?? []
  }

  sameVisitReportViews(context: ActorContext, caseId: string) {
    return context.practitionerId ? this.#options.repository.sameVisitReportViews(context, caseId, context.practitionerId) : []
  }

  viewReport(context: ActorContext, encounterId: string, input: { reportId: string; version: string }, idempotencyKey: string) {
    const authorize = () => {
      this.#outpatientHost.assertRole(context, ['outpatient-doctor'])
      const { case_id: caseId } = this.#outpatientHost.caseByEncounter(context, encounterId)
      this.#outpatientHost.assertCaseResponsibility(context, caseId)
      if (!context.practitionerId
        || this.#outpatientHost.findOutpatientCaseResponsibleRoleId?.(context, caseId) !== context.practitionerRoleId) {
        throw new DiagnosticsError('ROLE_NOT_ALLOWED', '仅本次门诊责任医生可以记录查看。', 403)
      }
    }
    return this.#options.commands.execute({
      authorize, beforeReplay: authorize, context, idempotencyKey, input: { encounterId, ...input },
      operation: 'same-visit-report.view', dataSchema: sameVisitReportViewSchema,
      expectedVersions: { [`DiagnosticReport/${input.reportId}`]: input.version },
    }, transaction => {
      const { case_id: caseId } = this.#outpatientHost.caseByEncounter(context, encounterId)
      if (this.#requests.currentReportRequest(context, input.reportId)?.caseId !== caseId
        || !this.readReviewReport(context, input.reportId, Number(input.version))) {
        throw new DiagnosticsError('WORKFLOW_CONFLICT', '请重新打开本次报告的最新版本。', 409)
      }
      const added = this.#options.repository.recordView(context, caseId, encounterId, context.practitionerId!,
        input, this.#options.contextPort.virtualTime(context))
      if (added) {
        const audits: Array<() => void> = []
        transaction.publishHook(DIAGNOSTICS_REPORT_VIEWED_HOOK, {
          context, caseId, recordAudit: record => audits.push(record),
        })
        for (const record of audits) record()
      }
      return { data: input, effects: [] }
    })
  }

  visitReports(context: ActorContext, caseId: string): ReturnType<DiagnosticsPort['visitReports']> {
    const views = this.sameVisitReportViews(context, caseId)
    const requests = [...(this.laboratoryState(context, caseId)?.requests ?? []),
      ...this.examinationState(context, caseId).requests, ...this.imagingState(context, caseId).requests,
      ...this.pathologyState(context, caseId).requests]
    return requests.flatMap<ReturnType<DiagnosticsPort['visitReports']>[number]>(request => {
      const report = request.report
      if (!report || request.status === 'cancelled') return []
      return [{
        status: outpatientReportStatus(report, views),
        name: 'service' in request ? request.service.name : request.laboratoryService?.nameZh ?? request.referenceConcept?.display ?? request.catalogItemId,
        revision: report.revisionNumber, version: report.diagnosticReportVersion, reportId: report.diagnosticReportId,
      }]
    })
  }

  pendingSameVisitReview(context: ActorContext, caseId: string) {
    const statuses = this.openRequestStatuses(context, caseId)
    if (!statuses.length) return
    const reports = this.visitReports(context, caseId)
    if (reports.length !== statuses.filter(status => status === 'reported' || status === 'acknowledged').length
      || (this.#outpatientHost.requiresSameVisitReview?.(context, caseId) && reports.length !== statuses.length)
      || reports.some(report => report.status === '待查看')) return
    return reports.flatMap(({ status, ...report }) => status === '已查看待复核' ? [report] : [])
  }

  async prepareSameVisitReview(context: ActorContext, caseId: string, reports: PendingReportReview[]) {
    const apply = await Promise.all(reports.map(report =>
      this.#prepareAcknowledgement(context, report.reportId, Number(report.version), true)))
    return (idempotencyKey: string) => {
      const authorize = () => {
        this.#outpatientHost.assertCaseResponsibility(context, caseId)
        if (this.#outpatientHost.findOutpatientCaseResponsibleRoleId?.(context, caseId) !== context.practitionerRoleId) {
          throw new DiagnosticsError('ROLE_NOT_ALLOWED', '仅本次门诊责任医生可以复核报告。', 403)
        }
      }
      return this.#options.commands.execute({
        authorize, context, idempotencyKey, input: { caseId, reports }, dataSchema: pendingReportReviewSchema.array(),
        operation: 'same-visit-report.review',
        expectedVersions: Object.fromEntries(reports.map(r => [`DiagnosticReport/${r.reportId}`, r.version])),
      }, transaction => {
        const current = this.pendingSameVisitReview(context, caseId)
        if (!current || current.length !== reports.length || reports.some(r => !current.some(c =>
          c.reportId === r.reportId && c.version === r.version && c.revision === r.revision))) {
          throw new DiagnosticsError('WORKFLOW_CONFLICT', '请重新查看最新报告并核对关联草稿。', 409)
        }
        const effects = apply.flatMap(ack => {
          if (!ack) throw new DiagnosticsError('WORKFLOW_CONFLICT', '报告已变化，请重新核对。', 409)
          return ack(transaction)
        })
        return { data: reports, effects }
      }).effects
    }
  }

  prepareReportAcknowledgement(context: ActorContext, diagnosticReportId: string, version: number) {
    return this.#prepareAcknowledgement(context, diagnosticReportId, version, false)
  }

  async #prepareAcknowledgement(context: ActorContext, diagnosticReportId: string, version: number, signing: boolean) {
    const request = this.#requests.currentReportRequest(context, diagnosticReportId)
    if (!request) return undefined
    const { requestId, kind } = request
    const input = { context, requestId, diagnosticReportId, signing, expectedRequestVersion: request.version,
      expectedVersions: { [`DiagnosticReport/${diagnosticReportId}`]: String(version) } }
    const studyAvailable = kind === 'imaging'
      ? await this.#externalResolvers.imagingStudyAvailable(context.workspaceId, context.epoch, requestId)
      : kind === 'pathology' && await this.#externalResolvers.pathologyStudyAvailable(context.workspaceId, context.epoch, requestId)
    return (transaction: CommandTransaction) => {
      const apply = () => {
        switch (kind) {
          case 'laboratory': return this.#laboratory.applyAcknowledgement(transaction, input)
          case 'examination': return this.#examination.applyAcknowledgement(transaction, input)
          case 'imaging': return this.#imaging.applyAcknowledgement(transaction, { ...input, studyAvailable, validateExisting: true })
          case 'pathology': return this.#pathology.applyAcknowledgement(transaction, { ...input, studyAvailable, validateExisting: true })
        }
      }
      const ack = apply()
      return ack.created ? [{ kind: 'created' as const, reference: `ReportAcknowledgement/${ack.acknowledgementId}`, versionId: '1' }] : []
    }
  }

  isReportAcknowledged(context: ActorContext, reportId: string, version: number) {
    return this.#requests.isReportAcknowledged(context, reportId, version)
  }

  queueRequests(context: ActorContext, caseIds: readonly string[]) {
    return this.#requests.queueRequests(context, caseIds)
  }

  listCaseRequestSummaries(context: ActorContext, caseId: string) {
    return this.#requests.listCaseRequestSummaries(context, caseId)
  }

  pendingServiceRequestIds(context: ActorContext, caseId: string) {
    return this.#requests.pendingServiceRequestIds(context, caseId)
  }

  openRequestStatuses(context: ActorContext, caseId: string) {
    return this.#requests.openRequestStatuses(context, caseId)
  }

  /**
   * 极窄只读查询：判断门诊病例是否存在未闭合报告、结构化异常／危急检验检查结果，
   * 或非取消的自由文本放射／病理申请（无结构化 normal 判定，默认 fail-closed 走严格档）。
   */
  hasAbnormalOrUnclosedResults(
    context: ActorContext,
    caseId: string,
    options?: { readonly allowPendingSameVisitReview?: boolean | undefined },
  ): boolean {
    const statuses = this.openRequestStatuses(context, caseId)
    if (statuses.length === 0) return false
    const allowReported = options?.allowPendingSameVisitReview === true
      && this.pendingSameVisitReview(context, caseId) !== undefined
    if (statuses.some(status => status !== 'acknowledged' && !(allowReported && status === 'reported'))) {
      return true
    }
    const labRequests = this.laboratoryState(context, caseId)?.requests ?? []
    for (const request of labRequests) {
      if (request.status === 'cancelled') continue
      if (request.report === undefined || request.report.results.length === 0) return true
      if (request.report.results.some(result => (
        ('critical' in result && result.critical === true) || result.interpretation !== 'normal'
      ))) {
        return true
      }
    }
    for (const request of this.examinationState(context, caseId).requests) {
      if (request.status === 'cancelled') continue
      if (request.report === undefined || request.report.results.length === 0) return true
      if (request.report.results.some(result => (
        result.critical === true || result.interpretation !== 'normal'
      ))) {
        return true
      }
    }
    // 放射影像与病理切片报告以自由文本所见／印象为主，缺少结构化正常标记，凡存在未取消申请均保守归入严格档。
    if (this.imagingState(context, caseId).requests.some(request => request.status !== 'cancelled')) {
      return true
    }
    if (this.pathologyState(context, caseId).requests.some(request => request.status !== 'cancelled')) {
      return true
    }
    return false
  }

  assertDoctorCaseAccessible(context: ActorContext, caseId: string): void {
    if (this.#outpatientHost.assertDoctorCaseAccessible !== undefined) {
      this.#outpatientHost.assertDoctorCaseAccessible(context, caseId)
      return
    }
    this.#outpatientHost.requireDoctorCase(context, caseId)
    this.#outpatientHost.assertCaseReadable?.(context, caseId)
  }

  registerOutpatientRequestContext(
    context: RepositoryContext,
    input: { caseId: string; patientId: string; encounterId: string },
  ): void {
    this.#requests.registerOutpatientRequestContext(context, input)
  }

  firstUnacknowledgedRequestKind(
    context: RepositoryContext,
    caseId: string,
  ): ClinicalRequestKind | undefined {
    return this.#requests.firstUnacknowledgedRequestKind(context, caseId)
  }

  pendingInvestigationDraftTarget(
    context: ActorContext,
    caseId: string,
  ): ClinicalRequestKind | undefined {
    if (this.#laboratory.hasDraft(context, caseId)) return 'laboratory'
    if (this.#examination.hasDraft(context, caseId)) return 'examination'
    if (this.#imaging.hasDraft(context, caseId)) return 'imaging'
    if (this.#pathology.hasDraft(context, caseId)) return 'pathology'
    return undefined
  }

  listRequestTimingsByIds(
    context: RepositoryContext,
    requestIds: readonly string[],
  ) {
    return this.#requests.listRequestTimingsByIds(context, requestIds)
  }

  // ── Outpatient Laboratory ───────────────────────────────────────────────────

  outpatientLaboratoryCatalogItems(
    context: ActorContext,
    rows: Array<DiagnosticsCatalogRow & { config_json: string }>,
  ) {
    return this.#laboratory.catalogItems(context, rows)
  }

  laboratoryState(context: ActorContext, caseId: string) {
    return this.#laboratory.state(context, caseId)
  }

  lisOrderSummary(context: ActorContext, diagnosticReportId: string) {
    return this.#laboratory.lisOrderSummary(context, diagnosticReportId)
  }

  completedCaseLaboratoryRequests(context: ActorContext, caseId: string) {
    return this.#laboratory.completedCaseLaboratoryRequests(context, caseId)
  }

  applySaveLaboratoryRequestDraft(
    transaction: CommandTransaction,
    input: Parameters<DiagnosticsPort['applySaveLaboratoryRequestDraft']>[1],
  ) {
    return this.#laboratory.applySaveLaboratoryRequestDraft(transaction, input)
  }

  applyDeleteLaboratoryRequestDraft(
    transaction: CommandTransaction,
    input: Parameters<DiagnosticsPort['applyDeleteLaboratoryRequestDraft']>[1],
  ) {
    return this.#laboratory.applyDeleteLaboratoryRequestDraft(transaction, input)
  }

  applyIssueLaboratoryRequest(
    transaction: CommandTransaction,
    input: Parameters<DiagnosticsPort['applyIssueLaboratoryRequest']>[1],
  ) {
    return this.#laboratory.applyIssueLaboratoryRequest(transaction, input)
  }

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
    return this.#examination.issue(input)
  }

  cancelExaminationRequest(input: Parameters<DiagnosticsPort['cancelExaminationRequest']>[0]) {
    return this.#examination.cancel(input)
  }

  retryExaminationRequest(input: Parameters<DiagnosticsPort['retryExaminationRequest']>[0]) {
    return this.#examination.retry(input)
  }

  correctExaminationReport(input: Parameters<DiagnosticsPort['correctExaminationReport']>[0]) {
    return this.#examination.correct(input)
  }

  // ── Imaging Requests & Study Reader ─────────────────────────────────────────

  async imagingServiceCatalog(context: ActorContext) {
    const readyExamCodes = await this.#externalResolvers.imagingReadyExamCodes()
    return this.#imaging.serviceCatalog(context, readyExamCodes)
  }

  imagingServiceCatalogWithReadyCodes(context: ActorContext, readyExamCodes: ReadonlySet<ImagingExamCode>) {
    return this.#imaging.serviceCatalog(context, readyExamCodes)
  }

  imagingState(context: ActorContext, caseId: string) {
    return this.#imaging.state(context, caseId)
  }

  applySaveImagingDraft(
    transaction: CommandTransaction,
    input: Parameters<DiagnosticsPort['applySaveImagingDraft']>[1],
  ) {
    return this.#imaging.applySaveDraft(transaction, input)
  }

  applyDeleteImagingDraft(
    transaction: CommandTransaction,
    input: Parameters<DiagnosticsPort['applyDeleteImagingDraft']>[1],
  ) {
    return this.#imaging.applyDeleteDraft(transaction, input)
  }

  applyIssueImagingRequest(
    transaction: CommandTransaction,
    input: Parameters<DiagnosticsPort['applyIssueImagingRequest']>[1],
  ) {
    return this.#imaging.applyIssue(transaction, input)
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

  async resolveVerifiedCtDicomSource(
    context: ActorContext,
    studyId: string,
  ) {
    return this.#imagingReader.resolveVerifiedCtDicomSource(context, studyId)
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

  pathologyServiceCatalogWithOffering(
    context: ActorContext,
    readyExamCodes: ReadonlySet<PathologyExamCode>,
    sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>,
  ) {
    return this.#pathology.serviceCatalog(context, readyExamCodes, sourceProcedures)
  }

  pathologyState(context: ActorContext, caseId: string) {
    return this.#pathology.state(context, caseId)
  }

  applySavePathologyDraft(
    transaction: CommandTransaction,
    input: Parameters<DiagnosticsPort['applySavePathologyDraft']>[1],
  ) {
    return this.#pathology.applySaveDraft(transaction, input)
  }

  applyDeletePathologyDraft(
    transaction: CommandTransaction,
    input: Parameters<DiagnosticsPort['applyDeletePathologyDraft']>[1],
  ) {
    return this.#pathology.applyDeleteDraft(transaction, input)
  }

  applyIssuePathologyRequest(
    transaction: CommandTransaction,
    input: Parameters<DiagnosticsPort['applyIssuePathologyRequest']>[1],
  ) {
    return this.#pathology.applyIssue(transaction, input)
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

  registerInpatientRequestContext(
    context: RepositoryContext,
    input: { admissionId: string; patientId: string },
  ): void {
    this.#requests.registerInpatientRequestContext(context, input)
  }

  hasUnsentInpatientInvestigations(context: RepositoryContext, admissionId: string): boolean {
    return this.#requests.hasUnsentInpatientInvestigations(context, admissionId)
  }

  assertNoPendingInpatientInvestigations(context: ActorContext, admissionId: string): void {
    this.#requireInpatientInvestigations().assertNoPending(context, admissionId)
  }

  readInpatientRecordLaboratorySources(context: RepositoryContext, admissionId: string) {
    return this.#requests.readInpatientRecordLaboratorySources(context, admissionId)
  }

  scheduleInpatientAngiography(
    context: ActorContext,
    admissionId: string,
    procedureId: string,
    transaction: CommandTransaction,
  ): void {
    this.#requireInpatientAngiography().schedule(context, admissionId, procedureId, transaction)
  }

  listSupersededDiagnosticReportIds(context: RepositoryContext): Set<string> {
    return this.#requests.listSupersededDiagnosticReportIds(context)
  }

  listAngiographyReportIdsByAdmission(context: RepositoryContext, admissionId: string): Map<string, string> {
    return this.#requests.listAngiographyReportIdsByAdmission(context, admissionId)
  }

  // ── Simulator / outbox execution hooks ──────────────────────────────────────

  acceptLaboratoryRequest(input: Parameters<DiagnosticsPort['acceptLaboratoryRequest']>[0]) {
    return this.#laboratory.acceptLaboratoryRequest(input)
  }

  startLaboratoryRequest(input: Parameters<DiagnosticsPort['startLaboratoryRequest']>[0]) {
    return this.#laboratory.startLaboratoryRequest(input)
  }

  reportLaboratoryRequest(input: Parameters<DiagnosticsPort['reportLaboratoryRequest']>[0]) {
    return this.#laboratory.reportLaboratoryRequest(input)
  }

  failLaboratoryResultGeneration(input: Parameters<DiagnosticsPort['failLaboratoryResultGeneration']>[0]) {
    return this.#laboratory.failLaboratoryResultGeneration(input)
  }

  processLisOrder(input: Parameters<DiagnosticsPort['processLisOrder']>[0]) {
    return this.#laboratory.processLisOrder(input)
  }

  acceptExaminationRequest(input: Parameters<DiagnosticsPort['acceptExaminationRequest']>[0]) {
    return this.#examination.accept(input)
  }

  startExaminationRequest(input: Parameters<DiagnosticsPort['startExaminationRequest']>[0]) {
    return this.#examination.start(input)
  }

  reportExaminationRequest(input: Parameters<DiagnosticsPort['reportExaminationRequest']>[0]) {
    return this.#examination.report(input)
  }

  failExaminationRequest(input: Parameters<DiagnosticsPort['failExaminationRequest']>[0]) {
    return this.#examination.fail(input)
  }

  acceptImagingRequest(input: Parameters<DiagnosticsPort['acceptImagingRequest']>[0]) {
    return this.#imaging.accept(input)
  }

  startImagingRequest(input: Parameters<DiagnosticsPort['startImagingRequest']>[0]) {
    return this.#imaging.start(input)
  }

  reportImagingRequest(input: Parameters<DiagnosticsPort['reportImagingRequest']>[0]) {
    return this.#imaging.report(input)
  }

  failImagingRequest(input: Parameters<DiagnosticsPort['failImagingRequest']>[0]) {
    return this.#imaging.fail(input)
  }

  acceptPathologyRequest(input: Parameters<DiagnosticsPort['acceptPathologyRequest']>[0]) {
    return this.#pathology.accept(input)
  }

  startPathologyRequest(input: Parameters<DiagnosticsPort['startPathologyRequest']>[0]) {
    return this.#pathology.start(input)
  }

  reportPathologyRequest(input: Parameters<DiagnosticsPort['reportPathologyRequest']>[0]) {
    return this.#pathology.report(input)
  }

  failPathologyRequest(input: Parameters<DiagnosticsPort['failPathologyRequest']>[0]) {
    return this.#pathology.fail(input)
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
