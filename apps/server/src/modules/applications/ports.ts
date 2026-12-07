import type {
  AnalyticalBatchQueryResponse,
  AnalyticalModelDescriptor,
  AnalyticalModelId,
  AnalyticalQueryDefinition,
  AppDetailResponse,
  AppManifest,
  AppPackageImportPreflightResponse,
  AppPackagePayload,
  AppPlatformAnalyticsRequest,
  AppPlatformAnalyticsResponse,
  AppPlatformAvailability,
  AppPlatformComputeRequest,
  AppPlatformComputeResponse,
  AppPlatformResearchRequest,
  AppPlatformResearchResponse,
  AppPlatformRetrievalRequest,
  AppPlatformRetrievalResponse,
  AppShareScope,
  AppSourceExportResponse,
  AppSummary,
  AppTelemetryEventRequest,
  AppTelemetrySummary,
  AppValidationReport,
  ClinicalPlaybookSummary,
  CompileAppTsxResponse,
} from '@clinmesh/contracts/applications'
import type { ArtifactSource } from '@clinmesh/contracts/artifacts'
import { createPortToken, type PortToken } from '../../kernel/index.ts'

export interface ApplicationsActorContext {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly displayName?: string
}

export interface HisLiveRowRecord {
  readonly [key: string]: string | number | boolean | null
}

export interface MatchedDiseasePackSummary {
  readonly id: string
  readonly titleZh: string
  readonly specialty: string
  readonly version: string
  readonly status: string
}

export interface OpenUiValidationResultLike {
  readonly ok: boolean
  readonly issues: readonly {
    readonly code: string
    readonly message: string
  }[]
}

/**
 * Read-only cross-module adapter implemented in `apps/server/src/composition/applications-read-adapter.ts`.
 * Strictly read-only, Epoch-scoped, and hard-isolated from `Case Truth` / `Hidden Fact`.
 */
export interface ApplicationsReadPort {
  readHisModelRows(
    scope: { readonly workspaceId: string; readonly epoch: string },
    model: 'his_encounters' | 'his_observations' | 'his_diagnoses' | 'his_medications',
  ): readonly HisLiveRowRecord[]
  listInstalledDiseasePacks(): readonly MatchedDiseasePackSummary[]
  validateOpenUiProgram(
    program: string,
    options?: { readonly mode?: 'partial' | 'final'; readonly libraryVersion?: string },
  ): OpenUiValidationResultLike
  listPlaybooks(): readonly ClinicalPlaybookSummary[]
  getHospitalPackVersion(scope: { readonly workspaceId: string; readonly epoch: string }): string | undefined
}

export interface ApplicationsResearchReadBridge {
  listProjects(actor: ApplicationsActorContext): Promise<readonly unknown[]> | readonly unknown[]
  getProjectDetail(actor: ApplicationsActorContext, projectId: string): Promise<unknown> | unknown
  getExperimentBundle(actor: ApplicationsActorContext, experimentId: string): Promise<unknown> | unknown
  listEvidence(
    actor: ApplicationsActorContext,
    filter?: {
      readonly paperId?: string | undefined
      readonly reviewStatus?: 'draft' | 'reviewed' | 'rejected' | undefined
      readonly query?: string | undefined
    },
  ): Promise<readonly unknown[]> | readonly unknown[]
  listWikiPages(
    actor: ApplicationsActorContext,
    query?: string,
  ): Promise<{ readonly pages: readonly unknown[]; readonly hits?: readonly unknown[] | undefined }> | { readonly pages: readonly unknown[]; readonly hits?: readonly unknown[] | undefined }
  getWikiPage(actor: ApplicationsActorContext, slug: string): Promise<unknown> | unknown
  listRadarFeed?(
    actor: ApplicationsActorContext,
    options?: { readonly status?: 'all' | 'unread' | 'read' | 'starred' | 'dismissed' | undefined; readonly limit?: number | undefined },
  ): Promise<readonly unknown[]> | readonly unknown[]
  listRadarDigests?(actor: ApplicationsActorContext): Promise<readonly unknown[]> | readonly unknown[]
}

export interface ApplicationsRetrievalReadBridge {
  search(
    actor: ApplicationsActorContext,
    input: {
      readonly query: string
      readonly mode: 'fast' | 'balanced' | 'deep'
      readonly scenario: 'clinical' | 'research' | 'subscribe'
      readonly providers?: readonly string[] | undefined
      readonly kinds?: readonly string[] | undefined
      readonly limit?: number | undefined
    },
  ): Promise<unknown>
  getItemSection(
    actor: ApplicationsActorContext,
    itemId: string,
    locator?: string,
  ): unknown
}

export interface ApplicationsComputeReadBridge {
  listJobs(
    actor: ApplicationsActorContext,
    query?: {
      readonly status?: string | undefined
      readonly kind?: string | undefined
      readonly providerKind?: string | undefined
      readonly limit?: number | undefined
    },
  ): unknown
  getJob(actor: ApplicationsActorContext, jobId: string): unknown
  getJobLogs(
    actor: ApplicationsActorContext,
    jobId: string,
    options?: { readonly cursor?: number | undefined; readonly limit?: number | undefined; readonly stream?: 'stdout' | 'stderr' | 'combined' | undefined },
  ): Promise<unknown>
}

export interface ApplicationsPort {
  listApps(actor: ApplicationsActorContext): Promise<{
    readonly apps: readonly AppSummary[]
    readonly models: readonly AnalyticalModelDescriptor[]
    readonly playbooks: readonly ClinicalPlaybookSummary[]
  }>
  getAppDetail(
    actor: ApplicationsActorContext,
    appId: string,
    versionNumber?: number,
  ): Promise<AppDetailResponse>
  createApp(
    actor: ApplicationsActorContext,
    input: {
      readonly title: string
      readonly slug?: string | undefined
      readonly specialty?: string | undefined
      readonly runtimeMode?: 'host-native' | 'sandbox-tsx' | undefined
      readonly manifest?: AppManifest | undefined
      readonly sourceFiles?: Record<string, string> | undefined
      readonly changeSummary?: string | undefined
      readonly authoredByKind?: 'human' | 'agent' | undefined
    },
  ): Promise<AppDetailResponse>
  forkApp(
    actor: ApplicationsActorContext,
    sourceAppId: string,
    input: { readonly title?: string | undefined; readonly slug?: string | undefined },
  ): Promise<AppDetailResponse>
  saveDraft(
    actor: ApplicationsActorContext,
    appId: string,
    input: {
      readonly manifest: AppManifest
      readonly sourceFiles?: Record<string, string> | undefined
      readonly changeSummary?: string | undefined
      readonly authoredByKind?: 'human' | 'agent' | undefined
      readonly compileTsx?: boolean | undefined
    },
  ): Promise<AppDetailResponse>
  validateApp(
    actor: ApplicationsActorContext,
    appId: string,
    override?: {
      readonly manifest?: AppManifest | undefined
      readonly sourceFiles?: Record<string, string> | undefined
    },
  ): Promise<AppValidationReport>
  compileTsx(
    actor: ApplicationsActorContext,
    input: {
      readonly entryFile?: string | undefined
      readonly sourceFiles: Record<string, string>
    },
  ): Promise<CompileAppTsxResponse>
  publishApp(
    actor: ApplicationsActorContext,
    appId: string,
    input: {
      readonly versionNumber?: number | undefined
      readonly shareScope: 'personal' | 'workspace'
      readonly allowedRoles?: readonly string[] | undefined
    },
  ): Promise<AppDetailResponse>
  rollbackApp(
    actor: ApplicationsActorContext,
    appId: string,
    input: { readonly targetVersionNumber: number; readonly reason?: string | undefined },
  ): Promise<AppDetailResponse>
  deleteApp(actor: ApplicationsActorContext, appId: string): Promise<{ readonly deleted: true; readonly appId: string }>
  pinOpenUiBlock(
    actor: ApplicationsActorContext,
    input: {
      readonly appId: string
      readonly pageId?: string | undefined
      readonly title: string
      readonly program: string
      readonly libraryVersion?: string | undefined
      readonly sources?: readonly ArtifactSource[] | undefined
      readonly sessionId?: string | undefined
      readonly callId?: string | undefined
    },
  ): Promise<AppDetailResponse>
  runBatchQueries(
    actor: ApplicationsActorContext,
    input: {
      readonly queries: readonly AnalyticalQueryDefinition[]
      readonly includeProfile?: boolean | undefined
      readonly appId?: string | undefined
    },
  ): Promise<AnalyticalBatchQueryResponse>
  listModels(actor: ApplicationsActorContext): Promise<readonly AnalyticalModelDescriptor[]>
  listPlaybooks(): readonly ClinicalPlaybookSummary[]
  recordTelemetry(
    actor: ApplicationsActorContext,
    appId: string,
    input: AppTelemetryEventRequest,
  ): Promise<AppTelemetrySummary>
  exportAppPackage(
    actor: ApplicationsActorContext,
    appId: string,
    versionNumber?: number,
  ): Promise<AppPackagePayload>
  preflightImportAppPackage(
    actor: ApplicationsActorContext,
    packageJson: unknown,
  ): Promise<AppPackageImportPreflightResponse>
  confirmImportAppPackage(
    actor: ApplicationsActorContext,
    input: { readonly packageJson: unknown; readonly titleOverride?: string | undefined },
  ): Promise<AppDetailResponse>
  exportNativeSource(
    actor: ApplicationsActorContext,
    appId: string,
    versionNumber?: number,
  ): Promise<AppSourceExportResponse>
  ensureSpecialtyCohortsReady(options?: { readonly allowNetworkFetch?: boolean }): Promise<readonly AnalyticalModelDescriptor[]>
  attachResearchBridge?(bridge: ApplicationsResearchReadBridge | undefined): void
  attachRetrievalBridge?(bridge: ApplicationsRetrievalReadBridge | undefined): void
  attachComputeBridge?(bridge: ApplicationsComputeReadBridge | undefined): void
  getPlatformAvailability(): AppPlatformAvailability
  executePlatformAnalytics(
    actor: ApplicationsActorContext,
    appId: string,
    input: AppPlatformAnalyticsRequest,
  ): Promise<AppPlatformAnalyticsResponse>
  executePlatformResearch(
    actor: ApplicationsActorContext,
    appId: string,
    input: AppPlatformResearchRequest,
  ): Promise<AppPlatformResearchResponse>
  executePlatformRetrieval(
    actor: ApplicationsActorContext,
    appId: string,
    input: AppPlatformRetrievalRequest,
  ): Promise<AppPlatformRetrievalResponse>
  executePlatformCompute(
    actor: ApplicationsActorContext,
    appId: string,
    input: AppPlatformComputeRequest,
  ): Promise<AppPlatformComputeResponse>
  close(): Promise<void>
}

export const APPLICATIONS_PORT: PortToken<ApplicationsPort> = createPortToken<ApplicationsPort>(
  'applications',
  {
    owner: 'applications',
    description: 'Agent-native Clinical Application Platform (Manifest, Semantic Analytics, TSX Sandbox, App Package)',
  },
)

export type { AnalyticalModelId, AppShareScope }
