import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { ClinicalReviewerRecord } from '@clinmesh/contracts/knowledge-claims'
import type { ModelPricingConfig } from '@clinmesh/contracts/model-pricing'
import type { ModelUsagePolicyConfig } from '@clinmesh/contracts/model-usage'
import { layer2VerifierVerdictSchema } from '@clinmesh/contracts/research-studio'
import { z } from 'zod'
import { createApp } from './app.ts'
import { createAgentScopeResolver } from './composition/agent-scope-resolver.ts'
import {
  createDrgAuxiliaryTaskAdapter,
  createDrgInpatientContextAdapter,
  createDrgModelExecutionOptions,
  createDrgRuntimeContextAdapter,
} from './composition/billing-context-adapter.ts'
import { createAnalyticsReadAdapter } from './composition/analytics-read-adapter.ts'
import { createClinicalDataReadAdapter } from './composition/clinical-data-adapter.ts'
import { createDiagnosticsExternalResolversAdapter } from './composition/diagnostics-context-adapter.ts'
import { InpatientInsuranceSource } from './composition/inpatient-insurance-source.ts'
import { InpatientService } from './composition/inpatient-service.ts'
import { WorkflowService } from './composition/workflow-service.ts'
import { ClinMeshProviderRegistry, type CustomMockResponder } from './infrastructure/agents/byok-provider-resolver.ts'
import type { LocalCliProviderDiscoveryOptions } from './infrastructure/agents/local-cli-providers.ts'
import {
  OpenAIChatCompletionsClient,
  type JsonChatCompletionsProvider,
} from './infrastructure/ai/openai-chat-completions.ts'
import { ImagingAssetLibrary } from './infrastructure/imaging-assets/imaging-asset-library.ts'
import { PathologyAssetLibrary } from './infrastructure/imaging-assets/pathology-asset-library.ts'
import { loadDrgRules, loadReviewedDrgRules } from './infrastructure/reference-data/drg-rules-package.ts'
import {
  applyMigrations,
  openClinMeshDatabase,
  verifyMigrations,
} from './infrastructure/sqlite/database.ts'
import { FhirRepository } from './infrastructure/sqlite/fhir-repository.ts'
import { GuidelineCorpus } from './infrastructure/sqlite/guideline-corpus.ts'
import { LaboratoryServicePublicationRepository } from './infrastructure/sqlite/laboratory-service-publication-repository.ts'
import { SqliteReferenceDataRepository } from './infrastructure/sqlite/reference-data-repository.ts'
import {
  openReferenceDatabase,
  verifyReferenceDatabase,
  type ReferenceDatabase,
} from './infrastructure/sqlite/reference-database.ts'
import { WorkspaceRepository } from './infrastructure/sqlite/workspace-repository.ts'
import type { SqlitePerformanceObserver } from './infrastructure/sqlite/performance-observer.ts'
import type { ConnectVoiceUpstream, ServerVoiceConfig } from './infrastructure/voice/bailian-voice-config.ts'
import type { VoiceRateLimitConfig } from './infrastructure/voice/voice-rate-limiter.ts'
import {
  CommandExecutor,
  ModuleHost,
  OptionalModuleLoader,
  OutboxRepository,
  SqliteUnitOfWork,
  type ClinMeshModuleId,
  type OptionalModuleLoaderFn,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
  type RuntimeAssemblyProfile,
} from './kernel/index.ts'
import {
  AgentRuntimeService,
  AgentSessionService,
  ArtifactRepository,
  ArtifactService,
  ConsultationDialogueService,
  GenerationModelBinding,
  ModelTaskRecovery,
  ModelUsageService,
  OpenArtifactService,
  createAgentRuntimeModule,
  createOperationClient,
  createVisibleCaseReader,
  modelControlWaitingCount,
  modelTaskOutcomeUnknown,
  modelUsageControlFailure,
  type DevReflectionConfig,
  type ModelTaskWaitingReadPort,
  type ModelUsageScopeReadPort,
  type OpenArtifactServiceOptions,
} from './modules/agent-runtime/index.ts'
import {
  createAnalyticsModule,
  type AnalyticsPort,
} from './modules/analytics/index.ts'
import {
  createApplicationsComputeReadBridge,
  createApplicationsResearchReadBridge,
  createApplicationsRetrievalReadBridge,
} from './composition/applications-platform-bridges.ts'
import {
  createAutomationModule,
  type AutomationPort,
  type WebhookFetchLike,
} from './modules/automation/index.ts'
import {
  createBillingModule,
  type BillingService,
} from './modules/billing/index.ts'
import {
  CaseSimulationService,
  CaseSourceResolutionService,
  ExaminationResultResolver,
  ImagingPreparationRepository,
  ImagingPreparationService,
  ImagingResultResolver,
  InvestigationResultRepository,
  InvestigationService,
  PathologyPreparationRepository,
  PathologyPreparationService,
  PathologyResultResolver,
  PatientPersonaRepository,
  PatientPersonaService,
  ScenarioDataService,
  ScenarioGenerationJobRepository,
  ScenarioService,
  SyntheticCaseRepository,
  SyntheticCaseVisitService,
  SyntheticPatientProfileRepository,
  createCaseSimulationModule,
  syntheticNhcMedicalServiceSnapshot,
  syntheticNhsaMedicationProductSnapshot,
  syntheticWstValueSetSnapshot,
  type CaseSimulationAiPort,
  type CaseSimulationDsapRouterPort,
  type ScenarioGenerationProvider,
} from './modules/case-simulation/index.ts'
import {
  CdsService,
  createCdsModule,
  type GuidelineDeploymentPolicy,
} from './modules/cds/index.ts'
import {
  createClinicalDataModule,
  type ClinicalDataPort,
} from './modules/clinical-data/index.ts'
import type { ComputePort } from './modules/compute/ports.ts'
import {
  createDataGovernanceModule,
  DataGovernanceService,
  DEFAULT_ENABLED_MODULE_IDS,
  type SupervisedRestartHandler,
} from './modules/data-governance/index.ts'
import {
  DiagnosticsRepository,
  DiagnosticsService,
  ImagingStudyReader,
  PathologySlideReader,
  createDiagnosticsModule,
} from './modules/diagnostics/index.ts'
import type { AgentMiragePort } from './modules/agent-mirage/ports.ts'
import type { ApplicationsPort } from './modules/applications/ports.ts'
import type { DrgCnService } from './modules/drg-cn/index.ts'
import type { FhirInteropPort } from './modules/fhir-interop/ports.ts'
import type { LakehousePort } from './modules/lakehouse/ports.ts'
import {
  createHospitalCatalogModule,
  HospitalPackService,
  LaboratoryServicePublisher,
  ReferenceDataService,
  SqliteReferenceProvider,
  type CompiledHospitalPack,
} from './modules/hospital-catalog/index.ts'
import { createIdentityModule, IdentityService } from './modules/identity/index.ts'
import { createInpatientModule, InpatientAdmissionRepository } from './modules/inpatient/index.ts'
import { createOutpatientModule, OutpatientCaseRepository } from './modules/outpatient/index.ts'
import {
  PharmacyService,
  createPharmacyModule,
} from './modules/pharmacy/index.ts'
import type {
  IsolatedResearchReviewerLlmPort,
  ResearchGuidelineReadPort,
  ResearchPort,
} from './modules/research/ports.ts'
import {
  createRetrievalModule,
  type RetrievalPort,
} from './modules/retrieval/index.ts'
import type { FetchLike as RetrievalFetchLike, GuidelineCorpusAdapter } from '@clinmesh/retrieval'
import type { VoicePort } from './modules/voice/ports.ts'
import { reportRuntimeError } from './runtime-error-reporting.ts'

export interface CreateClinMeshRuntimeOptions {
  modelUsageControl?: ModelUsagePolicyConfig
  modelPricing?: ModelPricingConfig
  devReflection?: DevReflectionConfig
  openArtifact?: OpenArtifactServiceOptions
  llmAllowPrivateHosts?: readonly string[]
  activeReferenceReleaseId?: string
  ai?: {
    apiKey: string
    baseUrl: string
    briefModel: string
    catalogEnrichmentModel?: string
    consultationModel?: string | undefined
    investigationModel: string
    maxResponseBytes: number
    timeoutMs: number
  }
  authBaseUrl: string
  authSecret: string
  autoDispatchIntervalMs?: number
  cursorSecret: string
  dataGovernance?: {
    readonly catalogDatabasePath?: string
    readonly blobRootDir?: string
    readonly packsRootDir?: string
    readonly remoteCredentialsPath?: string
    readonly runtimeAssemblyPath?: string
    readonly repoRoot?: string
    readonly dataDir?: string
    readonly runtimeDataDir?: string
    readonly allowedLocalRemoteRoots?: readonly string[]
    readonly fetchImpl?: typeof fetch
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly syncOnBoot?: boolean
    readonly onSupervisedRestart?: SupervisedRestartHandler
    readonly initialHospitalPackDir?: string
    readonly initialHospitalPack?: CompiledHospitalPack
  }
  databasePath: string
  /** 显式覆盖本运行时启用的模块集合（用于控制如 `drg-cn` 等可选模块开关）。 */
  enabledModules?: readonly ClinMeshModuleId[]
  /** Test-only optional-module loader overrides (e.g. to exercise Safe-Mode Rollback on optional boot failure). */
  optionalModuleLoaders?: Partial<Record<'drg-cn' | 'voice' | 'fhir-interop' | 'lakehouse' | 'agent-mirage' | 'applications' | 'compute' | 'research', OptionalModuleLoaderFn>>
  diseasePackDirs?: readonly string[]
  diseasePacks?: readonly unknown[]
  diseasePackVerifyFingerprint?: boolean
  hospitalOverlays?: readonly unknown[]
  includeBuiltinDraftDiseasePacks?: boolean
  registeredClinicianReviewers?: readonly ClinicalReviewerRecord[]
  skipStartupExamVerification?: boolean
  /** DRG 规则数据包目录（含 manifest.json）；缺省时住院 DRG 预分组返回未配置错误。 */
  drgRulesDirectory?: string
  /** 部署启用审核；正常服务入口必须提供。省略仅供受控规则注入测试使用。 */
  drgRulesReviewPath?: string
  guidelineDatabasePath?: string
  guidelineNonCommercialUse?: boolean
  guidelineDeploymentPolicy?: GuidelineDeploymentPolicy
  guidelineLocalEvaluation?: boolean
  demoPassword: string
  imagingAssetDirectory?: string
  imagingCatalogDirectory?: string
  pathologyAssetDirectory?: string
  pathologyCatalogDirectory?: string
  migrationMode: 'apply' | 'verify'
  chatCompletionsProvider?: JsonChatCompletionsProvider
  mockResponder?: CustomMockResponder
  mockTokensPerSecond?: number
  localProviders?: LocalCliProviderDiscoveryOptions
  investigationModel?: string
  catalogEnrichmentModel?: string
  consultationModel?: string
  patientPersonaModel?: string
  now?: () => Date
  outboxRetryDelayMs?: number
  performanceObserver?: SqlitePerformanceObserver
  referenceDatabasePath?: string
  referencePerformanceObserver?: SqlitePerformanceObserver
  /** Test-only case-source provider override; omitted in production (Synthea dynamic generation retired). */
  syntheaProvider?: ScenarioGenerationProvider
  retrievalFetchImpl?: RetrievalFetchLike
  retrievalIndexDatabasePath?: string
  automationFetchImpl?: WebhookFetchLike
  automationAllowLoopbackWebhooks?: boolean
  trustedOrigins: string[]
  voice?: ServerVoiceConfig
  voiceLimits?: Partial<VoiceRateLimitConfig>
  voiceConnectUpstream?: ConnectVoiceUpstream
  webRoot?: string
}

export async function createClinMeshRuntime(options: CreateClinMeshRuntimeOptions) {
  const database = openClinMeshDatabase({
    busyTimeoutMs: 5_000,
    databasePath: options.databasePath,
    ...(options.performanceObserver === undefined
      ? {}
      : { performanceObserver: options.performanceObserver }),
  })
  let referenceDatabase: ReferenceDatabase | undefined
  let guidelineCorpus: GuidelineCorpus | undefined
  let providerRegistry: ClinMeshProviderRegistry | undefined
  let openArtifact: OpenArtifactService | undefined
  let agentSessions: AgentSessionService | undefined
  let dataGovernance: DataGovernanceService | undefined
  let inpatientRef: InpatientService | undefined
  let billingRef: BillingService | undefined
  let drgCn: DrgCnService | undefined
  let voice: VoicePort | undefined
  let analytics: AnalyticsPort | undefined
  let applications: ApplicationsPort | undefined
  let automation: AutomationPort | undefined
  let clinicalData: ClinicalDataPort | undefined
  let compute: ComputePort | undefined
  let research: ResearchPort | undefined
  let retrieval: RetrievalPort | undefined
  let fhirInterop: FhirInteropPort | undefined
  let lakehouse: LakehousePort | undefined
  let agentMirage: AgentMiragePort | undefined
  let moduleHost: ModuleHost | undefined
  let ephemeralDataDir: string | undefined
  let generationAbortRef: AbortController | undefined
  let unsubscribeModelRecovery: (() => void) | undefined
  let dispatchTimer: ReturnType<typeof setInterval> | undefined
  let laboratoryServicePublicationTimer: ReturnType<typeof setInterval> | undefined
  let modelUsageRetentionTimer: ReturnType<typeof setInterval> | undefined
  let closed = false
  try {
    if (options.migrationMode === 'apply') applyMigrations(database)
    else verifyMigrations(database)
    const workspaceRepo = new WorkspaceRepository(database)
    if (workspaceRepo.getWorkspaceState('workspace-demo') === undefined) {
      workspaceRepo.install({
        epoch: 'epoch-1',
        scenarioId: 'candidate-fever-outpatient-v3',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
        workspaceName: '合成市立医院演示空间',
      })
    }
    const clockOptions = options.now === undefined ? {} : { now: options.now }
    const fhir = new FhirRepository(database, {
      cursorSecret: options.cursorSecret,
      ...clockOptions,
    })
    const commands = new CommandExecutor(database, fhir, clockOptions)
    if (options.guidelineDatabasePath !== undefined && existsSync(options.guidelineDatabasePath)) {
      guidelineCorpus = new GuidelineCorpus({
        databasePath: options.guidelineDatabasePath,
        readOnly: true,
        allowNonCommercial: options.guidelineNonCommercialUse === true,
        deploymentPolicy: options.guidelineDeploymentPolicy ?? 'default',
        allowLocalEvaluation: options.guidelineLocalEvaluation === true,
      })
    }
    if (options.referenceDatabasePath !== undefined) {
      referenceDatabase = openReferenceDatabase({
        busyTimeoutMs: 5_000,
        databasePath: options.referenceDatabasePath,
        ...(options.referencePerformanceObserver === undefined
          ? {}
          : { performanceObserver: options.referencePerformanceObserver }),
        readonly: true,
      })
      verifyReferenceDatabase(referenceDatabase)
    }
    const referenceDataReader = referenceDatabase === undefined
      ? undefined
      : new SqliteReferenceDataRepository(referenceDatabase)
    const referenceData = new ReferenceDataService(
      referenceDataReader,
      options.activeReferenceReleaseId,
      (context, outcome, inventoryIds) => commands.auditRead(context, 'reference.offline-inventories.read', { inventoryIds }, outcome),
    )
    const referenceProvider = new SqliteReferenceProvider({
      ...(referenceDataReader === undefined ? {} : { reader: referenceDataReader }),
      ...(options.activeReferenceReleaseId === undefined ? {} : { defaultReleaseId: options.activeReferenceReleaseId }),
    })
    const hospitalCatalog = new HospitalPackService({
      referenceProvider,
      ...(referenceDataReader === undefined ? {} : { referenceDataReader }),
      ...(options.activeReferenceReleaseId === undefined ? {} : { activeReferenceReleaseId: options.activeReferenceReleaseId }),
      ...(options.dataGovernance?.initialHospitalPack === undefined
        ? {}
        : { initialPack: options.dataGovernance.initialHospitalPack }),
      ...(options.dataGovernance?.initialHospitalPackDir === undefined
        ? {}
        : { initialPackDir: options.dataGovernance.initialHospitalPackDir }),
      ...clockOptions,
    })
    const isMemoryDb = options.databasePath === ':memory:'
    if (isMemoryDb && options.dataGovernance?.runtimeDataDir === undefined) {
      ephemeralDataDir = mkdtempSync(join(tmpdir(), 'clinmesh-data-gov-'))
    }
    const resolvedRuntimeDataDir = options.dataGovernance?.runtimeDataDir
      ?? (isMemoryDb ? ephemeralDataDir! : dirname(resolve(options.databasePath)))
    const resolvedCatalogDatabasePath = options.dataGovernance?.catalogDatabasePath
      ?? (isMemoryDb ? ':memory:' : join(resolvedRuntimeDataDir, 'clinmesh-catalog.sqlite'))
    const defaultSeedModules: ClinMeshModuleId[] = [
      ...DEFAULT_ENABLED_MODULE_IDS,
      'drg-cn',
      'voice',
      'fhir-interop',
      'applications',
      'compute',
      'research',
    ]
    const initialEnabledModules: ClinMeshModuleId[] = options.enabledModules === undefined
      ? defaultSeedModules
      : [
          ...DEFAULT_ENABLED_MODULE_IDS,
          ...options.enabledModules.filter(
            (id): id is 'drg-cn' | 'voice' | 'fhir-interop' | 'lakehouse' | 'agent-mirage' | 'applications' | 'compute' | 'research' => (
              id === 'drg-cn'
              || id === 'voice'
              || id === 'fhir-interop'
              || id === 'lakehouse'
              || id === 'agent-mirage'
              || id === 'applications'
              || id === 'compute'
              || id === 'research'
            ),
          ),
        ]
    dataGovernance = new DataGovernanceService({
      bootedModuleHostModules: [...DEFAULT_ENABLED_MODULE_IDS],
      initialEnabledModules,
      hospitalCatalog,
      runtimeDataDir: resolvedRuntimeDataDir,
      catalogDatabasePath: resolvedCatalogDatabasePath,
      ...(isMemoryDb ? {} : { operationalDatabasePath: resolve(options.databasePath) }),
      ...(options.dataGovernance?.allowedLocalRemoteRoots === undefined
        ? {}
        : { allowedLocalRemoteRoots: options.dataGovernance.allowedLocalRemoteRoots }),
      ...(options.dataGovernance?.blobRootDir === undefined ? {} : { blobRootDir: options.dataGovernance.blobRootDir }),
      ...(options.dataGovernance?.packsRootDir === undefined ? {} : { packsRootDir: options.dataGovernance.packsRootDir }),
      ...(options.dataGovernance?.remoteCredentialsPath === undefined
        ? {}
        : { remoteCredentialsPath: options.dataGovernance.remoteCredentialsPath }),
      ...(options.dataGovernance?.runtimeAssemblyPath === undefined
        ? {}
        : { runtimeAssemblyPath: options.dataGovernance.runtimeAssemblyPath }),
      ...(options.dataGovernance?.repoRoot === undefined ? {} : { repoRoot: options.dataGovernance.repoRoot }),
      ...(options.dataGovernance?.dataDir === undefined ? {} : { dataDir: options.dataGovernance.dataDir }),
      ...(options.dataGovernance?.fetchImpl === undefined ? {} : { fetchImpl: options.dataGovernance.fetchImpl }),
      ...(options.dataGovernance?.env === undefined ? {} : { env: options.dataGovernance.env }),
      ...(options.dataGovernance?.onSupervisedRestart === undefined
        ? {}
        : { onSupervisedRestart: options.dataGovernance.onSupervisedRestart }),
      ...clockOptions,
    })
    const persistedBootProfile = dataGovernance.getBootProfile()
    const activeEnabledModules = options.enabledModules ?? persistedBootProfile.enabledModules
    const drgCnEnabled = activeEnabledModules.includes('drg-cn')
    const voiceEnabled = activeEnabledModules.includes('voice')
    const fhirInteropEnabled = activeEnabledModules.includes('fhir-interop')
    const lakehouseEnabled = activeEnabledModules.includes('lakehouse')
    const agentMirageEnabled = activeEnabledModules.includes('agent-mirage')
    const applicationsEnabled = activeEnabledModules.includes('applications')
    const computeEnabled = activeEnabledModules.includes('compute')
    const researchEnabled = activeEnabledModules.includes('research')
    const enabledModuleHostModules: ClinMeshModuleId[] = [
      'identity',
      'hospital-catalog',
      'data-governance',
      'billing',
      'cds',
      'diagnostics',
      'pharmacy',
      'outpatient',
      'inpatient',
      ...(drgCnEnabled ? (['drg-cn'] as const) : []),
      'analytics',
      'case-simulation',
      'clinical-data',
      'retrieval',
      'automation',
      'agent-runtime',
      ...(voiceEnabled ? (['voice'] as const) : []),
      ...(fhirInteropEnabled ? (['fhir-interop'] as const) : []),
      ...(lakehouseEnabled ? (['lakehouse'] as const) : []),
      ...(agentMirageEnabled ? (['agent-mirage'] as const) : []),
      ...(applicationsEnabled ? (['applications'] as const) : []),
      ...(computeEnabled ? (['compute'] as const) : []),
      ...(researchEnabled ? (['research'] as const) : []),
    ]
    dataGovernance.setBootedModuleHostModules(enabledModuleHostModules)

    const diagnosticsRepo = new DiagnosticsRepository(database)
    const generationJobs = new ScenarioGenerationJobRepository(database)
    const syntheticPatientProfiles = new SyntheticPatientProfileRepository(database)
    const syntheticCases = new SyntheticCaseRepository(database)
    const patientPersonas = new PatientPersonaRepository(database, syntheticCases)
    const investigationResults = new InvestigationResultRepository(database)
    const caseSources = new CaseSourceResolutionService(database, {
      diagnostics: diagnosticsRepo,
      syntheticCases,
    })
    const laboratoryServicePublications = new LaboratoryServicePublicationRepository(database)
    const outpatientCasesForUsage = new OutpatientCaseRepository(database)
    const inpatientAdmissionsForUsage = new InpatientAdmissionRepository(database)
    const modelUsageScopeReader: ModelUsageScopeReadPort = {
      findActiveAdmissionScope(workspaceId, epoch, admissionId) {
        const workspace = workspaceRepo.getWorkspaceState(workspaceId)
        if (workspace === undefined || workspace.activeEpoch !== epoch) return undefined
        return inpatientAdmissionsForUsage.findAdmissionScope({ workspaceId, epoch }, admissionId)
      },
      listResponsibleOutpatientCaseIds(context, practitionerRoleId) {
        return outpatientCasesForUsage.listResponsibleCaseIds(context, practitionerRoleId)
      },
      listVisibleInpatientAdmissionIds(context, scope) {
        return inpatientAdmissionsForUsage.listAdmissionIdsForScope(context, scope)
      },
    }
    const modelUsage = new ModelUsageService(
      database,
      commands,
      options.modelUsageControl,
      options.modelPricing,
      modelUsageScopeReader,
    )
    const unaccountedChatCompletions: JsonChatCompletionsProvider | undefined = options.chatCompletionsProvider
      ?? (options.ai === undefined
        ? undefined
        : new OpenAIChatCompletionsClient({
            apiKey: options.ai.apiKey,
            baseUrl: options.ai.baseUrl,
            maxResponseBytes: options.ai.maxResponseBytes,
            timeoutMs: options.ai.timeoutMs,
          }))
    const chatCompletions: JsonChatCompletionsProvider | undefined = unaccountedChatCompletions === undefined ? undefined : {
      ...(unaccountedChatCompletions.supportsUsageAccounting === undefined ? {} : { supportsUsageAccounting: unaccountedChatCompletions.supportsUsageAccounting }),
      ...(unaccountedChatCompletions.supportsRequestControl === undefined ? {} : { supportsRequestControl: unaccountedChatCompletions.supportsRequestControl }),
      ...(unaccountedChatCompletions.resolveModel === undefined ? {} : { resolveModel: (model, signal) => unaccountedChatCompletions.resolveModel!(model, signal) }),
      completeJson: input => modelUsage.run(
        input.usageContext?.workspaceId ?? 'workspace-demo',
        input.signal,
        signal => unaccountedChatCompletions.completeJson({ ...input, signal, usageRecorder: modelUsage }),
      ),
    }
    const modelTasks = new ModelTaskRecovery(database, modelUsage)
    const recoverableChatCompletions = chatCompletions === undefined ? undefined : modelTasks.provider(chatCompletions)
    const models = new GenerationModelBinding(database, chatCompletions)
    const patientPersonaModel = options.patientPersonaModel ?? options.ai?.briefModel
    const consultationModel = options.consultationModel ?? options.ai?.consultationModel
    const investigationModel = options.investigationModel ?? options.ai?.investigationModel
    const catalogEnrichmentModel = options.catalogEnrichmentModel ?? options.ai?.catalogEnrichmentModel

    let identity!: IdentityService
    const caseSimulationAi: CaseSimulationAiPort = {
      ...(recoverableChatCompletions === undefined ? {} : { chatCompletions: recoverableChatCompletions }),
      bindModel: (workspaceId, taskId, requestedModel, signal) => (
        models.bind(workspaceId, taskId, requestedModel, signal)
      ),
      canResumeTask: (workspaceId, taskId) => modelTasks.claimable(workspaceId, taskId),
      deferOutboxOnError: (event, error) => modelTasks.defer(event, error),
      automaticRetries: workspaceId => modelUsage.automaticRetries(workspaceId),
      isModelTaskOutcomeUnknown: error => modelTaskOutcomeUnknown(error),
      modelUsageControlFailure: error => modelUsageControlFailure(error),
      contextStatus: context => identity.modelTaskContextStatus(context),
    }

    const investigation = new InvestigationService({
      ai: caseSimulationAi,
      cases: syntheticCases,
      caseSources,
      database,
      diagnostics: diagnosticsRepo,
      fhir,
      ...(investigationModel === undefined ? {} : { model: investigationModel }),
      profiles: syntheticPatientProfiles,
      results: investigationResults,
      workspaces: workspaceRepo,
    })
    const workflow: WorkflowService = new WorkflowService(database, fhir, commands, {
      createBaselineRuntime: createClinMeshRuntime,
      readInpatientInsuranceSource: (context, target) => {
        if (target.kind !== 'inpatient') throw new Error('Expected an inpatient insurance source')
        return inpatientInsurance.read(context, { kind: 'inpatient', id: target.id })
      },
      assertInpatientInsuranceChangeAllowed: (context, source) => inpatientInsurance.assertFirstSettlementWritable(context, source.target.id),
      ...(options.diseasePackDirs === undefined ? {} : { diseasePackDirs: options.diseasePackDirs }),
      ...(options.diseasePacks === undefined ? {} : { diseasePacks: options.diseasePacks }),
      ...(options.diseasePackVerifyFingerprint === undefined ? {} : { diseasePackVerifyFingerprint: options.diseasePackVerifyFingerprint }),
      ...(options.hospitalOverlays === undefined ? {} : { hospitalOverlays: options.hospitalOverlays }),
      ...(options.includeBuiltinDraftDiseasePacks === undefined ? {} : { includeBuiltinDraftDiseasePacks: options.includeBuiltinDraftDiseasePacks }),
      ...(options.registeredClinicianReviewers === undefined ? {} : { registeredClinicianReviewers: options.registeredClinicianReviewers }),
      ...(options.skipStartupExamVerification === undefined ? {} : { skipStartupExamVerification: options.skipStartupExamVerification }),
      ...(guidelineCorpus === undefined ? {} : { guidelines: guidelineCorpus }),
      investigation,
      ...clockOptions,
      referenceData,
      tokenSecret: options.cursorSecret,
    })
    const drgRules = !drgCnEnabled || options.drgRulesDirectory === undefined
      ? null
      : options.drgRulesReviewPath === undefined
        ? await loadDrgRules(options.drgRulesDirectory)
        : await loadReviewedDrgRules({
            directory: options.drgRulesDirectory,
            reviewPath: options.drgRulesReviewPath,
            referenceReleaseId: options.activeReferenceReleaseId,
          })
    const inpatient = new InpatientService(
      database,
      fhir,
      commands,
      referenceData,
      workflow,
      drgRules,
      context => identity.modelTaskContextStatus(context, ['inpatient.drg.followup.start']),
      (context, operations) => identity.modelTaskContextStatus(context, operations),
      guidelineCorpus,
    )
    inpatientRef = inpatient
    const billing = inpatient.billingService
    billingRef = billing
    workflow.clinicalScores.attachInpatientData(inpatient.cdsInpatientPort)
    const cds = new CdsService({
      clinicalData: workflow.cdsClinicalData,
      clinicalQuality: workflow.clinicalQuality,
      clinicalScores: workflow.clinicalScores,
      fhir,
      guidelineAdvice: inpatient.guidelineAdvice,
      ...(guidelineCorpus === undefined ? {} : { guidelines: guidelineCorpus }),
      inpatientData: inpatient.cdsInpatientPort,
    })
    cds.setDiseasePacks(workflow.diseasePacks)
    const inpatientInsurance = new InpatientInsuranceSource(inpatient)

    let initialReferenceReleaseId = options.activeReferenceReleaseId
    if (initialReferenceReleaseId === undefined) {
      try {
        initialReferenceReleaseId = referenceData.current().releaseId
      } catch {
        // Leave undefined when multiple or zero reference releases are mounted without an active release selection.
      }
    }
    const scenario = new ScenarioService(
      database,
      fhir,
      commands,
      syntheticNhsaMedicationProductSnapshot,
      syntheticNhcMedicalServiceSnapshot,
      syntheticWstValueSetSnapshot,
      {
        hospitalCatalog,
        workspaceRepository: workspaceRepo,
        ...(initialReferenceReleaseId === undefined ? {} : { referenceReleaseId: initialReferenceReleaseId }),
        replaySyntheticCases: (input) => {
          workflow.replaySyntheticCases(input)
          caseVisits.replayInpatientCases(input)
        },
      },
    )
    const laboratoryServicePublisher = new LaboratoryServicePublisher({
      canResume: (workspaceId, taskId) => modelTasks.claimable(workspaceId, taskId),
      contextStatus: context => identity.modelTaskContextStatus(context, ['admin.laboratory-services.publish']),
      isModelTaskOutcomeUnknown: modelTaskOutcomeUnknown,
      modelUsageControlFailure,
      models,
      commands,
      database,
      ...(catalogEnrichmentModel === undefined ? {} : { model: catalogEnrichmentModel }),
      ...(recoverableChatCompletions === undefined ? {} : { provider: recoverableChatCompletions }),
      publications: laboratoryServicePublications,
      referenceData,
      resolveVirtualTime: context => scenario.virtualTime(context),
    })

    // Legacy Synthea `scenario_generation_job` polling & boot requeue loop is retired.
    patientPersonas.requeueInterrupted(new Date().toISOString())
    laboratoryServicePublications.requeueInterrupted(new Date().toISOString())

    const patientPersona = new PatientPersonaService({
      ai: caseSimulationAi,
      briefs: patientPersonas,
      cases: syntheticCases,
      commands,
      ...(patientPersonaModel === undefined ? {} : { model: patientPersonaModel }),
      profiles: syntheticPatientProfiles,
    })
    const imagingLibrary = new ImagingAssetLibrary({
      assetDirectory: options.imagingAssetDirectory,
      catalogDirectory: options.imagingCatalogDirectory,
    })
    const imagingPreparations = new ImagingPreparationRepository(database)
    const imagingResults = new ImagingResultResolver({
      cases: syntheticCases,
      caseSources,
      database,
      diagnostics: diagnosticsRepo,
      library: imagingLibrary,
      preparations: imagingPreparations,
    })
    const imagingPreparation = new ImagingPreparationService({
      cases: syntheticCases,
      commands,
      library: imagingLibrary,
      preparations: imagingPreparations,
      profiles: syntheticPatientProfiles,
    })
    // 病理素材包与放射素材包各自独立：任一目录缺失或损坏只影响自己的会诊与准备。
    const pathologyLibrary = new PathologyAssetLibrary({
      assetDirectory: options.pathologyAssetDirectory,
      catalogDirectory: options.pathologyCatalogDirectory,
    })
    const pathologyPreparations = new PathologyPreparationRepository(database)
    const pathologyResults = new PathologyResultResolver({
      cases: syntheticCases,
      caseSources,
      database,
      diagnostics: diagnosticsRepo,
      library: pathologyLibrary,
      preparations: pathologyPreparations,
    })
    const pathologyPreparation = new PathologyPreparationService({
      cases: syntheticCases,
      commands,
      library: pathologyLibrary,
      preparations: pathologyPreparations,
      profiles: syntheticPatientProfiles,
    })
    const scenarioData = new ScenarioDataService({
      personas: patientPersonas,
      cases: syntheticCases,
      commands,
      jobs: generationJobs,
      ...(options.syntheaProvider === undefined ? {} : { provider: options.syntheaProvider }),
      profiles: syntheticPatientProfiles,
      resolveInstalledPack: (packId, version) => dataGovernance!.resolveVerifiedInstalledPack(packId, version),
      targets: {
        generationHistoryYears: async target => target.kind === 'pathology-profile'
          ? await pathologyPreparation.generationHistoryYears(target)
          : undefined,
        generationKeep: target => target.kind === 'pathology-profile'
          ? pathologyPreparation.generationKeep(target)
          : imagingPreparation.generationKeep(target),
        generationTargetMet: (target, candidate) => target.kind === 'pathology-profile'
          ? pathologyPreparation.generationTargetMet(target, candidate)
          : imagingPreparation.generationTargetMet(target, candidate),
        prepareBatch: (target, input) => target.kind === 'pathology-profile'
          ? pathologyPreparation.prepareBatch(input)
          : imagingPreparation.prepareBatch(input),
      },
    })
    const caseVisits = new SyntheticCaseVisitService({
      briefs: patientPersonas,
      cases: syntheticCases,
      commands,
      inpatient: inpatient.moduleService,
      outpatient: workflow.outpatientService,
      profiles: syntheticPatientProfiles,
    })
    const examinationResults = new ExaminationResultResolver(database, {
      cases: syntheticCases,
      caseSources,
      diagnostics: diagnosticsRepo,
      fhir,
      profiles: syntheticPatientProfiles,
      snapshots: investigationResults,
    })
    const caseSimulation = new CaseSimulationService({
      caseVisits,
      examinationResults,
      imagingPreparation,
      imagingResults,
      inpatient: inpatient.moduleService,
      investigation,
      pathologyPreparation,
      pathologyResults,
      patientPersona,
      scenario,
      scenarioData,
    })

    providerRegistry = new ClinMeshProviderRegistry({
      ...(options.ai === undefined
        ? {}
        : {
            serverDefault: {
              provider: 'openai-compatible',
              baseUrl: options.ai.baseUrl,
              apiKey: options.ai.apiKey,
              defaultModel: options.ai.consultationModel ?? options.ai.briefModel,
              patientModel: options.ai.consultationModel,
              timeoutMs: options.ai.timeoutMs,
            },
          }),
      ...(recoverableChatCompletions === undefined ? {} : { injectedChatCompletions: recoverableChatCompletions }),
      ...(options.mockResponder === undefined ? {} : { mockResponder: options.mockResponder }),
      ...(options.mockTokensPerSecond === undefined ? {} : { mockTokensPerSecond: options.mockTokensPerSecond }),
      ...(options.localProviders === undefined ? {} : { localProviders: options.localProviders }),
      ...(options.llmAllowPrivateHosts === undefined ? {} : { allowPrivateHosts: options.llmAllowPrivateHosts }),
    })
    const artifacts = new ArtifactService(new ArtifactRepository(database))
    openArtifact = new OpenArtifactService({
      trustedOrigins: options.trustedOrigins,
      onReport: (_scope, error) => reportRuntimeError({ error, scope: 'agent-runtime' }),
      ...options.openArtifact,
    })
    const visibleCaseReader = createVisibleCaseReader((actor, caseId) => workflow.outpatientService.doctorCaseDetail(actor, caseId))
    const scopeResolver = createAgentScopeResolver(database)
    agentSessions = await AgentSessionService.open({
      database,
      providers: providerRegistry,
      artifacts,
      ...(isMemoryDb ? {} : { attachmentStorageDir: join(resolvedRuntimeDataDir, 'agent-attachments') }),
      openArtifact,
      visibleCaseReader,
      scopeResolver,
      policyGateway: dataGovernance,
      ...(options.devReflection === undefined ? {} : { devReflection: options.devReflection }),
      onReport: (_scope, error) => reportRuntimeError({ error, scope: 'agent-runtime' }),
    })
    const consultationDialogue = new ConsultationDialogueService({
      canResume: (workspaceId, taskId) => modelTasks.ready(workspaceId, taskId),
      contextStatus: context => identity.modelTaskContextStatus(context, ['consultation.ask-question', 'consultation.reply.retry']),
      database,
      models,
      cases: syntheticCases,
      commands,
      fhir,
      agentSessions,
      ...(consultationModel === undefined ? {} : { model: consultationModel }),
      ...(recoverableChatCompletions === undefined ? {} : { provider: recoverableChatCompletions }),
      workflow: workflow.outpatientService,
    })
    const agentRuntime = new AgentRuntimeService({
      agentSessions,
      agentOutputScorer: workflow.agentOutputScorer,
      artifacts,
      openArtifact,
      modelUsage,
      consultationDialogue,
    })

    scenario.ensureInitialEpoch({
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    })
    laboratoryServicePublisher.ensureDefaultServices()
    laboratoryServicePublisher.ensureInpatientPrices()
    workflow.examination.ensureServices()
    workflow.imaging.ensureServices()
    workflow.pathology.ensureServices()

    identity = new IdentityService(database, {
      authBaseUrl: options.authBaseUrl,
      authSecret: options.authSecret,
      commands,
      ...clockOptions,
      trustedOrigins: options.trustedOrigins,
    })
    await identity.seedSyntheticAccounts({
      password: options.demoPassword,
      workspaceId: 'workspace-demo',
    })
    const outboxRepo = new OutboxRepository(database)
    const modelTaskWaitingReader: ModelTaskWaitingReadPort = {
      getActiveEpoch: workspaceId => workspaceRepo.getWorkspaceState(workspaceId)?.activeEpoch ?? undefined,
      listActivePersonaJobIds: workspaceId => caseSimulation.listActivePersonaJobIds(workspaceId),
      listActivePublicationJobIds: (workspaceId, epoch) => (
        laboratoryServicePublisher.listActivePublicationJobIds(workspaceId, epoch)
      ),
      listFailedOrClaimedOutboxEventIds: (workspaceId, epoch) => (
        outboxRepo.listFailedOrClaimedEventIds(workspaceId, epoch)
      ),
    }
    modelUsage.setWaitingCount(workspaceId => (
      modelControlWaitingCount(database, workspaceId, modelTaskWaitingReader)
    ))

    const aiTimeoutMs = options.ai?.timeoutMs ?? 60_000
    const recommendationTimeoutMs = 2 * aiTimeoutMs
    const recommendationModel = consultationModel ?? investigationModel ?? patientPersonaModel
    const doctorRecommendations = workflow.outpatientService.recommendations
    doctorRecommendations.attachContextStatus(context => identity.doctorTaskContextStatus(context))
    doctorRecommendations.attachInvestigationCatalogs(async (context, caseId, kind) => {
      if (kind === 'imaging') return { imaging: workflow.imaging.serviceCatalog(context, await imagingLibrary.readyExamCodes()) }
      const offering = await pathologyPreparation.offering(context, { outpatientCaseId: caseId })
      return { pathology: workflow.pathology.serviceCatalog(context, offering.readyExamCodes, offering.sourceProcedures) }
    })
    workflow.outpatientService.attachConsultationDialogue(consultationDialogue)

    const generationAbort = new AbortController()
    generationAbortRef = generationAbort

    const onDrgAgentAnalyze = async (event: OutboxHandlerInput): Promise<OutboxHandlerResult> => {
      const modelOptions = {
        models,
        recovery: modelTasks,
        signal: AbortSignal.any([generationAbort.signal, AbortSignal.timeout(recommendationTimeoutMs)]),
        ...(recommendationModel === undefined ? {} : { model: recommendationModel }),
        ...(recoverableChatCompletions === undefined ? {} : { provider: recoverableChatCompletions }),
      }
      const payload = z.object({ taskId: z.string() }).safeParse(event.payload)
      if (payload.success) {
        if (inpatient.surgeryRequestReasons.owns(event.workspaceId, event.epoch, payload.data.taskId)) {
          return inpatient.surgeryRequestReasons.process(event, modelOptions)
        }
        if (inpatient.intraoperativeReviews.owns(event.workspaceId, event.epoch, payload.data.taskId)) {
          return inpatient.intraoperativeReviews.process(event, modelOptions)
        }
      }
      if (drgCn === undefined) return { status: 'completed' as const }
      return drgCn.processAgentEvent(event, createDrgModelExecutionOptions(modelOptions))
    }

    const unitOfWork = new SqliteUnitOfWork({
      database,
      fhir,
      workspaces: workspaceRepo,
      commands,
      ...clockOptions,
    })
    const optionalLoader = new OptionalModuleLoader([
      ['drg-cn', async () => {
        const { DrgCnService, createDrgCnModule } = await import('./modules/drg-cn/index.ts')
        const createdDrgCn = new DrgCnService({
          database,
          commands,
          inpatientContext: createDrgInpatientContextAdapter(inpatient),
          runtimeContext: createDrgRuntimeContextAdapter(database, fhir),
          billing,
          rules: drgRules,
          followupContextStatus: context => identity.modelTaskContextStatus(context, ['inpatient.drg.followup.start']),
          explanationContextStatus: (context, operations) => identity.modelTaskContextStatus(context, operations),
          auxiliaryTasks: createDrgAuxiliaryTaskAdapter(inpatient),
        })
        drgCn = createdDrgCn
        return createDrgCnModule({
          drgCn: createdDrgCn,
          onAttach: () => {
            drgCn = createdDrgCn
            inpatient.attachDrgCn(createdDrgCn)
          },
          onDetach: () => {
            inpatient.attachDrgCn(undefined)
            if (drgCn === createdDrgCn) {
              drgCn = undefined
            }
          },
        })
      }],
      ['voice', async () => {
        const { VoiceService, createVoiceModule } = await import('./modules/voice/index.ts')
        const voiceService = new VoiceService({
          config: options.voice,
          limits: options.voiceLimits,
          connectUpstream: options.voiceConnectUpstream,
          now: options.now,
        })
        return createVoiceModule({
          voice: voiceService,
          onAttach: (port) => {
            voice = port
          },
          onDetach: () => {
            voice = undefined
          },
        })
      }],
      ['fhir-interop', async () => {
        const { FhirInteropService, createFhirInteropModule } = await import('./modules/fhir-interop/index.ts')
        const fhirService = new FhirInteropService({
          repository: fhir,
          resolveContext: request => identity.resolveRequestActor(
            request.headers,
            request.method,
            new URL(request.url).pathname,
          ),
        })
        return createFhirInteropModule({
          fhir: fhirService,
          onAttach: (port) => {
            fhirInterop = port
          },
          onDetach: () => {
            fhirInterop = undefined
          },
        })
      }],
      ['lakehouse', async () => {
        const { LakehouseService, createLakehouseModule } = await import('./modules/lakehouse/index.ts')
        const lakehouseService = new LakehouseService({
          dataGovernance: dataGovernance!,
        })
        lakehouse = lakehouseService
        return createLakehouseModule({
          lakehouse: lakehouseService,
          onAttach: (port) => {
            lakehouse = port
            agentRuntime.attachLakehouseBridge(port)
          },
          onDetach: () => {
            if (lakehouse === lakehouseService) {
              lakehouse = undefined
            }
            agentRuntime.attachLakehouseBridge(undefined)
          },
        })
      }],
      ['agent-mirage', async () => {
        const { AgentMirageService, createAgentMirageModule } = await import('./modules/agent-mirage/index.ts')
        const mirageService = new AgentMirageService({
          dataGovernance: dataGovernance!,
          visibleCaseReader,
          authBaseUrl: options.authBaseUrl,
          trustedOrigins: options.trustedOrigins,
          ...clockOptions,
          readReferenceSummary: (actor) => {
            let current: ReturnType<typeof referenceData.current> | undefined
            try {
              current = referenceData.current()
            } catch {
              current = undefined
            }
            const activeHospitalPack = hospitalCatalog.getActivePack(actor.workspaceId)
            return {
              activeRelease: current === undefined ? null : {
                releaseId: current.releaseId,
                contentHash: current.contentHash,
                schemaVersion: current.schemaVersion,
                status: current.status,
                createdAt: current.createdAt,
                conceptCount: current.conceptCount,
                medicationProductCount: current.medicationProductCount,
                serviceCount: current.serviceCount,
                valueSetEntryCount: current.valueSetEntryCount,
                sourceCount: current.sourceCount,
              },
              hospitalPack: {
                packId: activeHospitalPack.packId,
                version: activeHospitalPack.version,
                contentHash: activeHospitalPack.contentHash,
              },
              entries: [
                ...syntheticNhsaMedicationProductSnapshot.slice(0, 100).map(item => ({
                  id: item.id,
                  domain: 'medication',
                  code: item.code,
                  name: item.genericName,
                  summary: `${item.genericName} ${item.strength} (${item.dosageForm})`,
                })),
                ...syntheticNhcMedicalServiceSnapshot.slice(0, 100).map(item => ({
                  id: item.id,
                  domain: 'medical-service',
                  code: item.code,
                  name: item.display,
                  summary: item.categoryCode,
                })),
              ],
            }
          },
          readGuidelinesSummary: () => {
            if (guidelineCorpus === undefined) return []
            return guidelineCorpus.sources().map(entry => ({
              id: entry.source.id,
              title: entry.source.title,
              publisher: entry.source.publisher,
              version: entry.source.version,
              status: entry.source.status,
              passageCount: entry.passageCount,
              terms: entry.source.topics.flatMap(topic => topic.terms),
              summary: `${entry.source.title} (${entry.source.publisher}, v${entry.source.version}, ${entry.passageCount} passages)`,
            }))
          },
          readCasesProjection: async (actor) => {
            const caseItems: Array<{
              readonly caseId: string
              readonly title?: string
              readonly packId?: string
              readonly version?: string
              readonly caseType?: string
              readonly metadata?: Readonly<Record<string, unknown>>
              readonly externalHistory?: readonly unknown[]
              readonly patientPersonaSummary?: unknown
            }> = []

            if (actor.roleCode === 'registrar') {
              const ready = caseSimulation.listReadyForRegistration({
                context: actor,
                page: 1,
                pageSize: 50,
              })
              for (const item of ready.items) {
                caseItems.push({
                  caseId: item.caseId,
                  title: item.name,
                  caseType: item.caseType,
                  metadata: {
                    caseId: item.caseId,
                    name: item.name,
                    mrn: item.mrn,
                    gender: item.gender,
                    birthDate: item.birthDate,
                    caseType: item.caseType,
                    caseRevision: item.caseRevision,
                  },
                  externalHistory: [],
                  patientPersonaSummary: {
                    activeBriefRevision: item.activeBriefRevision,
                    caseType: item.caseType,
                  },
                })
              }
            }

            if (actor.roleCode === 'administrator') {
              const packs = await dataGovernance!.listPacks({ packKind: 'case-pack' })
              for (const pack of packs.installed) {
                caseItems.push({
                  caseId: `pack-${pack.packId}-${pack.version}`,
                  packId: pack.packId,
                  version: pack.version,
                  title: pack.manifest.assetManifest.title,
                  metadata: {
                    packId: pack.packId,
                    version: pack.version,
                    packKind: pack.packKind,
                    title: pack.manifest.assetManifest.title,
                    createdAt: pack.manifest.createdAt,
                    registered: pack.registered,
                  },
                  externalHistory: [],
                  patientPersonaSummary: null,
                })
              }
            }

            return caseItems
          },
          recordAuditEvent: (event) => {
            const safePayload = {
              action: event.action,
              actorId: event.actor.actorId,
              roleCode: event.actor.roleCode,
              workspaceId: event.actor.workspaceId,
              epoch: event.actor.epoch,
              operationId: event.operationId,
              outcome: event.outcome,
              risk: event.risk,
              ...(event.status === undefined ? {} : { status: event.status }),
              ...(event.approvalId === undefined ? {} : { approvalId: event.approvalId }),
              ...(event.idempotencyKey === undefined ? {} : { idempotencyKey: event.idempotencyKey }),
            }
            const details: Array<{ readonly type: string; readonly value: string }> = [
              { type: 'action', value: event.action },
              { type: 'operationId', value: event.operationId },
              { type: 'outcome', value: event.outcome },
              { type: 'risk', value: event.risk },
              ...(event.status === undefined ? [] : [{ type: 'status', value: String(event.status) }]),
              ...(event.approvalId === undefined ? [] : [{ type: 'approvalId', value: event.approvalId }]),
              ...(event.idempotencyKey === undefined ? [] : [{ type: 'idempotencyKey', value: event.idempotencyKey }]),
            ]
            commands.recordAuditEvent(
              event.actor,
              event.action,
              safePayload,
              event.outcome === 'executed' ? 'success' : 'failed',
              {
                action: event.risk === 'read' ? 'R' : 'E',
                entityReference: `MirageOperation/${event.operationId}`,
                entityRole: 'agent-mirage-operation',
                details,
              },
            )
          },
        })
        agentMirage = mirageService
        return createAgentMirageModule({
          agentMirage: mirageService,
          onAttach: (port) => {
            agentMirage = port
            agentRuntime.attachMirageBridge(port)
          },
          onDetach: () => {
            if (agentMirage === mirageService) {
              agentMirage = undefined
            }
            agentRuntime.attachMirageBridge(undefined)
          },
        })
      }],
      ['applications', async () => {
        const [{ createApplicationsModule }, { createApplicationsReadAdapter }] = await Promise.all([
          import('./modules/applications/index.ts'),
          import('./composition/applications-read-adapter.ts'),
        ])
        const readPort = createApplicationsReadAdapter({
          database,
          diseasePackRegistry: workflow.diseasePacks.registry,
          getActiveHospitalPackVersion: workspaceId => {
            const pack = hospitalCatalog.getActivePack(workspaceId)
            return `${pack.packId}@${pack.version}`
          },
        })
        return createApplicationsModule({
          database,
          runtimeDataDir: resolvedRuntimeDataDir,
          catalogStore: dataGovernance!.catalog,
          readPort,
          onAttach: (port) => {
            applications = port
            if (research !== undefined) {
              port.attachResearchBridge?.(createApplicationsResearchReadBridge(research))
            }
            if (compute !== undefined) {
              port.attachComputeBridge?.(createApplicationsComputeReadBridge(compute))
            }
            if (retrieval !== undefined) {
              port.attachRetrievalBridge?.(createApplicationsRetrievalReadBridge(retrieval))
            }
            agentRuntime.attachApplicationsBridge(port)
          },
          onDetach: () => {
            applications = undefined
            agentRuntime.attachApplicationsBridge(undefined)
          },
        })
      }],
      ['compute', async () => {
        const { createComputeModule } = await import('./modules/compute/index.ts')
        return createComputeModule({
          database,
          runtimeDataDir: resolvedRuntimeDataDir,
          ...(options.dataGovernance?.dataDir === undefined ? {} : { dataDir: options.dataGovernance.dataDir }),
          onAttach: (port) => {
            compute = port
            agentRuntime.attachComputeBridge?.(port)
            applications?.attachComputeBridge?.(createApplicationsComputeReadBridge(port))
          },
          onDetach: () => {
            compute = undefined
            agentRuntime.attachComputeBridge?.(undefined)
            applications?.attachComputeBridge?.(undefined)
          },
        })
      }],
      ['research', async () => {
        const { createResearchModule } = await import('./modules/research/index.ts')
        const guidelineReadPort: ResearchGuidelineReadPort = {
          isAvailable: () => guidelineCorpus !== undefined,
          sourceCount: () => guidelineCorpus?.sources().length ?? 0,
          search: (query, searchOptions) => {
            if (guidelineCorpus === undefined) return []
            const limit = searchOptions?.limit ?? 8
            const result = guidelineCorpus.search(
              query,
              searchOptions?.population === undefined ? undefined : { population: searchOptions.population },
            )
            return result.guidelines.slice(0, limit).map(entry => ({
              id: entry.id,
              title: entry.title,
              publisher: entry.publisher,
              documentType: entry.documentType,
              version: entry.version,
              ...(entry.publishedAt === undefined ? {} : { publishedAt: entry.publishedAt }),
              ...(entry.effectiveAt === undefined ? {} : { effectiveAt: entry.effectiveAt }),
              url: entry.url,
              locator: entry.locator,
              scope: entry.scope,
              text: entry.text,
              sourceHash: entry.sourceHash,
              isOfflineGuideline: true as const,
            }))
          },
        }
        const layer2ReviewOutputSchema = z.object({
          verdict: layer2VerifierVerdictSchema,
          methodologyLimitations: z.array(z.string().min(1)).max(12),
          counterexamples: z.array(z.string().min(1)).max(12),
          recommendations: z.array(z.string().min(1)).max(12),
        }).strict()
        const layer2Reviewer: IsolatedResearchReviewerLlmPort | undefined =
          unaccountedChatCompletions !== undefined && recommendationModel !== undefined
            ? {
                modelId: recommendationModel,
                async reviewIsolatedReadOnly(input) {
                  const result = await unaccountedChatCompletions.completeJson({
                    model: recommendationModel,
                    schemaName: 'research_layer2_isolated_review',
                    maxAttempts: 1,
                    signal: AbortSignal.any([generationAbort.signal, AbortSignal.timeout(aiTimeoutMs)]),
                    systemPrompt: [
                      'You are an isolated, strictly read-only clinical epidemiology methodology reviewer.',
                      'Inspect ONLY the provided frozen study protocol, locked dataset metadata, code summary, aggregate metrics, and Layer 1 deterministic checks.',
                      'Return strict JSON with verdict ("pass" | "pass-with-limitations" | "needs-revision"), methodologyLimitations, counterexamples, and recommendations.',
                      'Never request raw patient data, never propose writing to clinical rules or KnowledgeClaim, and never claim to override failed Layer 1 gates.',
                    ].join('\n'),
                    jsonSchema: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['verdict', 'methodologyLimitations', 'counterexamples', 'recommendations'],
                      properties: {
                        verdict: { type: 'string', enum: ['pass', 'pass-with-limitations', 'needs-revision'] },
                        methodologyLimitations: { type: 'array', items: { type: 'string' } },
                        counterexamples: { type: 'array', items: { type: 'string' } },
                        recommendations: { type: 'array', items: { type: 'string' } },
                      },
                    },
                    userPayload: {
                      protocol: input.protocol,
                      datasetLock: input.datasetLock,
                      analysisCodeSummary: input.analysisCodeSummary,
                      sanitizedAggregateMetrics: input.sanitizedAggregateMetrics,
                      subgroups: input.subgroups,
                      layer1Checks: input.layer1Checks,
                    },
                  })
                  return layer2ReviewOutputSchema.parse(JSON.parse(result.content))
                },
              }
            : undefined
        return createResearchModule({
          database,
          runtimeDataDir: resolvedRuntimeDataDir,
          guidelineReadPort,
          ...(layer2Reviewer === undefined ? {} : { layer2Reviewer }),
          onAttach: (port) => {
            research = port
            applications?.attachResearchBridge?.(createApplicationsResearchReadBridge(port))
            agentRuntime.attachResearchStudioBridge({
              searchLiterature: (actor, searchOptions) => port.unifiedSearch(actor, searchOptions),
              listEvidence: (actor, filter) => port.listEvidence(actor, filter),
              createEvidence: (actor, input) => port.createEvidence(actor, input),
              listProjects: actor => port.listProjects(actor),
              getProjectDetail: (actor, projectId) => port.getProjectDetail(actor, projectId),
              checkProjectFeasibility: (actor, projectId, protocolOverride) => (
                port.checkProjectFeasibility(
                  actor,
                  projectId,
                  protocolOverride === undefined ? undefined : { protocolOverride },
                )
              ),
              evaluateProtocolFeasibility: (actor, protocol) => port.evaluateProtocolFeasibility(actor, protocol),
              createProject: (actor, input) => port.createProject(actor, input),
              createExperiment: (actor, projectId, input) => port.createExperiment(actor, projectId, input),
              verifyExperiment: (actor, experimentId, input) => (
                port.verifyAndBundleExperiment(actor, experimentId, input)
              ),
              handoffAppDraft: (actor, experimentId) => port.handoffAppDraft(actor, experimentId),
              handoffOpenArtifact: (actor, experimentId) => port.handoffOpenArtifact(actor, experimentId),
              ...(port.radar === undefined
                ? {}
                : {
                    listRadarFeed: (actor, opts) => port.radar!.listActorFeed(actor, opts),
                    listRadarSubscriptions: actor => port.radar!.listSubscriptions(actor),
                    createRadarSubscription: (actor, input) => port.radar!.createSubscription(actor, input),
                    updateRadarSubscription: (actor, subId, patch) => port.radar!.updateSubscription(actor, subId, patch),
                    deleteRadarSubscription: (actor, subId) => port.radar!.deleteSubscription(actor, subId),
                    listRadarDigests: actor => port.radar!.listDigests(actor),
                    generateRadarDigest: (actor, period) => port.radar!.generateDigest(actor.workspaceId, actor.actorId, period),
                  }),
              listWikiPages: (actor, query) => port.listWikiPages(actor, query),
              getWikiPage: (actor, slug) => port.getWikiPage(actor, slug),
              upsertWikiPage: (actor, slug, input) => port.upsertWikiPage(actor, slug, input),
            })
          },
          onDetach: () => {
            research = undefined
            applications?.attachResearchBridge?.(undefined)
            agentRuntime.attachResearchStudioBridge(undefined)
          },
        })
      }],
    ])
    if (options.optionalModuleLoaders !== undefined) {
      for (const moduleId of ['drg-cn', 'voice', 'fhir-interop', 'lakehouse', 'agent-mirage', 'applications', 'compute', 'research'] as const) {
        const override = options.optionalModuleLoaders[moduleId]
        if (override !== undefined) {
          optionalLoader.register(moduleId, override)
        }
      }
    }
    const imagingReader = new ImagingStudyReader({
      library: imagingLibrary,
      studyAccess: (context, studyId) => workflow.imaging.studyAccess(context, studyId),
    })
    const pathologyReader = new PathologySlideReader({
      library: pathologyLibrary,
      studyAccess: (context, studyId) => workflow.pathology.studyAccess(context, studyId),
    })
    const diagnostics = new DiagnosticsService({
      requests: workflow.clinicalRequestKernel,
      laboratory: workflow.laboratory,
      examination: workflow.examination,
      imaging: workflow.imaging,
      imagingReader,
      pathology: workflow.pathology,
      pathologyReader,
      inpatientInvestigations: inpatient.investigations,
      inpatientAngiography: inpatient.angiography,
      outpatientHost: workflow.diagnosticsOutpatientHost,
      externalResolvers: createDiagnosticsExternalResolversAdapter({
        imagingLibrary,
        imagingResults,
        pathologyPreparation,
        pathologyResults,
      }),
      events: workflow.diagnosticsEvents,
    })
    workflow.orderSets.attachDependencies({
      cds,
      diagnostics,
    })
    const pharmacy = new PharmacyService({
      events: workflow.pharmacyEvents,
      inpatientOrders: inpatient.orders,
      orderSets: workflow.orderSets,
      outpatientPrescriptions: workflow.outpatientPrescriptions,
    })
    pharmacy.setDiseasePacks(workflow.diseasePacks)
    const dsapRouterPort: CaseSimulationDsapRouterPort = {
      readOutpatientClinicalFactLedger: (context, caseId, filter) => (
        workflow.clinicalFactLedger.readOutpatientLedger(context, caseId, filter)
      ),
      recordOutpatientClinicalFactVerification: input => (
        workflow.clinicalFactLedger.recordOutpatientVerification(input)
      ),
      readInpatientClinicalFactLedger: (context, admissionId, filter) => (
        inpatient.readClinicalFactLedger(context, admissionId, filter)
      ),
      recordInpatientClinicalFactVerification: (context, admissionId, body, idempotencyKey) => (
        inpatient.recordClinicalFactVerification(context, admissionId, body, idempotencyKey)
      ),
      ingestLocalBatch: input => workflow.localIngestion.ingestBatch(input),
      listIdentityQuarantine: (context, query) => workflow.localIngestion.listQuarantineCandidates(context, query),
      confirmIdentityQuarantineMerge: input => workflow.localIngestion.confirmMerge(input),
      listDiseasePackCatalog: context => workflow.diseasePacks.listCatalog(context),
      runDiseasePackExamSuite: (administrator, input) => workflow.diseasePackExam.runExamSuite(administrator, input),
      activateDiseasePackWithGate: (administrator, input, idempotencyKey) => (
        workflow.diseasePackExam.activatePackWithGate(administrator, input, idempotencyKey)
      ),
      readOutpatientDiseasePacks: (context, caseId) => workflow.diseasePacks.readOutpatientPacks(context, caseId),
      toggleOutpatientDiseasePack: (context, caseId, packId, body, idempotencyKey) => (
        workflow.diseasePacks.toggleOutpatientPack(context, caseId, packId, body, idempotencyKey)
      ),
      readOutpatientDiseasePackTaskReadiness: (context, caseId, packId, taskId) => (
        workflow.diseasePacks.readOutpatientTaskReadiness(context, caseId, packId, taskId)
      ),
      readOutpatientDiseasePackTaskFacts: (context, caseId, packId, taskId) => (
        workflow.diseasePacks.readOutpatientTaskFacts(context, caseId, packId, taskId)
      ),
      authorizeOutpatientDiseasePackTool: ({ context, caseId, packId, rawBody }) => (
        workflow.diseasePacks.authorizePackToolInvocation({
          context,
          packId,
          rawBody,
          subjectId: caseId,
          subjectKind: 'outpatient',
        })
      ),
      readOutpatientDiseasePackKnowledge: (context, caseId, packId, query) => (
        workflow.knowledgeSemantics.readOutpatientKnowledge(context, caseId, packId, query)
      ),
      readInpatientDiseasePacks: (context, admissionId) => inpatient.readDiseasePacks(context, admissionId),
      toggleInpatientDiseasePack: (context, admissionId, packId, body, idempotencyKey) => (
        inpatient.toggleDiseasePack(context, admissionId, packId, body, idempotencyKey)
      ),
      readInpatientDiseasePackTaskReadiness: (context, admissionId, packId, taskId) => (
        inpatient.readDiseasePackTaskReadiness(context, admissionId, packId, taskId)
      ),
      readInpatientDiseasePackTaskFacts: (context, admissionId, packId, taskId) => (
        inpatient.readDiseasePackTaskFacts(context, admissionId, packId, taskId)
      ),
      authorizeInpatientDiseasePackTool: ({ context, admissionId, packId, rawBody }) => (
        inpatient.authorizeDiseasePackTool(context, admissionId, packId, rawBody)
      ),
      readInpatientDiseasePackKnowledge: (context, admissionId, packId, query) => (
        workflow.knowledgeSemantics.readInpatientKnowledge(inpatient, context, admissionId, packId, query)
      ),
      readOutpatientClinicalPrompts: (context, caseId, query) => (
        workflow.promptCards.readOutpatientPrompts(context, caseId, query)
      ),
      dismissOutpatientClinicalPrompt: (context, input, idempotencyKey) => (
        workflow.promptCards.dismissOutpatientPrompt(context, input, idempotencyKey)
      ),
      readInpatientClinicalPrompts: (context, admissionId, query) => (
        workflow.promptCards.readInpatientPrompts(inpatient, context, admissionId, query)
      ),
      dismissInpatientClinicalPrompt: (context, input, idempotencyKey) => (
        workflow.promptCards.dismissInpatientPrompt(inpatient, context, input, idempotencyKey)
      ),
      readConceptVocabularyCatalog: (context, query) => (
        workflow.knowledgeSemantics.readConceptVocabularyCatalog(context, query)
      ),
      runKnowledgeClaimDraftPipeline: (context, rawBody) => (
        workflow.knowledgePipeline.runDraftPipeline(context, rawBody)
      ),
      buildGuidelineDiffReport: (context, rawBody) => (
        workflow.knowledgePipeline.buildGuidelineDiffReport(context, rawBody)
      ),
      adjudicateGuidelineConflict: (context, rawBody) => (
        workflow.knowledgePipeline.adjudicateGuidelineConflict(context, rawBody)
      ),
      buildConceptMappingImpactReport: (context, rawBody) => (
        workflow.knowledgePipeline.buildConceptMappingImpactReport(context, rawBody)
      ),
      searchGuidelinesWithSynonyms: (context, rawBody) => (
        workflow.knowledgePipeline.searchGuidelinesWithSynonyms(context, rawBody)
      ),
    }
    workflow.attachRuntimePorts({
      billing,
      cds,
      diagnostics,
      pharmacy,
    })
    const outpatient = workflow.outpatientService
    inpatient.attachRuntimePorts({
      billing,
      cds,
      diagnostics,
      pharmacy,
      outpatient,
    })
    workflow.attachInpatientPort(inpatient.moduleService)
    const bootProfileForHost: RuntimeAssemblyProfile = options.enabledModules === undefined
      ? persistedBootProfile
      : {
          ...persistedBootProfile,
          enabledModules: enabledModuleHostModules,
        }
    const persistBootToAssemblyStore = options.enabledModules === undefined
      || options.dataGovernance?.runtimeAssemblyPath !== undefined
    moduleHost = await ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({
          hospitalPackService: hospitalCatalog,
          referenceData,
          laboratoryServicePublisher,
        }),
        createDataGovernanceModule({
          dataGovernance,
          syncOnBoot: options.dataGovernance?.syncOnBoot ?? true,
          closeOnShutdown: false,
        }),
        createBillingModule({
          billing,
          closeOnShutdown: false,
        }),
        createCdsModule({ cds }),
        createDiagnosticsModule({ diagnostics }),
        createPharmacyModule({ pharmacy }),
        createOutpatientModule({ outpatient }),
        createInpatientModule({
          inpatient: inpatient.moduleService,
          onDrgAgentAnalyze,
        }),
        createCaseSimulationModule({
          ai: caseSimulationAi,
          aiTimeoutMs,
          caseSimulation,
          diagnosticsRepo,
          dsap: dsapRouterPort,
          generationAbortSignal: generationAbort.signal,
          processLisOrder: input => workflow.processLisOrder(input),
          trajectoryReader: {
            verifyTrajectoryRef: (actor, trajectoryRef) => {
              if (clinicalData === undefined) return false
              const listed = clinicalData.listTrajectories({
                actorId: 'system-benchmark-verifier',
                workspaceId: actor.workspaceId,
                epoch: 'epoch-1',
                roleCode: 'administrator',
              })
              return listed.items.some(item => item.exportId === trajectoryRef)
            },
          },
          scoreAgentOutput: ({ completedActions, requiredActions }) => {
            if (requiredActions.length === 0) return 0
            const requiredSet = new Set(requiredActions.map(a => a.trim().toLowerCase()).filter(a => a.length > 0))
            if (requiredSet.size === 0) return 0
            const completedSet = new Set(completedActions.map(a => a.trim().toLowerCase()).filter(a => a.length > 0))
            let matched = 0
            let extra = 0
            for (const action of completedSet) {
              if (requiredSet.has(action)) matched += 1
              else extra += 1
            }
            const recall = matched / requiredSet.size
            const precision = completedSet.size === 0 ? 0 : matched / (matched + extra)
            const f1 = recall + precision === 0 ? 0 : (2 * recall * precision) / (recall + precision)
            return Number((Math.max(0, Math.min(1, f1)) * 100).toFixed(2))
          },
          workspaceRepo,
        }),
        createAnalyticsModule({
          runtimeDataDir: resolvedRuntimeDataDir,
          ...(options.dataGovernance?.dataDir === undefined ? {} : { dataDir: options.dataGovernance.dataDir }),
          readPort: createAnalyticsReadAdapter({ database }),
          protectedPaths: [
            ...(isMemoryDb ? [] : [resolve(options.databasePath)]),
            ...(resolvedCatalogDatabasePath === ':memory:' ? [] : [resolve(resolvedCatalogDatabasePath)]),
            resolve(options.dataGovernance?.remoteCredentialsPath ?? join(resolvedRuntimeDataDir, 'remote-credentials.json')),
            resolve(options.dataGovernance?.runtimeAssemblyPath ?? join(resolvedRuntimeDataDir, 'runtime-assembly.json')),
            resolve(join(resolvedRuntimeDataDir, 'research-secrets.json')),
            resolve(join(resolvedRuntimeDataDir, 'retrieval-secrets.json')),
            resolve(join(resolvedRuntimeDataDir, 'automation-webhooks.json')),
            ...(options.referenceDatabasePath === undefined ? [] : [resolve(options.referenceDatabasePath)]),
            ...(options.guidelineDatabasePath === undefined ? [] : [resolve(options.guidelineDatabasePath)]),
          ],
          onAttach: (port) => {
            analytics = port
            agentRuntime.attachDataStudioBridge({
              searchDatasets: (actor, input) => port.searchDatasets(actor, input),
              inspectDataset: (actor, input) => port.inspectDataset(actor, input),
              profileAsset: (actor, input) => port.profileAsset(actor, input),
              executePerspectiveVirtual: (actor, input) => port.executePerspectiveVirtual(actor, input),
              executeMosaicQuery: (actor, input) => port.executeMosaicQuery(actor, input),
              ...(dataGovernance === undefined
                ? {}
                : {
                    listDataSources: () => dataGovernance!.listDataSources(),
                    getWorkspacePolicy: actor => dataGovernance!.getWorkspacePolicy(actor.workspaceId, {
                      includeAuditEvents: actor.roleCode === 'administrator',
                    }),
                  }),
            })
          },
          onDetach: () => {
            analytics = undefined
            agentRuntime.attachDataStudioBridge(undefined)
          },
        }),
        createClinicalDataModule({
          database,
          readPort: createClinicalDataReadAdapter({ database }),
          ...clockOptions,
          onAttach: (port) => {
            clinicalData = port
            agentRuntime.attachClinicalDataBridge?.(port)
          },
          onDetach: () => {
            clinicalData = undefined
            agentRuntime.attachClinicalDataBridge?.(undefined)
          },
        }),
        createRetrievalModule({
          database,
          indexDatabasePath: options.retrievalIndexDatabasePath,
          fetchImpl: options.retrievalFetchImpl,
          guidelineCorpus: guidelineCorpus === undefined
            ? undefined
            : ({
                isAvailable: () => guidelineCorpus !== undefined,
                sourceCount: () => guidelineCorpus?.sources().length ?? 0,
                search: (query, searchOpts) => {
                  if (guidelineCorpus === undefined) return []
                  const limit = searchOpts?.limit ?? 8
                  const sourcesById = new Map(guidelineCorpus.sources().map(s => [s.source.id, s.source]))
                  return guidelineCorpus.search(query).guidelines.slice(0, limit).map((entry) => {
                    const src = sourcesById.get(entry.id)
                    return {
                      id: entry.id,
                      title: entry.title,
                      publisher: entry.publisher,
                      version: entry.version,
                      locator: entry.locator,
                      text: entry.text,
                      ...(src?.downloadUrl ? { url: src.downloadUrl } : {}),
                      ...(src?.license.id ? { licenseId: src.license.id } : {}),
                      ...(src?.license.usage ? { licenseUsage: src.license.usage } : {}),
                      ...(src?.publishedAt ? { publishedAt: src.publishedAt } : {}),
                    }
                  })
                },
              } satisfies GuidelineCorpusAdapter),
          ...clockOptions,
          onAttach: (port) => {
            retrieval = port
            applications?.attachRetrievalBridge?.(createApplicationsRetrievalReadBridge(port))
            agentRuntime.attachRetrievalBridge(port)
          },
          onDetach: () => {
            retrieval = undefined
            applications?.attachRetrievalBridge?.(undefined)
            agentRuntime.attachRetrievalBridge(undefined)
          },
        }),
        createAutomationModule({
          database,
          fetchImpl: options.automationFetchImpl,
          allowLoopbackWebhooks: options.automationAllowLoopbackWebhooks,
          ...clockOptions,
          onAttach: (port) => {
            automation = port
            agentRuntime.attachAutomationBridge(port)
          },
          onDetach: () => {
            automation = undefined
            agentRuntime.attachAutomationBridge(undefined)
          },
        }),
        createAgentRuntimeModule({
          agentRuntime,
          closeOnShutdown: false,
        }),
      ],
      optionalLoader,
      ...(persistBootToAssemblyStore ? { assemblyStore: dataGovernance.assemblyStore } : {}),
      profile: bootProfileForHost,
      enabledModules: enabledModuleHostModules,
      unitOfWork,
      ...clockOptions,
    })
    if (!moduleHost.bootedModules.includes('drg-cn') && drgCn !== undefined) {
      const staleDrgCn = drgCn
      drgCn = undefined
      try {
        inpatient.attachDrgCn(undefined)
      } finally {
        staleDrgCn.close()
      }
    }
    if (!moduleHost.bootedModules.includes('lakehouse') && lakehouse !== undefined) {
      const staleLakehouse = lakehouse
      lakehouse = undefined
      agentRuntime.attachLakehouseBridge(undefined)
      staleLakehouse.close()
    }
    if (!moduleHost.bootedModules.includes('agent-mirage') && agentMirage !== undefined) {
      const staleMirage = agentMirage
      agentMirage = undefined
      agentRuntime.attachMirageBridge(undefined)
      staleMirage.close()
    }
    if (!moduleHost.bootedModules.includes('applications') && applications !== undefined) {
      applications = undefined
      agentRuntime.attachApplicationsBridge?.(undefined)
    }
    if (!moduleHost.bootedModules.includes('compute') && compute !== undefined) {
      const staleCompute = compute
      compute = undefined
      agentRuntime.attachComputeBridge?.(undefined)
      applications?.attachComputeBridge?.(undefined)
      await staleCompute.close()
    }
    if (!moduleHost.bootedModules.includes('research') && research !== undefined) {
      const staleResearch = research
      research = undefined
      agentRuntime.attachResearchStudioBridge(undefined)
      applications?.attachResearchBridge?.(undefined)
      await staleResearch.close()
    }
    dataGovernance.syncActiveBootState({
      activeProfile: moduleHost.activeProfile,
      bootedModules: moduleHost.bootedModules,
      safeMode: moduleHost.safeMode,
      ...(moduleHost.lastBootRollback === undefined
        ? {}
        : {
            lastBootRollback: moduleHost.lastBootRollback,
            safeModeReason: moduleHost.lastBootRollback.reason,
            failedModules: [moduleHost.lastBootRollback.failedModuleId],
          }),
    })

    const dispatcher = moduleHost.outbox.createDispatcher(database, {
      leaseDurationMs: recommendationTimeoutMs + 5_000,
      leaseOwner: `runtime-${process.pid}`,
      maxAttempts: 3,
      ...clockOptions,
      retryDelayMs: options.outboxRetryDelayMs ?? 250,
    })
    const dispatchCycles = new Map<string, Promise<number>>()
    let patientPersonaCycle: Promise<void> | undefined
    let laboratoryServicePublicationCycle: Promise<void> | undefined
    let closePromise: Promise<void> | undefined
    const lanes = [
      { id: 'business', concurrency: 2, filter: {} },
    ]
    const pumpSlot = (lane: typeof lanes[number], slot: number): Promise<number> => {
      const key = `${lane.id}:${slot}`
      const running = dispatchCycles.get(key)
      if (running !== undefined) return running
      const cycle = (async () => {
        let handled = 0
        while (!closed && handled < 100 && await dispatcher.dispatchOnce(lane.filter) !== undefined) handled += 1
        return handled
      })().finally(() => dispatchCycles.delete(key))
      dispatchCycles.set(key, cycle)
      return cycle
    }
    const dispatchPending = async (): Promise<void> => {
      drgCn?.drgReview.refreshPending()
      billing.refreshPendingMaterialEstimates()
      modelTasks.wake()
      const dialogueRecovery = consultationDialogue.resumePending()
      for (let round = 0; !closed && round < 100; round += 1) {
        const counts = await Promise.all(lanes.map(lane => Promise.all(Array.from(
          { length: lane.concurrency },
          (_, slot) => pumpSlot(lane, slot),
        ))))
        if (counts.every(lane => lane.every(count => count === 0))) break
      }
      await dialogueRecovery
    }
    const dispatchPatientPersonaJobs = (): Promise<void> => {
      if (closed) return Promise.resolve()
      if (patientPersonaCycle !== undefined) return patientPersonaCycle
      patientPersonaCycle = patientPersona.processNext(generationAbort.signal)
        .then(() => undefined)
        .finally(() => {
          patientPersonaCycle = undefined
        })
      return patientPersonaCycle
    }
    const dispatchLaboratoryServicePublicationJobs = (): Promise<void> => {
      if (closed) return Promise.resolve()
      if (laboratoryServicePublicationCycle !== undefined) {
        return laboratoryServicePublicationCycle
      }
      laboratoryServicePublicationCycle = laboratoryServicePublisher.processNext(
        generationAbort.signal,
      ).then(() => undefined).finally(() => {
        laboratoryServicePublicationCycle = undefined
      })
      return laboratoryServicePublicationCycle
    }

    const app = createApp({
      commands,
      identity,
      moduleHost,
      voice,
      ...(options.webRoot === undefined ? {} : { webRoot: options.webRoot }),
    })
    const operationClient = createOperationClient(request => Promise.resolve(app.fetch(request)))
    agentRuntime.attachOperationClient(operationClient)
    agentMirage?.attachOperationClient(operationClient)
    unsubscribeModelRecovery = modelUsage.subscribe(() => {
      modelTasks.wake()
      void dispatchPending().catch(error => reportRuntimeError({ error, scope: 'outbox-dispatch' }))
      void dispatchPatientPersonaJobs().catch(error => reportRuntimeError({ error, scope: 'patient-brief-dispatch' }))
      void dispatchLaboratoryServicePublicationJobs().catch(error => reportRuntimeError({ error, scope: 'laboratory-service-publication-dispatch' }))
    })
    if (options.autoDispatchIntervalMs !== undefined) {
      dispatchTimer = setInterval(() => {
        modelTasks.wake()
        try {
          drgCn?.drgReview.refreshPending()
          billing.refreshPendingMaterialEstimates()
        } catch (error) {
          reportRuntimeError({ error, scope: 'outbox-dispatch' })
        }
        void consultationDialogue.resumePending().catch(error => reportRuntimeError({ error, scope: 'outbox-dispatch' }))
        void automation?.tickDueSchedules().catch(error => reportRuntimeError({ error, scope: 'automation-scheduler' }))
        for (const lane of lanes) {
          for (let slot = 0; slot < lane.concurrency; slot++) {
            if (dispatchCycles.has(`${lane.id}:${slot}`)) continue
            void pumpSlot(lane, slot).catch((error) => {
              reportRuntimeError({ error, scope: 'outbox-dispatch' })
            })
          }
        }
      }, options.autoDispatchIntervalMs)
      dispatchTimer.unref()
      laboratoryServicePublicationTimer = setInterval(() => {
        void dispatchLaboratoryServicePublicationJobs().catch((error) => {
          reportRuntimeError({ error, scope: 'laboratory-service-publication-dispatch' })
        })
      }, options.autoDispatchIntervalMs)
      laboratoryServicePublicationTimer.unref()
    }
    modelUsageRetentionTimer = setInterval(() => {
      try {
        modelUsage.compactUsage()
      } catch (error) {
        reportRuntimeError({ error, scope: 'model-usage-retention' })
      }
    }, 60 * 60 * 1000)
    modelUsageRetentionTimer.unref()
    return {
      agentMirage,
      agentRuntime,
      agentSessions,
      artifacts,
      automation,
      openArtifact,
      app,
      close: (): Promise<void> => {
        if (closePromise !== undefined) return closePromise
        closed = true
        if (modelUsageRetentionTimer !== undefined) {
          clearInterval(modelUsageRetentionTimer)
          modelUsageRetentionTimer = undefined
        }
        if (dispatchTimer !== undefined) {
          clearInterval(dispatchTimer)
          dispatchTimer = undefined
        }
        if (laboratoryServicePublicationTimer !== undefined) {
          clearInterval(laboratoryServicePublicationTimer)
          laboratoryServicePublicationTimer = undefined
        }
        generationAbort.abort()
        unsubscribeModelRecovery?.()
        unsubscribeModelRecovery = undefined
        closePromise = (async () => {
          try {
            await Promise.allSettled([
              consultationDialogue.close(),
              ...dispatchCycles.values(),
              laboratoryServicePublicationCycle,
              patientPersonaCycle,
            ])
          } finally {
            try {
              await agentSessions?.close()
            } finally {
              try {
                inpatient.attachDrgCn(undefined)
                drgCn?.close()
                drgCn = undefined
              } finally {
                try {
                  billing.close()
                } finally {
                  try {
                    if (moduleHost !== undefined) {
                      const host = moduleHost
                      moduleHost = undefined
                      await host.shutdown()
                    }
                  } finally {
                    try {
                      lakehouse?.close()
                    } finally {
                      lakehouse = undefined
                      try {
                        agentMirage?.close()
                      } finally {
                        agentMirage = undefined
                        try {
                          dataGovernance?.close()
                        } finally {
                          dataGovernance = undefined
                          try {
                            referenceDatabase?.close()
                          } finally {
                            referenceDatabase = undefined
                            try {
                              guidelineCorpus?.close()
                            } finally {
                              guidelineCorpus = undefined
                              try {
                                database.close()
                              } finally {
                                if (ephemeralDataDir !== undefined) {
                                  const dir = ephemeralDataDir
                                  ephemeralDataDir = undefined
                                  try {
                                    rmSync(dir, { recursive: true, force: true })
                                  } catch {
                                    // Best-effort temp cleanup on Windows.
                                  }
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        })()
        return closePromise
      },
      billing,
      analytics,
      applications,
      caseSimulation,
      cds,
      clinicalData,
      compute,
      dataGovernance,
      database,
      diagnostics,
      diseasePacks: workflow.diseasePacks,
      drgCn,
      dispatchPending,
      dispatchPatientPersonaJobs,
      dispatchLaboratoryServicePublicationJobs,
      dispatcher,
      doctorRecommendations,
      fhir,
      fhirInterop,
      hospitalCatalog,
      identity,
      imagingResults,
      inpatient: inpatient.moduleService,
      caseVisits,
      investigation,
      laboratoryServicePublisher,
      lakehouse,
      moduleHost,
      outpatient,
      patientPersona,
      pharmacy,
      referenceData,
      research,
      retrieval,
      scenario,
      scenarioData,
      voice,
      workflow,
    }
  } catch (error) {
    closed = true
    const runCleanup = (step: () => void): void => {
      try {
        step()
      } catch {
        // Preserve startup error while releasing remaining handles.
      }
    }
    const runAsyncCleanup = async (step: () => Promise<void> | void): Promise<void> => {
      try {
        await step()
      } catch {
        // Preserve startup error while releasing remaining handles.
      }
    }
    try {
      runCleanup(() => {
        if (modelUsageRetentionTimer !== undefined) {
          clearInterval(modelUsageRetentionTimer)
          modelUsageRetentionTimer = undefined
        }
      })
      runCleanup(() => {
        if (dispatchTimer !== undefined) {
          clearInterval(dispatchTimer)
          dispatchTimer = undefined
        }
      })
      runCleanup(() => {
        if (laboratoryServicePublicationTimer !== undefined) {
          clearInterval(laboratoryServicePublicationTimer)
          laboratoryServicePublicationTimer = undefined
        }
      })
      runCleanup(() => {
        unsubscribeModelRecovery?.()
        unsubscribeModelRecovery = undefined
      })
      runCleanup(() => {
        generationAbortRef?.abort()
      })
      runCleanup(() => {
        inpatientRef?.attachDrgCn(undefined)
      })
      runCleanup(() => {
        drgCn?.close()
        drgCn = undefined
      })
      runCleanup(() => {
        billingRef?.close()
      })
      await runAsyncCleanup(async () => {
        if (moduleHost !== undefined) {
          const host = moduleHost
          moduleHost = undefined
          await host.shutdown()
        }
      })
      await runAsyncCleanup(async () => {
        if (agentSessions !== undefined) {
          await agentSessions.close()
        } else {
          openArtifact?.close()
          await providerRegistry?.close()
        }
      })
    } finally {
      runCleanup(() => {
        lakehouse?.close()
        lakehouse = undefined
      })
      runCleanup(() => {
        agentMirage?.close()
        agentMirage = undefined
      })
      runCleanup(() => {
        dataGovernance?.close()
        dataGovernance = undefined
      })
      runCleanup(() => {
        referenceDatabase?.close()
        referenceDatabase = undefined
      })
      runCleanup(() => {
        guidelineCorpus?.close()
        guidelineCorpus = undefined
      })
      runCleanup(() => {
        database.close()
      })
      if (ephemeralDataDir !== undefined) {
        const dir = ephemeralDataDir
        ephemeralDataDir = undefined
        runCleanup(() => {
          rmSync(dir, { recursive: true, force: true })
        })
      }
    }
    throw error
  }
}
