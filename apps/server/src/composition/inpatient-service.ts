import type {
  InpatientBedsideQuestionnaireRecordInput,
  InpatientRiskAssessmentInput,
  InpatientVitalSignsInput,
} from '@clinmesh/contracts/clinical-scores'
import type { DrgRules } from '@clinmesh/contracts/drg'
import type { inpatientRegistrationInputSchema } from '@clinmesh/contracts/inpatient'
import type { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import type { GuidelineCorpus } from '../infrastructure/sqlite/guideline-corpus.ts'
import {
  BillingRepository,
  BillingService,
  InpatientBilling,
  InpatientBillingRepository,
  InpatientFinancialAdjustments,
  InpatientInsuranceAdjustments,
  InpatientMaterialEstimate,
  InpatientMaterialPlans,
  InpatientMaterialReservations,
  InpatientPayments,
  PaymentCollection,
  RefundLedger,
  type BillingPort,
  type DrgMaterialEstimateReadPort,
} from '../modules/billing/index.ts'
import { InpatientGuidelineAdvice, type CdsInpatientDataPort, type CdsPort } from '../modules/cds/index.ts'
import {
  InpatientAngiography,
  InpatientInvestigations,
  type DiagnosticsPort,
} from '../modules/diagnostics/index.ts'
import type {
  DrgCnService,
  InpatientDrg,
  InpatientDrgAgent,
  InpatientDrgExplanation,
  InpatientDrgFollowup,
  InpatientDrgReview,
} from '../modules/drg-cn/index.ts'
import {
  HospitalCatalogRepository,
  InpatientCatalogSearch,
  type ReferenceDataService,
} from '../modules/hospital-catalog/index.ts'
import { syntheticAccounts } from '../modules/identity/index.ts'
import {
  InpatientAdmissionRepository,
  InpatientError,
  InpatientEventPublisher,
  InpatientModuleService,
  InpatientMonitoringRepository,
  InpatientRecordRepository,
  InpatientSurgeryRepository,
  type InpatientDischargeService,
  type InpatientMonitoringService,
  type InpatientPciDataService,
  type InpatientPciSelectionService,
  type InpatientRecordsService,
  type InpatientSurgeryService,
  type InpatientTransfersService,
} from '../modules/inpatient/index.ts'
import type { OutpatientPort } from '../modules/outpatient/ports.ts'
import { InpatientOrders, type PharmacyPort } from '../modules/pharmacy/index.ts'
import type {
  ActorContext,
  CommandExecutor,
  CommandTransaction,
  OutboxHandlerInput,
  OutboxHandlerResult,
} from '../kernel/index.ts'
import {
  createBillingContextAdapter,
  createBillingInpatientContextAdapter,
  createBillingModelTaskAdapter,
  createBillingSimulatorAdapter,
} from './billing-context-adapter.ts'
import { createCdsInpatientDataAdapter } from './cds-context-adapter.ts'
import { createDiagnosticsInpatientHostAdapter } from './diagnostics-context-adapter.ts'
import {
  createAttachablePort,
  createInpatientDrgBridgeAdapter,
  createInpatientExternalContextAdapter,
  createInpatientModelExecutionOptions,
  createStandaloneInpatientBillingPort,
  createStandaloneInpatientCdsPort,
  createStandaloneInpatientDiagnosticsPort,
  createStandaloneInpatientOutpatientPort,
  createStandaloneInpatientPharmacyPort,
  type StandaloneModelExecutionArgs,
} from './inpatient-context-adapter.ts'
import {
  createInpatientOrdersCdsAdapter,
  createOrderSetCdsAdapter,
  createPharmacyBillingAdapter,
  createPharmacyInpatientContextAdapter,
} from './pharmacy-context-adapter.ts'
import type { WorkflowService } from './workflow-service.ts'

export { InpatientError }

function buildPreviewFastTrackActor(
  context: ActorContext,
  roleCode: 'registrar' | 'ward-nurse',
): ActorContext {
  const account = syntheticAccounts.find(item => item.roleCode === roleCode)!
  return {
    actorId: account.actorId,
    epoch: context.epoch,
    locationId: roleCode === 'ward-nurse' ? 'ward-general' : `location-${roleCode}`,
    organizationId: roleCode === 'ward-nurse' ? 'organization-inpatient-medicine' : 'organization-clinmesh',
    practitionerId: account.practitionerId,
    practitionerRoleId: `practitioner-role-${roleCode}`,
    roleCode,
    scenarioRunId: context.scenarioRunId,
    workspaceId: context.workspaceId,
  }
}

/**
 * Legacy compatibility façade composing the decomposed, 100%-acyclic L2 `inpatient`
 * module (`InpatientModuleService`) alongside existing L2 service wiring until M4
 * deletes `apps/server/src/application/`.
 */
export class InpatientService {
  readonly moduleService: InpatientModuleService
  readonly billing: InpatientBilling
  readonly billingService: BillingService
  readonly financialAdjustments: InpatientFinancialAdjustments
  readonly insuranceAdjustments: InpatientInsuranceAdjustments
  readonly orders: InpatientOrders
  readonly catalogSearch: InpatientCatalogSearch
  readonly pciSelection: InpatientPciSelectionService
  readonly monitoring: InpatientMonitoringService
  readonly angiography: InpatientAngiography
  readonly pciData: InpatientPciDataService
  readonly surgery: InpatientSurgeryService
  readonly records: InpatientRecordsService
  readonly payments: InpatientPayments
  readonly discharge: InpatientDischargeService
  readonly investigations: InpatientInvestigations
  readonly transfers: InpatientTransfersService
  readonly intraoperativeReviews: {
    owns(workspaceId: string, epoch: string, taskId: string): boolean
    read(context: ActorContext, admissionId: string): ReturnType<InpatientModuleService['readIntraoperativeReviews']>
    refreshPending(workspaceId?: string, epoch?: string, preloadedTaskIds?: readonly string[]): void
    process(event: OutboxHandlerInput, options: StandaloneModelExecutionArgs): Promise<OutboxHandlerResult>
  }
  readonly materialReservations: InpatientMaterialReservations
  readonly materialEstimates: InpatientMaterialEstimate
  readonly materialPlans: InpatientMaterialPlans
  readonly surgeryRequestReasons: {
    state(context: ActorContext, admissionId: string): ReturnType<InpatientModuleService['surgeryRequestReasons']['state']>
    read(context: ActorContext, admissionId: string): ReturnType<InpatientModuleService['readSurgeryRequestReason']>
    request(context: ActorContext, raw: unknown, key: string): ReturnType<InpatientModuleService['requestSurgeryRequestReason']>
    owns(workspaceId: string, epoch: string, taskId: string): boolean
    process(event: OutboxHandlerInput, options: StandaloneModelExecutionArgs): Promise<OutboxHandlerResult>
  }
  readonly guidelineAdvice: InpatientGuidelineAdvice
  readonly cdsInpatientPort: CdsInpatientDataPort
  readonly #billingPortHandle: ReturnType<typeof createAttachablePort<BillingPort>>
  readonly #cdsPortHandle: ReturnType<typeof createAttachablePort<CdsPort>>
  readonly #diagnosticsPortHandle: ReturnType<typeof createAttachablePort<DiagnosticsPort>>
  readonly #pharmacyPortHandle: ReturnType<typeof createAttachablePort<PharmacyPort>>
  readonly #outpatientPortHandle: ReturnType<typeof createAttachablePort<OutpatientPort>>
  #drgReadPort: DrgMaterialEstimateReadPort | undefined
  #drgCn: DrgCnService | undefined

  constructor(
    readonly database: ClinMeshDatabase,
    readonly fhir: FhirRepository,
    readonly commands: CommandExecutor,
    readonly referenceData: ReferenceDataService,
    readonly workflow: WorkflowService,
    _drgRules: DrgRules | null = null,
    _backgroundContextStatus: (context: ActorContext) => 'active' | 'inactive' | 'superseded' = () => 'inactive',
    estimateContextStatus: (context: ActorContext, operations: readonly string[]) => 'active' | 'inactive' | 'superseded' = () => 'inactive',
    guidelines?: GuidelineCorpus,
    options?: { readonly previewAutoAdmitReferrals?: boolean },
  ) {
    const billingRepository = new BillingRepository(database)
    const inpatientBillingRepository = new InpatientBillingRepository(database)
    const billingContext = createBillingContextAdapter(database)
    const simulator = createBillingSimulatorAdapter(database)
    const modelTasks = createBillingModelTaskAdapter(database)
    const inpatientContext = createBillingInpatientContextAdapter(this)

    const hospitalCatalogRepository = new HospitalCatalogRepository(database)
    const pharmacyInpatientContext = createPharmacyInpatientContextAdapter(this)
    const pharmacyBilling = createPharmacyBillingAdapter(database, fhir, () => this.billingService)
    const inpatientOrdersCds = createInpatientOrdersCdsAdapter({
      clinicalQuality: workflow.clinicalQuality,
      clinicalScores: workflow.clinicalScores,
      getInpatientData: () => this.cdsInpatientPort,
    })

    this.billing = new InpatientBilling({
      repository: inpatientBillingRepository,
      inpatientContext,
      fhir,
      commands,
    })
    this.orders = new InpatientOrders({
      billing: pharmacyBilling,
      catalogRepository: hospitalCatalogRepository,
      cds: inpatientOrdersCds,
      commands,
      contextPort: workflow.pharmacyContextPort,
      events: workflow.pharmacyEvents,
      fhir,
      inpatientContext: pharmacyInpatientContext,
      repository: workflow.pharmacyRepository,
    })
    this.catalogSearch = new InpatientCatalogSearch({
      repository: hospitalCatalogRepository,
      inTransaction: () => database.driver.inTransaction,
      commands,
      referenceData,
      assertReadRole: (context, roles) => this.assertReadRole(context, roles),
      orders: this.orders,
    })
    const diagnosticsInpatientHost = createDiagnosticsInpatientHostAdapter(this)
    this.angiography = new InpatientAngiography({
      commands,
      contextPort: workflow.diagnosticsContextPort,
      events: workflow.diagnosticsEvents,
      fhir,
      inpatientHost: diagnosticsInpatientHost,
      repository: workflow.diagnosticsRepository,
    })
    const collections = new PaymentCollection({
      repository: billingRepository,
      contextPort: billingContext,
      simulator,
    })
    const refunds = new RefundLedger({
      repository: billingRepository,
      simulator,
    })
    this.payments = new InpatientPayments({
      repository: inpatientBillingRepository,
      inpatientContext,
      simulator,
      commands,
      collections,
      refunds,
      insurance: workflow.insurance,
    })
    this.financialAdjustments = new InpatientFinancialAdjustments({
      repository: inpatientBillingRepository,
      contextPort: billingContext,
      inpatientContext,
      simulator,
      commands,
      ledger: refunds,
      payments: this.payments,
    })
    this.insuranceAdjustments = new InpatientInsuranceAdjustments({
      repository: inpatientBillingRepository,
      inpatientContext,
      commands,
      insurance: workflow.insurance,
      payments: this.payments,
      financialAdjustments: this.financialAdjustments,
    })
    this.payments.attachFinancialAdjustmentsReader((context, admissionId) => (
      this.financialAdjustments.snapshot(context, admissionId)
    ))
    this.financialAdjustments.attachInsuranceProjectionReader((context, admissionId) => (
      this.insuranceAdjustments.projection(context, admissionId)
    ))
    this.investigations = new InpatientInvestigations({
      catalog: hospitalCatalogRepository,
      commands,
      contextPort: workflow.diagnosticsContextPort,
      events: workflow.diagnosticsEvents,
      examination: workflow.examination,
      imaging: workflow.imaging,
      inpatientHost: diagnosticsInpatientHost,
      laboratory: workflow.laboratory,
      repository: workflow.diagnosticsRepository,
      requests: workflow.clinicalRequestKernel,
    })
    this.materialReservations = new InpatientMaterialReservations({
      repository: inpatientBillingRepository,
      inpatientContext,
      commands,
      fhir,
    })
    this.materialPlans = new InpatientMaterialPlans({
      repository: inpatientBillingRepository,
      inpatientContext,
      getDrgReadPort: () => this.#drgReadPort,
    })
    this.cdsInpatientPort = createCdsInpatientDataAdapter(this)
    this.guidelineAdvice = new InpatientGuidelineAdvice({
      clinicalData: workflow.cdsClinicalData,
      commands,
      fhir,
      ...(guidelines === undefined ? {} : { guidelines }),
      inpatientData: this.cdsInpatientPort,
      repository: workflow.cdsRepository,
      scores: workflow.clinicalScores,
    })
    this.materialEstimates = new InpatientMaterialEstimate({
      repository: inpatientBillingRepository,
      inpatientContext,
      modelTasks,
      commands,
      reservations: this.materialReservations,
      materialPlans: this.materialPlans,
      getDrgReadPort: () => this.#drgReadPort,
      contextStatus: estimateContextStatus,
    })
    this.billingService = new BillingService({
      insurance: workflow.insurance,
      outpatientRefunds: workflow.refunds,
      outpatientPayments: workflow,
      billingRepository,
      outpatientInvestigationBilling: workflow.outpatientInvestigationBilling,
      inpatientBilling: this.billing,
      inpatientRepository: inpatientBillingRepository,
      inpatientContext,
      inpatientPayments: this.payments,
      inpatientFinancialAdjustments: this.financialAdjustments,
      inpatientInsuranceAdjustments: this.insuranceAdjustments,
      materialEstimates: this.materialEstimates,
      materialPlans: this.materialPlans,
      materialReservations: this.materialReservations,
      onAttachDrgReadPort: (port) => {
        this.#drgReadPort = port
      },
    })
    workflow.attachBillingInvestigationPort(this.billingService)
    workflow.attachBillingPharmacyPort(this.billingService)
    workflow.orderSets.attachDependencies({
      cds: createOrderSetCdsAdapter({
        clinicalQuality: workflow.clinicalQuality,
        clinicalScores: workflow.clinicalScores,
        getInpatientData: () => this.cdsInpatientPort,
      }),
      diagnostics: {
        examinationServiceCatalog: (context) => workflow.examination.serviceCatalog(context),
        examinationState: (context, caseId) => workflow.examination.state(context, caseId),
        inpatientInvestigationCatalogSync: (context) => this.investigations.catalog(context, new Set()),
        readInpatientInvestigationSnapshot: (context, admissionId) => this.investigations.readSnapshot(context, admissionId),
      },
      inpatient: {
        commands,
        inpatientContext: pharmacyInpatientContext,
        orders: this.orders,
      },
    })

    // Compose the 100%-acyclic L2 Inpatient module service with attachable L2 port handles
    this.#billingPortHandle = createAttachablePort(createStandaloneInpatientBillingPort(this.billingService))
    this.#cdsPortHandle = createAttachablePort(createStandaloneInpatientCdsPort({
      clinicalQuality: workflow.clinicalQuality,
      getInpatientData: () => this.cdsInpatientPort,
    }))
    this.#diagnosticsPortHandle = createAttachablePort(createStandaloneInpatientDiagnosticsPort({
      requests: workflow.clinicalRequestKernel,
      investigations: this.investigations,
      angiography: this.angiography,
    }))
    this.#pharmacyPortHandle = createAttachablePort(createStandaloneInpatientPharmacyPort({
      orders: this.orders,
      repository: workflow.pharmacyRepository,
    }))
    this.#outpatientPortHandle = createAttachablePort(
      createStandaloneInpatientOutpatientPort(workflow.outpatientService),
    )

    this.moduleService = new InpatientModuleService({
      admissionRepo: new InpatientAdmissionRepository(database),
      monitoringRepo: new InpatientMonitoringRepository(database),
      surgeryRepo: new InpatientSurgeryRepository(database),
      recordRepo: new InpatientRecordRepository(database),
      fhir,
      commands,
      catalogRepository: hospitalCatalogRepository,
      referenceData,
      billing: this.#billingPortHandle.port,
      cds: this.#cdsPortHandle.port,
      diagnostics: this.#diagnosticsPortHandle.port,
      pharmacy: this.#pharmacyPortHandle.port,
      outpatient: this.#outpatientPortHandle.port,
      external: createInpatientExternalContextAdapter(database, fhir),
      events: new InpatientEventPublisher(),
      estimateContextStatus,
      catalogSearch: this.catalogSearch,
      ...(options?.previewAutoAdmitReferrals === true
        ? {
            previewAutoAdmitReferrals: {
              resolveActors: (context: ActorContext) => ({
                registrar: buildPreviewFastTrackActor(context, 'registrar'),
                wardNurse: buildPreviewFastTrackActor(context, 'ward-nurse'),
              }),
            },
          }
        : {}),
    })

    this.monitoring = this.moduleService.monitoring
    this.pciData = this.moduleService.pciData
    this.pciSelection = this.moduleService.pciSelection
    this.surgery = this.moduleService.surgery
    this.transfers = this.moduleService.transfers
    this.discharge = this.moduleService.discharge
    this.records = this.moduleService.records
    this.surgeryRequestReasons = {
      state: (context, admissionId) => this.moduleService.surgeryRequestReasons.state(context, admissionId),
      read: (context, admissionId) => this.moduleService.readSurgeryRequestReason(context, admissionId),
      request: (context, raw, key) => this.moduleService.requestSurgeryRequestReason(context, raw, key),
      owns: (workspaceId, epoch, taskId) => this.moduleService.ownsSurgeryRequestReasonTask(workspaceId, epoch, taskId),
      process: (event, options) => this.moduleService.processSurgeryRequestReasonEvent(
        event,
        createInpatientModelExecutionOptions(options),
      ),
    }
    this.intraoperativeReviews = {
      owns: (workspaceId, epoch, taskId) => this.moduleService.ownsIntraoperativeReviewTask(workspaceId, epoch, taskId),
      read: (context, admissionId) => this.moduleService.readIntraoperativeReviews(context, admissionId),
      refreshPending: (workspaceId, epoch, preloadedTaskIds) => this.moduleService.refreshPendingIntraoperativeReviews(workspaceId, epoch, preloadedTaskIds),
      process: (event, options) => this.moduleService.processIntraoperativeReviewEvent(
        event,
        createInpatientModelExecutionOptions(options),
      ),
    }
    this.guidelineAdvice.setDiseasePacks(workflow.diseasePacks)
    workflow.promptCards.setInpatient(this)
  }

  attachRuntimePorts(ports: {
    readonly billing: BillingPort
    readonly cds: CdsPort
    readonly diagnostics: DiagnosticsPort
    readonly pharmacy: PharmacyPort
    readonly outpatient: OutpatientPort
  }): void {
    this.#billingPortHandle.attach(ports.billing)
    this.#cdsPortHandle.attach(ports.cds)
    this.#diagnosticsPortHandle.attach(ports.diagnostics)
    this.#pharmacyPortHandle.attach(ports.pharmacy)
    this.#outpatientPortHandle.attach(ports.outpatient)
  }

  get drgReadPort(): DrgMaterialEstimateReadPort | undefined {
    return this.#drgReadPort
  }

  get drgEnabled(): boolean {
    return this.#drgCn !== undefined
  }

  attachDrgCn(drgCn: DrgCnService | undefined): void {
    this.#drgCn = drgCn
    this.moduleService.attachDrgBridge(
      drgCn === undefined ? undefined : createInpatientDrgBridgeAdapter(drgCn),
    )
  }

  #requireDrgCn(): DrgCnService {
    if (this.#drgCn === undefined) {
      throw new InpatientError('MODULE_DISABLED', '可选模块 "drg-cn" 未启用', 503)
    }
    return this.#drgCn
  }

  get drg(): InpatientDrg {
    return this.#requireDrgCn().drg
  }

  get followup(): InpatientDrgFollowup {
    return this.#requireDrgCn().followup
  }

  get drgAgent(): InpatientDrgAgent {
    return this.#requireDrgCn().drgAgent
  }

  get drgReview(): InpatientDrgReview {
    return this.#requireDrgCn().drgReview
  }

  get drgExplanations(): InpatientDrgExplanation {
    return this.#requireDrgCn().drgExplanations
  }

  recordVitalSigns(context: ActorContext, input: InpatientVitalSignsInput, idempotencyKey: string) {
    return this.workflow.clinicalScores.recordInpatientVitalSigns(this.cdsInpatientPort, context, input, idempotencyKey)
  }

  recordRiskAssessment(context: ActorContext, input: InpatientRiskAssessmentInput, idempotencyKey: string) {
    return this.workflow.clinicalScores.recordInpatientRiskAssessment(this.cdsInpatientPort, context, input, idempotencyKey)
  }

  readClinicalScores(context: ActorContext, admissionId: string) {
    return this.workflow.clinicalScores.readInpatientClinicalScores(this.cdsInpatientPort, context, admissionId)
  }

  readBedsideQuestionnaire(context: ActorContext, admissionId: string) {
    return this.workflow.clinicalScores.readInpatientBedsideQuestionnaire(this.cdsInpatientPort, context, admissionId)
  }

  recordBedsideQuestionnaire(
    context: ActorContext,
    input: InpatientBedsideQuestionnaireRecordInput,
    idempotencyKey: string,
  ) {
    return this.workflow.clinicalScores.recordInpatientBedsideQuestionnaire(
      this.cdsInpatientPort,
      context,
      input,
      idempotencyKey,
    )
  }

  readClinicalQuality(context: ActorContext, input: Parameters<WorkflowService['clinicalQuality']['readInpatient']>[2]) {
    return this.workflow.clinicalQuality.readInpatient(this.cdsInpatientPort, context, input)
  }

  readClinicalFactLedger(
    context: ActorContext,
    admissionId: string,
    options?: Parameters<WorkflowService['clinicalFactLedger']['readInpatientLedger']>[3],
  ) {
    return this.workflow.clinicalFactLedger.readInpatientLedger(this, context, admissionId, options)
  }

  recordClinicalFactVerification(
    context: ActorContext,
    admissionId: string,
    body: Parameters<WorkflowService['clinicalFactLedger']['recordInpatientVerification']>[1]['body'],
    idempotencyKey: string,
  ) {
    return this.workflow.clinicalFactLedger.recordInpatientVerification(this, {
      context,
      admissionId,
      body,
      idempotencyKey,
    })
  }

  readDiseasePacks(context: ActorContext, admissionId: string) {
    return this.workflow.diseasePacks.readInpatientPacks(this, context, admissionId)
  }

  toggleDiseasePack(
    context: ActorContext,
    admissionId: string,
    packId: string,
    body: unknown,
    idempotencyKey: string,
  ) {
    return this.workflow.diseasePacks.toggleInpatientPack(this, context, admissionId, packId, body, idempotencyKey)
  }

  readDiseasePackTaskReadiness(context: ActorContext, admissionId: string, packId: string, taskId: string) {
    return this.workflow.diseasePacks.readInpatientTaskReadiness(this, context, admissionId, packId, taskId)
  }

  readDiseasePackTaskFacts(context: ActorContext, admissionId: string, packId: string, taskId: string) {
    return this.workflow.diseasePacks.readInpatientTaskFacts(this, context, admissionId, packId, taskId)
  }

  authorizeDiseasePackTool(context: ActorContext, admissionId: string, packId: string, rawBody: unknown) {
    return this.workflow.diseasePacks.authorizePackToolInvocation({
      context,
      inpatient: this,
      packId,
      rawBody,
      subjectId: admissionId,
      subjectKind: 'inpatient',
    })
  }

  assertRole(context: ActorContext, roles: readonly string[]) {
    this.moduleService.assertRole(context, roles)
  }

  assertNotArchived(context: ActorContext, admissionId: string) {
    this.moduleService.assertNotArchived(context, admissionId)
  }

  assertReadRole(context: ActorContext, roles: readonly string[]) {
    this.moduleService.assertReadRole(context, roles)
  }

  readAdmissionBinding(context: ActorContext, admissionId: string) {
    return this.moduleService.readAdmissionBinding(context, admissionId)
  }

  virtualTime(context: ActorContext): string {
    return this.moduleService.virtualTime(context)
  }

  admissionBinding(context: ActorContext, admissionId: string) {
    return this.moduleService.admissionBinding(context, admissionId)
  }

  detail(context: ActorContext, admissionId: string) {
    return this.moduleService.detail(context, admissionId)
  }

  list(context: ActorContext) {
    return this.moduleService.list(context)
  }

  catalog(context: ActorContext) {
    return this.moduleService.catalog(context)
  }

  referrals(context: ActorContext) {
    return this.moduleService.referrals(context)
  }

  issueReferral(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.moduleService.issueReferral(context, raw, idempotencyKey)
  }

  register(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.moduleService.register(context, raw, idempotencyKey)
  }

  applyRegister(
    transaction: CommandTransaction,
    context: ActorContext,
    input: z.infer<typeof inpatientRegistrationInputSchema>,
    admissionId?: string,
  ) {
    return this.moduleService.applyRegister(transaction, context, input, admissionId)
  }

  assignBed(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'receive' | 'move-bed') {
    return this.moduleService.assignBed(context, raw, idempotencyKey, action)
  }

  swapBeds(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.moduleService.swapBeds(context, raw, idempotencyKey)
  }

  advanceTime(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.moduleService.advanceTime(context, raw, idempotencyKey)
  }

  readMonitoring(context: ActorContext, admissionId: string) {
    return this.moduleService.readMonitoring(context, admissionId)
  }

  recordFluidIo(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.moduleService.recordFluidIo(context, raw, idempotencyKey)
  }

  recordGlucose(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.moduleService.recordGlucose(context, raw, idempotencyKey)
  }

  recordDailyCare(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.moduleService.recordDailyCare(context, raw, idempotencyKey)
  }

  applyTransfer(
    context: ActorContext,
    admissionId: string,
    target: { wardId: string; organizationId: string; bedId: string },
    expectedVersion: string,
    time: string,
  ) {
    return this.moduleService.unit.applyTransfer(context, admissionId, target, expectedVersion, time)
  }
}
