import { apiGet, apiMutation } from '../../shell/api-client.ts'
import {
  assemblyProfileUpdateResultSchema,
  assemblyProfileViewSchema,
  assemblyRestartResultSchema,
  capabilityMatrixResponseSchema,
  catalogAssetsResponseSchema,
  catalogSyncResponseSchema,
  deploymentPolicyResponseSchema,
  healthResponseSchema,
  installedPackRecordSchema,
  packListViewSchema,
  packRollbackResponseSchema,
  packSwitchResponseSchema,
  packVerificationReportSchema,
  redactedRemoteViewSchema,
  remoteDeleteResponseSchema,
  remotePacksResponseSchema,
  remotePushResponseSchema,
  remotesListResponseSchema,
  remoteTestResultSchema,
  updateDeploymentPolicyResponseSchema,
  type AssemblyProfileUpdateResult,
  type AssemblyProfileView,
  type AssemblyRestartResult,
  type CapabilityMatrixResponse,
  type CatalogAssetRecord,
  type ClinMeshModuleId,
  type DeploymentPolicyResponse,
  type DiscoveredPackRecord,
  type InstalledPackRecord,
  type PackKind,
  type PackListView,
  type PackVerificationReport,
  type RedactedRemoteView,
  type RemotePushResponse,
  type RemoteTestResult,
  type RemoteUpsertInput,
  type UpdateDeploymentPolicyRequest,
  type UpdateDeploymentPolicyResponse,
} from './schemas.ts'

export const dataGovernanceQueryKeys = {
  all: ['data-governance'] as const,
  assemblyProfile: ['data-governance', 'assembly-profile'] as const,
  deploymentPolicy: ['data-governance', 'deployment-policy'] as const,
  capabilities: ['runtime', 'capabilities'] as const,
  packs: (scope?: string) => ['data-governance', 'packs', scope ?? 'all'] as const,
  catalogAssets: ['data-governance', 'catalog-assets'] as const,
  remotes: ['data-governance', 'remotes'] as const,
  remotePacks: (remoteId: string) => ['data-governance', 'remote-packs', remoteId] as const,
} as const

export function getAssemblyProfile(signal?: AbortSignal): Promise<AssemblyProfileView> {
  return apiGet('/api/assembly/v1/profile', assemblyProfileViewSchema, signal)
}

export function getDeploymentPolicy(signal?: AbortSignal): Promise<DeploymentPolicyResponse> {
  return apiGet('/api/his/v1/admin/deployment-policy', deploymentPolicyResponseSchema, signal)
}

export function updateDeploymentPolicy(
  input: UpdateDeploymentPolicyRequest,
  idempotencyKey: string,
): Promise<UpdateDeploymentPolicyResponse> {
  return apiMutation(
    '/api/his/v1/admin/deployment-policy',
    updateDeploymentPolicyResponseSchema,
    input,
    {
      method: 'PUT',
      idempotencyKey,
    },
  )
}

export function getRuntimeCapabilitiesMatrix(signal?: AbortSignal): Promise<CapabilityMatrixResponse> {
  return apiGet('/api/assembly/v1/capabilities', capabilityMatrixResponseSchema, signal)
}

export function updateAssemblyProfile(input: {
  readonly enabledModules: readonly ClinMeshModuleId[]
  readonly activatedPacks?: {
    readonly environmentBundle?: string
    readonly hospitalConfig?: string
    readonly reference?: string
    readonly knowledge?: string
    readonly casePacks?: readonly string[]
    readonly datasetPackages?: readonly string[]
  }
}): Promise<AssemblyProfileUpdateResult> {
  return apiMutation('/api/assembly/v1/profile', assemblyProfileUpdateResultSchema, input, {
    method: 'PUT',
  })
}

export function requestAssemblyRestart(): Promise<AssemblyRestartResult> {
  return apiMutation('/api/assembly/v1/restart', assemblyRestartResultSchema, {})
}

export function checkServerHealth(signal?: AbortSignal) {
  return apiGet('/api/health', healthResponseSchema, signal)
}

export function getDataPacks(
  params?: { readonly scope?: string; readonly packKind?: PackKind },
  signal?: AbortSignal,
): Promise<PackListView> {
  const search = new URLSearchParams()
  if (params?.scope !== undefined && params.scope.length > 0) search.set('scope', params.scope)
  if (params?.packKind !== undefined) search.set('packKind', params.packKind)
  const suffix = search.size > 0 ? `?${search.toString()}` : ''
  return apiGet(`/api/data/v1/packs${suffix}`, packListViewSchema, signal)
}

export async function getCatalogAssets(signal?: AbortSignal): Promise<CatalogAssetRecord[]> {
  const result = await apiGet('/api/data/v1/catalog/assets', catalogAssetsResponseSchema, signal)
  return result.items
}

export function syncCatalog() {
  return apiMutation('/api/data/v1/catalog/sync', catalogSyncResponseSchema, {})
}

export function verifyDataPack(input: {
  readonly packId: string
  readonly version: string
  readonly verifyMediaBlobs?: boolean
}): Promise<PackVerificationReport> {
  return apiMutation('/api/data/v1/packs/verify', packVerificationReportSchema, input)
}

export function switchDataPack(input: {
  readonly scope: string
  readonly packKind: PackKind
  readonly packId: string
  readonly version: string
  readonly notes?: string
}) {
  return apiMutation('/api/data/v1/packs/switch', packSwitchResponseSchema, input)
}

export function rollbackDataPack(input: {
  readonly scope: string
  readonly packKind: PackKind
  readonly packId: string
  readonly targetVersion?: string
  readonly notes?: string
}) {
  return apiMutation('/api/data/v1/packs/rollback', packRollbackResponseSchema, input)
}

export async function listArtifactRemotes(signal?: AbortSignal): Promise<RedactedRemoteView[]> {
  const result = await apiGet('/api/data/v1/remotes', remotesListResponseSchema, signal)
  return result.items
}

export function upsertArtifactRemote(input: RemoteUpsertInput): Promise<RedactedRemoteView> {
  return apiMutation('/api/data/v1/remotes', redactedRemoteViewSchema, input)
}

export function deleteArtifactRemote(remoteId: string) {
  return apiMutation(
    `/api/data/v1/remotes/${encodeURIComponent(remoteId)}`,
    remoteDeleteResponseSchema,
    {},
    { method: 'DELETE' },
  )
}

export function testArtifactRemote(remoteId: string): Promise<RemoteTestResult> {
  return apiMutation(
    `/api/data/v1/remotes/${encodeURIComponent(remoteId)}/test`,
    remoteTestResultSchema,
    {},
  )
}

export async function discoverRemotePacks(
  remoteId: string,
  signal?: AbortSignal,
): Promise<DiscoveredPackRecord[]> {
  const result = await apiGet(
    `/api/data/v1/remotes/${encodeURIComponent(remoteId)}/packs`,
    remotePacksResponseSchema,
    signal,
  )
  return result.items
}

export function pushPackToRemote(
  remoteId: string,
  input: { readonly packId: string; readonly version: string },
): Promise<RemotePushResponse> {
  return apiMutation(
    `/api/data/v1/remotes/${encodeURIComponent(remoteId)}/push`,
    remotePushResponseSchema,
    input,
  )
}

export function pullPackFromRemote(
  remoteId: string,
  input: { readonly packId: string; readonly version: string; readonly downloadMedia?: boolean },
): Promise<InstalledPackRecord> {
  return apiMutation(
    `/api/data/v1/remotes/${encodeURIComponent(remoteId)}/pull`,
    installedPackRecordSchema,
    input,
  )
}
