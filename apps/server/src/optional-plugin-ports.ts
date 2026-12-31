import type { Server as HttpServer } from 'node:http'
import type { CapabilityStatement, FhirSliceExposureInput, SupportedFhirResourceType } from '@clinmesh/contracts/fhir'
import type {
  MedicalSpatialClinicalAiAdvisoryRequest,
  MedicalSpatialClinicalAiAdvisoryResponse,
  MedicalSpatialClinicalAiAdvisorySurface,
  MedicalSpatialCreateSessionRequest,
  MedicalSpatialReleaseLeaseResponse,
  MedicalSpatialRenewLeaseResponse,
  MedicalSpatialRuntimeConfig,
  MedicalSpatialSessionResponse,
  MedicalSpatialStatusResponse,
  MedicalSpatialStudyResearchHandoffResponse,
} from '@clinmesh/contracts/medical-spatial'
import type {
  OpenArtifactConfig,
  OpenArtifactListResponse,
  OpenArtifactOpenResponse,
  OpenArtifactSseEvent,
  OpenArtifactStatusResponse,
  OpenArtifactSummary,
  OpenArtifactWakeAnswer,
  OpenArtifactWakeDeliverParams,
  UpdateOpenArtifactConfigRequest,
  UpdateOpenArtifactMetadataRequest,
} from '@clinmesh/contracts/open-artifact'
import type {
  VoiceCaptureMode,
  VoiceConfigResponse,
  VoiceSynthesizeRequest,
} from '@clinmesh/contracts/voice'
import type {
  DiscoveredPackRecord,
  InstalledPackRecord,
} from '@clinmesh/data-foundation/packs'
import type {
  LakehouseQueryResult,
  LakehouseSnapshotRecord,
  LakehouseStatus,
  LakehouseTableSummary,
} from '@clinmesh/data-foundation/lakehouse'
import type { WebSocketServer } from 'ws'
import type {
  ServerVoiceConfig,
  VoiceCredentialOverrides,
} from './infrastructure/voice/bailian-voice-config.ts'
import type { SttSession, SttSessionCallbacks } from './infrastructure/voice/provider-ports.ts'
import type { VoiceRateLimiter } from './infrastructure/voice/voice-rate-limiter.ts'
import type {
  ActorContext,
  FhirAccessPredicatePort,
  FhirRepository,
  RepositoryContext,
} from './kernel/index.ts'
import type { OperationClient } from './modules/agent-runtime/ports.ts'
import type {
  RedactedRemoteView,
  RemotePullRequest,
  RemotePushRequest,
  RemoteTestResult,
  RemoteUpsertRequest,
} from './modules/data-governance/index.ts'
import type { IdentityPort } from './modules/identity/ports.ts'

/**
 * Structural port shapes for optional plugin modules so `runtime.ts` and `app.ts`
 * never statically import from `src/modules/<optional-plugin>/**`. Removing any
 * optional plugin directory preserves clean typechecking, Vite builds, and boot.
 */

export interface RuntimeDrgCnHandle {
  refreshPending(workspaceId?: string, epoch?: string): void
  refreshPendingReviews(workspaceId?: string, epoch?: string): void
  close(): void
}

export interface RuntimeVoiceHandle {
  readonly limiter?: VoiceRateLimiter | undefined
  getConfig(overrides?: VoiceCredentialOverrides): VoiceConfigResponse
  synthesize(
    request: VoiceSynthesizeRequest,
    overrides?: VoiceCredentialOverrides,
    signal?: AbortSignal,
  ): Promise<{ wav: Uint8Array; voice: string; rate: number }>
  openSttSession(input: {
    mode: VoiceCaptureMode
    languageHints?: readonly ('zh' | 'en')[] | undefined
    overrides?: VoiceCredentialOverrides | undefined
    callbacks: SttSessionCallbacks
    signal?: AbortSignal | undefined
  }): Promise<SttSession>
  attachSttWebSocket?(server: HttpServer, identity: IdentityPort): WebSocketServer
}

export interface RuntimeFhirInteropRuntime {
  readonly repository: FhirRepository
  readonly exposure?: FhirSliceExposureInput | undefined
  resolveContext(request: Request): Promise<RepositoryContext> | RepositoryContext
  getAccessPredicatePort?(): FhirAccessPredicatePort | undefined
}

export interface RuntimeFhirInteropHandle extends RuntimeFhirInteropRuntime {
  readonly exposedResourceTypes: readonly SupportedFhirResourceType[]
  capabilityStatement(options?: { includeResources?: boolean }): CapabilityStatement
}

export interface RuntimeLakehouseHandle {
  getStatus(): Promise<LakehouseStatus>
  listTables(): LakehouseTableSummary[]
  listSnapshots(tableName: string): LakehouseSnapshotRecord[]
  queryTable(tableName: string, query?: Record<string, unknown>): Promise<LakehouseQueryResult>
  runFhirToGoldenCasePipeline(input: Record<string, unknown>): Promise<unknown>
  close(): void
}

export interface RuntimeAgentMirageHandle {
  getStatus(): {
    readonly enabled: true
    readonly mounts: readonly string[]
    readonly hidePatterns: readonly string[]
    readonly virtualCli: 'clinmesh'
    readonly lakehouseAttached: boolean
    readonly operationClientAttached: boolean
  }
  issueApproval(input: { readonly actor: ActorContext; readonly request: Record<string, unknown> }): {
    readonly approvalId: string
    readonly approvalToken: string
    readonly operationId: string
    readonly payloadDigest: string
    readonly expiresAt: string
  }
  exec(input: {
    readonly actor: ActorContext
    readonly headers: Headers
    readonly request: Record<string, unknown>
    readonly cliMode?: 'full' | 'inspect-only' | undefined
  }): Promise<{
    readonly stdout: string
    readonly stderr: string
    readonly exitCode: number
    readonly decision: unknown
  }>
  attachOperationClient(client: OperationClient): void
  close(): void
}

export interface RuntimeOpenArtifactOwnerScope {
  readonly actorId: string
  readonly sessionId: string
  readonly workspaceId?: string | undefined
  readonly roleCode?: string | undefined
}

export interface RuntimeCollaborationCanvasOptions {
  readonly enabled?: boolean | undefined
  readonly autoStart?: boolean | undefined
  readonly allowRemoteTypes?: boolean | undefined
  readonly allowInClinicalDrawer?: boolean | undefined
  readonly home?: string | undefined
  readonly workspaceDir?: string | undefined
  readonly trustedOrigins?: readonly string[] | undefined
  readonly daemonBin?: string | undefined
  readonly harnessOverrides?: Record<string, unknown> | undefined
  readonly onWake?: ((params: OpenArtifactWakeDeliverParams) => OpenArtifactWakeAnswer | Promise<OpenArtifactWakeAnswer>) | undefined
  readonly onReport?: ((kind: string, error: unknown) => void) | undefined
}

export interface RuntimeCollaborationCanvasHandle {
  getConfig(): OpenArtifactConfig
  getDefaultConfig(): OpenArtifactConfig
  getWorkspaceDir(): string
  isEnabled(): boolean
  isEnabledForSession(options: { presentationEnabled: boolean; isClinicalDrawer?: boolean }): boolean
  getEmbedOrigins(): string[]
  getStatus(): Promise<OpenArtifactStatusResponse>
  applyConfig(patch: UpdateOpenArtifactConfigRequest): OpenArtifactConfig
  resetConfig(): OpenArtifactConfig
  startDaemon(): Promise<OpenArtifactStatusResponse>
  stopDaemon(): Promise<OpenArtifactStatusResponse>
  restartDaemon(): Promise<OpenArtifactStatusResponse>
  listArtifactsAndTypes(): Promise<OpenArtifactListResponse>
  getArtifactSummary(id: string, options?: { startIfStopped?: boolean }): Promise<OpenArtifactSummary | null>
  openArtifact(
    id: string,
    options?: { readonly roleCode?: string | undefined },
  ): Promise<OpenArtifactOpenResponse>
  updateArtifactMetadata(id: string, patch: UpdateOpenArtifactMetadataRequest): Promise<OpenArtifactSummary>
  deleteArtifact(id: string): Promise<{ deleted: true; id: string }>
  fetchArtifactThumbnail(
    id: string,
    version?: string,
    options?: { readonly roleCode?: string | undefined },
  ): Promise<{ bytes: Uint8Array; contentType: string } | null>
  subscribe(listener: (event: OpenArtifactSseEvent) => void): () => void
  listArtifactFiles(
    dirPath: string,
    owner?: RuntimeOpenArtifactOwnerScope,
  ): Promise<Array<{ path: string; kind: 'file' | 'dir'; bytes: number }>>
  readArtifactFile(
    filePath: string,
    owner?: RuntimeOpenArtifactOwnerScope,
  ): Promise<{ path: string; content: string; bytes: number }>
  writeArtifactFile(
    filePath: string,
    content: string,
    owner: RuntimeOpenArtifactOwnerScope | string,
  ): Promise<{ path: string; bytes: number; notifiedDaemon: boolean }>
  registerTrustedRootForTest?(rootDir: string, owner: RuntimeOpenArtifactOwnerScope): void
  close(): void
}

export interface RuntimeRemoteDistributionHandle {
  listRemotes(): Promise<RedactedRemoteView[]>
  upsertRemote(input: RemoteUpsertRequest): Promise<RedactedRemoteView>
  deleteRemote(remoteId: string): Promise<{ readonly deleted: boolean; readonly remoteId: string }>
  testRemote(remoteId: string): Promise<RemoteTestResult>
  listRemotePacks(remoteId: string): Promise<DiscoveredPackRecord[]>
  pushPack(remoteId: string, input: RemotePushRequest): Promise<{
    readonly remoteId: string
    readonly packId: string
    readonly version: string
    readonly packKind: string
    readonly assetId: string
  }>
  pullPack(remoteId: string, input: RemotePullRequest): Promise<InstalledPackRecord>
}

export interface RuntimeImagingViewerHandle {
  readonly enabled: true
}

export interface RuntimeMedicalSpatialStudioRuntime {
  acquire(options: {
    readonly workspaceDir: string
    readonly parentOrigin: string
    readonly readOnly?: boolean | undefined
    readonly headless?: boolean | undefined
    readonly seedFixture?: 'none' | 'synthetic-phantom' | undefined
  }): Promise<{
    readonly leaseId: string
    readonly leaseExpiresAt: string
    readonly origin: string
    readonly workspaceId: string
    readonly projectId: string
    readonly projectName?: string | undefined
    readonly volumeName?: string | undefined
    readonly sessionToken: string
    readonly volumeRef?: string | undefined
    readonly segmentationRef?: string | undefined
  }>
  renewLease(workspaceDir: string, leaseId: string): boolean
  release(workspaceDir: string, leaseId: string): void
  close(workspaceDir: string): Promise<void>
  shutdown(): Promise<void>
}

export interface RuntimeMedicalSpatialOptions {
  readonly config?: MedicalSpatialRuntimeConfig | undefined
  readonly runtimeFactory?: ((options: {
    readonly root?: string | undefined
    readonly serverEntry?: string | undefined
    readonly workerCommand?: string | undefined
    readonly workerArgs?: readonly string[] | undefined
    readonly projectId: string
    readonly leaseTtlMs: number
    readonly idleGraceMs: number
    readonly maxLifetimeMs: number
    readonly maxSessions: number
  }) => Promise<RuntimeMedicalSpatialStudioRuntime> | RuntimeMedicalSpatialStudioRuntime) | undefined
  readonly studyImporter?: ((input: {
    readonly origin: string
    readonly workspaceId: string
    readonly projectId: string
    readonly projectName?: string | undefined
    readonly volumeName?: string | undefined
    readonly sessionToken: string
    readonly studyCacheKey: string
    readonly dicomFiles: ReadonlyArray<{
      readonly fileName: string
      readonly filePath: string
      readonly bytes: number
      readonly sha256: string
    }>
  }) => Promise<{ readonly projectId: string; readonly volumeRef: string }>) | undefined
  readonly advisoryRunner?: ((input: {
    readonly origin: string
    readonly workspaceId: string
    readonly projectId: string
    readonly volumeRef: string
    readonly sessionToken: string
    readonly modelId: string
    readonly backend?: string | undefined
    readonly device?: 'auto' | 'gpu' | 'cpu' | undefined
    readonly advisoryCacheKey: string
  }) => Promise<{
    readonly modelId: string
    readonly modelDisplayName: string
    readonly backend: string
    readonly deviceUsed: string
    readonly segmentationRef: string
    readonly surfaces: readonly MedicalSpatialClinicalAiAdvisorySurface[]
  }>) | undefined
  readonly simulatedPythonWorkerAvailable?: boolean | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly now?: (() => Date) | undefined
}

export interface RuntimeMedicalSpatialHandle {
  getStatus(actor: ActorContext): Promise<MedicalSpatialStatusResponse>
  createResearchSession(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly request?: MedicalSpatialCreateSessionRequest | undefined
  }): Promise<MedicalSpatialSessionResponse>
  createClinicalStudySession(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
  }): Promise<MedicalSpatialSessionResponse>
  handoffClinicalStudyToResearch?(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
    readonly title?: string | undefined
  }): Promise<MedicalSpatialStudyResearchHandoffResponse>
  getClinicalStudyAiAdvisory?(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
    readonly modelId?: string | undefined
  }): Promise<MedicalSpatialClinicalAiAdvisoryResponse>
  runClinicalStudyAiAdvisory?(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
    readonly request?: MedicalSpatialClinicalAiAdvisoryRequest | undefined
  }): Promise<MedicalSpatialClinicalAiAdvisoryResponse>
  renewLease(input: {
    readonly actor: ActorContext
    readonly leaseId: string
  }): MedicalSpatialRenewLeaseResponse
  releaseLease(input: {
    readonly actor: ActorContext
    readonly leaseId: string
  }): MedicalSpatialReleaseLeaseResponse
  shutdown(): Promise<void>
}

export type RuntimeVoiceConfig = ServerVoiceConfig
