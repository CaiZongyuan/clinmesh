import type {
  ActorContext,
  CommandEffect,
  CommandTransaction,
  OutboxHandlerInput,
  RepositoryContext,
} from '../../../kernel/index.ts'
import type {
  InpatientChangesetExecutorPort,
  InpatientDischargeChangesetExtension,
  InpatientDrgBridgePort,
  InpatientModelExecutionOptions,
  InpatientPort,
} from '../ports.ts'
import { InpatientAdmissionService } from './inpatient-admission-service.ts'
import { InpatientDischargeService } from './inpatient-discharge.ts'
import { InpatientIntraoperativeReviewService } from './inpatient-intraoperative-review.ts'
import { InpatientMonitoringService } from './inpatient-monitoring.ts'
import { InpatientPciDataService } from './inpatient-pci-data.ts'
import { InpatientPciSelectionService } from './inpatient-pci-selection.ts'
import { InpatientRecordsService } from './inpatient-records.ts'
import { InpatientSurgeryRequestReasonService } from './inpatient-surgery-request-reason.ts'
import { InpatientSurgeryService } from './inpatient-surgery.ts'
import { InpatientTransfersService } from './inpatient-transfers.ts'
import {
  InpatientUnitContext,
  type InpatientUnitContextDeps,
} from './inpatient-unit-context.ts'

export type InpatientModuleServiceDeps = InpatientUnitContextDeps

/**
 * Thin acyclic façade composing the L2 Inpatient domain sub-services into `InpatientPort`.
 * Every sub-service depends strictly downward on `InpatientUnitContext` and lower layers.
 */
export class InpatientModuleService implements InpatientPort {
  readonly unit: InpatientUnitContext
  readonly admissions: InpatientAdmissionService
  readonly monitoring: InpatientMonitoringService
  readonly pciData: InpatientPciDataService
  readonly pciSelection: InpatientPciSelectionService
  readonly surgery: InpatientSurgeryService
  readonly transfers: InpatientTransfersService
  readonly discharge: InpatientDischargeService
  readonly records: InpatientRecordsService
  readonly surgeryRequestReasons: InpatientSurgeryRequestReasonService
  readonly intraoperativeReviews: InpatientIntraoperativeReviewService

  constructor(deps: InpatientModuleServiceDeps) {
    this.unit = new InpatientUnitContext(deps)
    this.admissions = new InpatientAdmissionService(this.unit)
    this.monitoring = new InpatientMonitoringService(this.unit)
    this.pciData = new InpatientPciDataService(this.unit)
    this.pciSelection = new InpatientPciSelectionService(this.unit)
    this.surgery = new InpatientSurgeryService(this.unit, this.pciSelection)
    this.transfers = new InpatientTransfersService(this.unit, this.surgery)
    this.discharge = new InpatientDischargeService(this.unit, this.surgery, this.transfers)
    this.records = new InpatientRecordsService(this.unit, this.surgery, this.transfers, this.discharge)
    this.surgeryRequestReasons = new InpatientSurgeryRequestReasonService(this.unit)
    this.intraoperativeReviews = new InpatientIntraoperativeReviewService(
      this.unit,
      this.surgery,
      this.pciSelection,
    )
  }

  attachDrgBridge(bridge: InpatientDrgBridgePort | undefined): void {
    this.unit.attachDrgBridge(bridge)
  }

  get drgEnabled(): boolean {
    return this.unit.drgEnabled
  }

  setDischargeChangesetExtension(extension: InpatientDischargeChangesetExtension | undefined): void {
    this.discharge.setChangesetExtension(extension)
  }

  createChangesetExecutor(): InpatientChangesetExecutorPort {
    return {
      readInpatientSignBaseline: (context, admissionId) => {
        const detail = this.admissions.detail(context, admissionId)
        return {
          admissionId: detail.admission.id,
          encounterId: detail.admission.id,
          encounterVersion: detail.admission.versionId,
          patientId: detail.admission.patientId,
          status: detail.admission.status,
          financialStatus: detail.admission.financialStatus,
        }
      },
      executeInpatientDischargeGroup: (input) => (
        this.discharge.executeChangesetDischargeGroup(input)
      ),
    }
  }

  // ── Access Control, Context & Cross-Module Binding Helpers ─────────────────

  assertRole(context: ActorContext, roles: readonly string[]): void {
    this.unit.assertRole(context, roles)
  }

  assertReadRole(context: ActorContext, roles: readonly string[]): void {
    this.unit.assertReadRole(context, roles)
  }

  assertNotArchived(context: ActorContext, admissionId: string): void {
    this.unit.assertNotArchived(context, admissionId)
  }

  admissionBinding(
    context: ActorContext,
    admissionId: string,
    options?: { readonly allowCompletedContext?: boolean | undefined },
  ) {
    return this.unit.admissionBinding(context, admissionId, options)
  }

  readAdmissionBinding(context: ActorContext, admissionId: string) {
    return this.unit.readAdmissionBinding(context, admissionId)
  }

  virtualTime(context: ActorContext): string {
    return this.unit.virtualTime(context)
  }

  readDiagnosis(context: ActorContext, admissionId: string) {
    return this.unit.readDiagnosis(context, admissionId)
  }

  recordDiagnosisConfirmation(
    context: ActorContext,
    input: Parameters<InpatientPort['recordDiagnosisConfirmation']>[1],
  ) {
    return this.unit.recordDiagnosisConfirmation(context, input)
  }

  confirmDiagnosis(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.admissions.confirmDiagnosis(context, raw, idempotencyKey)
  }

  // ── Admissions, Referrals, Beds, Catalog & Virtual Time ────────────────────

  list(context: ActorContext) {
    return this.admissions.list(context)
  }

  detail(context: ActorContext, admissionId: string) {
    return this.admissions.detail(context, admissionId)
  }

  catalog(context: ActorContext) {
    return this.admissions.catalog(context)
  }

  searchCatalog(context: ActorContext, raw: unknown) {
    return this.admissions.searchCatalog(context, raw)
  }

  referrals(context: ActorContext) {
    return this.admissions.referrals(context)
  }

  issueReferral(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.admissions.issueReferral(context, raw, idempotencyKey)
  }

  register(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.admissions.register(context, raw, idempotencyKey)
  }

  applyRegister(
    transaction: CommandTransaction,
    context: ActorContext,
    input: Parameters<InpatientPort['applyRegister']>[2],
    admissionId?: string,
  ) {
    return this.admissions.applyRegister(transaction, context, input, admissionId)
  }

  assignBed(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'receive' | 'move-bed') {
    return this.admissions.assignBed(context, raw, idempotencyKey, action)
  }

  swapBeds(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.admissions.swapBeds(context, raw, idempotencyKey)
  }

  advanceTime(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.admissions.advanceTime(context, raw, idempotencyKey)
  }

  // ── Transfers ──────────────────────────────────────────────────────────────

  transferCatalog(context: ActorContext) {
    return this.transfers.catalog(context)
  }

  readTransfers(context: ActorContext, admissionId: string) {
    return this.transfers.read(context, admissionId)
  }

  incomingTransfers(context: ActorContext) {
    return this.transfers.incoming(context)
  }

  requestTransfer(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.transfers.request(context, raw, idempotencyKey)
  }

  actionTransfer(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'handover' | 'receive' | 'cancel',
  ) {
    return this.transfers.action(context, raw, idempotencyKey, action)
  }

  // ── Surgery & PCI ──────────────────────────────────────────────────────────

  surgeryCatalog(context: ActorContext) {
    return this.surgery.catalog(context)
  }

  readSurgery(context: ActorContext, admissionId: string) {
    return this.surgery.read(context, admissionId)
  }

  executedSurgeries(context: ActorContext, admissionId: string) {
    return this.surgery.executedForAdmission(context, admissionId)
  }

  surgeryExecutionFacts(
    context: RepositoryContext,
    admissionId: string,
    status: 'in-progress' | 'completed',
  ) {
    return this.surgery.executionFacts(context, admissionId, status)
  }

  assertSurgeryExecution(context: ActorContext, admissionId: string, executionId: string): void {
    this.surgery.assertExecution(context, admissionId, executionId)
  }

  requestSurgery(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgery.request(context, raw, idempotencyKey)
  }

  confirmSurgeryConsent(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgery.confirmConsent(context, raw, idempotencyKey)
  }

  prepareSurgery(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'check-preop' | 'cancel') {
    return this.surgery.prepare(context, raw, idempotencyKey, action)
  }

  convertSurgeryToPci(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgery.convertToPci(context, raw, idempotencyKey)
  }

  finalizeSurgeryStandby(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgery.finalizeStandby(context, raw, idempotencyKey)
  }

  executeSurgery(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgery.execute(context, raw, idempotencyKey)
  }

  startSurgery(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgery.start(context, raw, idempotencyKey)
  }

  recordSurgeryMaterial(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgery.recordMaterial(context, raw, idempotencyKey)
  }

  recordSurgeryMedication(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgery.recordMedication(context, raw, idempotencyKey)
  }

  supplementSurgeryMaterial(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgery.supplementMaterial(context, raw, idempotencyKey)
  }

  correctSurgeryMaterial(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgery.correctMaterial(context, raw, idempotencyKey)
  }

  previewSurgeryCompletion(context: ActorContext, raw: unknown) {
    return this.surgery.previewCompletion(context, raw)
  }

  completeSurgery(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgery.complete(context, raw, idempotencyKey)
  }

  readSurgeryRequestReason(context: ActorContext, admissionId: string) {
    return this.surgeryRequestReasons.read(context, admissionId)
  }

  requestSurgeryRequestReason(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.surgeryRequestReasons.request(context, raw, idempotencyKey)
  }

  ownsSurgeryRequestReasonTask(workspaceId: string, epoch: string, taskId: string): boolean {
    return this.surgeryRequestReasons.owns(workspaceId, epoch, taskId)
  }

  processSurgeryRequestReasonEvent(
    event: OutboxHandlerInput,
    options: InpatientModelExecutionOptions,
  ) {
    return this.surgeryRequestReasons.process(event, options)
  }

  // ── PCI Data, Selection & Intraoperative Review ────────────────────────────

  readPciData(context: ActorContext) {
    return this.pciData.read(context)
  }

  preparePciData(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.pciData.prepare(context, raw, idempotencyKey)
  }

  readPciSelection(
    context: ActorContext,
    admissionId: string,
    requestId?: string,
    source?: 'current' | 'confirmation',
  ) {
    return this.pciSelection.read(context, admissionId, requestId, source)
  }

  listPciSelectionDrafts(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ) {
    return this.pciSelection.drafts(context, admissionId)
  }

  preparePendingPciSelections(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): void {
    this.pciSelection.preparePending(context, admissionId)
  }

  savePciSelection(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.pciSelection.save(context, raw, idempotencyKey)
  }

  confirmPciSelection(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.pciSelection.confirm(context, raw, idempotencyKey)
  }

  confirmPciSelectionDraftInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    materialIds: string[],
    effects: CommandEffect[],
  ) {
    return this.pciSelection.confirmDraftInTransaction(context, admissionId, requestId, materialIds, effects)
  }

  readIntraoperativeReviews(context: ActorContext, admissionId: string) {
    return this.intraoperativeReviews.read(context, admissionId)
  }

  refreshPendingIntraoperativeReviews(workspaceId?: string, epoch?: string, preloadedTaskIds?: readonly string[]): void {
    this.intraoperativeReviews.refreshPending(workspaceId, epoch, preloadedTaskIds)
  }

  ownsIntraoperativeReviewTask(workspaceId: string, epoch: string, taskId: string): boolean {
    return this.intraoperativeReviews.owns(workspaceId, epoch, taskId)
  }

  processIntraoperativeReviewEvent(
    event: OutboxHandlerInput,
    options: InpatientModelExecutionOptions,
  ) {
    return this.intraoperativeReviews.process(event, options)
  }

  // ── Discharge & Settlement ─────────────────────────────────────────────────

  readDischarge(context: ActorContext, admissionId: string) {
    return this.discharge.read(context, admissionId)
  }

  actionDischarge(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'issue' | 'depart' | 'recall' | 'clear',
  ) {
    return this.discharge.action(context, raw, idempotencyKey, action)
  }

  previewDischargeSettlement(context: ActorContext, admissionId: string) {
    return this.discharge.preview(context, admissionId)
  }

  dischargeSnapshot(context: ActorContext, admissionId: string) {
    return this.discharge.snapshot(context, admissionId)
  }

  settleDischarge(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.discharge.settle(context, raw, idempotencyKey)
  }

  // ── Daily Care & Health Monitoring ─────────────────────────────────────────

  readMonitoring(context: ActorContext, admissionId: string) {
    return this.monitoring.readMonitoring(context, admissionId)
  }

  readWardMonitoringOverview(context: ActorContext, wardId?: string) {
    return this.monitoring.readWardMonitoringOverview(context, wardId)
  }

  recordFluidIo(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.monitoring.recordFluidIo(context, raw, idempotencyKey)
  }

  recordGlucose(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.monitoring.recordGlucose(context, raw, idempotencyKey)
  }

  recordDailyCare(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.monitoring.recordDailyCare(context, raw, idempotencyKey)
  }

  // ── Medical Record Front Page & Archive ────────────────────────────────────

  readRecord(context: ActorContext, admissionId: string) {
    return this.records.read(context, admissionId)
  }

  submitRecord(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.records.submit(context, raw, idempotencyKey)
  }

  reviewRecord(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.records.review(context, raw, idempotencyKey)
  }

  archiveRecord(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.records.archive(context, raw, idempotencyKey)
  }

  // ── Outpatient Cross-Module Read Helpers ───────────────────────────────────

  isInpatientCase(context: RepositoryContext, caseId: string): boolean {
    return this.admissions.isInpatientCase(context, caseId)
  }

  hasActiveInpatientWork(context: RepositoryContext): boolean {
    return this.admissions.hasActiveInpatientWork(context)
  }

  hasActiveInpatientAdmission(context: RepositoryContext, patientId: string): boolean {
    return this.admissions.hasActiveInpatientAdmission(context, patientId)
  }

  listInpatientHistoryItems(context: ActorContext, patientId: string) {
    return this.admissions.listInpatientHistoryItems(context, patientId)
  }

  readInpatientHistoryDetail(context: ActorContext, patientId: string, entryId: string) {
    return this.admissions.readInpatientHistoryDetail(context, patientId, entryId)
  }
}
