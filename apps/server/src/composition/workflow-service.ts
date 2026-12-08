import type { InsuranceSource, InsuranceTarget } from '@clinmesh/contracts/insurance'
import type { ClinicalReviewerRecord } from '@clinmesh/contracts/knowledge-claims'
import { getHisOperation } from '@clinmesh/contracts/his-operations'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import type { GuidelineCorpus } from '../infrastructure/sqlite/guideline-corpus.ts'
import {
  CommandReceiptNotFoundError,
  type ActorContext,
  type BusinessClock,
  type CommandEffect,
  type CommandExecutor,
  type CommandTransaction,
  type InTransactionHookRegistry,
} from '../kernel/index.ts'
import type { AgentOutputScorerService } from '../modules/agent-runtime/index.ts'
import {
  BillingRepository,
  InsuranceError,
  InsuranceService,
  OutpatientInvestigationBilling,
  OutpatientPaymentsService,
  OutpatientRefunds,
  PaymentCollection,
  PaymentLedger,
  RefundLedger,
  type BillingInvestigationPort,
  type BillingPharmacyPort,
  type BillingPort,
} from '../modules/billing/index.ts'
import {
  CdsRepository,
  ClinicalQualityService,
  ClinicalScoreService,
  type CdsClinicalDataPort,
  type CdsPort,
} from '../modules/cds/index.ts'
import {
  ClinicalRequestKernel,
  DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  DiagnosticsEventPublisher,
  DiagnosticsRepository,
  ExaminationRequestService,
  ImagingRequestService,
  OutpatientLaboratoryService,
  PathologyRequestService,
  diagnosticsModule,
  type DiagnosticsContextPort,
  type DiagnosticsOutpatientHostPort,
  type DiagnosticsPort,
} from '../modules/diagnostics/index.ts'
import {
  HospitalCatalogRepository,
  type ReferenceDataService,
} from '../modules/hospital-catalog/index.ts'
import type { InpatientPort } from '../modules/inpatient/ports.ts'
import {
  DoctorRecommendationsService,
  OutpatientCaseRepository,
  OutpatientCaseSourceService,
  OutpatientClinicalDocumentService,
  OutpatientConsultationRepository,
  OutpatientConsultationService,
  OutpatientDiagnosisRepository,
  OutpatientDiagnosisService,
  OutpatientDocumentRepository,
  OutpatientEventPublisher,
  OutpatientRegistrationService,
  OutpatientService,
  OutpatientTriageService,
  OutpatientWorkflowContext,
  WorkflowError,
  outpatientModule,
} from '../modules/outpatient/index.ts'
import {
  OrderSetDraftService,
  OutpatientPrescriptionService,
  PharmacyEventPublisher,
  PharmacyRepository,
  type PharmacyContextPort,
  type PharmacyPort,
} from '../modules/pharmacy/index.ts'
import type {
  ClinicalFactLedgerService,
  ClinicalPromptCardService,
  DiseasePackExamService,
  DiseasePackRuntimeService,
  DsapGoldenBaselineRuntimeFactory,
  InvestigationService,
  KnowledgePipelineService,
  KnowledgeSemanticService,
  LocalSourceIngestionService,
} from '../modules/case-simulation/index.ts'
import {
  createBillingContextAdapter,
  createBillingOutpatientContextAdapter,
  createBillingSimulatorAdapter,
  readOutpatientInsuranceSource,
} from './billing-context-adapter.ts'
import {
  createCdsClinicalDataAdapter,
  createCdsMedicationCatalogAdapter,
  createCdsOutpatientDataAdapter,
} from './cds-context-adapter.ts'
import {
  createDiagnosticsBillingAdapter,
  createDiagnosticsContextAdapter,
  createDiagnosticsOutpatientHostAdapter,
} from './diagnostics-context-adapter.ts'
import {
  createDsapCoreServices,
  createDsapRuntimeServices,
  createOrderIndicationEnforcer,
} from './dsap-bundle.ts'
import {
  createOutpatientCatalogAdapter,
  createOutpatientExternalContextAdapter,
  createStandaloneOutpatientBillingPort,
  createStandaloneOutpatientCdsPort,
  createStandaloneOutpatientDiagnosticsPort,
  createStandaloneOutpatientPharmacyPort,
} from './outpatient-context-adapter.ts'
import {
  createOrderSetCdsAdapter,
  createOutpatientPrescriptionCdsAdapter,
  createPharmacyBillingAdapter,
  createPharmacyContextAdapter,
  createPharmacyOutpatientContextAdapter,
} from './pharmacy-context-adapter.ts'

export { laboratoryServiceCodings } from '../modules/diagnostics/index.ts'
export { WorkflowError } from '../modules/outpatient/index.ts'

/**
 * Legacy compatibility façade composing the decomposed L2 `outpatient` module
 * (`OutpatientService`), L2 `billing` outpatient payments (`OutpatientPaymentsService`),
 * and existing L2 sub-services (`cds`, `diagnostics`, `pharmacy`) until M3.6/M4 finish
 * migrating `inpatient` and `case-simulation`.
 */
const workflowReportHookDisposers = new WeakMap<InTransactionHookRegistry, () => void>()

export class WorkflowService {
  readonly refunds: OutpatientRefunds
  readonly insurance: InsuranceService
  readonly outpatientPayments: OutpatientPaymentsService
  readonly outpatientService: OutpatientService
  readonly #commands: CommandExecutor
  readonly #context: OutpatientWorkflowContext
  readonly #now: () => Date
  readonly #payments: PaymentLedger
  readonly #collections: PaymentCollection
  readonly #outpatientBilling: OutpatientInvestigationBilling
  readonly #requests: ClinicalRequestKernel
  #billingInvestigationPort: BillingInvestigationPort | undefined
  #billingPharmacyPort: BillingPharmacyPort | undefined
  #inpatientPort: InpatientPort | undefined
  readonly diagnosticsRepository: DiagnosticsRepository
  readonly diagnosticsContextPort: DiagnosticsContextPort
  readonly diagnosticsOutpatientHost: DiagnosticsOutpatientHostPort
  readonly diagnosticsEvents: DiagnosticsEventPublisher
  readonly pharmacyRepository: PharmacyRepository
  readonly businessClock: BusinessClock
  readonly inTransactionHooks: InTransactionHookRegistry
  readonly pharmacyContextPort: PharmacyContextPort
  readonly pharmacyEvents: PharmacyEventPublisher
  readonly #prescriptions: OutpatientPrescriptionService
  readonly #laboratory: OutpatientLaboratoryService
  readonly examination: ExaminationRequestService
  readonly imaging: ImagingRequestService
  readonly pathology: PathologyRequestService
  readonly clinicalFactLedger: ClinicalFactLedgerService
  readonly localIngestion: LocalSourceIngestionService
  readonly clinicalScores: ClinicalScoreService
  readonly clinicalQuality: ClinicalQualityService
  readonly diseasePacks: DiseasePackRuntimeService
  readonly diseasePackExam: DiseasePackExamService
  readonly knowledgeSemantics: KnowledgeSemanticService
  readonly knowledgePipeline: KnowledgePipelineService
  readonly agentOutputScorer: AgentOutputScorerService
  readonly cdsClinicalData: CdsClinicalDataPort
  readonly cdsRepository: CdsRepository
  readonly orderSets: OrderSetDraftService
  readonly promptCards: ClinicalPromptCardService

  constructor(
    database: ClinMeshDatabase,
    fhir: FhirRepository,
    commands: CommandExecutor,
    options: {
      businessClock?: BusinessClock
      inTransactionHooks?: InTransactionHookRegistry
      createBaselineRuntime?: DsapGoldenBaselineRuntimeFactory
      diseasePacks?: readonly unknown[]
      diseasePackDirs?: readonly string[]
      diseasePackDirRoot?: string
      diseasePackVerifyFingerprint?: boolean
      hospitalOverlays?: readonly unknown[]
      includeBuiltinDraftDiseasePacks?: boolean
      registeredClinicianReviewers?: readonly ClinicalReviewerRecord[]
      skipStartupExamVerification?: boolean
      guidelines?: GuidelineCorpus
      investigation?: Pick<InvestigationService, 'generationCapabilityForCase'>
      now?: () => Date
      referenceData?: ReferenceDataService
      tokenSecret: string
      readInpatientInsuranceSource?: (context: ActorContext, target: InsuranceTarget) => InsuranceSource
      onInpatientInsuranceAllocationChanged?: (
        context: ActorContext,
        source: InsuranceSource,
        transaction: CommandTransaction,
        effects: CommandEffect[],
      ) => void
      assertInpatientInsuranceChangeAllowed?: (
        context: ActorContext,
        source: InsuranceSource,
        action: 'settle' | 'cancel',
      ) => void
    },
  ) {
    this.#commands = commands
    this.#now = options.now ?? (() => new Date())
    this.businessClock = options.businessClock ?? commands.businessClock
    if (
      options.inTransactionHooks !== undefined
      && options.inTransactionHooks !== commands.inTransactionHooks
    ) {
      throw new Error('WorkflowService received mismatched commands.inTransactionHooks and inTransactionHooks instances')
    }
    this.inTransactionHooks = options.inTransactionHooks ?? commands.inTransactionHooks
    const billingRepository = new BillingRepository(database)
    const billingContextPort = createBillingContextAdapter(database, this.businessClock)
    const billingOutpatientContext = createBillingOutpatientContextAdapter(database)
    const billingSimulator = createBillingSimulatorAdapter(database)
    this.#payments = new PaymentLedger(billingRepository)
    this.#collections = new PaymentCollection({
      repository: billingRepository,
      contextPort: billingContextPort,
      simulator: billingSimulator,
    })
    this.#outpatientBilling = new OutpatientInvestigationBilling({
      repository: billingRepository,
      outpatientContext: billingOutpatientContext,
      ledger: this.#payments,
    })
    const hospitalCatalogRepository = new HospitalCatalogRepository(database)

    // 1. Diagnostics & Billing shared kernels
    this.diagnosticsRepository = new DiagnosticsRepository(database)
    this.diagnosticsContextPort = createDiagnosticsContextAdapter(database, this.businessClock)
    this.diagnosticsEvents = new DiagnosticsEventPublisher()
    const diagnosticsBilling = createDiagnosticsBillingAdapter(
      database,
      fhir,
      this.#outpatientBilling,
      () => this.#billingInvestigationPort,
      this.businessClock,
    )
    this.#requests = new ClinicalRequestKernel({
      repository: this.diagnosticsRepository,
      contextPort: this.diagnosticsContextPort,
      billing: diagnosticsBilling,
      events: this.diagnosticsEvents,
    })

    // 2. Outpatient module repositories, context & standalone L2 ports (upgraded via attachRuntimePorts in runtime.ts)
    const outpatientEvents = new OutpatientEventPublisher()
    const outpatientExternalContext = createOutpatientExternalContextAdapter(database, {
      businessClock: this.businessClock,
      getInpatientPort: () => this.#inpatientPort,
    })
    const outpatientCatalog = createOutpatientCatalogAdapter(hospitalCatalogRepository, options.referenceData)
    const standaloneBillingPort = createStandaloneOutpatientBillingPort({
      billingRepository,
      outpatientBilling: this.#outpatientBilling,
    })
    this.#context = new OutpatientWorkflowContext({
      billing: standaloneBillingPort,
      catalog: outpatientCatalog,
      cases: new OutpatientCaseRepository(database),
      cds: {} as CdsPort,
      commands,
      consultations: new OutpatientConsultationRepository(database),
      diagnoses: new OutpatientDiagnosisRepository(database),
      diagnostics: {} as DiagnosticsPort,
      documents: new OutpatientDocumentRepository(database),
      events: outpatientEvents,
      externalContext: outpatientExternalContext,
      fhir,
      now: this.#now,
      pharmacy: {} as PharmacyPort,
      tokenSecret: options.tokenSecret,
    })

    // 3. Diagnostics host adapter
    this.diagnosticsOutpatientHost = createDiagnosticsOutpatientHostAdapter(
      database,
      this.#context,
      {
        assertDoctorCaseAccessible: (context, caseId) => {
          this.outpatientService.doctorCaseDetail(context, caseId)
        },
        ...(options.investigation === undefined ? {} : { investigation: options.investigation }),
        ...(options.referenceData === undefined ? {} : { referenceData: options.referenceData }),
      },
    )

    // 4. DSAP Fact Ledger, Local Ingestion, CDS & DSAP Runtime services
    const dsapCore = createDsapCoreServices({
      commands,
      database,
      fhir,
      outpatientContext: this.#context,
    })
    this.clinicalFactLedger = dsapCore.clinicalFactLedger
    this.localIngestion = dsapCore.localIngestion
    this.cdsRepository = new CdsRepository(database)
    this.cdsClinicalData = createCdsClinicalDataAdapter(database)
    const cdsOutpatientData = createCdsOutpatientDataAdapter(database, this.#context)
    const cdsMedicationCatalog = createCdsMedicationCatalogAdapter(database)
    this.clinicalScores = new ClinicalScoreService({
      clinicalData: this.cdsClinicalData,
      commands,
      factLedger: this.clinicalFactLedger,
      fhir,
      ...(options.guidelines === undefined ? {} : { guidelines: options.guidelines }),
      medicationCatalog: cdsMedicationCatalog,
      outpatientData: cdsOutpatientData,
      repository: this.cdsRepository,
    })
    this.clinicalQuality = new ClinicalQualityService({
      clinicalData: this.cdsClinicalData,
      commands,
      factLedger: this.clinicalFactLedger,
      fhir,
      medicationCatalog: cdsMedicationCatalog,
      outpatientData: cdsOutpatientData,
      repository: this.cdsRepository,
      scores: this.clinicalScores,
    })
    const dsapRuntime = createDsapRuntimeServices({
      clinicalFactLedger: this.clinicalFactLedger,
      clinicalQuality: this.clinicalQuality,
      clinicalScores: this.clinicalScores,
      commands,
      database,
      fhir,
      options: { ...options, now: this.#now },
      outpatientContext: this.#context,
      readAdapters: dsapCore.readAdapters,
    })
    this.diseasePacks = dsapRuntime.diseasePacks
    this.diseasePackExam = dsapRuntime.diseasePackExam
    this.knowledgeSemantics = dsapRuntime.knowledgeSemantics
    this.knowledgePipeline = dsapRuntime.knowledgePipeline
    this.agentOutputScorer = dsapRuntime.agentOutputScorer
    this.promptCards = dsapRuntime.promptCards

    // 5. Billing outpatient payments, insurance & refunds
    this.outpatientPayments = new OutpatientPaymentsService({
      repository: billingRepository,
      fhir,
      commands,
      contextPort: billingContextPort,
      outpatientContext: billingOutpatientContext,
      simulator: billingSimulator,
      ledger: this.#payments,
      collections: this.#collections,
      outpatientBilling: this.#outpatientBilling,
      getInsurance: () => this.insurance,
      now: this.#now,
      tokenSecret: options.tokenSecret,
    })
    this.insurance = new InsuranceService({
      repository: billingRepository,
      contextPort: billingContextPort,
      commands,
      options: {
        now: this.#now,
        readSource: (context, target) => {
          if (target.kind === 'outpatient') return readOutpatientInsuranceSource(database, context, target)
          if (options.readInpatientInsuranceSource === undefined) {
            throw new InsuranceError('INSURANCE_SOURCE_UNAVAILABLE', '住院医保入口尚未启用')
          }
          return options.readInpatientInsuranceSource(context, target)
        },
        assertChangeAllowed: (context, source, action) => {
          if (source.target.kind === 'inpatient') {
            options.assertInpatientInsuranceChangeAllowed?.(context, source, action)
            return
          }
          this.outpatientPayments.assertOutpatientInsuranceChangeAllowed(context, source, action)
        },
        onAllocationChanged: (context, source, transaction, effects) => {
          if (source.target.kind === 'inpatient') {
            options.onInpatientInsuranceAllocationChanged?.(context, source, transaction, effects)
            return
          }
          this.outpatientPayments.onOutpatientInsuranceAllocationChanged(context, source, transaction, effects)
        },
      },
    })
    this.refunds = new OutpatientRefunds({
      repository: billingRepository,
      contextPort: billingContextPort,
      outpatientContext: billingOutpatientContext,
      fhir,
      commands,
      ledger: new RefundLedger({
        repository: billingRepository,
        simulator: billingSimulator,
      }),
      payments: this.#payments,
      collections: this.#collections,
      investigationBilling: this.#outpatientBilling,
      now: this.#now,
      virtualTime: context => this.#context.virtualTime(context),
      tokenSecret: options.tokenSecret,
      onFundsChanged: context => this.#context.completeScenarioIfReady(context).effects,
    })

    // 6. Diagnostics & Pharmacy outpatient services
    const enforceOrderIndication = createOrderIndicationEnforcer(
      this.diagnosticsContextPort,
      this.clinicalQuality,
    )
    const requestHost = {
      assertCaseResponsibility: (context: ActorContext, caseId: string) => (
        this.#context.assertCaseResponsibility(context, caseId)
      ),
      assertExpectedVersions: (expectedVersions: Record<string, string>, references: string[]) => (
        this.#context.assertExpectedVersions(expectedVersions, references)
      ),
      caseByEncounter: (context: ActorContext, encounterId: string) => (
        this.#context.caseByEncounter(context, encounterId)
      ),
      enforceOrderIndication,
      hasConsultation: (context: ActorContext, caseId: string) => (
        this.#context.hasConsultation(context, caseId)
      ),
      virtualTime: (context: ActorContext) => this.#context.virtualTime(context),
    }
    this.examination = new ExaminationRequestService({
      billing: diagnosticsBilling,
      catalog: hospitalCatalogRepository,
      commands,
      contextPort: this.diagnosticsContextPort,
      events: this.diagnosticsEvents,
      fhir,
      host: requestHost,
      repository: this.diagnosticsRepository,
      requests: this.#requests,
    })
    this.pharmacyRepository = new PharmacyRepository(database)
    this.pharmacyContextPort = createPharmacyContextAdapter(database, this.businessClock)
    this.pharmacyEvents = new PharmacyEventPublisher()
    const pharmacyBilling = createPharmacyBillingAdapter(
      database,
      fhir,
      () => this.#billingPharmacyPort,
      this.businessClock,
    )
    const pharmacyOutpatientContext = createPharmacyOutpatientContextAdapter(
      database,
      this.#context,
      {
        completeScenarioIfReady: (context, now) => (
          this.#context.completeScenarioIfReady(context, now)
        ),
      },
    )
    this.orderSets = new OrderSetDraftService({
      catalogRepository: hospitalCatalogRepository,
      cds: createOrderSetCdsAdapter({
        clinicalQuality: this.clinicalQuality,
        clinicalScores: this.clinicalScores,
      }),
      commands,
      contextPort: this.pharmacyContextPort,
      diagnostics: {
        examinationServiceCatalog: (context) => this.examination.serviceCatalog(context),
        examinationState: (context, caseId) => this.examination.state(context, caseId),
        inpatientInvestigationCatalogSync: () => {
          throw new WorkflowError('WORKFLOW_CONFLICT', '住院检查目录尚未挂载')
        },
        readInpatientInvestigationSnapshot: () => {
          throw new WorkflowError('WORKFLOW_CONFLICT', '住院检查快照尚未挂载')
        },
      },
      fhir,
      outpatientContext: pharmacyOutpatientContext,
    })
    this.orderSets.setDiseasePacks(this.diseasePacks)
    this.imaging = new ImagingRequestService({
      billing: diagnosticsBilling,
      catalog: hospitalCatalogRepository,
      commands,
      contextPort: this.diagnosticsContextPort,
      events: this.diagnosticsEvents,
      fhir,
      host: requestHost,
      repository: this.diagnosticsRepository,
      requests: this.#requests,
    })
    this.pathology = new PathologyRequestService({
      billing: diagnosticsBilling,
      catalog: hospitalCatalogRepository,
      commands,
      contextPort: this.diagnosticsContextPort,
      events: this.diagnosticsEvents,
      fhir,
      host: requestHost,
      repository: this.diagnosticsRepository,
      requests: this.#requests,
    })
    this.#prescriptions = new OutpatientPrescriptionService({
      billing: pharmacyBilling,
      catalog: hospitalCatalogRepository,
      cds: createOutpatientPrescriptionCdsAdapter(this.clinicalQuality),
      commands,
      contextPort: this.pharmacyContextPort,
      events: this.pharmacyEvents,
      fhir,
      outpatientContext: pharmacyOutpatientContext,
      repository: this.pharmacyRepository,
    })
    this.#laboratory = new OutpatientLaboratoryService({
      billing: diagnosticsBilling,
      catalog: hospitalCatalogRepository,
      commands,
      contextPort: this.diagnosticsContextPort,
      events: this.diagnosticsEvents,
      fhir,
      host: {
        enforceOrderIndication,
      },
      outpatientHost: this.diagnosticsOutpatientHost,
      repository: this.diagnosticsRepository,
      requests: this.#requests,
    })

    // 7. Wire standalone L2 ports into OutpatientWorkflowContext & assemble decomposed OutpatientService
    this.#context.attachPorts({
      billing: standaloneBillingPort,
      cds: createStandaloneOutpatientCdsPort(this.clinicalQuality),
      diagnostics: createStandaloneOutpatientDiagnosticsPort({
        requests: this.#requests,
        laboratory: this.#laboratory,
        examination: this.examination,
        imaging: this.imaging,
        pathology: this.pathology,
      }),
      pharmacy: createStandaloneOutpatientPharmacyPort(this.#prescriptions),
    })

    const caseSources = new OutpatientCaseSourceService(this.#context)
    const clinicalDocuments = new OutpatientClinicalDocumentService({
      context: this.#context,
      caseSources,
    })
    const diagnoses = new OutpatientDiagnosisService(this.#context)
    const consultation = new OutpatientConsultationService({
      context: this.#context,
      caseSources,
      clinicalDocuments,
      diagnoses,
    })
    const registration = new OutpatientRegistrationService({
      context: this.#context,
      caseSources,
      onPersonaOpeningTurn: (context, caseId, persona) => {
        consultation.appendPersonaOpeningTurn(context, caseId, persona)
      },
    })
    const triage = new OutpatientTriageService(this.#context)
    const recommendations = new DoctorRecommendationsService({
      context: this.#context,
      consultation,
      diagnoses,
    })
    this.outpatientService = new OutpatientService({
      context: this.#context,
      events: outpatientEvents,
      caseSources,
      registration,
      triage,
      consultation,
      diagnoses,
      clinicalDocuments,
      recommendations,
    })
    // 在组合层接入内核同事务钩子注册表，挂载 diagnostics -> outpatient 报告发布钩子。
    if (!this.inTransactionHooks.hasModuleDeclaration('diagnostics')) {
      this.inTransactionHooks.declareModule(diagnosticsModule)
    }
    if (!this.inTransactionHooks.hasModuleDeclaration('outpatient')) {
      this.inTransactionHooks.declareModule(outpatientModule)
    }
    this.inTransactionHooks.validateDeclarations()
    workflowReportHookDisposers.get(this.inTransactionHooks)?.()
    const disposeReportHook = this.inTransactionHooks.register(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: (payload, hookContext) => {
        // 仅检验报告以报告卡形式注入门诊医患对话；功能检查、放射与病理报告不注入患者对话卡片。
        if (payload.kind !== 'laboratory') return
        this.outpatientService.appendReportCardTurn(
          hookContext.transaction,
          payload.context,
          payload.caseId,
          {
            reportName: payload.reportName ?? '检验报告',
            reportReference: payload.reportReference,
          },
        )
      },
    })
    workflowReportHookDisposers.set(this.inTransactionHooks, disposeReportHook)
    this.diseasePackExam.restorePersistedActivations()
    if (!options.skipStartupExamVerification) {
      this.diseasePackExam.verifyStartupActivePacks()
    }
  }

  get clinicalRequestKernel(): ClinicalRequestKernel {
    return this.#requests
  }

  get laboratory(): OutpatientLaboratoryService {
    return this.#laboratory
  }

  get outpatientPrescriptions(): OutpatientPrescriptionService {
    return this.#prescriptions
  }

  get outpatientInvestigationBilling(): OutpatientInvestigationBilling {
    return this.#outpatientBilling
  }

  attachBillingInvestigationPort(port: BillingInvestigationPort): void {
    this.#billingInvestigationPort = port
  }

  attachBillingPharmacyPort(port: BillingPharmacyPort): void {
    this.#billingPharmacyPort = port
  }

  attachInpatientPort(port: InpatientPort): void {
    this.#inpatientPort = port
  }

  attachRuntimePorts(ports: {
    readonly billing?: BillingPort
    readonly cds?: CdsPort
    readonly diagnostics?: DiagnosticsPort
    readonly pharmacy?: PharmacyPort
  }): void {
    this.#context.attachPorts(ports)
  }

  // ── Command Receipt (cross-cutting kernel lookup) ──────────────────────────

  commandReceipt(context: ActorContext, operationId: string, idempotencyKey: string) {
    const operation = getHisOperation(
      operationId === 'synthetic-case.authored-pack.prepare'
        ? 'admin.authored-case-pack.prepare'
        : operationId,
    )
    try {
      const receipt = this.#commands.readReceipt(context, operation.commandOperation ?? operation.id, idempotencyKey)
      return { ...receipt, operationId }
    } catch (error) {
      if (!(error instanceof CommandReceiptNotFoundError)) throw error
      const accepted = operationId === 'encounter.consultation.ask'
        ? this.#commands.readReceipt(context, 'consultation.doctor-turn.append', `${idempotencyKey}:doctor-turn`)
        : operationId === 'encounter.consultation.reply.retry'
          ? this.#commands.readReceipt(context, 'consultation.reply.accept', idempotencyKey)
          : undefined
      if (accepted === undefined) throw error
      return { ...accepted, idempotencyKey, operationId, status: 'executing' as const }
    }
  }

  // ── Outpatient Forwarding Façade (delegates to modules/outpatient) ─────────

  registrationCatalog(context: ActorContext) {
    return this.outpatientService.registrationCatalog(context)
  }

  clinicalCatalog(context: ActorContext) {
    return this.outpatientService.clinicalCatalog(context)
  }

  serviceCatalog(context: ActorContext, input: Parameters<OutpatientService['serviceCatalog']>[1]) {
    return this.outpatientService.serviceCatalog(context, input)
  }

  orderHospitalService(input: Parameters<OutpatientService['orderHospitalService']>[0]) {
    return this.outpatientService.orderHospitalService(input)
  }

  completeHospitalService(input: Parameters<OutpatientService['completeHospitalService']>[0]) {
    return this.outpatientService.completeHospitalService(input)
  }

  registrationQueue(context: ActorContext, pageSize: number, page = 1) {
    return this.outpatientService.registrationQueue(context, pageSize, page)
  }

  createPatient(input: Parameters<OutpatientService['createPatient']>[0]) {
    return this.outpatientService.createPatient(input)
  }

  searchPatients(input: Parameters<OutpatientService['searchPatients']>[0]) {
    return this.outpatientService.searchPatients(input)
  }

  register(input: Parameters<OutpatientService['register']>[0]) {
    return this.outpatientService.register(input)
  }

  replaySyntheticCases(input: Parameters<OutpatientService['replaySyntheticCases']>[0]) {
    this.outpatientService.replaySyntheticCases(input)
  }

  startSyntheticCase(input: Parameters<OutpatientService['startSyntheticCase']>[0]) {
    return this.outpatientService.startSyntheticCase(input)
  }

  applyMaterializeSyntheticOutpatientVisit(
    transaction: CommandTransaction,
    input: Parameters<OutpatientService['applyMaterializeSyntheticOutpatientVisit']>[1],
  ) {
    return this.outpatientService.applyMaterializeSyntheticOutpatientVisit(transaction, input)
  }

  applyStartSyntheticCase<Data>(
    transaction: CommandTransaction,
    input: Parameters<OutpatientService['applyStartSyntheticCase']>[1],
    materialize: (transaction: CommandTransaction) => { data: Data; effects: CommandEffect[] },
  ) {
    return this.outpatientService.applyStartSyntheticCase(transaction, input, materialize)
  }

  applyMaterializeSyntheticPatient(input: Parameters<OutpatientService['applyMaterializeSyntheticPatient']>[0]) {
    return this.outpatientService.applyMaterializeSyntheticPatient(input)
  }

  triageQueue(
    context: ActorContext,
    pageSize: number,
    status: 'completed' | 'exception' | 'pending' = 'pending',
    page = 1,
  ) {
    return this.outpatientService.triageQueue(context, pageSize, status, page)
  }

  recordTriage(input: Parameters<OutpatientService['recordTriage']>[0]) {
    return this.outpatientService.recordTriage(input)
  }

  doctorQueue(
    context: ActorContext,
    pageSize: number,
    page = 1,
    view?: Parameters<OutpatientService['doctorQueue']>[3],
  ) {
    return this.outpatientService.doctorQueue(context, pageSize, page, view)
  }

  doctorCaseDetail(context: ActorContext, caseId: string) {
    return this.outpatientService.doctorCaseDetail(context, caseId)
  }

  doctorRecommendationCase(
    context: ActorContext,
    caseId: string,
    inactiveReason?: Parameters<OutpatientService['doctorRecommendationCase']>[2],
  ) {
    return this.outpatientService.doctorRecommendationCase(context, caseId, inactiveReason)
  }

  doctorRecommendationMedications(context: ActorContext) {
    return this.outpatientService.doctorRecommendationMedications(context)
  }

  doctorCompletedCases(context: ActorContext, filters: Parameters<OutpatientService['doctorCompletedCases']>[1]) {
    return this.outpatientService.doctorCompletedCases(context, filters)
  }

  doctorCompletedCaseDetail(context: ActorContext, caseId: string) {
    return this.outpatientService.doctorCompletedCaseDetail(context, caseId)
  }

  doctorCaseHistory(
    context: ActorContext,
    currentCaseId: string,
    input: Parameters<OutpatientService['doctorCaseHistory']>[2],
  ) {
    return this.outpatientService.doctorCaseHistory(context, currentCaseId, input)
  }

  doctorCaseHistoryDetail(
    context: ActorContext,
    currentCaseId: string,
    input: Parameters<OutpatientService['doctorCaseHistoryDetail']>[2],
  ) {
    return this.outpatientService.doctorCaseHistoryDetail(context, currentCaseId, input)
  }

  doctorRecommendationHistory(context: ActorContext, currentCaseId: string) {
    return this.outpatientService.doctorRecommendationHistory(context, currentCaseId)
  }

  startFirstVisit(input: Parameters<OutpatientService['startFirstVisit']>[0]) {
    return this.outpatientService.startFirstVisit(input)
  }

  startRevisit(input: Parameters<OutpatientService['startRevisit']>[0]) {
    return this.outpatientService.startRevisit(input)
  }

  authorizeConsultation(context: ActorContext, encounterId: string, doctorSequence?: number) {
    return this.outpatientService.authorizeConsultation(context, encounterId, doctorSequence)
  }

  casePersonaBinding(context: ActorContext, caseId: string) {
    return this.outpatientService.casePersonaBinding(context, caseId)
  }

  caseIdByEncounter(context: ActorContext, encounterId: string) {
    return this.outpatientService.caseIdByEncounter(context, encounterId)
  }

  appendDoctorConsultationTurn(input: Parameters<OutpatientService['appendDoctorConsultationTurn']>[0]) {
    return this.outpatientService.appendDoctorConsultationTurn(input)
  }

  appendPatientConsultationTurn(input: Parameters<OutpatientService['appendPatientConsultationTurn']>[0]) {
    return this.outpatientService.appendPatientConsultationTurn(input)
  }

  patientTurnAfter(context: ActorContext, encounterId: string, doctorSequence: number) {
    return this.outpatientService.patientTurnAfter(context, encounterId, doctorSequence)
  }

  lastUnansweredDoctorTurn(context: ActorContext, encounterId: string) {
    return this.outpatientService.lastUnansweredDoctorTurn(context, encounterId)
  }

  saveDiagnosisDraft(input: Parameters<OutpatientService['saveDiagnosisDraft']>[0]) {
    return this.outpatientService.saveDiagnosisDraft(input)
  }

  applySaveDiagnosisDraft(
    transaction: CommandTransaction,
    input: Parameters<OutpatientService['applySaveDiagnosisDraft']>[1],
  ) {
    return this.outpatientService.applySaveDiagnosisDraft(transaction, input)
  }

  confirmDiagnosis(input: Parameters<OutpatientService['confirmDiagnosis']>[0]) {
    return this.outpatientService.confirmDiagnosis(input)
  }

  applyConfirmDiagnosis(
    transaction: CommandTransaction,
    input: Parameters<OutpatientService['applyConfirmDiagnosis']>[1],
  ) {
    return this.outpatientService.applyConfirmDiagnosis(transaction, input)
  }

  encounterCompletionPreview(context: ActorContext, encounterId: string) {
    return this.outpatientService.encounterCompletionPreview(context, encounterId)
  }

  completeEncounter(input: Parameters<OutpatientService['completeEncounter']>[0]) {
    return this.outpatientService.completeEncounter(input)
  }

  saveFirstVisitDraft(input: Parameters<OutpatientService['saveFirstVisitDraft']>[0]) {
    return this.outpatientService.saveFirstVisitDraft(input)
  }

  saveClinicalDocumentDraft(input: Parameters<OutpatientService['saveClinicalDocumentDraft']>[0]) {
    return this.outpatientService.saveClinicalDocumentDraft(input)
  }

  confirmClinicalVisitKind(input: Parameters<OutpatientService['confirmClinicalVisitKind']>[0]) {
    return this.outpatientService.confirmClinicalVisitKind(input)
  }

  previewStructuredClinicalDocumentSign(
    input: Parameters<OutpatientService['previewStructuredClinicalDocumentSign']>[0],
  ) {
    return this.outpatientService.previewStructuredClinicalDocumentSign(input)
  }

  signStructuredClinicalDocument(input: Parameters<OutpatientService['signStructuredClinicalDocument']>[0]) {
    return this.outpatientService.signStructuredClinicalDocument(input)
  }

  cancelStructuredClinicalDocumentSign(
    input: Parameters<OutpatientService['cancelStructuredClinicalDocumentSign']>[0],
  ) {
    return this.outpatientService.cancelStructuredClinicalDocumentSign(input)
  }

  saveRevisitDraft(input: Parameters<OutpatientService['saveRevisitDraft']>[0]) {
    return this.outpatientService.saveRevisitDraft(input)
  }

  previewClinicalSign(input: Parameters<OutpatientService['previewClinicalSign']>[0]) {
    return this.outpatientService.previewClinicalSign(input)
  }

  signAndComplete(input: Parameters<OutpatientService['signAndComplete']>[0]) {
    return this.outpatientService.signAndComplete(input)
  }

  reviseClinicalDocument(input: Parameters<OutpatientService['reviseClinicalDocument']>[0]) {
    return this.outpatientService.reviseClinicalDocument(input)
  }

  // ── Billing / Outpatient Payments Forwarding Façade ────────────────────────

  billingCase(input: Parameters<OutpatientPaymentsService['billingCase']>[0]) { return this.outpatientPayments.billingCase(input) }
  billingQueue(input: Parameters<OutpatientPaymentsService['billingQueue']>[0]) { return this.outpatientPayments.billingQueue(input) }
  previewPayment(input: Parameters<OutpatientPaymentsService['previewPayment']>[0]) { return this.outpatientPayments.previewPayment(input) }
  confirmPayment(input: Parameters<OutpatientPaymentsService['confirmPayment']>[0]) { return this.outpatientPayments.confirmPayment(input) }
  recoverPayment(input: Parameters<OutpatientPaymentsService['recoverPayment']>[0]) { return this.outpatientPayments.recoverPayment(input) }
  previewMultiChargePayment(input: Parameters<OutpatientPaymentsService['previewMultiChargePayment']>[0]) { return this.outpatientPayments.previewMultiChargePayment(input) }
  confirmMultiChargePayment(input: Parameters<OutpatientPaymentsService['confirmMultiChargePayment']>[0]) { return this.outpatientPayments.confirmMultiChargePayment(input) }
  recoverMultiChargePayment(input: Parameters<OutpatientPaymentsService['recoverMultiChargePayment']>[0]) { return this.outpatientPayments.recoverMultiChargePayment(input) }

  // ── Diagnostics / Laboratory Forwarding Façade ─────────────────────────────

  caseLaboratoryCatalog(context: ActorContext, caseId: string, input: { page: number; pageSize: number; query?: string }) { return this.#laboratory.caseLaboratoryCatalog(context, caseId, input) }
  saveLaboratoryRequestDraft(input: Parameters<OutpatientLaboratoryService['saveLaboratoryRequestDraft']>[0]) { return this.#laboratory.saveLaboratoryRequestDraft(input) }
  applySaveLaboratoryRequestDraft(transaction: CommandTransaction, input: Parameters<OutpatientLaboratoryService['applySaveLaboratoryRequestDraft']>[1]) { return this.#laboratory.applySaveLaboratoryRequestDraft(transaction, input) }
  deleteLaboratoryRequestDraft(input: Parameters<OutpatientLaboratoryService['deleteLaboratoryRequestDraft']>[0]) { return this.#laboratory.deleteLaboratoryRequestDraft(input) }
  applyDeleteLaboratoryRequestDraft(transaction: CommandTransaction, input: Parameters<OutpatientLaboratoryService['applyDeleteLaboratoryRequestDraft']>[1]) { return this.#laboratory.applyDeleteLaboratoryRequestDraft(transaction, input) }
  issueLaboratoryRequest(input: Parameters<OutpatientLaboratoryService['issueLaboratoryRequest']>[0]) { return this.#laboratory.issueLaboratoryRequest(input) }
  applyIssueLaboratoryRequest(transaction: CommandTransaction, input: Parameters<OutpatientLaboratoryService['applyIssueLaboratoryRequest']>[1]) { return this.#laboratory.applyIssueLaboratoryRequest(transaction, input) }
  cancelLaboratoryRequest(input: Parameters<OutpatientLaboratoryService['cancelLaboratoryRequest']>[0]) { return this.#laboratory.cancelLaboratoryRequest(input) }
  acceptLaboratoryRequest(input: Parameters<OutpatientLaboratoryService['acceptLaboratoryRequest']>[0]) { return this.#laboratory.acceptLaboratoryRequest(input) }
  startLaboratoryRequest(input: Parameters<OutpatientLaboratoryService['startLaboratoryRequest']>[0]) { return this.#laboratory.startLaboratoryRequest(input) }
  reportLaboratoryRequest(input: Parameters<OutpatientLaboratoryService['reportLaboratoryRequest']>[0]) { return this.#laboratory.reportLaboratoryRequest(input) }
  failLaboratoryResultGeneration(input: Parameters<OutpatientLaboratoryService['failLaboratoryResultGeneration']>[0]) { return this.#laboratory.failLaboratoryResultGeneration(input) }
  retryLaboratoryResultGeneration(input: Parameters<OutpatientLaboratoryService['retryLaboratoryResultGeneration']>[0]) { return this.#laboratory.retryLaboratoryResultGeneration(input) }
  acknowledgeLaboratoryReport(input: Parameters<OutpatientLaboratoryService['acknowledgeLaboratoryReport']>[0]) { return this.#laboratory.acknowledgeLaboratoryReport(input) }
  correctLaboratoryReport(input: Parameters<OutpatientLaboratoryService['correctLaboratoryReport']>[0]) { return this.#laboratory.correctLaboratoryReport(input) }
  issueLaboratoryOrder(input: Parameters<OutpatientLaboratoryService['issueLaboratoryOrder']>[0]) { return this.#laboratory.issueLaboratoryOrder(input) }
  processLisOrder(input: Parameters<OutpatientLaboratoryService['processLisOrder']>[0]) { return this.#laboratory.processLisOrder(input) }
  inpatientLaboratoryRequests(context: ActorContext, admissionId: string) { return this.#laboratory.inpatientLaboratoryRequests(context, admissionId) }

  // ── Pharmacy / Outpatient Prescriptions Forwarding Façade ──────────────────

  savePrescriptionDraft(input: Parameters<OutpatientPrescriptionService['savePrescriptionDraft']>[0]) { return this.#prescriptions.savePrescriptionDraft(input) }
  applySavePrescriptionDraft(transaction: CommandTransaction, input: Parameters<OutpatientPrescriptionService['applySavePrescriptionDraft']>[1]) { return this.#prescriptions.applySavePrescriptionDraft(transaction, input) }
  deletePrescriptionDraft(input: Parameters<OutpatientPrescriptionService['deletePrescriptionDraft']>[0]) { return this.#prescriptions.deletePrescriptionDraft(input) }
  issuePrescription(input: Parameters<OutpatientPrescriptionService['issuePrescription']>[0]) { return this.#prescriptions.issuePrescription(input) }
  applyIssuePrescription(transaction: CommandTransaction, input: Parameters<OutpatientPrescriptionService['applyIssuePrescription']>[1]) { return this.#prescriptions.applyIssuePrescription(transaction, input) }
  withdrawPrescription(input: Parameters<OutpatientPrescriptionService['withdrawPrescription']>[0]) { return this.#prescriptions.withdrawPrescription(input) }
  confirmNoMedication(input: Parameters<OutpatientPrescriptionService['confirmNoMedication']>[0]) { return this.#prescriptions.confirmNoMedication(input) }
  pharmacyQueue(input: Parameters<OutpatientPrescriptionService['pharmacyQueue']>[0]) { return this.#prescriptions.pharmacyQueue(input) }
  reviewPrescription(input: Parameters<OutpatientPrescriptionService['reviewPrescription']>[0]) { return this.#prescriptions.reviewPrescription(input) }
  dispensePrescription(input: Parameters<OutpatientPrescriptionService['dispensePrescription']>[0]) { return this.#prescriptions.dispensePrescription(input) }
}
