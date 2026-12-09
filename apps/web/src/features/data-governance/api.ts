import {
  agentActionApproveResponseSchema,
  agentActionListResponseSchema,
  agentActionRejectResponseSchema,
  agentWriteApprovalReadResponseSchema,
  agentWriteApprovalUpdateResponseSchema,
  type AgentActionApproveInput,
  type AgentActionApproveResponse,
  type AgentActionListQuery,
  type AgentActionListResponse,
  type AgentActionRejectInput,
  type AgentActionRejectResponse,
  type AgentWriteApprovalReadResponse,
  type AgentWriteApprovalUpdateInput,
  type AgentWriteApprovalUpdateResponse,
} from '@clinmesh/contracts/agent-actions'
import { apiGet, apiMutation } from '../../shell/api-client.ts'
import { runtimeCapabilityQueryKeys } from '../../shell/runtime-capabilities.ts'
import {
  assemblyProfileUpdateResultSchema,
  assemblyProfileViewSchema,
  assemblyRestartResultSchema,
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
  agentWriteApproval: ['data-governance', 'agent-write-approval'] as const,
  agentActionProposals: (scope: string) => ['data-governance', 'agent-action-proposals', scope] as const,
  capabilities: runtimeCapabilityQueryKeys.capabilities,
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

export function getAgentWriteApproval(signal?: AbortSignal): Promise<AgentWriteApprovalReadResponse> {
  return apiGet('/api/his/v1/admin/agent-write-approval', agentWriteApprovalReadResponseSchema, signal)
}

export function updateAgentWriteApproval(
  input: AgentWriteApprovalUpdateInput,
  idempotencyKey: string,
): Promise<AgentWriteApprovalUpdateResponse> {
  return apiMutation(
    '/api/his/v1/admin/agent-write-approval',
    agentWriteApprovalUpdateResponseSchema,
    input,
    {
      method: 'PUT',
      idempotencyKey,
    },
  )
}

export function listAgentActionProposals(
  query: Partial<AgentActionListQuery> = {},
  signal?: AbortSignal,
): Promise<AgentActionListResponse> {
  const params = new URLSearchParams()
  if (query.status !== undefined) params.set('status', query.status)
  if (query.operationId !== undefined) params.set('operationId', query.operationId)
  if (query.subjectKind !== undefined) params.set('subjectKind', query.subjectKind)
  if (query.subjectId !== undefined) params.set('subjectId', query.subjectId)
  if (query.patientId !== undefined) params.set('patientId', query.patientId)
  if (query.approvalMode !== undefined) params.set('approvalMode', query.approvalMode)
  if (query.nonPatientOnly === true) params.set('nonPatientOnly', 'true')
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  const suffix = params.size > 0 ? `?${params.toString()}` : ''
  return apiGet(`/api/his/v1/agent-actions/proposals${suffix}`, agentActionListResponseSchema, signal)
}

export function approveAgentActionProposals(
  input: AgentActionApproveInput,
  idempotencyKey: string,
): Promise<AgentActionApproveResponse> {
  return apiMutation(
    '/api/his/v1/agent-actions/proposals/actions/approve',
    agentActionApproveResponseSchema,
    { input },
    {
      method: 'POST',
      idempotencyKey,
    },
  )
}

export function rejectAgentActionProposal(
  input: AgentActionRejectInput,
  idempotencyKey: string,
): Promise<AgentActionRejectResponse> {
  return apiMutation(
    `/api/his/v1/agent-actions/proposals/${encodeURIComponent(input.proposalId)}/actions/reject`,
    agentActionRejectResponseSchema,
    { input: input.decisionNote === undefined ? {} : { decisionNote: input.decisionNote } },
    {
      method: 'POST',
      idempotencyKey,
    },
  )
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
