import type {
  AgentWriteApprovalReadResponse,
  AgentWriteApprovalUpdateInput,
  AgentWriteApprovalUpdateResponse,
} from '@clinmesh/contracts/agent-actions'
import type { ArtifactRemoteConfig, ClinMeshAssetManifest, ClinMeshPackManifest, PackKind } from '@clinmesh/contracts/data-foundation'
import type {
  ConfirmIntegrationAssessmentInput,
  ConfirmIntegrationAssessmentResponse,
  IntegrationAssessmentStateResponse,
  ProbeIntegrationEndpointInput,
  ProbeIntegrationEndpointResponse,
  ProposeIntegrationAssessmentInput,
  ProposeIntegrationAssessmentResponse,
} from '@clinmesh/contracts/integration-assessment'
import type { ArtifactDistributionPort } from '@clinmesh/data-foundation/distribution'
import type {
  CatalogAssetRecord,
  CatalogContractRecord,
  CatalogPackActivationRecord,
  CatalogValidationRunRecord,
  DataCatalogStore,
  LineageGraph,
} from '@clinmesh/data-foundation/catalog'
import type {
  DataPackManager,
  DiscoveredPackRecord,
  InstalledPackRecord,
  PackVerificationReport,
} from '@clinmesh/data-foundation/packs'
import type { SyncWorkspaceDataCatalogResult } from '@clinmesh/data-foundation/repo-inventory'
import type {
  RedactedRemoteCredential,
  RemoteCredential,
  RemoteCredentialStore,
} from '@clinmesh/data-foundation/secrets'
import type { BlobStorePort } from '@clinmesh/data-foundation/storage'
import {
  createPortToken,
  type ActorContext,
  type AgentWriteApprovalMode,
  type AssemblyChangeDiff,
  type BootRollbackRecord,
  type CapabilityMatrixItem,
  type CapabilityMatrixResponse,
  type CapabilityPluginStatus,
  type CapabilityPortKey,
  type CapabilityProvider,
  type CapabilitySyncStatus,
  type ClinMeshModuleId,
  type DeploymentPolicy,
  type DeploymentPolicyResponse,
  type LastKnownGoodSnapshot,
  type LaunchSignatureMode,
  type RuntimeAssemblyProfile,
  type RuntimeAssemblyStore,
  type UpdateDeploymentPolicyRequest,
  type UpdateDeploymentPolicyResponse,
} from '../../kernel/index.ts'
import {
  DataGovernanceError,
  type AssemblyProfileUpdateRequest,
  type CanonicalModuleDescriptor,
  type CatalogAssetsQuery,
  type PackActivateRequest,
  type PackExportRequest,
  type PackImportRequest,
  type PackListQuery,
  type PackRollbackRequest,
  type PackSwitchRequest,
  type PackVerifyRequest,
  type RemotePullRequest,
  type RemotePushRequest,
  type RemoteUpsertRequest,
} from './domain/schemas.ts'

import type {
  IntegrationProbeEndpointConfig,
  IntegrationProbeEndpointEntry,
} from './infra/integration-endpoint-prober.ts'

export { DataGovernanceError }
export type { IntegrationProbeEndpointConfig, IntegrationProbeEndpointEntry }

export interface AssetInspectionView {
  readonly asset: CatalogAssetRecord
  readonly contracts: readonly CatalogContractRecord[]
  readonly upstreamLineage: LineageGraph
  readonly downstreamLineage: LineageGraph
  readonly validationRuns: readonly CatalogValidationRunRecord[]
  readonly activeScopes: readonly CatalogPackActivationRecord[]
}

export interface AssetSchemaView {
  readonly assetId: string
  readonly version: string
  readonly schemaVersion: CatalogAssetRecord['manifest']['schemaVersion']
  readonly category: CatalogAssetRecord['manifest']['category']
  readonly packKind: CatalogAssetRecord['manifest']['packKind']
  readonly classification: CatalogAssetRecord['manifest']['classification']
  readonly storageFormat: string
  readonly contractSchemaId: string
  readonly contractRef?: string
  readonly columns: ReadonlyArray<CatalogContractRecord['contract']['fields'][number]>
  readonly contracts: ReadonlyArray<{
    readonly contractId: string
    readonly version: string
    readonly title: string
    readonly fields: CatalogContractRecord['contract']['fields']
    readonly qualityRules: CatalogContractRecord['contract']['qualityRules']
  }>
}

export interface RedactedRemoteView {
  readonly remote: ArtifactRemoteConfig
  readonly hasCredentials: boolean
  readonly redactedCredentials?: RedactedRemoteCredential
}

export interface RemoteTestResult {
  readonly ok: boolean
  readonly remoteId: string
  readonly kind: ArtifactRemoteConfig['kind']
  readonly visibility: ArtifactRemoteConfig['visibility']
  readonly packCount?: number
  readonly latencyMs: number
  readonly error?: string
}

export interface PackListView {
  readonly installed: readonly InstalledPackRecord[]
  readonly active: readonly CatalogPackActivationRecord[]
  readonly workspaceDeclarative: ReadonlyArray<{
    readonly packId: string
    readonly version: string
    readonly packKind: 'hospital-config-pack'
    readonly contentHash: string
  }>
}

export interface AssemblyModuleStatusView extends CanonicalModuleDescriptor {
  readonly requiredBy: readonly ClinMeshModuleId[]
  readonly booted: boolean
  readonly enabled: boolean
  readonly installed: boolean
  readonly pendingRestart: boolean
}

export interface AssemblyProfileView {
  readonly activeModules: readonly ClinMeshModuleId[]
  readonly bootedModuleHostModules: readonly ClinMeshModuleId[]
  readonly desiredProfile: RuntimeAssemblyProfile
  readonly capabilityMatrix: readonly CapabilityMatrixItem[]
  readonly deploymentPolicy: DeploymentPolicy
  readonly plugins: readonly CapabilityPluginStatus[]
  readonly launchSignature: LaunchSignatureMode
  readonly pendingRestart: boolean
  readonly restartRequired: boolean
  readonly diff: AssemblyChangeDiff
  readonly lastKnownGood?: LastKnownGoodSnapshot
  readonly lastBootRollback?: BootRollbackRecord
  readonly safeMode: boolean
  readonly safeModeReason?: string
  readonly failedModules: readonly ClinMeshModuleId[]
  readonly lastKnownGoodModules: readonly ClinMeshModuleId[]
  readonly supervisedRestartAvailable: boolean
  readonly modules: readonly AssemblyModuleStatusView[]
  readonly availableModules: readonly CanonicalModuleDescriptor[]
}

export interface AssemblyProfileUpdateResult {
  readonly requiresRestart: boolean
  readonly hotApplicableOnNewEpoch: boolean
  readonly diff: AssemblyChangeDiff
  readonly profile: RuntimeAssemblyProfile
}

export type AssemblyRestartResult =
  | {
      readonly accepted: true
      readonly mode: 'supervised'
    }
  | {
      readonly accepted: false
      readonly mode: 'manual'
      readonly command: string
    }

export type SupervisedRestartHandler = (input: {
  readonly requestedBy: string
  readonly profile: RuntimeAssemblyProfile
}) => Promise<void> | void

export interface ActiveBootStateSyncInput {
  readonly activeProfile: RuntimeAssemblyProfile
  readonly bootedModules: readonly ClinMeshModuleId[]
  readonly safeMode: boolean
  readonly lastBootRollback?: BootRollbackRecord
  readonly safeModeReason?: string
  readonly failedModules?: readonly ClinMeshModuleId[]
  readonly actualPortProviders?: Partial<Record<CapabilityPortKey, CapabilityProvider>>
}

export interface PackExportResult {
  readonly packId: string
  readonly version: string
  readonly packKind: PackKind
  readonly outputDir: string
  readonly manifestSha256: string
  readonly verifiedFileCount: number
}

export interface VerifiedInstalledPackView {
  readonly packId: string
  readonly version: string
  readonly packKind: PackKind
  readonly installDir: string
  readonly bundleDir: string
  readonly payloadDir: string
  readonly manifest: ClinMeshPackManifest
}

export interface RemoteDistributionHostSupport {
  readonly credentialStore: RemoteCredentialStore
  assertWritableLocalRemoteRootDir(rootDir: string): string
  assertContainedPath(candidatePath: string, fieldName: 'packDir' | 'outputDir' | 'bundleDir'): string
  resolveInstalledBundleDir(packId: string, version: string): string | undefined
  resolveHospitalPackSourceDir(packId: string, version: string, storageUri: string): string | undefined
  withTemporaryPackBundle<T>(
    input: {
      readonly sourceDir: string
      readonly packId: string
      readonly version: string
      readonly assetManifest: ClinMeshAssetManifest
    },
    work: (bundleDir: string) => Promise<T>,
  ): Promise<T>
  createRemoteAdapter(remote: ArtifactRemoteConfig): Promise<ArtifactDistributionPort>
  redactCredential(credential: RemoteCredential): RedactedRemoteCredential
}

export interface RemoteDistributionPort {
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

export const REMOTE_DISTRIBUTION_PORT = createPortToken<RemoteDistributionPort>('remote-distribution.service', {
  owner: 'remote-distribution',
  description: 'Optional L2 artifact remote registry and pack push/pull distribution plugin',
})

export interface DataGovernancePort {
  readonly catalog: DataCatalogStore
  readonly blobStore: BlobStorePort
  readonly packManager: DataPackManager
  readonly dataDir: string
  readonly runtimeDataDir: string
  readonly assemblyStore?: RuntimeAssemblyStore | undefined
  readonly remoteHost?: RemoteDistributionHostSupport | undefined
  syncActiveBootState?(state: ActiveBootStateSyncInput): void
  setActualPortProviders?(providers: Partial<Record<CapabilityPortKey, CapabilityProvider>>): void
  syncCatalog(): SyncWorkspaceDataCatalogResult
  listAssets(filter?: CatalogAssetsQuery): CatalogAssetRecord[]
  inspectAsset(assetId: string, version?: string): AssetInspectionView
  getAssetSchema(assetId: string, version?: string): AssetSchemaView
  listPacks(filter?: PackListQuery): Promise<PackListView>
  verifyPack(input: PackVerifyRequest): Promise<PackVerificationReport>
  exportPack(input: PackExportRequest): Promise<PackExportResult>
  importPack(input: PackImportRequest): Promise<InstalledPackRecord>
  resolveVerifiedInstalledPack(packId: string, version: string): Promise<VerifiedInstalledPackView>
  activatePack(actorId: string, input: PackActivateRequest): Promise<{
    readonly activation: CatalogPackActivationRecord
    readonly effectiveFor: 'next-epoch'
  }>
  switchPack(actorId: string, input: PackSwitchRequest): Promise<{
    readonly activated: CatalogPackActivationRecord
    readonly supersededPacks: readonly CatalogPackActivationRecord[]
    readonly effectiveFor: 'next-epoch'
  }>
  rollbackPack(actorId: string, input: PackRollbackRequest): Promise<{
    readonly activation: CatalogPackActivationRecord
    readonly effectiveFor: 'next-epoch'
  }>
  getAssemblyProfile(scope?: { readonly workspaceId: string; readonly epoch: string }): AssemblyProfileView
  getCapabilities(options?: {
    readonly roleCode?: string | undefined
    readonly workspaceId?: string | undefined
    readonly epoch?: string | undefined
  }): CapabilityMatrixResponse
  setPortSyncStatusProvider?(
    provider: ((scope: { readonly workspaceId: string; readonly epoch: string }) => Partial<Record<CapabilityPortKey, CapabilitySyncStatus>>) | undefined,
  ): void
  setLaunchSignatureModeProvider?(
    provider: (() => LaunchSignatureMode) | undefined,
  ): void
  getDeploymentPolicy(): DeploymentPolicyResponse
  updateDeploymentPolicy(
    actor: ActorContext,
    input: UpdateDeploymentPolicyRequest,
    idempotencyKey: string,
  ): UpdateDeploymentPolicyResponse
  getEffectiveAgentWriteApprovalMode(operationId: string): AgentWriteApprovalMode
  getAgentWriteApproval(actor: ActorContext): AgentWriteApprovalReadResponse
  updateAgentWriteApproval(
    actor: ActorContext,
    input: AgentWriteApprovalUpdateInput,
    idempotencyKey: string,
  ): AgentWriteApprovalUpdateResponse
  getIntegrationAssessment(actor: ActorContext): IntegrationAssessmentStateResponse
  proposeIntegrationAssessment(
    actor: ActorContext,
    input: ProposeIntegrationAssessmentInput,
    idempotencyKey: string,
  ): ProposeIntegrationAssessmentResponse
  confirmIntegrationAssessment(
    actor: ActorContext,
    input: ConfirmIntegrationAssessmentInput,
    idempotencyKey: string,
  ): ConfirmIntegrationAssessmentResponse
  probeIntegrationEndpoint(
    actor: ActorContext,
    input: ProbeIntegrationEndpointInput,
    idempotencyKey: string,
  ): Promise<ProbeIntegrationEndpointResponse>
  updateAssemblyProfile(actorId: string, input: AssemblyProfileUpdateRequest): AssemblyProfileUpdateResult
  requestRestart(actorId: string): Promise<AssemblyRestartResult>
  close(): void
}

export const DATA_GOVERNANCE_PORT = createPortToken<DataGovernancePort>('data-governance.service', {
  owner: 'data-governance',
  description: 'Unified data catalog, pack lifecycle, artifact remotes, and Runtime Assembly Profile governance',
})
