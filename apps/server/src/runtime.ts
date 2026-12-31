import { PREVISIT_TRIAL_MONITOR_PORT, previsitModule } from './modules/previsit/index.ts'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { ClinMeshAssetManifest } from '@clinmesh/contracts/data-foundation'
import type { ClinicalReviewerRecord } from '@clinmesh/contracts/knowledge-claims'
import type { ModelPricingConfig } from '@clinmesh/contracts/model-pricing'
import type { ModelUsagePolicyConfig } from '@clinmesh/contracts/model-usage'
import { LocalFsBlobStore, type BlobStorePort } from '@clinmesh/data-foundation/storage'
import type { Hono } from 'hono'
import { z } from 'zod'
import {
  BUILTIN_REFERENCE_SEED_MANIFEST_PATH,
  GUIDELINE_ANCHOR_FINGERPRINT_MANIFEST_PATH,
} from './runtime-asset-paths.ts'
import { createApp } from './app.ts'
import { runDiseasePackArtifactExam } from './disease-pack-exam.ts'
import { createEphemeralExamHarness } from './dsap-exam-harness.ts'
import type { CustomMockResponder } from './infrastructure/agents/byok-provider-resolver.ts'
import type { LocalCliProviderDiscoveryOptions } from './infrastructure/agents/local-cli-providers.ts'
import type { JsonChatCompletionsProvider } from './infrastructure/ai/openai-chat-completions.ts'
import { createPrevisitVisionRecognizer } from './infrastructure/ai/previsit-vision-recognizer.ts'
import { PREVISIT_SERVICE_MODEL_RESOLVER_PORT, type PrevisitMultiStepProvider } from './kernel/index.ts'
import {
  applyMigrations,
  configureLiveSqliteConnection,
  isInMemorySqlitePath,
  openClinMeshDatabase,
  verifyMigrations,
  type ClinMeshDatabase,
  type SqliteSynchronousMode,
} from './infrastructure/sqlite/database.ts'
import { defaultSessionDatabasePath, prepareLiveSessionStore } from './infrastructure/sqlite/session-store.ts'
import { FhirRepository } from './infrastructure/sqlite/fhir-repository.ts'
import { GuidelinePdfStore } from './infrastructure/guidelines/guideline-pdf-store.ts'
import { GuidelineCorpus } from './infrastructure/sqlite/guideline-corpus.ts'
import type { SqlitePerformanceObserver } from './infrastructure/sqlite/performance-observer.ts'
import { SqliteReferenceDataRepository } from './infrastructure/sqlite/reference-data-repository.ts'
import {
  applyReferenceMigrations,
  importReferenceDataRelease,
  openReferenceDatabase,
  verifyReferenceDatabase,
  type ReferenceDatabase,
  type ReferenceDatabaseVerifyMode,
} from './infrastructure/sqlite/reference-database.ts'
import {
  WorkspaceRepository,
  cleanupStaleWorldPreflightSnapshots,
  hasActiveWorkspaceRunOnDriver,
  readFromDatabaseFileReadOnly,
  readWorkspaceWorldModesFromDriver,
} from './infrastructure/sqlite/workspace-repository.ts'
import type { SttProviderPort, TtsProviderPort } from './infrastructure/voice/provider-ports.ts'
import type { ConnectVoiceUpstream, ServerVoiceConfig } from './infrastructure/voice/bailian-voice-config.ts'
import type { VoiceRateLimitConfig } from './infrastructure/voice/voice-rate-limiter.ts'
import {
  CAPABILITY_PORT_KEYS,
  ClinMeshTelemetry,
  CommandExecutor,
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_ENABLED_MODULE_IDS,
  DEFAULT_INBOUND_HEARTBEAT_CHECK_INTERVAL_MS,
  DeploymentPolicyService,
  InTransactionHookRegistry,
  AGENT_ACTION_PROPOSAL_SUBJECT_LIFECYCLE_PORT,
  AgentActionProposalService,
  InboundReliabilityService,
  KERNEL_MODEL_EXECUTION_PORT,
  ModuleHost,
  OptionalModuleLoader,
  RuntimeAssemblyStore,
  ServerCredentialStore,
  SqliteUnitOfWork,
  WorldModeBootError,
  assertBootWorldModeCompatible,
  computeOutboxLeaseDurationMs,
  createBusinessClock,
  createClinMeshTelemetry,
  createDefaultInternalCapabilityBindings,
  createDefaultRuntimeAssemblyProfile,
  createInboundReliabilityTelemetryObserver,
  getAssemblyPresetDefinition,
  getCapabilityPortToken,
  getPresetDefaultEnabledModuleIds,
  isOptionalPluginModuleId,
  isServerDevelopmentMode,
  resolveDemoProfile,
  resolveDeploymentPolicy,
  type ActorContext,
  type AgentActionProposalFaultHooks,
  type AgentActionProposalRecoverySummary,
  type AgentActionProposalSubjectLifecyclePort,
  type AssemblyPresetId,
  type BusinessClock,
  type CapabilityBindings,
  type CapabilityPortKey,
  type CapabilityProvider,
  type CapabilityScope,
  type ClinMeshModuleId,
  type ClinMeshTelemetryOptions,
  type DelegatedSessionVerifierPort,
  type DemoProfileId,
  type DeploymentPolicy,
  type ExternalAdapterBinding,
  type ExternalPortRegistration,
  type InboundReliabilityLogger,
  type InboundReliabilityTelemetryObserver,
  type ModuleDefinition,
  type ModuleWorld,
  type OptionalModuleLoaderEntry,
  type OptionalModuleLoaderFn,
  type OptionalPluginModuleId,
  type OutboxDispatcher,
  type OutboxHandler,
  type OutboxMissingConsumerAuditEvent,
  type PaymentGatePolicy,
  type PortRegistry,
  type PortToken,
  type RuntimeAssemblyProfile,
  type VirtualBusinessClock,
  type WallBusinessClock,
} from './kernel/index.ts'
import {
  AGENT_RUNTIME_PORT,
  AgentSessionService,
  ArtifactService,
  createAgentRuntimeModule,
  createOperationClient,
  type AgentRuntimePort,
  type CodemodeRuntimeLoader,
  type DevReflectionConfig,
} from './modules/agent-runtime/index.ts'
import {
  BILLING_PORT,
  createBillingModule,
  type BillingPort,
} from './modules/billing/index.ts'
import {
  CLINICAL_PROPOSAL_PORT,
  createClinicalProposalModule,
} from './modules/clinical-proposal/index.ts'
import { longitudinalCareModule } from './modules/longitudinal-care/index.ts'
import {
  CASE_SIMULATION_PORT,
  CaseSimulationService,
  createCaseSimulationModule,
  type CaseSimulationPort,
  type ScenarioGenerationProvider,
} from './modules/case-simulation/index.ts'
import {
  CDS_PORT,
  CdsService,
  createCdsModule,
  type CdsPort,
  type GuidelineDeploymentPolicy,
} from './modules/cds/index.ts'
import {
  CLINICAL_EVIDENCE_PORT,
  ClinicalEvidenceService,
  type DiseasePackDevDirectories,
  type PackBindingPlanImpactPort,
  type DiseasePackTrustStore,
  PRIVATE_CLINICAL_OPERATORS_PORT,
  createClinicalEvidenceModule,
  createGuidelineAnchorFingerprintIndex,
  guidelineAnchorFingerprintManifestSchema,
  resolveServerPackageAsset,
  type ClinicalEvidencePort,
  type PrivateClinicalOperatorsPort,
} from './modules/clinical-evidence/index.ts'
import {
  DATA_GOVERNANCE_PORT,
  DataGovernanceService,
  createDataGovernanceModule,
  createBuiltinReferenceSeedAsset,
  type IntegrationProbeEndpointEntry,
  type SupervisedRestartHandler,
} from './modules/data-governance/index.ts'
import {
  DIAGNOSTICS_PORT,
  DIAGNOSTICS_SCOPE_LOOKUP_PORT,
  DiagnosticsService,
  createDiagnosticsModule,
} from './modules/diagnostics/index.ts'
import {
  HOSPITAL_CATALOG_PORT,
  LABORATORY_SERVICE_PUBLISHER_PORT,
  REFERENCE_DATA_PORT,
  createHospitalCatalogModule,
  type CompiledHospitalPack,
  type HospitalCatalogPort,
  type LaboratoryServicePublisher,
  type ReferenceDataService,
} from './modules/hospital-catalog/index.ts'
import {
  ACCESS_JUDGMENT_PORT,
  IDENTITY_PORT,
  assertSystemActorOperationAllowed,
  createIdentityModule,
  hasActiveWorkspaceAdministrator,
  hasActiveWorkspaceAdministratorOnDriver,
  provisionWorkspaceSystemActors,
  type BetterAuthPasswordHasher,
  type IdentityPort,
  type LaunchConfig,
  type OutpatientLaunchDirectIntakePort,
} from './modules/identity/index.ts'
import {
  INPATIENT_PORT,
  createInpatientModule,
  type InpatientPort,
} from './modules/inpatient/index.ts'
import {
  OUTPATIENT_PORT,
  OutpatientService,
  createOutpatientModule,
} from './modules/outpatient/index.ts'
import {
  PHARMACY_PORT,
  createPharmacyModule,
  type PharmacyPort,
} from './modules/pharmacy/index.ts'
import {
  isOptionalPluginInstalled,
  loadOptionalPluginEntry,
} from './optional-plugin-loader.ts'
import type {
  RuntimeAgentMirageHandle,
  RuntimeCollaborationCanvasHandle,
  RuntimeCollaborationCanvasOptions,
  RuntimeDrgCnHandle,
  RuntimeFhirInteropHandle,
  RuntimeImagingViewerHandle,
  RuntimeLakehouseHandle,
  RuntimeMedicalSpatialHandle,
  RuntimeMedicalSpatialOptions,
  RuntimeRemoteDistributionHandle,
  RuntimeVoiceHandle,
} from './optional-plugin-ports.ts'
import { reportRuntimeError } from './runtime-error-reporting.ts'

export type { ExternalAdapterBinding }

export interface ClinMeshSliceAssemblyOptions {
  /** Explicit module subset to boot via `ModuleHost` (core modules are always included). */
  readonly enabledModules: readonly ClinMeshModuleId[]
  readonly preset?: AssemblyPresetId | undefined
  readonly capabilityScope?: CapabilityScope | undefined
  readonly worldMode?: ModuleWorld | undefined
  readonly paymentGatePolicy?: PaymentGatePolicy | undefined
  readonly capabilityBindings?: CapabilityBindings | undefined
  readonly externalPorts?: readonly ExternalAdapterBinding[] | undefined
  readonly externalAdapters?: readonly ExternalAdapterBinding[] | undefined
  readonly externalOutboxHandlers?: Readonly<Record<string, OutboxHandler>> | undefined
  readonly privateClinicalOperators?: PrivateClinicalOperatorsPort | undefined
}

export interface CreateClinMeshRuntimeOptions {
  readonly packBindingPlanImpact?: PackBindingPlanImpactPort | 'not-installed' | 'unavailable'
  modelUsageControl?: ModelUsagePolicyConfig
  modelPricing?: ModelPricingConfig
  devReflection?: DevReflectionConfig
  /** Test-only lazy codemode runtime loader override. */
  codemodeRuntimeLoader?: CodemodeRuntimeLoader
  openArtifact?: RuntimeCollaborationCanvasOptions
  medicalSpatial?: RuntimeMedicalSpatialOptions
  /** Optional directory override for checking/loading optional plugins (used by plugin deletability tests). */
  pluginsRootDir?: string
  llmAllowPrivateHosts?: readonly string[]
  deploymentPolicy?: DeploymentPolicy
  integrationProbeEndpoints?: readonly IntegrationProbeEndpointEntry[]
  onPremLlmEndpoints?: readonly string[]
  onPremRecognitionEndpoints?: readonly string[]
  onPremSpeechEndpoints?: readonly string[]
  credentialMasterKey?: string
  credentialMasterKeyPrevious?: string
  credentialsPath?: string
  isDevelopmentMode?: boolean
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
  sessionDatabasePath?: string
  /** Test-only SQLite synchronous mode override; omitted in production to keep default FULL durability. */
  databaseSynchronous?: SqliteSynchronousMode
  /** Test-only password hasher override; omitted in production and auth-security tests to preserve standard scrypt. */
  passwordHasher?: BetterAuthPasswordHasher
  /** Test-only baseline runtime factory override for DSAP golden baseline checks. */
  createBaselineRuntime?: (options: CreateClinMeshRuntimeOptions) => Promise<ClinMeshFullRuntime>
  /** 显式覆盖本运行时启用的可选模块集合（保留默认 full-hospital × sandbox 装配）。 */
  enabledModules?: readonly ClinMeshModuleId[]
  /** Test-only optional-module loader overrides (e.g. to exercise Safe-Mode Rollback on optional boot failure). */
  optionalModuleLoaders?: Partial<Record<OptionalPluginModuleId, OptionalModuleLoaderFn>>
  diseasePackDevDirectories?: DiseasePackDevDirectories | undefined
  diseasePackTrustStore?: DiseasePackTrustStore
  diseasePackDirs?: readonly string[]
  /** Root that admin exam run and activation `packDir` must resolve under; tests point it at their temp directory. */
  diseasePackDirRoot?: string
  diseasePacks?: readonly unknown[]
  hospitalOverlays?: readonly unknown[]
  includeBuiltinDraftDiseasePacks?: boolean
  registeredClinicianReviewers?: readonly ClinicalReviewerRecord[]
  skipStartupExamVerification?: boolean
  beforePackReviewCommit?: (taskKey: string) => Promise<void>
  /** DRG 规则数据包目录（含 manifest.json）；缺省时住院 DRG 预分组返回未配置错误。 */
  drgRulesDirectory?: string
  /** 部署启用审核；正常服务入口必须提供。省略仅供受控规则注入测试使用。 */
  drgRulesReviewPath?: string
  guidelineDatabasePath?: string
  guidelinePdfRoots?: readonly string[]
  guidelineAnchorFingerprintManifestPath?: string
  guidelineNonCommercialUse?: boolean
  guidelineDeploymentPolicy?: GuidelineDeploymentPolicy
  guidelineLocalEvaluation?: boolean
  /** 仅 sandbox 演示账号使用；真实世界（live）禁止配置。 */
  demoPassword?: string | undefined
  /** 仅 sandbox × full-hospital 可选配置维度：'full-hospital'（默认全院）或 'm1-outpatient'（首期演示配置）。 */
  demoProfile?: DemoProfileId | undefined
  imagingAssetDirectory?: string
  imagingCatalogDirectory?: string
  inboundReliability?: {
    readonly blobStore?: BlobStorePort
    readonly deadLetterRetentionDays?: number
    readonly deadLetterRetentionMs?: number
    readonly defaultHeartbeatIntervalMs?: number
    readonly heartbeatCheckIntervalMs?: number
    readonly heartbeatGraceMultiplier?: number
    readonly maxConcurrentBackfills?: number
    readonly telemetryObserver?: InboundReliabilityTelemetryObserver
    readonly logger?: InboundReliabilityLogger
  }
  /** 可选委托会话核验端口（用于测试夹具或内置助手接线）。 */
  delegatedSessionVerifier?: DelegatedSessionVerifierPort | undefined
  /** 可选第 ② 档操作提议故障注入钩子（仅用于中断恢复与竞态测试）。 */
  agentActionProposalFaultHooks?: AgentActionProposalFaultHooks | undefined
  launch?: LaunchConfig
  outpatientLaunchDirectIntake?: OutpatientLaunchDirectIntakePort
  pathologyAssetDirectory?: string
  pathologyCatalogDirectory?: string
  migrationMode: 'apply' | 'verify'
  chatCompletionsProvider?: JsonChatCompletionsProvider
  /** 仅供多轮模拟验收。工作站默认直接生成交接。 */
  previsitSimulationMode?: 'summary' | 'dialogue'
  previsitMultiStepProvider?: PrevisitMultiStepProvider
  mockResponder?: CustomMockResponder
  mockTokensPerSecond?: number
  localProviders?: LocalCliProviderDiscoveryOptions
  investigationModel?: string
  catalogEnrichmentModel?: string
  consultationModel?: string
  patientPersonaModel?: string
  businessNow?: () => Date
  now?: () => Date
  outboxRetryDelayMs?: number
  performanceObserver?: SqlitePerformanceObserver
  referenceDatabasePath?: string
  referenceDatabaseVerifyMode?: ReferenceDatabaseVerifyMode
  referencePerformanceObserver?: SqlitePerformanceObserver
  /** Optional OpenTelemetry & Pino telemetry instance or configuration (OTLP export disabled by default). */
  telemetry?: ClinMeshTelemetry | ClinMeshTelemetryOptions
  /** Test-only case-source provider override; omitted in production (Synthea dynamic generation retired). */
  syntheaProvider?: ScenarioGenerationProvider
  trialEntryEnabled?: boolean | undefined
  trialMaxSlots?: number | undefined
  trustedOrigins: string[]
  voice?: ServerVoiceConfig
  voiceLimits?: Partial<VoiceRateLimitConfig>
  voiceConnectUpstream?: ConnectVoiceUpstream
  voiceSttProvider?: SttProviderPort
  voiceTtsProvider?: TtsProviderPort
  webRoot?: string
  patientRoot?: string
}

export interface CreateClinMeshSliceRuntimeOptions extends Omit<CreateClinMeshRuntimeOptions, 'enabledModules'> {
  readonly assembly: ClinMeshSliceAssemblyOptions
}

export type CreateClinMeshServerRuntimeOptions = Omit<CreateClinMeshRuntimeOptions, 'enabledModules'>

export interface ClinMeshSliceRuntime {
  readonly activeProfile: RuntimeAssemblyProfile
  readonly agentActionProposalBootRecovery: AgentActionProposalRecoverySummary
  readonly agentActionProposals: AgentActionProposalService
  readonly app: Hono
  readonly bootedModules: readonly ClinMeshModuleId[]
  readonly businessClock: BusinessClock
  readonly commands: CommandExecutor
  readonly database: ClinMeshDatabase
  readonly demoProfile: DemoProfileId
  readonly dispatcher: OutboxDispatcher
  readonly dispatchPending: () => Promise<void>
  readonly fhir: FhirRepository
  readonly identity: IdentityPort
  readonly inTransactionHooks: InTransactionHookRegistry
  readonly inboundReliability: InboundReliabilityService
  readonly moduleHost: ModuleHost
  readonly telemetry: ClinMeshTelemetry
  readonly voice: RuntimeVoiceHandle | undefined
  readonly worldMode: ModuleWorld
  resolvePort<T>(token: PortToken<T>): T
  tryResolvePort<T>(token: PortToken<T>): T | undefined
  close(): Promise<void>
}

export type ClinMeshServerRuntime = ClinMeshSliceRuntime

interface WorkflowCompatFacade {
  readonly businessClock: BusinessClock
  readonly clinicalFactLedger: ClinicalEvidenceService['factLedger']
  readonly clinicalQuality: CdsService['clinicalQuality']
  readonly clinicalScores: CdsService['clinicalScores']
  readonly diseasePackExam: ClinicalEvidenceService['diseasePackExam']
  readonly diseasePacks: ClinicalEvidenceService['diseasePacks']
  readonly promptCards: NonNullable<CdsService['promptCards']>
  readonly imaging: {
    readonly accept: DiagnosticsService['acceptImagingRequest']
    readonly start: DiagnosticsService['startImagingRequest']
    readonly report: DiagnosticsService['reportImagingRequest']
    readonly fail: DiagnosticsService['failImagingRequest']
  }
  readonly registrationCatalog: OutpatientService['registrationCatalog']
  readonly clinicalCatalog: OutpatientService['clinicalCatalog']
  readonly registrationQueue: OutpatientService['registrationQueue']
  readonly createPatient: OutpatientService['createPatient']
  readonly register: OutpatientService['register']
  readonly recordTriage: OutpatientService['recordTriage']
  readonly doctorCaseDetail: OutpatientService['doctorCaseDetail']
  readonly doctorCaseHistory: OutpatientService['doctorCaseHistory']
  readonly doctorCaseHistoryDetail: OutpatientService['doctorCaseHistoryDetail']
  readonly doctorCompletedCases: OutpatientService['doctorCompletedCases']
  readonly doctorCompletedCaseDetail: OutpatientService['doctorCompletedCaseDetail']
  readonly doctorRecommendationHistory: OutpatientService['doctorRecommendationHistory']
  readonly doctorRecommendationMedications: OutpatientService['doctorRecommendationMedications']
  readonly appendDoctorConsultationTurn: OutpatientService['appendDoctorConsultationTurn']
  readonly saveClinicalDocumentDraft: OutpatientService['saveClinicalDocumentDraft']
  readonly previewStructuredClinicalDocumentSign: OutpatientService['previewStructuredClinicalDocumentSign']
  readonly signStructuredClinicalDocument: OutpatientService['signStructuredClinicalDocument']
  readonly reviseClinicalDocument: OutpatientService['reviseClinicalDocument']
  readonly saveDiagnosisDraft: OutpatientService['saveDiagnosisDraft']
  readonly confirmDiagnosis: OutpatientService['confirmDiagnosis']
  readonly completeEncounter: OutpatientService['completeEncounter']
  readonly saveLaboratoryRequestDraft: DiagnosticsService['saveLaboratoryRequestDraft']
  readonly issueLaboratoryRequest: DiagnosticsService['issueLaboratoryRequest']
  readonly viewReport: DiagnosticsService['viewReport']
  readonly acceptLaboratoryRequest: DiagnosticsService['acceptLaboratoryRequest']
  readonly startLaboratoryRequest: DiagnosticsService['startLaboratoryRequest']
  readonly reportLaboratoryRequest: DiagnosticsService['reportLaboratoryRequest']
  readonly correctLaboratoryReport: DiagnosticsService['correctLaboratoryReport']
  readonly failLaboratoryResultGeneration: DiagnosticsService['failLaboratoryResultGeneration']
  readonly processLisOrder: DiagnosticsService['processLisOrder']
  readonly previewPayment: BillingPort['previewPayment']
  readonly confirmPayment: BillingPort['confirmPayment']
  readonly savePrescriptionDraft: PharmacyPort['savePrescriptionDraft']
  readonly issuePrescription: PharmacyPort['issuePrescription']
}

export interface ClinMeshFullRuntime {
  readonly agentActionProposalBootRecovery: AgentActionProposalRecoverySummary
  readonly agentActionProposals: AgentActionProposalService
  readonly agentMirage: RuntimeAgentMirageHandle | undefined
  readonly agentRuntime: AgentRuntimePort
  readonly agentSessions: AgentSessionService
  readonly app: Hono
  readonly artifacts: ArtifactService
  readonly billing: BillingPort
  readonly caseSimulation: CaseSimulationPort
  readonly caseVisits: CaseSimulationService['caseVisits']
  readonly cds: CdsPort
  readonly clinicalEvidence: ClinicalEvidencePort
  readonly close: () => Promise<void>
  readonly collaborationCanvas: RuntimeCollaborationCanvasHandle | undefined
  readonly commands: CommandExecutor
  readonly dataGovernance: DataGovernanceService
  readonly database: ClinMeshDatabase
  readonly demoProfile: DemoProfileId
  readonly diagnostics: DiagnosticsService
  readonly diseasePacks: ClinicalEvidenceService['diseasePacks']
  readonly dispatchLaboratoryServicePublicationJobs: () => Promise<void>
  readonly dispatchPatientPersonaJobs: () => Promise<void>
  readonly dispatchPending: () => Promise<void>
  readonly dispatcher: OutboxDispatcher
  readonly drgCn: RuntimeDrgCnHandle | undefined
  readonly fhir: FhirRepository
  readonly fhirInterop: RuntimeFhirInteropHandle | undefined
  readonly hospitalCatalog: HospitalCatalogPort
  readonly identity: IdentityPort
  readonly imagingResults: CaseSimulationService['imagingResults']
  readonly imagingViewer: RuntimeImagingViewerHandle | undefined
  readonly inTransactionHooks: InTransactionHookRegistry
  readonly inboundReliability: InboundReliabilityService
  readonly inpatient: InpatientPort
  readonly investigation: CaseSimulationService['investigation']
  readonly laboratoryServicePublisher: LaboratoryServicePublisher
  readonly lakehouse: RuntimeLakehouseHandle | undefined
  readonly medicalSpatial: RuntimeMedicalSpatialHandle | undefined
  readonly moduleHost: ModuleHost
  readonly openArtifact: RuntimeCollaborationCanvasHandle | undefined
  readonly outpatient: OutpatientService
  readonly patientPersona: CaseSimulationService['patientPersona']
  readonly pharmacy: PharmacyPort
  readonly referenceData: ReferenceDataService
  readonly remoteDistribution: RuntimeRemoteDistributionHandle | undefined
  readonly scenario: CaseSimulationService['scenario']
  readonly scenarioData: CaseSimulationService['scenarioData']
  readonly telemetry: ClinMeshTelemetry
  readonly voice: RuntimeVoiceHandle | undefined
  readonly workflow: WorkflowCompatFacade
}

function isSliceRuntimeOptions(
  options: CreateClinMeshRuntimeOptions | CreateClinMeshSliceRuntimeOptions,
): options is CreateClinMeshSliceRuntimeOptions {
  return 'assembly' in options && options.assembly !== undefined
}

function resolvePreBootRuntimeAssemblyPath(
  options: CreateClinMeshRuntimeOptions | CreateClinMeshSliceRuntimeOptions,
): string | undefined {
  if (options.dataGovernance?.runtimeAssemblyPath !== undefined) {
    return resolve(options.dataGovernance.runtimeAssemblyPath)
  }
  if (options.dataGovernance?.runtimeDataDir !== undefined) {
    return join(resolve(options.dataGovernance.runtimeDataDir), 'runtime-assembly.json')
  }
  if (isInMemorySqlitePath(options.databasePath)) {
    return undefined
  }
  return join(dirname(resolve(options.databasePath)), 'runtime-assembly.json')
}

function buildWorkflowCompatFacade(input: {
  readonly businessClock: BusinessClock
  readonly billing: BillingPort
  readonly cds: CdsPort
  readonly clinicalEvidence: ClinicalEvidencePort
  readonly diagnostics: DiagnosticsService
  readonly outpatient: OutpatientService
  readonly pharmacy: PharmacyPort
}): WorkflowCompatFacade {
  const { businessClock, billing, cds, clinicalEvidence, diagnostics, outpatient, pharmacy } = input
  if (!(clinicalEvidence instanceof ClinicalEvidenceService)) {
    throw new Error('Default full-hospital runtime requires ClinicalEvidenceService')
  }
  if (!(cds instanceof CdsService) || cds.promptCards === undefined) {
    throw new Error('Default full-hospital runtime requires CdsService with promptCards')
  }
  return {
    businessClock,
    clinicalFactLedger: clinicalEvidence.factLedger,
    clinicalQuality: cds.clinicalQuality,
    clinicalScores: cds.clinicalScores,
    diseasePackExam: clinicalEvidence.diseasePackExam,
    diseasePacks: clinicalEvidence.diseasePacks,
    promptCards: cds.promptCards,
    imaging: {
      accept: req => diagnostics.acceptImagingRequest(req),
      start: req => diagnostics.startImagingRequest(req),
      report: req => diagnostics.reportImagingRequest(req),
      fail: req => diagnostics.failImagingRequest(req),
    },
    registrationCatalog: ctx => outpatient.registrationCatalog(ctx),
    clinicalCatalog: ctx => outpatient.clinicalCatalog(ctx),
    registrationQueue: (ctx, pageSize, page) => outpatient.registrationQueue(ctx, pageSize, page),
    createPatient: req => outpatient.createPatient(req),
    register: req => outpatient.register(req),
    recordTriage: req => outpatient.recordTriage(req),
    doctorCaseDetail: (ctx, caseId) => outpatient.doctorCaseDetail(ctx, caseId),
    doctorCaseHistory: (ctx, currentCaseId, query) => outpatient.doctorCaseHistory(ctx, currentCaseId, query),
    doctorCaseHistoryDetail: (ctx, currentCaseId, query) => outpatient.doctorCaseHistoryDetail(ctx, currentCaseId, query),
    doctorCompletedCases: (ctx, filters) => outpatient.doctorCompletedCases(ctx, filters),
    doctorCompletedCaseDetail: (ctx, caseId) => outpatient.doctorCompletedCaseDetail(ctx, caseId),
    doctorRecommendationHistory: (ctx, currentCaseId) => outpatient.doctorRecommendationHistory(ctx, currentCaseId),
    doctorRecommendationMedications: ctx => outpatient.doctorRecommendationMedications(ctx),
    appendDoctorConsultationTurn: req => outpatient.appendDoctorConsultationTurn(req),
    saveClinicalDocumentDraft: req => outpatient.saveClinicalDocumentDraft(req),
    previewStructuredClinicalDocumentSign: req => outpatient.previewStructuredClinicalDocumentSign(req),
    signStructuredClinicalDocument: req => outpatient.signStructuredClinicalDocument(req),
    reviseClinicalDocument: req => outpatient.reviseClinicalDocument(req),
    saveDiagnosisDraft: req => outpatient.saveDiagnosisDraft(req),
    confirmDiagnosis: req => outpatient.confirmDiagnosis(req),
    completeEncounter: req => outpatient.completeEncounter(req),
    saveLaboratoryRequestDraft: req => diagnostics.saveLaboratoryRequestDraft(req),
    issueLaboratoryRequest: req => diagnostics.issueLaboratoryRequest(req),
    viewReport: (...args) => diagnostics.viewReport(...args),
    acceptLaboratoryRequest: req => diagnostics.acceptLaboratoryRequest(req),
    startLaboratoryRequest: req => diagnostics.startLaboratoryRequest(req),
    reportLaboratoryRequest: req => diagnostics.reportLaboratoryRequest(req),
    correctLaboratoryReport: req => diagnostics.correctLaboratoryReport(req),
    failLaboratoryResultGeneration: req => diagnostics.failLaboratoryResultGeneration(req),
    processLisOrder: req => diagnostics.processLisOrder(req),
    previewPayment: req => billing.previewPayment(req),
    confirmPayment: req => billing.confirmPayment(req),
    savePrescriptionDraft: req => pharmacy.savePrescriptionDraft(req),
    issuePrescription: req => pharmacy.issuePrescription(req),
  }
}

function recordMissingConsumerAudit(
  commands: CommandExecutor,
  event: OutboxMissingConsumerAuditEvent,
): void {
  const actor: ActorContext = {
    actorId: 'system-outbox-dispatcher',
    actorKind: 'system',
    epoch: event.epoch,
    locationId: 'location-system',
    practitionerId: 'system-outbox-dispatcher',
    practitionerRoleId: 'system-outbox-dispatcher',
    roleCode: 'administrator',
    scenarioRunId: event.scenarioRunId,
    workspaceId: event.workspaceId,
  }
  const operation = event.outcome === 'routed-external'
    ? 'outbox.missing-consumer.routed-external'
    : 'outbox.missing-consumer.acknowledged-ignored'
  commands.recordAuditEventInCurrentTransaction(
    actor,
    operation,
    {
      consumerModuleId: event.consumerModuleId,
      eventId: event.eventId,
      ...(event.externalPortKey === undefined ? {} : { externalPortKey: event.externalPortKey }),
      kind: event.kind,
      outcome: event.outcome,
      reason: event.reason,
      strategy: event.strategy,
    },
    'success',
    {
      action: 'E',
      entityReference: `OutboxEvent/${event.eventId}`,
      entityRole: 'outbox-missing-consumer-policy',
      details: [
        { type: 'kind', value: event.kind },
        { type: 'consumerModuleId', value: event.consumerModuleId },
        { type: 'strategy', value: event.strategy },
        { type: 'outcome', value: event.outcome },
        ...(event.externalPortKey === undefined ? [] : [{ type: 'externalPortKey', value: event.externalPortKey }]),
      ],
    },
  )
}

/**
 * 生产服务主入口：直接按持久化 `runtime-assembly.json`（缺失时回退为 `sandbox × full-hospital`）
 * 启动全院、沙盒轻切面或真实世界预设（`p-01`/`p-02`/`p-03`），不强求加载被禁用的业务域端口。
 */
export async function createClinMeshServerRuntime(
  options: CreateClinMeshServerRuntimeOptions,
): Promise<ClinMeshServerRuntime> {
  return bootClinMeshRuntime(options, 'server') as Promise<ClinMeshServerRuntime>
}

export function createClinMeshRuntime(options: CreateClinMeshSliceRuntimeOptions): Promise<ClinMeshSliceRuntime>
export function createClinMeshRuntime(options: CreateClinMeshRuntimeOptions): Promise<ClinMeshFullRuntime>
export async function createClinMeshRuntime(
  options: CreateClinMeshRuntimeOptions | CreateClinMeshSliceRuntimeOptions,
): Promise<ClinMeshFullRuntime | ClinMeshSliceRuntime> {
  return bootClinMeshRuntime(options, isSliceRuntimeOptions(options) ? 'slice' : 'full')
}

async function bootClinMeshRuntime(
  options: CreateClinMeshRuntimeOptions | CreateClinMeshSliceRuntimeOptions,
  runtimeMode: 'full' | 'server' | 'slice',
): Promise<ClinMeshFullRuntime | ClinMeshSliceRuntime> {
  if (
    options.autoDispatchIntervalMs !== undefined
    && (!Number.isFinite(options.autoDispatchIntervalMs) || options.autoDispatchIntervalMs < 0)
  ) {
    throw new RangeError(
      `Invalid autoDispatchIntervalMs (${String(options.autoDispatchIntervalMs)}): must be a non-negative finite number`,
    )
  }

  const sliceMode = runtimeMode === 'slice'
  const serverMode = runtimeMode === 'server'
  const sliceAssembly = isSliceRuntimeOptions(options) ? options.assembly : undefined

  // Strictly zero-write pre-boot check BEFORE opening or creating the SQLite database:
  // parse assembly profile read-only and enforce world-mode/preset compatibility before any file creation or migration.
  const preBootAssemblyPath = resolvePreBootRuntimeAssemblyPath(options)
  const preBootProfile = preBootAssemblyPath === undefined
    ? undefined
    : new RuntimeAssemblyStore({ filePath: preBootAssemblyPath }).read()

  const slicePresetDef = sliceAssembly?.preset === undefined
    ? undefined
    : getAssemblyPresetDefinition(sliceAssembly.preset)
  const requestedSliceWorldMode: ModuleWorld | undefined = sliceAssembly?.worldMode ?? slicePresetDef?.worldMode

  if (
    preBootProfile !== undefined
    && requestedSliceWorldMode !== undefined
    && preBootProfile.worldMode !== requestedSliceWorldMode
  ) {
    throw new WorldModeBootError(
      'WORLD_MODE_MISMATCH',
      `Slice assembly worldMode "${requestedSliceWorldMode}" does not match persisted assembly profile worldMode "${preBootProfile.worldMode}"`,
      {
        configuredWorldMode: requestedSliceWorldMode,
        databaseWorldModes: [],
      },
    )
  }

  const activePreset: AssemblyPresetId | undefined = sliceMode
    ? sliceAssembly?.preset
    : preBootProfile?.preset
  const presetDefinition = activePreset === undefined ? undefined : getAssemblyPresetDefinition(activePreset)
  const configuredWorldMode: ModuleWorld = requestedSliceWorldMode
    ?? preBootProfile?.worldMode
    ?? presetDefinition?.worldMode
    ?? 'sandbox'
  const runtimeDevelopmentMode = options.isDevelopmentMode ?? isServerDevelopmentMode()
  const activeCapabilityScope: CapabilityScope = sliceMode
    ? (sliceAssembly?.capabilityScope ?? presetDefinition?.capabilityScope ?? 'specialist-lite')
    : (preBootProfile?.capabilityScope ?? presetDefinition?.capabilityScope ?? (configuredWorldMode === 'live' ? 'specialist-lite' : 'full-hospital'))
  const configuredDemoProfile: DemoProfileId | undefined = options.demoProfile ?? preBootProfile?.demoProfile
  const effectiveDemoProfile: DemoProfileId = resolveDemoProfile(configuredDemoProfile)
  if (
    effectiveDemoProfile === 'm1-outpatient'
    && (configuredWorldMode !== 'sandbox' || activeCapabilityScope !== 'full-hospital')
  ) {
    throw new RangeError(
      `DEMO_PROFILE_REQUIRES_SANDBOX_FULL_HOSPITAL: demoProfile "m1-outpatient" requires worldMode "sandbox" and capabilityScope "full-hospital" (got worldMode="${configuredWorldMode}", capabilityScope="${activeCapabilityScope}")`,
    )
  }

  if (configuredWorldMode === 'live' && activeCapabilityScope === 'full-hospital') {
    throw new WorldModeBootError(
      'LIVE_FULL_HOSPITAL_NOT_ALLOWED',
      'Configured runtime assembly cannot combine worldMode "live" with capabilityScope "full-hospital"; live world only supports "specialist-lite"',
      {
        configuredWorldMode: 'live',
        databaseWorldModes: [],
      },
    )
  }

  if (presetDefinition !== undefined) {
    if (configuredWorldMode !== presetDefinition.worldMode) {
      throw new WorldModeBootError(
        'WORLD_MODE_MISMATCH',
        `Assembly preset "${presetDefinition.id}" requires worldMode "${presetDefinition.worldMode}", got "${configuredWorldMode}"`,
        {
          configuredWorldMode,
          databaseWorldModes: [],
        },
      )
    }
    if (activeCapabilityScope !== presetDefinition.capabilityScope) {
      throw new RangeError(
        `PRESET_CAPABILITY_SCOPE_MISMATCH: Assembly preset "${presetDefinition.id}" requires capabilityScope "${presetDefinition.capabilityScope}", got "${activeCapabilityScope}"`,
      )
    }
  }

  const demoPasswordConfigured = options.demoPassword !== undefined
  const isMemoryDb = isInMemorySqlitePath(options.databasePath)
  const resolvedDatabasePath = isMemoryDb ? options.databasePath : resolve(options.databasePath)

  if (!isMemoryDb) {
    if (existsSync(resolvedDatabasePath)) {
      const preBootSnapshot = readFromDatabaseFileReadOnly(resolvedDatabasePath, (driver) => {
        const workspaces = readWorkspaceWorldModesFromDriver(driver)
        if (configuredWorldMode !== 'live' || workspaces.length !== 1) {
          return { workspaces, liveWorkspaceReady: false }
        }
        const liveWorkspace = workspaces[0]
        if (liveWorkspace === undefined || liveWorkspace.worldMode !== 'live') {
          return { workspaces, liveWorkspaceReady: false }
        }
        const hasActiveRun = hasActiveWorkspaceRunOnDriver(driver, liveWorkspace.workspaceId)
        const hasAdmin = hasActiveRun && hasActiveWorkspaceAdministratorOnDriver(driver, liveWorkspace.workspaceId)
        return { workspaces, liveWorkspaceReady: hasActiveRun && hasAdmin }
      })
      assertBootWorldModeCompatible({
        configuredCapabilityScope: activeCapabilityScope,
        configuredWorldMode,
        demoPasswordConfigured,
        workspaces: preBootSnapshot.workspaces,
      })
      if (configuredWorldMode === 'live' && !preBootSnapshot.liveWorkspaceReady) {
        throw new WorldModeBootError(
          'LIVE_ADMINISTRATOR_REQUIRED',
          '真实世界启动失败：数据库尚未完成初始化或缺少已激活的管理员账号，请先执行真实世界初始化命令',
          {
            configuredWorldMode: 'live',
            databaseWorldModes: preBootSnapshot.workspaces,
          },
        )
      }
    } else if (configuredWorldMode === 'live') {
      assertBootWorldModeCompatible({
        configuredCapabilityScope: activeCapabilityScope,
        configuredWorldMode,
        demoPasswordConfigured,
        workspaces: [],
      })
      throw new WorldModeBootError(
        'LIVE_ADMINISTRATOR_REQUIRED',
        '真实世界启动失败：数据库文件尚未初始化，请先执行真实世界初始化命令创建工作区与首位管理员',
        {
          configuredWorldMode: 'live',
          databaseWorldModes: [],
        },
      )
    }
  } else if (configuredWorldMode === 'live') {
    assertBootWorldModeCompatible({
      configuredCapabilityScope: activeCapabilityScope,
      configuredWorldMode,
      demoPasswordConfigured,
      workspaces: [],
    })
    throw new WorldModeBootError(
      'LIVE_ADMINISTRATOR_REQUIRED',
      '真实世界启动失败：内存数据库尚未初始化且不支持真实世界运行，请先执行真实世界初始化命令创建持久化数据库与首位管理员',
      {
        configuredWorldMode: 'live',
        databaseWorldModes: [],
      },
    )
  }

  if (configuredWorldMode === 'sandbox' && (options.demoPassword === undefined || options.demoPassword.length < 12)) {
    throw new Error('SANDBOX_DEMO_PASSWORD_REQUIRED: sandbox world requires demoPassword of at least 12 characters')
  }

  if (!sliceMode && !serverMode && (configuredWorldMode === 'live' || activeCapabilityScope === 'specialist-lite')) {
    throw new Error(
      `SLICE_OR_SERVER_RUNTIME_REQUIRED: Legacy createClinMeshRuntime(options) only supports sandbox full-hospital compatibility boots (got worldMode="${configuredWorldMode}", capabilityScope="${activeCapabilityScope}"); use createClinMeshServerRuntime(options) for persisted runtime-assembly.json profiles or createClinMeshRuntime({ ...options, assembly }) for explicit specialist-lite/live slices`,
    )
  }

  if (!isMemoryDb) {
    cleanupStaleWorldPreflightSnapshots(resolvedDatabasePath)
  }

  const database = openClinMeshDatabase({
    busyTimeoutMs: 5_000,
    databasePath: options.databasePath,
    ...(options.databaseSynchronous === undefined
      ? {}
      : { synchronous: options.databaseSynchronous }),
    ...(options.performanceObserver === undefined
      ? {}
      : { performanceObserver: options.performanceObserver }),
  })

  let referenceDatabase: ReferenceDatabase | undefined
  let builtinReferenceDatabase: ReferenceDatabase | undefined
  let guidelineCorpus: GuidelineCorpus | undefined
  let moduleHost: ModuleHost | undefined
  let ephemeralDataDir: string | undefined
  let stopKernelStartupTasks: (() => void) | undefined
  let clockForCleanup: VirtualBusinessClock | WallBusinessClock | undefined
  let closed = false
  const generationAbort = new AbortController()
  let drgCnPortToken: PortToken<RuntimeDrgCnHandle> | undefined
  let remoteDistributionPortToken: PortToken<RuntimeRemoteDistributionHandle> | undefined
  let voicePortToken: PortToken<RuntimeVoiceHandle> | undefined
  let fhirInteropPortToken: PortToken<RuntimeFhirInteropHandle> | undefined
  let collaborationCanvasPortToken: PortToken<RuntimeCollaborationCanvasHandle> | undefined
  let imagingViewerPortToken: PortToken<RuntimeImagingViewerHandle> | undefined
  let lakehousePortToken: PortToken<RuntimeLakehouseHandle> | undefined
  let agentMiragePortToken: PortToken<RuntimeAgentMirageHandle> | undefined
  let medicalSpatialPortToken: PortToken<RuntimeMedicalSpatialHandle> | undefined

  const resolveDrgCn = (): RuntimeDrgCnHandle | undefined => (
    drgCnPortToken === undefined ? undefined : moduleHost?.ports.tryResolve(drgCnPortToken)
  )
  const resolveRemoteDistribution = (): RuntimeRemoteDistributionHandle | undefined => (
    remoteDistributionPortToken === undefined ? undefined : moduleHost?.ports.tryResolve(remoteDistributionPortToken)
  )
  const resolveVoice = (): RuntimeVoiceHandle | undefined => (
    voicePortToken === undefined ? undefined : moduleHost?.ports.tryResolve(voicePortToken)
  )
  const resolveFhirInterop = (): RuntimeFhirInteropHandle | undefined => (
    fhirInteropPortToken === undefined ? undefined : moduleHost?.ports.tryResolve(fhirInteropPortToken)
  )
  const resolveCollaborationCanvas = (): RuntimeCollaborationCanvasHandle | undefined => (
    collaborationCanvasPortToken === undefined ? undefined : moduleHost?.ports.tryResolve(collaborationCanvasPortToken)
  )
  const resolveImagingViewer = (): RuntimeImagingViewerHandle | undefined => (
    imagingViewerPortToken === undefined ? undefined : moduleHost?.ports.tryResolve(imagingViewerPortToken)
  )
  const resolveLakehouse = (): RuntimeLakehouseHandle | undefined => (
    lakehousePortToken === undefined ? undefined : moduleHost?.ports.tryResolve(lakehousePortToken)
  )
  const resolveAgentMirage = (): RuntimeAgentMirageHandle | undefined => (
    agentMiragePortToken === undefined ? undefined : moduleHost?.ports.tryResolve(agentMiragePortToken)
  )
  const resolveMedicalSpatial = (): RuntimeMedicalSpatialHandle | undefined => (
    medicalSpatialPortToken === undefined ? undefined : moduleHost?.ports.tryResolve(medicalSpatialPortToken)
  )
  const ownsTelemetry = !(options.telemetry instanceof ClinMeshTelemetry)
  let telemetryRef: ClinMeshTelemetry | undefined

  try {
    const workspaceRepo = new WorkspaceRepository(database)
    if (configuredWorldMode === 'live') configureLiveSqliteConnection(database.driver)
    if (options.migrationMode === 'apply') {
      assertBootWorldModeCompatible({
        configuredCapabilityScope: activeCapabilityScope,
        configuredWorldMode,
        demoPasswordConfigured,
        workspaces: workspaceRepo.listWorkspaceWorldModesPreMigration(),
      })
      applyMigrations(database)
    } else {
      verifyMigrations(database)
    }
    const postMigrationWorkspaces = workspaceRepo.listWorkspaceWorldModes()
    assertBootWorldModeCompatible({
      configuredCapabilityScope: activeCapabilityScope,
      configuredWorldMode,
      demoPasswordConfigured,
      workspaces: postMigrationWorkspaces,
    })

    const clockOptions = options.now === undefined ? {} : { now: options.now }
    let activeWorkspaceId: string
    if (configuredWorldMode === 'live') {
      const liveWorkspaces = workspaceRepo.listActiveWorkspaces().filter(ws => (
        workspaceRepo.getWorkspaceState(ws.workspaceId)?.worldMode === 'live'
        && workspaceRepo.isEpochActive(ws.workspaceId, ws.epoch)
      ))
      if (liveWorkspaces.length !== 1 || !hasActiveWorkspaceAdministrator(database, liveWorkspaces[0]!.workspaceId)) {
        throw new WorldModeBootError(
          'LIVE_ADMINISTRATOR_REQUIRED',
          '真实世界启动失败：缺少唯一已初始化的真实工作区或已激活的管理员账号，请先执行真实世界初始化命令',
          {
            configuredWorldMode: 'live',
            databaseWorldModes: postMigrationWorkspaces,
          },
        )
      }
      activeWorkspaceId = liveWorkspaces[0]!.workspaceId
      await prepareLiveSessionStore(database, options.sessionDatabasePath ?? defaultSessionDatabasePath(database.databasePath))
    } else {
      if (postMigrationWorkspaces.length === 0) {
        database.driver.transaction(() => {
          workspaceRepo.install({
            ...(options.now === undefined ? {} : { createdAt: options.now().toISOString() }),
            epoch: 'epoch-1',
            scenarioId: 'candidate-fever-outpatient-v3',
            scenarioRunId: 'scenario-run-1',
            workspaceId: 'workspace-demo',
            workspaceName: '市立医院演示空间',
            worldMode: 'sandbox',
          })
          provisionWorkspaceSystemActors(
            database,
            { workspaceId: 'workspace-demo' },
            { workspaces: workspaceRepo, ...clockOptions },
          )
        }).immediate()
      }
      activeWorkspaceId = workspaceRepo.listActiveWorkspaces()[0]?.workspaceId ?? 'workspace-demo'
    }

    // L0 kernel primitives ONLY — zero module services are constructed here.
    const telemetry = options.telemetry instanceof ClinMeshTelemetry
      ? options.telemetry
      : createClinMeshTelemetry({
          ...options.telemetry,
          worldMode: options.telemetry?.worldMode ?? configuredWorldMode,
        })
    telemetryRef = telemetry
    const dueWork = {
      isEpochActive: ({ workspaceId, epoch }: { workspaceId: string; epoch: string }) =>
        workspaceRepo.isEpochActive(workspaceId, epoch),
      onError: (error: unknown) => reportRuntimeError({ error, scope: 'due-work' }),
    }
    const businessClock = configuredWorldMode === 'live'
      ? createBusinessClock({ mode: 'wall', dueWork, ...clockOptions })
      : createBusinessClock({ mode: 'virtual', database, dueWork, ...clockOptions, ...(options.businessNow && { now: options.businessNow }) })
    clockForCleanup = businessClock
    telemetry.setRuntimeMetricsCollector(() => {
      let sqliteWalBytes = 0
      if (!isMemoryDb) {
        try {
          sqliteWalBytes = statSync(`${resolvedDatabasePath}-wal`).size
        } catch {
          sqliteWalBytes = 0
        }
      }
      let outboxBacklogCount = 0
      try {
        const row = z.object({ count: z.number().int().nonnegative() }).strict().optional().parse(
          database.driver.prepare(`
            SELECT COUNT(*) AS count
            FROM outbox_event
            WHERE status IN ('queued', 'claimed')
          `).get(),
        )
        outboxBacklogCount = row?.count ?? 0
      } catch {
        outboxBacklogCount = 0
      }
      return { sqliteWalBytes, outboxBacklogCount, dueWorkBacklogCount: businessClock.dueWorkBacklogCount }
    })
    const inTransactionHooks = new InTransactionHookRegistry({ database })
    const fhir = new FhirRepository(database, {
      cursorSecret: options.cursorSecret,
      ...clockOptions,
    })
    const commands = new CommandExecutor(database, fhir, {
      authorizeSystemOperation: ({ actor, operation }) => {
        assertSystemActorOperationAllowed(actor, operation)
      },
      businessClock,
      inTransactionHooks,
      telemetry,
      ...clockOptions,
    })
    const unitOfWork = new SqliteUnitOfWork({
      businessClock,
      commands,
      database,
      fhir,
      inTransactionHooks,
      telemetry,
      workspaces: workspaceRepo,
    })

    if (businessClock.mode === 'virtual') {
      // Hold committed ticks until module scanners have registered.
      businessClock.beginTransactionTickScope()
    }

    let guidelinePdfStore: GuidelinePdfStore | undefined
    if (options.guidelineDatabasePath !== undefined && existsSync(options.guidelineDatabasePath)) {
      guidelineCorpus = new GuidelineCorpus({
        databasePath: options.guidelineDatabasePath,
        readOnly: true,
        allowNonCommercial: options.guidelineNonCommercialUse === true,
        deploymentPolicy: options.guidelineDeploymentPolicy ?? 'default',
        allowLocalEvaluation: options.guidelineLocalEvaluation === true,
      })
      const pdfRoots = options.guidelinePdfRoots
        ?? [join(dirname(resolve(options.guidelineDatabasePath)), 'guidelines')]
      guidelinePdfStore = new GuidelinePdfStore({ roots: pdfRoots })
    }
    let referenceDataReader: SqliteReferenceDataRepository | undefined
    let offlineReferenceInventoryReader: SqliteReferenceDataRepository | undefined
    let activeReferenceReleaseId = options.activeReferenceReleaseId
    const developmentSandbox = runtimeDevelopmentMode && configuredWorldMode === 'sandbox'
    const offlineDevelopment = developmentSandbox && (serverMode || options.isDevelopmentMode === true || process.env.NODE_ENV !== 'test')
    if (options.referenceDatabasePath !== undefined
      && (!offlineDevelopment || existsSync(options.referenceDatabasePath))) {
      referenceDatabase = openReferenceDatabase({
        busyTimeoutMs: 5_000,
        databasePath: options.referenceDatabasePath,
        ...(options.referencePerformanceObserver === undefined
          ? {}
          : { performanceObserver: options.referencePerformanceObserver }),
        readonly: true,
      })
      const { releaseCount } = verifyReferenceDatabase(referenceDatabase, {
        mode: options.referenceDatabaseVerifyMode ?? 'metadata',
      })
      const reader = new SqliteReferenceDataRepository(referenceDatabase)
      if (offlineDevelopment && releaseCount === 0) {
        offlineReferenceInventoryReader = reader
      } else {
        referenceDataReader = reader
      }
    }

    let builtinReferenceAsset: ClinMeshAssetManifest | undefined
    let historicalReferenceDataReader: SqliteReferenceDataRepository | undefined
    if (offlineDevelopment) {
      builtinReferenceDatabase = openReferenceDatabase({ databasePath: ':memory:', busyTimeoutMs: 5_000 })
      applyReferenceMigrations(builtinReferenceDatabase)
      const seed = importReferenceDataRelease(
        builtinReferenceDatabase,
        resolveServerPackageAsset(BUILTIN_REFERENCE_SEED_MANIFEST_PATH),
      )
      builtinReferenceDatabase.driver.pragma('query_only = ON')
      const seedReader = new SqliteReferenceDataRepository(builtinReferenceDatabase)
      if (referenceDataReader === undefined) {
        activeReferenceReleaseId = seed.releaseId
        referenceDataReader = seedReader
        const release = seedReader.list().items.find(item => item.releaseId === seed.releaseId)
        builtinReferenceAsset = createBuiltinReferenceSeedAsset(release)
      } else {
        historicalReferenceDataReader = seedReader
      }
    }

    if (isMemoryDb && options.dataGovernance?.runtimeDataDir === undefined) {
      ephemeralDataDir = mkdtempSync(join(tmpdir(), 'clinmesh-data-gov-'))
    }
    const resolvedRuntimeDataDir = options.dataGovernance?.runtimeDataDir
      ?? (isMemoryDb ? ephemeralDataDir! : dirname(resolvedDatabasePath))
    const resolvedCatalogDatabasePath = options.dataGovernance?.catalogDatabasePath
      ?? (isMemoryDb ? ':memory:' : join(resolvedRuntimeDataDir, 'clinmesh-catalog.sqlite'))
    const resolvedBlobRootDir = options.dataGovernance?.blobRootDir
      ?? join(resolvedRuntimeDataDir, 'blobs')
    const inboundBlobStore = options.inboundReliability?.blobStore
      ?? new LocalFsBlobStore(resolvedBlobRootDir)
    const inboundReliability = new InboundReliabilityService({
      database,
      commands,
      blobStore: inboundBlobStore,
      ...clockOptions,
      ...(options.inboundReliability?.deadLetterRetentionDays === undefined
        ? {}
        : { deadLetterRetentionDays: options.inboundReliability.deadLetterRetentionDays }),
      ...(options.inboundReliability?.deadLetterRetentionMs === undefined
        ? {}
        : { deadLetterRetentionMs: options.inboundReliability.deadLetterRetentionMs }),
      ...(options.inboundReliability?.defaultHeartbeatIntervalMs === undefined
        ? {}
        : { defaultHeartbeatIntervalMs: options.inboundReliability.defaultHeartbeatIntervalMs }),
      ...(options.inboundReliability?.heartbeatGraceMultiplier === undefined
        ? {}
        : { heartbeatGraceMultiplier: options.inboundReliability.heartbeatGraceMultiplier }),
      ...(options.inboundReliability?.maxConcurrentBackfills === undefined
        ? {}
        : { maxConcurrentBackfills: options.inboundReliability.maxConcurrentBackfills }),
      ...(options.inboundReliability?.logger === undefined
        ? {}
        : { logger: options.inboundReliability.logger }),
    })
    inboundReliability.recoverInterruptedOperationsOnBoot()
    const kernelInboundTelemetryObserver = createInboundReliabilityTelemetryObserver(telemetry)
    const customInboundTelemetryObserver = options.inboundReliability?.telemetryObserver
    inboundReliability.setTelemetryObserver(
      customInboundTelemetryObserver === undefined
        ? kernelInboundTelemetryObserver
        : (event) => {
            kernelInboundTelemetryObserver(event)
            customInboundTelemetryObserver(event)
          },
    )

    const defaultSeedModules: ClinMeshModuleId[] = [
      ...getPresetDefaultEnabledModuleIds({
        ...(activePreset === undefined ? {} : { preset: activePreset }),
        worldMode: configuredWorldMode,
        capabilityScope: activeCapabilityScope,
      }),
    ]

    const legacyExplicitModules = (sliceMode || serverMode)
      ? undefined
      : (isSliceRuntimeOptions(options) ? undefined : options.enabledModules)
    const initialEnabledModules: ClinMeshModuleId[] = sliceMode
      ? [...new Set<ClinMeshModuleId>([
          'identity',
          'hospital-catalog',
          'data-governance',
          ...sliceAssembly!.enabledModules,
        ])]
      : legacyExplicitModules === undefined
        ? (preBootProfile !== undefined && activeCapabilityScope === 'specialist-lite'
            ? [...new Set<ClinMeshModuleId>([
                'identity',
                'hospital-catalog',
                'data-governance',
                ...preBootProfile.enabledModules,
              ])]
            : defaultSeedModules)
        : [
            ...new Set<ClinMeshModuleId>([
              ...DEFAULT_ENABLED_MODULE_IDS.filter(id => !isOptionalPluginModuleId(id)),
              ...legacyExplicitModules.filter(id => isOptionalPluginModuleId(id) || id === 'clinical-proposal'),
            ]),
          ]

    const desiredEnabledModules: ClinMeshModuleId[] = sliceMode
      ? initialEnabledModules
      : legacyExplicitModules !== undefined
        ? initialEnabledModules
        : preBootProfile !== undefined
          ? (
              activeCapabilityScope === 'specialist-lite'
                ? [...new Set<ClinMeshModuleId>([
                    'identity',
                    'hospital-catalog',
                    'data-governance',
                    ...preBootProfile.enabledModules,
                  ])]
                : preBootProfile.enabledModules.includes('clinical-evidence')
                  ? [...preBootProfile.enabledModules]
                  : [...preBootProfile.enabledModules, 'clinical-evidence']
            )
          : defaultSeedModules

    const clinicalEvidenceEnabled = desiredEnabledModules.includes('clinical-evidence')
    const guidelineAnchorFingerprints = clinicalEvidenceEnabled && offlineDevelopment && guidelineCorpus === undefined
      ? createGuidelineAnchorFingerprintIndex(guidelineAnchorFingerprintManifestSchema.parse(JSON.parse(readFileSync(
          options.guidelineAnchorFingerprintManifestPath
            ?? resolveServerPackageAsset(GUIDELINE_ANCHOR_FINGERPRINT_MANIFEST_PATH),
          'utf8',
        ))))
      : undefined

    const effectivePaymentGatePolicy = sliceAssembly?.paymentGatePolicy
      ?? preBootProfile?.paymentGatePolicy
      ?? presetDefinition?.defaultPaymentGatePolicy
    const effectiveCapabilityBindings: CapabilityBindings | undefined =
      sliceAssembly?.capabilityBindings !== undefined
        ? {
            ...(preBootProfile?.capabilityBindings ?? createDefaultInternalCapabilityBindings()),
            ...sliceAssembly.capabilityBindings,
          }
        : preBootProfile?.capabilityBindings

    const effectiveInitialDeploymentPolicy: DeploymentPolicy = options.deploymentPolicy
      ?? resolveDeploymentPolicy(preBootProfile?.deploymentPolicy, configuredWorldMode, {
        isDevelopmentMode: runtimeDevelopmentMode,
      })

    const profileDeploymentPolicy = options.deploymentPolicy ?? preBootProfile?.deploymentPolicy
    const bootProfileForHost: RuntimeAssemblyProfile = preBootProfile !== undefined && !sliceMode && legacyExplicitModules === undefined
      ? {
          ...preBootProfile,
          ...(configuredDemoProfile === undefined ? {} : { demoProfile: configuredDemoProfile }),
          enabledModules: desiredEnabledModules,
          ...(options.deploymentPolicy === undefined ? {} : { deploymentPolicy: options.deploymentPolicy }),
        }
      : {
          ...createDefaultRuntimeAssemblyProfile({
            worldMode: configuredWorldMode,
            capabilityScope: activeCapabilityScope,
            ...(activePreset === undefined ? {} : { preset: activePreset }),
            ...(configuredDemoProfile === undefined ? {} : { demoProfile: configuredDemoProfile }),
            enabledModules: desiredEnabledModules,
            ...(effectivePaymentGatePolicy === undefined ? {} : { paymentGatePolicy: effectivePaymentGatePolicy }),
            ...(effectiveCapabilityBindings === undefined ? {} : { capabilityBindings: effectiveCapabilityBindings }),
            ...(preBootProfile?.activatedPacks === undefined ? {} : { activatedPacks: preBootProfile.activatedPacks }),
            ...(!sliceMode && preBootProfile?.lastKnownGood !== undefined
              ? { lastKnownGood: preBootProfile.lastKnownGood }
              : {}),
            ...(profileDeploymentPolicy === undefined ? {} : { deploymentPolicy: profileDeploymentPolicy }),
            ...clockOptions,
          }),
          ...(preBootProfile?.agentWriteApproval === undefined
            ? {}
            : { agentWriteApproval: preBootProfile.agentWriteApproval }),
        }

    const deploymentPolicyService = new DeploymentPolicyService({
      worldMode: configuredWorldMode,
      isDevelopmentMode: runtimeDevelopmentMode,
      initialPolicy: effectiveInitialDeploymentPolicy,
      onPremLlmEndpoints: options.onPremLlmEndpoints,
      onPremRecognitionEndpoints: options.onPremRecognitionEndpoints,
      onPremSpeechEndpoints: options.onPremSpeechEndpoints,
      ...(options.llmAllowPrivateHosts === undefined ? {} : { allowPrivateHosts: options.llmAllowPrivateHosts }),
    })

    const credentialStore = new ServerCredentialStore({
      worldMode: configuredWorldMode,
      runtimeDataDir: resolvedRuntimeDataDir,
      ...(options.credentialsPath === undefined ? {} : { filePath: options.credentialsPath }),
      ...(options.credentialMasterKey === undefined ? {} : { masterKey: options.credentialMasterKey }),
      ...(options.credentialMasterKeyPrevious === undefined
        ? {}
        : { previousMasterKeys: [options.credentialMasterKeyPrevious] }),
      ...clockOptions,
    })

    let agentActionProposalServiceRef: AgentActionProposalService | undefined
    const proposalSubjectLifecycleProxy: AgentActionProposalSubjectLifecyclePort = {
      expirePendingProposalsForSubject(scope, input) {
        return agentActionProposalServiceRef?.expirePendingProposalsForSubject(scope, input) ?? 0
      },
    }
    const externalPorts: ExternalPortRegistration[] = [{
      token: AGENT_ACTION_PROPOSAL_SUBJECT_LIFECYCLE_PORT,
      value: proposalSubjectLifecycleProxy,
      providerModuleId: 'kernel',
    }]
    if (sliceAssembly?.externalPorts !== undefined) {
      for (const binding of sliceAssembly.externalPorts) {
        externalPorts.push({
          token: binding.token,
          value: binding.implementation,
          ...(binding.providerModuleId === undefined ? {} : { providerModuleId: binding.providerModuleId }),
        })
      }
    }
    if (sliceAssembly?.externalAdapters !== undefined) {
      for (const binding of sliceAssembly.externalAdapters) {
        externalPorts.push({
          token: binding.token,
          value: binding.implementation,
          ...(binding.providerModuleId === undefined ? {} : { providerModuleId: binding.providerModuleId }),
        })
      }
    }
    if (
      sliceAssembly?.privateClinicalOperators !== undefined
      && !externalPorts.some(item => item.token.id === PRIVATE_CLINICAL_OPERATORS_PORT.id)
    ) {
      externalPorts.push({
        token: PRIVATE_CLINICAL_OPERATORS_PORT,
        value: sliceAssembly.privateClinicalOperators,
        providerModuleId: 'external',
      })
    }

    const aiTimeoutMs = options.ai?.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS
    const patientPersonaModel = options.patientPersonaModel ?? options.ai?.briefModel
    const consultationModel = options.consultationModel ?? options.ai?.consultationModel
    const investigationModel = options.investigationModel ?? options.ai?.investigationModel
    const catalogEnrichmentModel = options.catalogEnrichmentModel ?? options.ai?.catalogEnrichmentModel
    let workflowFacadeRef: WorkflowCompatFacade | undefined

    const pluginLocationOptions = options.pluginsRootDir === undefined
      ? {}
      : { pluginsRootDir: options.pluginsRootDir }

    const isPluginAvailable = (id: OptionalPluginModuleId): boolean => (
      options.optionalModuleLoaders?.[id] !== undefined
      || isOptionalPluginInstalled(id, pluginLocationOptions)
    )

    const registerOptionalPlugin = (
      id: OptionalPluginModuleId,
      defaultLoad: OptionalModuleLoaderFn,
    ): OptionalModuleLoaderEntry => {
      const override = options.optionalModuleLoaders?.[id]
      if (override !== undefined) {
        return [id, { load: override, isInstalled: () => true }]
      }
      return [id, {
        load: defaultLoad,
        isInstalled: () => isOptionalPluginInstalled(id, pluginLocationOptions),
      }]
    }

    const optionalLoader = new OptionalModuleLoader([
      registerOptionalPlugin('drg-cn', async () => {
        const mod = await loadOptionalPluginEntry<{
          createDrgCnModule: (opts?: Record<string, unknown>) => ModuleDefinition
          DRG_CN_PORT: PortToken<RuntimeDrgCnHandle>
        }>('drg-cn', pluginLocationOptions)
        drgCnPortToken = mod.DRG_CN_PORT
        return mod.createDrgCnModule({
          ...(options.drgRulesDirectory === undefined ? {} : { rulesDirectory: options.drgRulesDirectory }),
          ...(options.drgRulesReviewPath === undefined ? {} : { rulesReviewPath: options.drgRulesReviewPath }),
          ...(options.activeReferenceReleaseId === undefined ? {} : { activeReferenceReleaseId: options.activeReferenceReleaseId }),
        })
      }),
      registerOptionalPlugin('remote-distribution', async () => {
        const mod = await loadOptionalPluginEntry<{
          createRemoteDistributionModule: () => ModuleDefinition
          REMOTE_DISTRIBUTION_PORT: PortToken<RuntimeRemoteDistributionHandle>
        }>('remote-distribution', pluginLocationOptions)
        remoteDistributionPortToken = mod.REMOTE_DISTRIBUTION_PORT
        return mod.createRemoteDistributionModule()
      }),
      registerOptionalPlugin('voice', async () => {
        const mod = await loadOptionalPluginEntry<{
          createVoiceModule: (opts?: Record<string, unknown>) => ModuleDefinition
          VOICE_PORT: PortToken<RuntimeVoiceHandle>
        }>('voice', pluginLocationOptions)
        voicePortToken = mod.VOICE_PORT
        return mod.createVoiceModule({
          ...(options.voice === undefined ? {} : { config: options.voice }),
          ...(options.voiceLimits === undefined ? {} : { limits: options.voiceLimits }),
          ...(options.voiceSttProvider === undefined ? {} : { sttProvider: options.voiceSttProvider }),
          ...(options.voiceTtsProvider === undefined ? {} : { ttsProvider: options.voiceTtsProvider }),
          ...(options.voiceConnectUpstream === undefined ? {} : { connectUpstream: options.voiceConnectUpstream }),
          ...clockOptions,
        })
      }),
      registerOptionalPlugin('fhir-interop', async () => {
        const mod = await loadOptionalPluginEntry<{
          createFhirInteropModule: () => ModuleDefinition
          FHIR_INTEROP_PORT: PortToken<RuntimeFhirInteropHandle>
        }>('fhir-interop', pluginLocationOptions)
        fhirInteropPortToken = mod.FHIR_INTEROP_PORT
        return mod.createFhirInteropModule()
      }),
      registerOptionalPlugin('collaboration-canvas', async () => {
        const mod = await loadOptionalPluginEntry<{
          createCollaborationCanvasModule: (opts?: Record<string, unknown>) => ModuleDefinition
          COLLABORATION_CANVAS_PORT: PortToken<RuntimeCollaborationCanvasHandle>
        }>('collaboration-canvas', pluginLocationOptions)
        collaborationCanvasPortToken = mod.COLLABORATION_CANVAS_PORT
        return mod.createCollaborationCanvasModule({
          trustedOrigins: options.trustedOrigins,
          ...(options.openArtifact === undefined ? {} : { openArtifact: options.openArtifact }),
          reportRuntimeError: ({ error, scope }: { readonly error: unknown; readonly scope: string }) => reportRuntimeError({
            error,
            scope: scope === 'model-usage-retention' ? 'model-usage-retention' : 'outbox-dispatch',
          }),
        })
      }),
      registerOptionalPlugin('imaging-viewer', async () => {
        const mod = await loadOptionalPluginEntry<{
          createImagingViewerModule: () => ModuleDefinition
          IMAGING_VIEWER_PORT: PortToken<RuntimeImagingViewerHandle>
        }>('imaging-viewer', pluginLocationOptions)
        imagingViewerPortToken = mod.IMAGING_VIEWER_PORT
        return mod.createImagingViewerModule()
      }),
      registerOptionalPlugin('lakehouse', async () => {
        const mod = await loadOptionalPluginEntry<{
          createLakehouseModule: () => ModuleDefinition
          LAKEHOUSE_PORT: PortToken<RuntimeLakehouseHandle>
        }>('lakehouse', pluginLocationOptions)
        lakehousePortToken = mod.LAKEHOUSE_PORT
        return mod.createLakehouseModule()
      }),
      registerOptionalPlugin('agent-mirage', async () => {
        const mod = await loadOptionalPluginEntry<{
          createAgentMirageModule: (opts?: Record<string, unknown>) => ModuleDefinition
          AGENT_MIRAGE_PORT: PortToken<RuntimeAgentMirageHandle>
        }>('agent-mirage', pluginLocationOptions)
        agentMiragePortToken = mod.AGENT_MIRAGE_PORT
        return mod.createAgentMirageModule({
          authBaseUrl: options.authBaseUrl,
          trustedOrigins: options.trustedOrigins,
          ...(guidelineCorpus === undefined ? {} : { guidelineCorpus }),
          ...clockOptions,
        })
      }),
      registerOptionalPlugin('medical-spatial', async () => {
        const mod = await loadOptionalPluginEntry<{
          createMedicalSpatialModule: (opts?: Record<string, unknown>) => ModuleDefinition
          MEDICAL_SPATIAL_PORT: PortToken<RuntimeMedicalSpatialHandle>
        }>('medical-spatial', pluginLocationOptions)
        medicalSpatialPortToken = mod.MEDICAL_SPATIAL_PORT
        return mod.createMedicalSpatialModule({
          trustedOrigins: options.trustedOrigins,
          runtimeDataDir: resolvedRuntimeDataDir,
          ...(options.medicalSpatial === undefined ? {} : { medicalSpatial: options.medicalSpatial }),
          ...clockOptions,
        })
      }),
    ])

    const runtimeAssemblyPath = options.dataGovernance?.runtimeAssemblyPath
      ?? join(resolvedRuntimeDataDir, 'runtime-assembly.json')
    const persistBootToAssemblyStore = !sliceMode
      && (legacyExplicitModules === undefined || options.dataGovernance?.runtimeAssemblyPath !== undefined)
    const bootAssemblyStore = persistBootToAssemblyStore
      ? new RuntimeAssemblyStore({ filePath: runtimeAssemblyPath })
      : undefined

    const baselineRuntimeFactory: (opts: CreateClinMeshRuntimeOptions) => Promise<ClinMeshFullRuntime> =
      options.createBaselineRuntime ?? ((opts: CreateClinMeshRuntimeOptions) => createClinMeshRuntime(opts))

    let dispatchPendingRef: () => Promise<void> = async () => undefined

    moduleHost = await ModuleHost.boot({
      modules: [
        createIdentityModule({
          authBaseUrl: options.authBaseUrl,
          authSecret: options.authSecret,
          ...(configuredWorldMode === 'sandbox' && options.demoPassword !== undefined
            ? { demoPassword: options.demoPassword, seedWorkspaceId: activeWorkspaceId }
            : {}),
          ...(options.launch === undefined ? {} : { launch: options.launch }),
          ...(options.outpatientLaunchDirectIntake === undefined
            ? {}
            : { outpatientLaunchDirectIntake: options.outpatientLaunchDirectIntake }),
          ...(options.passwordHasher === undefined ? {} : { passwordHasher: options.passwordHasher }),
          ...(options.trialEntryEnabled === undefined ? {} : { trialEntryEnabled: options.trialEntryEnabled }),
          ...(options.trialMaxSlots === undefined ? {} : { trialMaxSlots: options.trialMaxSlots }),
          trustedOrigins: options.trustedOrigins,
          ...clockOptions,
        }),
        createHospitalCatalogModule({
          ...(referenceDataReader === undefined ? {} : { referenceDataReader }),
          ...(historicalReferenceDataReader === undefined ? {} : { historicalReferenceDataReader }),
          ...(offlineReferenceInventoryReader === undefined ? {} : { offlineReferenceInventoryReader }),
          ...(activeReferenceReleaseId === undefined ? {} : { activeReferenceReleaseId }),
          ...(options.dataGovernance?.initialHospitalPack === undefined
            ? {}
            : { initialHospitalPack: options.dataGovernance.initialHospitalPack }),
          ...(options.dataGovernance?.initialHospitalPackDir === undefined
            ? {}
            : { initialHospitalPackDir: options.dataGovernance.initialHospitalPackDir }),
          ...(catalogEnrichmentModel === undefined ? {} : { catalogEnrichmentModel }),
          bootstrapSliceBaseline: configuredWorldMode === 'sandbox' && !desiredEnabledModules.includes('case-simulation'),
          ...clockOptions,
        }),
        createDataGovernanceModule({
          bootedModuleHostModules: desiredEnabledModules,
          referenceDataLevel: builtinReferenceAsset !== undefined ? 'builtin-seed'
            : referenceDataReader !== undefined ? 'full' : 'fixture',
          guidelineVerificationLevel: clinicalEvidenceEnabled && guidelineCorpus !== undefined ? 'full-text'
            : guidelineAnchorFingerprints !== undefined ? 'anchor-fingerprint' : 'unavailable',
          ...(builtinReferenceAsset === undefined ? {} : { builtinReferenceAsset }),
          ...(referenceDataReader === undefined || builtinReferenceAsset !== undefined
            ? {}
            : { mountedReferenceReleaseId: activeReferenceReleaseId ?? referenceDataReader.list().items[0]?.releaseId }),
          initialCapabilityScope: activeCapabilityScope,
          initialEnabledModules,
          initialWorldMode: configuredWorldMode,
          ...(options.deploymentPolicy === undefined ? {} : { initialDeploymentPolicy: options.deploymentPolicy }),
          ...(options.integrationProbeEndpoints === undefined
            ? {}
            : { integrationProbeEndpoints: options.integrationProbeEndpoints }),
          ...(options.onPremLlmEndpoints === undefined
            ? {}
            : { onPremLlmEndpoints: options.onPremLlmEndpoints }),
          ...(options.llmAllowPrivateHosts === undefined
            ? {}
            : { allowPrivateHosts: options.llmAllowPrivateHosts }),
          workspaceId: activeWorkspaceId,
          runtimeDataDir: resolvedRuntimeDataDir,
          catalogDatabasePath: resolvedCatalogDatabasePath,
          ...(isMemoryDb ? {} : { operationalDatabasePath: resolvedDatabasePath }),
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
          persistInitialProfile: persistBootToAssemblyStore,
          isPluginInstalled: id => (isOptionalPluginModuleId(id) ? isPluginAvailable(id) : true),
          syncOnBoot: options.dataGovernance?.syncOnBoot ?? true,
          closeOnShutdown: true,
          ...clockOptions,
        }),
        createClinicalEvidenceModule({
          ...(options.packBindingPlanImpact && options.packBindingPlanImpact !== 'not-installed' ? { packBindingPlanImpact: options.packBindingPlanImpact }
            : desiredEnabledModules.includes('longitudinal-care') ? {} : { packBindingPlanImpact: 'not-installed' as const }),
          diseasePackDevDirectories: options.diseasePackDevDirectories,
          worldMode: configuredWorldMode,
          isDevelopmentMode: runtimeDevelopmentMode,
          diseasePackArtifactRoot: join(resolvedRuntimeDataDir, 'disease-pack-artifacts'),
          ...(options.diseasePackTrustStore === undefined ? {} : { diseasePackTrustStore: options.diseasePackTrustStore }),
          artifactExam: { runArtifactExam: artifact => runDiseasePackArtifactExam(artifact, { trustStore: options.diseasePackTrustStore, registeredClinicianReviewers: options.registeredClinicianReviewers }) },
          createExamHarness: createEphemeralExamHarness,
          guidelineAnchorFingerprints,
          ...(options.diseasePacks === undefined ? {} : { diseasePacks: options.diseasePacks }),
          ...(options.diseasePackDirs === undefined ? {} : { diseasePackDirs: options.diseasePackDirs }),
          ...(options.diseasePackDirRoot === undefined ? {} : { diseasePackDirRoot: options.diseasePackDirRoot }),
          ...(guidelineCorpus === undefined ? {} : { guidelines: guidelineCorpus }),
          ...(options.hospitalOverlays === undefined ? {} : { hospitalOverlays: options.hospitalOverlays }),
          ...(options.includeBuiltinDraftDiseasePacks === undefined
            ? {}
            : { includeBuiltinDraftDiseasePacks: options.includeBuiltinDraftDiseasePacks }),
          ...(options.registeredClinicianReviewers === undefined
            ? {}
            : { registeredClinicianReviewers: options.registeredClinicianReviewers }),
          skipStartupExamVerification: options.skipStartupExamVerification === true,
          beforePackReviewCommit: options.beforePackReviewCommit,
          tokenSecret: options.cursorSecret,
          verifyStartupActivePacks: !options.skipStartupExamVerification,
          ...clockOptions,
        }),
        createCdsModule({ guidelines: guidelineCorpus, guidelinePdfStore, guidelineAnchorFingerprints }),
        createBillingModule({
          tokenSecret: options.cursorSecret,
          closeOnShutdown: true,
          ...clockOptions,
        }),
        createDiagnosticsModule({
          aiTimeoutMs,
          generationAbortSignal: generationAbort.signal,
          ...(options.imagingAssetDirectory === undefined ? {} : { imagingAssetDirectory: options.imagingAssetDirectory }),
          ...(options.imagingCatalogDirectory === undefined ? {} : { imagingCatalogDirectory: options.imagingCatalogDirectory }),
          ...(options.pathologyAssetDirectory === undefined ? {} : { pathologyAssetDirectory: options.pathologyAssetDirectory }),
          ...(options.pathologyCatalogDirectory === undefined ? {} : { pathologyCatalogDirectory: options.pathologyCatalogDirectory }),
          ...(sliceAssembly === undefined
            ? {
                processLisOrder: req => {
                  if (workflowFacadeRef !== undefined) {
                    return workflowFacadeRef.processLisOrder(req)
                  }
                  if (moduleHost === undefined) {
                    throw new Error('ModuleHost is not initialized')
                  }
                  return moduleHost.ports.resolve(DIAGNOSTICS_PORT).processLisOrder(req)
                },
              }
            : {}),
          workspaceRepo,
        }),
        createPharmacyModule(),
        previsitModule,
        createOutpatientModule({
          previsitSimulationMode: options.previsitSimulationMode ?? 'summary',
          tokenSecret: options.cursorSecret,
          ...clockOptions,
        }),
        createInpatientModule(),
        ...(desiredEnabledModules.includes('longitudinal-care') ? [longitudinalCareModule] : []),
        ...(desiredEnabledModules.includes('clinical-proposal')
          ? [createClinicalProposalModule({ ...clockOptions })]
          : []),
        createCaseSimulationModule({
          ...(activeReferenceReleaseId === undefined ? {} : { activeReferenceReleaseId }),
          aiTimeoutMs,
          createBaselineRuntime: baselineRuntimeFactory,
          dispatchPending: () => dispatchPendingRef(),
          generationAbortSignal: generationAbort.signal,
          ...(options.imagingAssetDirectory === undefined ? {} : { imagingAssetDirectory: options.imagingAssetDirectory }),
          ...(options.imagingCatalogDirectory === undefined ? {} : { imagingCatalogDirectory: options.imagingCatalogDirectory }),
          ...(investigationModel === undefined ? {} : { investigationModel }),
          ...(options.pathologyAssetDirectory === undefined ? {} : { pathologyAssetDirectory: options.pathologyAssetDirectory }),
          ...(options.pathologyCatalogDirectory === undefined ? {} : { pathologyCatalogDirectory: options.pathologyCatalogDirectory }),
          ...(patientPersonaModel === undefined ? {} : { patientPersonaModel }),
          ...(options.syntheaProvider === undefined ? {} : { syntheaProvider: options.syntheaProvider }),
          workspaceRepo,
        }),
        createAgentRuntimeModule({
          ...(options.ai === undefined ? {} : { ai: options.ai }),
          ...(options.chatCompletionsProvider === undefined
            ? {}
            : { chatCompletionsProvider: options.chatCompletionsProvider }),
          ...(options.previsitMultiStepProvider === undefined
            ? {}
            : { previsitMultiStepProvider: options.previsitMultiStepProvider }),
          ...(patientPersonaModel === undefined ? {} : { patientPersonaModel }),
          ...(consultationModel === undefined ? {} : { consultationModel }),
          ...(investigationModel === undefined ? {} : { investigationModel }),
          ...(options.modelUsageControl === undefined ? {} : { modelUsageControl: options.modelUsageControl }),
          ...(options.modelPricing === undefined ? {} : { modelPricing: options.modelPricing }),
          ...(options.mockResponder === undefined ? {} : { mockResponder: options.mockResponder }),
          ...(options.mockTokensPerSecond === undefined ? {} : { mockTokensPerSecond: options.mockTokensPerSecond }),
          ...(options.localProviders === undefined ? {} : { localProviders: options.localProviders }),
          ...(options.llmAllowPrivateHosts === undefined ? {} : { llmAllowPrivateHosts: options.llmAllowPrivateHosts }),
          trustedOrigins: options.trustedOrigins,
          ...(options.devReflection === undefined ? {} : { devReflection: options.devReflection }),
          ...(options.codemodeRuntimeLoader === undefined
            ? {}
            : { codemodeRuntimeLoader: options.codemodeRuntimeLoader }),
          ...(options.sessionDatabasePath === undefined ? {} : { sessionDatabasePath: options.sessionDatabasePath }),
          ...(options.databaseSynchronous === undefined
            ? {}
            : { databaseSynchronous: options.databaseSynchronous }),
          generationAbortController: generationAbort,
          reportRuntimeError: ({ error, scope }) => reportRuntimeError({
            error,
            scope: scope === 'model-usage-retention' ? 'model-usage-retention' : 'outbox-dispatch',
          }),
          closeOnShutdown: true,
        }),
      ],
      optionalLoader,
      ...(bootAssemblyStore === undefined ? {} : { assemblyStore: bootAssemblyStore }),
      profile: bootProfileForHost,
      enabledModules: desiredEnabledModules,
      allowDomainSubset: sliceMode || activeCapabilityScope === 'specialist-lite' || (serverMode && preBootProfile !== undefined),
      ...(externalPorts.length === 0 ? {} : { externalPorts }),
      ...(sliceAssembly?.externalOutboxHandlers === undefined
        ? {}
        : { externalOutboxHandlers: sliceAssembly.externalOutboxHandlers }),
      worldMode: configuredWorldMode,
      unitOfWork,
      deploymentPolicy: deploymentPolicyService,
      credentials: credentialStore,
      telemetry,
      inboundReliability,
      ...clockOptions,
    })

    if (businessClock.mode === 'virtual') businessClock.commitTransactionTickScope({ isolateErrors: true })
    if (moduleHost.bootedModules.includes('drg-cn') && drgCnPortToken === undefined) {
      drgCnPortToken = (await loadOptionalPluginEntry<{ DRG_CN_PORT: PortToken<RuntimeDrgCnHandle> }>('drg-cn', pluginLocationOptions)).DRG_CN_PORT
    }
    if (moduleHost.bootedModules.includes('remote-distribution') && remoteDistributionPortToken === undefined) {
      remoteDistributionPortToken = (await loadOptionalPluginEntry<{ REMOTE_DISTRIBUTION_PORT: PortToken<RuntimeRemoteDistributionHandle> }>('remote-distribution', pluginLocationOptions)).REMOTE_DISTRIBUTION_PORT
    }
    if (moduleHost.bootedModules.includes('voice') && voicePortToken === undefined) {
      voicePortToken = (await loadOptionalPluginEntry<{ VOICE_PORT: PortToken<RuntimeVoiceHandle> }>('voice', pluginLocationOptions)).VOICE_PORT
    }
    if (moduleHost.bootedModules.includes('fhir-interop') && fhirInteropPortToken === undefined) {
      fhirInteropPortToken = (await loadOptionalPluginEntry<{ FHIR_INTEROP_PORT: PortToken<RuntimeFhirInteropHandle> }>('fhir-interop', pluginLocationOptions)).FHIR_INTEROP_PORT
    }
    if (moduleHost.bootedModules.includes('collaboration-canvas') && collaborationCanvasPortToken === undefined) {
      collaborationCanvasPortToken = (await loadOptionalPluginEntry<{ COLLABORATION_CANVAS_PORT: PortToken<RuntimeCollaborationCanvasHandle> }>('collaboration-canvas', pluginLocationOptions)).COLLABORATION_CANVAS_PORT
    }
    if (moduleHost.bootedModules.includes('imaging-viewer') && imagingViewerPortToken === undefined) {
      imagingViewerPortToken = (await loadOptionalPluginEntry<{ IMAGING_VIEWER_PORT: PortToken<RuntimeImagingViewerHandle> }>('imaging-viewer', pluginLocationOptions)).IMAGING_VIEWER_PORT
    }
    if (moduleHost.bootedModules.includes('lakehouse') && lakehousePortToken === undefined) {
      lakehousePortToken = (await loadOptionalPluginEntry<{ LAKEHOUSE_PORT: PortToken<RuntimeLakehouseHandle> }>('lakehouse', pluginLocationOptions)).LAKEHOUSE_PORT
    }
    if (moduleHost.bootedModules.includes('agent-mirage') && agentMiragePortToken === undefined) {
      agentMiragePortToken = (await loadOptionalPluginEntry<{ AGENT_MIRAGE_PORT: PortToken<RuntimeAgentMirageHandle> }>('agent-mirage', pluginLocationOptions)).AGENT_MIRAGE_PORT
    }
    if (moduleHost.bootedModules.includes('medical-spatial') && medicalSpatialPortToken === undefined) {
      medicalSpatialPortToken = (await loadOptionalPluginEntry<{ MEDICAL_SPATIAL_PORT: PortToken<RuntimeMedicalSpatialHandle> }>('medical-spatial', pluginLocationOptions)).MEDICAL_SPATIAL_PORT
    }

    const identity = moduleHost.ports.resolve(IDENTITY_PORT)
    const accessJudgment = moduleHost.ports.tryResolve(ACCESS_JUDGMENT_PORT)
    const diagnosticsScopeLookup = moduleHost.ports.tryResolve(DIAGNOSTICS_SCOPE_LOOKUP_PORT)
    inboundReliability.attachPortRegistry(moduleHost.ports)
    inboundReliability.attachSystemActorResolver(input => identity.resolveSystemActor(input))
    const dataGovernance = moduleHost.ports.tryResolve(DATA_GOVERNANCE_PORT)
    const hostRefForProposals = moduleHost
    const agentActionProposals = new AgentActionProposalService({
      commands,
      database,
      fhir,
      ...(options.agentActionProposalFaultHooks === undefined ? {} : { faultHooks: options.agentActionProposalFaultHooks }),
      getEffectiveApprovalMode: operationId => dataGovernance?.getEffectiveAgentWriteApprovalMode(operationId) ?? 'per-item',
      getEnabledModules: () => new Set<string>(hostRefForProposals.bootedModules),
      getWorldMode: workspaceId => workspaceRepo.getWorkspaceState(workspaceId)?.worldMode ?? hostRefForProposals.worldMode,
      hasActiveGrantProposeOperation: (scope, grantId, operationId) => (
        identity.hasActiveGrantProposeOperation?.(scope, grantId, operationId) ?? false
      ),
      ...(diagnosticsScopeLookup === undefined
        ? {}
        : {
            resolveDiagnosticRequestScope: (scope, requestId) => {
              const reqScope = diagnosticsScopeLookup.findRequestScopeByRequestId(scope, requestId)
              return reqScope === undefined
                ? undefined
                : { caseId: reqScope.caseId, executionTaskId: reqScope.executionTaskId }
            },
          }),
      ...(accessJudgment === undefined
        ? {}
        : {
            evaluatePatientAccess: (actor, patientId) => accessJudgment.evaluatePatientAccess(actor, patientId),
            evaluateSubjectAccess: (actor, input) => accessJudgment.evaluateSubjectAccess(actor, input),
          }),
      ...clockOptions,
    })
    agentActionProposalServiceRef = agentActionProposals
    identity.attachAutoProposalVerifier?.(agentActionProposals)
    if (options.delegatedSessionVerifier !== undefined) {
      identity.attachDelegatedSessionVerifier?.(options.delegatedSessionVerifier)
    }
    const resolveSinglePortProvider = <K extends CapabilityPortKey>(
      ports: PortRegistry,
      portKey: K,
    ): CapabilityProvider => ports.tryResolve(getCapabilityPortToken(portKey))?.provider ?? 'unconnected'
    const actualPortProviders: Partial<Record<CapabilityPortKey, CapabilityProvider>> = {}
    for (const portKey of CAPABILITY_PORT_KEYS) {
      actualPortProviders[portKey] = resolveSinglePortProvider(moduleHost.ports, portKey)
    }
    dataGovernance?.syncActiveBootState?.({
      activeProfile: moduleHost.activeProfile,
      bootedModules: moduleHost.bootedModules,
      actualPortProviders,
      safeMode: moduleHost.safeMode,
      ...(moduleHost.lastBootRollback === undefined
        ? {}
        : {
            lastBootRollback: moduleHost.lastBootRollback,
            safeModeReason: moduleHost.lastBootRollback.reason,
            failedModules: [moduleHost.lastBootRollback.failedModuleId],
          }),
    })

    const billing = moduleHost.ports.tryResolve(BILLING_PORT)
    const agentRuntime = moduleHost.ports.tryResolve(AGENT_RUNTIME_PORT)
    const caseSimulation = moduleHost.ports.tryResolve(CASE_SIMULATION_PORT)
    const laboratoryServicePublisher = moduleHost.ports.tryResolve(LABORATORY_SERVICE_PUBLISHER_PORT)
    const modelExec = moduleHost.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT)
    const bootClinicalEvidence = moduleHost.ports.tryResolve(CLINICAL_EVIDENCE_PORT)
    const bootTrialMonitor = moduleHost.ports.tryResolve(PREVISIT_TRIAL_MONITOR_PORT)
    const bootPrevisitModelResolver = moduleHost.ports.tryResolve(PREVISIT_SERVICE_MODEL_RESOLVER_PORT)
    if (
      bootPrevisitModelResolver !== undefined
      && agentRuntime?.modelUsageMeter !== undefined
    ) {
      const visionRecognizer = createPrevisitVisionRecognizer({
        resolveTarget: workspaceId => bootPrevisitModelResolver.resolveRuntimeLlm(workspaceId, 'vision'),
        usage: agentRuntime.modelUsageMeter,
        ...(agentRuntime.agentSessions?.providers.getInferenceFetch
          ? {
              resolveFetch: target => agentRuntime.agentSessions!.providers.getInferenceFetch!(target.isServerDefault === true),
            }
          : {}),
      })
      bootClinicalEvidence?.attachDocumentRecognizer?.(visionRecognizer)
      bootTrialMonitor?.attachDocumentRecognizer?.(visionRecognizer)
    }

    const dispatcher = moduleHost.outbox.createDispatcher(database, {
      leaseDurationMs: computeOutboxLeaseDurationMs(aiTimeoutMs),
      leaseOwner: `runtime-${process.pid}`,
      maxAttempts: 3,
      ...clockOptions,
      onMissingConsumerAudit: event => recordMissingConsumerAudit(commands, event),
      retryDelayMs: options.outboxRetryDelayMs ?? 250,
      telemetry,
    })

    const dispatchCycles = new Map<string, Promise<number>>()
    const activeInboundHeartbeatCycles = new Set<Promise<void>>()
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
      resolveDrgCn()?.refreshPendingReviews()
      if (moduleHost?.bootedModules.includes('billing') && moduleHost.bootedModules.includes('inpatient')) {
        billing?.refreshPendingMaterialEstimates()
      }
      modelExec?.wakePendingModelTasks?.()
      const dialogueRecovery = agentRuntime?.consultationDialogue?.resumePending()
      for (let round = 0; !closed && round < 100; round += 1) {
        const counts = await Promise.all(lanes.map(lane => Promise.all(Array.from(
          { length: lane.concurrency },
          (_, slot) => pumpSlot(lane, slot),
        ))))
        if (counts.every(lane => lane.every(count => count === 0))) break
      }
      await dialogueRecovery
    }
    dispatchPendingRef = dispatchPending

    const dispatchPatientPersonaJobs = (): Promise<void> => {
      if (closed || caseSimulation === undefined) return Promise.resolve()
      if (patientPersonaCycle !== undefined) return patientPersonaCycle
      const cycle = caseSimulation.processNextPersonaJob(generationAbort.signal)
        .then(() => undefined)
        .finally(() => {
          patientPersonaCycle = undefined
        })
      patientPersonaCycle = cycle
      return cycle
    }

    const dispatchLaboratoryServicePublicationJobs = (): Promise<void> => {
      if (closed || laboratoryServicePublisher === undefined) return Promise.resolve()
      if (laboratoryServicePublicationCycle !== undefined) {
        return laboratoryServicePublicationCycle
      }
      const cycle = laboratoryServicePublisher.processNext(
        generationAbort.signal,
      ).then(() => undefined).finally(() => {
        laboratoryServicePublicationCycle = undefined
      })
      laboratoryServicePublicationCycle = cycle
      return cycle
    }

    const app = createApp({
      dispatcher,
      agentActionProposals,
      businessClock,
      commands,
      identity,
      inboundReliability,
      moduleHost,
      telemetry,
      voice: resolveVoice(),
      ...(options.webRoot === undefined ? {} : { webRoot: options.webRoot }),
      ...(options.patientRoot === undefined ? {} : { patientRoot: options.patientRoot }),
    })

    agentActionProposals.attachRequestDispatcher(request => Promise.resolve(app.fetch(request)))

    const operationClient = createOperationClient(request => Promise.resolve(app.fetch(request)))
    agentRuntime?.attachOperationClient(operationClient)
    resolveAgentMirage()?.attachOperationClient(operationClient)

    const clinicalProposal = moduleHost.ports.tryResolve(CLINICAL_PROPOSAL_PORT)
    const kernelTasks: Array<{ readonly name: string; start(): (() => void) | undefined }> = []
    if (clinicalProposal?.recoverExecutingChangesetsOnStartup !== undefined) {
      const runExecutingChangesetRecovery = clinicalProposal.recoverExecutingChangesetsOnStartup.bind(clinicalProposal)
      kernelTasks.push({
        name: 'executing-changeset-recovery',
        start: () => {
          runExecutingChangesetRecovery()
          return undefined
        },
      })
    }
    kernelTasks.push({
      name: 'business-clock-pump',
      start: () => {
        const timer = setInterval(() => {
          let contexts: ReturnType<WorkspaceRepository['listClockContexts']>
          try {
            contexts = workspaceRepo.listClockContexts(configuredWorldMode)
          } catch (error) {
            reportRuntimeError({ error, scope: 'business-clock-pump' })
            return
          }
          for (const context of contexts) {
            try {
              businessClock.triggerTick(context)
            } catch (error) {
              reportRuntimeError({ error, scope: 'business-clock-pump' })
            }
          }
        }, businessClock.tickIntervalMs)
        timer.unref()
        return () => clearInterval(timer)
      },
    })
    if (modelExec?.subscribeModelUsage !== undefined) {
      kernelTasks.push({
        name: 'model-usage-recovery-subscription',
        start: () => modelExec.subscribeModelUsage!(() => {
          modelExec.wakePendingModelTasks?.()
          void dispatchPending().catch(error => reportRuntimeError({ error, scope: 'outbox-dispatch' }))
          void dispatchPatientPersonaJobs().catch(error => reportRuntimeError({ error, scope: 'patient-brief-dispatch' }))
          void dispatchLaboratoryServicePublicationJobs().catch(error => reportRuntimeError({ error, scope: 'laboratory-service-publication-dispatch' }))
        }),
      })
    }
    if (options.autoDispatchIntervalMs !== undefined) {
      const intervalMs = options.autoDispatchIntervalMs
      kernelTasks.push({
        name: 'outbox-dispatch-timer',
        start: () => {
          const timer = setInterval(() => {
            modelExec?.wakePendingModelTasks?.()
            try {
              resolveDrgCn()?.refreshPendingReviews()
              if (moduleHost?.bootedModules.includes('billing') && moduleHost.bootedModules.includes('inpatient')) {
                billing?.refreshPendingMaterialEstimates()
              }
              caseSimulation?.advanceHandoffs?.()
              identity.purgeExpiredLaunchTickets?.()
            } catch (error) {
              reportRuntimeError({ error, scope: 'outbox-dispatch' })
            }
            if (agentRuntime?.consultationDialogue !== undefined) {
              void agentRuntime.consultationDialogue.resumePending().catch(error => reportRuntimeError({ error, scope: 'outbox-dispatch' }))
            }
            for (const lane of lanes) {
              for (let slot = 0; slot < lane.concurrency; slot++) {
                if (dispatchCycles.has(`${lane.id}:${slot}`)) continue
                void pumpSlot(lane, slot).catch((error) => {
                  reportRuntimeError({ error, scope: 'outbox-dispatch' })
                })
              }
            }
          }, intervalMs)
          timer.unref()
          return () => {
            clearInterval(timer)
          }
        },
      })
      if (laboratoryServicePublisher !== undefined) {
        kernelTasks.push({
          name: 'laboratory-service-publication-timer',
          start: () => {
            const timer = setInterval(() => {
              void dispatchLaboratoryServicePublicationJobs().catch((error) => {
                reportRuntimeError({ error, scope: 'laboratory-service-publication-dispatch' })
              })
            }, intervalMs)
            timer.unref()
            return () => {
              clearInterval(timer)
            }
          },
        })
      }
    }
    if (modelExec?.compactModelUsage !== undefined) {
      const compactModelUsage = modelExec.compactModelUsage
      kernelTasks.push({
        name: 'model-usage-retention-timer',
        start: () => {
          const timer = setInterval(() => {
            try {
              compactModelUsage()
            } catch (error) {
              reportRuntimeError({ error, scope: 'model-usage-retention' })
            }
          }, 60 * 60 * 1000)
          timer.unref()
          return () => {
            clearInterval(timer)
          }
        },
      })
    }
    kernelTasks.push({
      name: 'inbound-dead-letter-retention-timer',
      start: () => {
        const timer = setInterval(() => {
          void inboundReliability.sweepExpiredDeadLetterPayloads().catch((error) => {
            reportRuntimeError({ error, scope: 'inbound-dead-letter-retention' })
          })
        }, 60 * 60 * 1000)
        timer.unref()
        return () => {
          clearInterval(timer)
        }
      },
    })
    const inboundHeartbeatCheckIntervalMs = options.inboundReliability?.heartbeatCheckIntervalMs
      ?? DEFAULT_INBOUND_HEARTBEAT_CHECK_INTERVAL_MS
    if (!Number.isFinite(inboundHeartbeatCheckIntervalMs) || inboundHeartbeatCheckIntervalMs <= 0) {
      throw new RangeError(`Invalid inbound heartbeatCheckIntervalMs: ${String(inboundHeartbeatCheckIntervalMs)}`)
    }
    const runInboundHeartbeatBackfillCycle = (): void => {
      // 单飞执行巡检周期，避免慢适配器导致多个定时器周期重叠放大在途补拉并发数。
      if (closed || activeInboundHeartbeatCycles.size >= 1) {
        return
      }
      const cycle = inboundReliability.checkAllActiveHeartbeatsAndBackfill({
        shouldStop: () => closed,
      })
        .then(() => undefined)
        .catch((error) => {
          reportRuntimeError({ error, scope: 'inbound-heartbeat-backfill' })
        })
        .finally(() => {
          activeInboundHeartbeatCycles.delete(cycle)
        })
      activeInboundHeartbeatCycles.add(cycle)
    }
    kernelTasks.push({
      name: 'inbound-heartbeat-backfill-timer',
      start: () => {
        const timer = setInterval(() => {
          runInboundHeartbeatBackfillCycle()
        }, inboundHeartbeatCheckIntervalMs)
        timer.unref()
        return () => {
          clearInterval(timer)
        }
      },
    })
    const collectPatientDocuments = moduleHost.ports.tryResolve(CLINICAL_EVIDENCE_PORT)?.collectPatientDocuments
    if (collectPatientDocuments !== undefined) {
      kernelTasks.push({
        name: 'patient-document-retention-timer',
        start: () => {
          collectPatientDocuments()
          const timer = setInterval(() => {
            collectPatientDocuments()
          }, 60_000)
          timer.unref()
          return () => {
            clearInterval(timer)
          }
        },
      })
    }
    let agentActionProposalBootRecovery: AgentActionProposalRecoverySummary = {
      scanned: 0,
      recoveredExecuted: 0,
      markedFailed: 0,
    }
    kernelTasks.push({
      name: 'agent-action-auto-proposal-recovery',
      start: () => {
        agentActionProposalBootRecovery = agentActionProposals.recoverInterruptedAutoProposalsOnBoot()
        return undefined
      },
    })
    if (kernelTasks.length > 0) {
      stopKernelStartupTasks = moduleHost.startKernelTasks(kernelTasks)
    }
    await agentRuntime?.agentSessions.completeStartupRecovery?.({
      readChangeset: (scope, query) => clinicalProposal?.readSessionReference?.(scope, query),
      lookupReceipt: identity => {
        const result = commands.lookupRecoveryReceipt(identity)
        return result.found ? result.receipt : undefined
      },
      readProposal: (scope, proposalId) => agentActionProposals.readSessionReference(scope, proposalId),
    })

    const close = (): Promise<void> => {
      if (closePromise !== undefined) return closePromise
      closed = true
      app.closeWorkspaceEvents()
      let hasKernelStopError = false
      let kernelStopError: unknown
      try {
        stopKernelStartupTasks?.()
      } catch (error) {
        hasKernelStopError = true
        kernelStopError = error
      } finally {
        stopKernelStartupTasks = undefined
        generationAbort.abort()
      }
      closePromise = (async () => {
        let hasTeardownError = false
        let teardownError: unknown
        try {
          try {
            await Promise.allSettled([
              businessClock.closeDueWork(),
              ...dispatchCycles.values(),
              ...activeInboundHeartbeatCycles,
              laboratoryServicePublicationCycle,
              patientPersonaCycle,
            ])
          } finally {
            try {
              if (moduleHost !== undefined) {
                const host = moduleHost
                moduleHost = undefined
                await host.shutdown()
              }
            } finally {
              try {
                try {
                  builtinReferenceDatabase?.close()
                } finally {
                  referenceDatabase?.close()
                }
              } finally {
                referenceDatabase = undefined
                try {
                  guidelineCorpus?.close()
                } finally {
                  guidelineCorpus = undefined
                  telemetry.setRuntimeMetricsCollector(undefined)
                  try {
                    database.close()
                  } finally {
                    try {
                      if (ownsTelemetry) {
                        await telemetry.close()
                      } else {
                        await telemetry.forceFlush()
                      }
                    } catch {
                      // Best-effort telemetry flush on shutdown.
                    }
                    if (ephemeralDataDir !== undefined) {
                      const dir = ephemeralDataDir
                      ephemeralDataDir = undefined
                      try {
                        rmSync(dir, { recursive: true, force: true })
                      } catch {
                        // Best-effort temp cleanup.
                      }
                    }
                  }
                }
              }
            }
          }
        } catch (error) {
          hasTeardownError = true
          teardownError = error
        }
        if (hasKernelStopError && hasTeardownError) {
          throw new AggregateError(
            [kernelStopError, teardownError],
            'Closing ClinMesh runtime encountered errors while stopping kernel tasks and tearing down runtime resources',
          )
        }
        if (hasKernelStopError) throw kernelStopError
        if (hasTeardownError) throw teardownError
      })()
      return closePromise
    }

    if (sliceMode || serverMode) {
      const hostRef = moduleHost
      const sliceRuntime: ClinMeshSliceRuntime = {
        activeProfile: hostRef.activeProfile,
        agentActionProposalBootRecovery,
        agentActionProposals,
        app,
        bootedModules: hostRef.bootedModules,
        businessClock,
        close,
        commands,
        database,
        demoProfile: moduleHost.demoProfile,
        dispatcher,
        dispatchPending,
        fhir,
        identity,
        inTransactionHooks,
        inboundReliability,
        moduleHost: hostRef,
        telemetry,
        get voice(): RuntimeVoiceHandle | undefined {
          return resolveVoice()
        },
        worldMode: hostRef.worldMode,
        resolvePort: <T>(token: PortToken<T>): T => hostRef.ports.resolve(token),
        tryResolvePort: <T>(token: PortToken<T>): T | undefined => hostRef.ports.tryResolve(token),
      }
      return sliceRuntime
    }

    // Default full-hospital × sandbox compatibility facade — all services resolved purely from ModuleHost ports.
    const hospitalCatalog = moduleHost.ports.resolve(HOSPITAL_CATALOG_PORT)
    const referenceData = moduleHost.ports.resolve(REFERENCE_DATA_PORT)
    const resolvedLabPublisher = moduleHost.ports.resolve(LABORATORY_SERVICE_PUBLISHER_PORT)
    const resolvedDataGovernance = moduleHost.ports.resolve(DATA_GOVERNANCE_PORT)
    const clinicalEvidence = moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT)
    const cds = moduleHost.ports.resolve(CDS_PORT)
    const resolvedBilling = moduleHost.ports.resolve(BILLING_PORT)
    const diagnostics = moduleHost.ports.resolve(DIAGNOSTICS_PORT)
    const pharmacy = moduleHost.ports.resolve(PHARMACY_PORT)
    const outpatient = moduleHost.ports.resolve(OUTPATIENT_PORT)
    const inpatient = moduleHost.ports.resolve(INPATIENT_PORT)
    const resolvedCaseSimulation = moduleHost.ports.resolve(CASE_SIMULATION_PORT)
    const resolvedAgentRuntime = moduleHost.ports.resolve(AGENT_RUNTIME_PORT)

    if (!(outpatient instanceof OutpatientService)) {
      throw new Error('Default full-hospital runtime requires OutpatientService')
    }
    if (!(diagnostics instanceof DiagnosticsService)) {
      throw new Error('Default full-hospital runtime requires DiagnosticsService')
    }
    if (!(clinicalEvidence instanceof ClinicalEvidenceService)) {
      throw new Error('Default full-hospital runtime requires ClinicalEvidenceService')
    }
    if (!(resolvedCaseSimulation instanceof CaseSimulationService)) {
      throw new Error('Default full-hospital runtime requires CaseSimulationService')
    }
    if (!(resolvedDataGovernance instanceof DataGovernanceService)) {
      throw new Error('Default full-hospital runtime requires DataGovernanceService')
    }
    if (
      !(resolvedAgentRuntime.agentSessions instanceof AgentSessionService)
      || !(resolvedAgentRuntime.artifacts instanceof ArtifactService)
    ) {
      throw new Error('Default full-hospital runtime requires concrete AgentSessionService and ArtifactService')
    }

    const workflow = buildWorkflowCompatFacade({
      businessClock,
      billing: resolvedBilling,
      cds,
      clinicalEvidence,
      diagnostics,
      outpatient,
      pharmacy,
    })
    workflowFacadeRef = workflow

    return {
      agentActionProposalBootRecovery,
      agentActionProposals,
      get agentMirage(): RuntimeAgentMirageHandle | undefined {
        return resolveAgentMirage()
      },
      agentRuntime: resolvedAgentRuntime,
      agentSessions: resolvedAgentRuntime.agentSessions,
      app,
      artifacts: resolvedAgentRuntime.artifacts,
      billing: resolvedBilling,
      caseSimulation: resolvedCaseSimulation,
      caseVisits: resolvedCaseSimulation.caseVisits,
      cds,
      clinicalEvidence,
      close,
      get collaborationCanvas(): RuntimeCollaborationCanvasHandle | undefined {
        return resolveCollaborationCanvas()
      },
      commands,
      dataGovernance: resolvedDataGovernance,
      database,
      demoProfile: moduleHost.demoProfile,
      diagnostics,
      diseasePacks: clinicalEvidence.diseasePacks,
      dispatchLaboratoryServicePublicationJobs,
      dispatchPatientPersonaJobs,
      dispatchPending,
      dispatcher,
      get drgCn(): RuntimeDrgCnHandle | undefined {
        return resolveDrgCn()
      },
      fhir,
      get fhirInterop(): RuntimeFhirInteropHandle | undefined {
        return resolveFhirInterop()
      },
      hospitalCatalog,
      identity,
      imagingResults: resolvedCaseSimulation.imagingResults,
      get imagingViewer(): RuntimeImagingViewerHandle | undefined {
        return resolveImagingViewer()
      },
      inTransactionHooks,
      inboundReliability,
      inpatient,
      investigation: resolvedCaseSimulation.investigation,
      laboratoryServicePublisher: resolvedLabPublisher,
      get lakehouse(): RuntimeLakehouseHandle | undefined {
        return resolveLakehouse()
      },
      get medicalSpatial(): RuntimeMedicalSpatialHandle | undefined {
        return resolveMedicalSpatial()
      },
      moduleHost,
      get openArtifact(): RuntimeCollaborationCanvasHandle | undefined {
        return resolveCollaborationCanvas()
      },
      outpatient,
      patientPersona: resolvedCaseSimulation.patientPersona,
      pharmacy,
      referenceData,
      get remoteDistribution(): RuntimeRemoteDistributionHandle | undefined {
        return resolveRemoteDistribution()
      },
      scenario: resolvedCaseSimulation.scenario,
      scenarioData: resolvedCaseSimulation.scenarioData,
      telemetry,
      get voice(): RuntimeVoiceHandle | undefined {
        return resolveVoice()
      },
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
        stopKernelStartupTasks?.()
        stopKernelStartupTasks = undefined
      })
      runCleanup(() => {
        generationAbort.abort()
      })
      await runAsyncCleanup(() => clockForCleanup?.closeDueWork())
      await runAsyncCleanup(async () => {
        if (moduleHost !== undefined) {
          const host = moduleHost
          moduleHost = undefined
          await host.shutdown()
        }
      })
    } finally {
      runCleanup(() => builtinReferenceDatabase?.close())
      runCleanup(() => {
        referenceDatabase?.close()
        referenceDatabase = undefined
      })
      runCleanup(() => {
        guidelineCorpus?.close()
        guidelineCorpus = undefined
      })
      if (telemetryRef !== undefined) {
        runCleanup(() => {
          telemetryRef?.setRuntimeMetricsCollector(undefined)
        })
      }
      runCleanup(() => {
        database.close()
      })
      if (telemetryRef !== undefined) {
        const activeTelemetry = telemetryRef
        telemetryRef = undefined
        if (ownsTelemetry) {
          await runAsyncCleanup(() => activeTelemetry.close())
        }
      }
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
