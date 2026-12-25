import {
  agentActionApproveResponseSchema,
  agentActionListResponseSchema,
  agentActionRejectResponseSchema,
  type AgentActionApproveInput,
  type AgentActionApproveResponse,
  type AgentActionListQuery,
  type AgentActionListResponse,
  type AgentActionRejectInput,
  type AgentActionRejectResponse,
  type AgentActionProposalSubjectKind,
} from '@clinmesh/contracts/agent-actions'
import {
  acknowledgeClinicalDirectiveResponseSchema,
  adoptClinicalChangesetResponseSchema,
  dismissClinicalChangesetResponseSchema,
  restoreClinicalChangesetResponseSchema,
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  readClinicalChangesetResponseSchema,
  recoverClinicalChangesetResponseSchema,
  signClinicalChangesetResponseSchema,
  type AcknowledgeClinicalDirectiveInput,
  type AcknowledgeClinicalDirectiveResponse,
  type AdoptClinicalChangesetInput,
  type AdoptClinicalChangesetResponse,
  type ClinicalChangesetSubjectKind,
  type DismissClinicalChangesetInput,
  type DismissClinicalChangesetResponse,
  type RestoreClinicalChangesetInput,
  type RestoreClinicalChangesetResponse,
  type EditClinicalChangesetInput,
  type EditClinicalChangesetResponse,
  type PreviewClinicalChangesetSignInput,
  type PreviewClinicalChangesetSignResponse,
  type ReadClinicalChangesetResponse,
  type RecoverClinicalChangesetInput,
  type RecoverClinicalChangesetResponse,
  type SignClinicalChangesetInput,
  type SignClinicalChangesetResponse,
} from '@clinmesh/contracts/clinical-proposal'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his'
import { ApiClientError, apiGet, apiMutation } from '../../shell/api-client.ts'

export const clinicalProposalQueryKeys = {
  all: ['clinical-proposal'] as const,
  changeset: (subjectKind: ClinicalChangesetSubjectKind, subjectId: string) =>
    ['clinical-proposal', 'changeset', subjectKind, subjectId] as const,
  subjectActionProposals: (subjectKind: AgentActionProposalSubjectKind, subjectId: string) =>
    ['clinical-proposal', 'action-proposals', subjectKind, subjectId] as const,
} as const

export function readClinicalChangeset(
  subjectKind: ClinicalChangesetSubjectKind,
  subjectId: string,
  signal?: AbortSignal,
): Promise<ReadClinicalChangesetResponse> {
  const params = new URLSearchParams({
    subjectKind,
    subjectId,
  })
  return apiGet(
    `/api/his/v1/clinical-changesets?${params.toString()}`,
    readClinicalChangesetResponseSchema,
    signal,
  )
}

export function editClinicalChangeset(
  input: EditClinicalChangesetInput,
  idempotencyKey: string,
): Promise<EditClinicalChangesetResponse> {
  return apiMutation(
    '/api/his/v1/clinical-changesets/actions/edit',
    editClinicalChangesetResponseSchema,
    { input },
    {
      method: 'POST',
      idempotencyKey,
    },
  )
}

export function adoptClinicalChangeset(
  input: AdoptClinicalChangesetInput,
  idempotencyKey: string,
): Promise<AdoptClinicalChangesetResponse> {
  return apiMutation(
    '/api/his/v1/clinical-changesets/actions/adopt',
    adoptClinicalChangesetResponseSchema,
    { input },
    {
      method: 'POST',
      idempotencyKey,
    },
  )
}

export function dismissClinicalChangeset(
  input: DismissClinicalChangesetInput,
  idempotencyKey: string,
): Promise<DismissClinicalChangesetResponse> {
  return apiMutation(
    '/api/his/v1/clinical-changesets/actions/dismiss',
    dismissClinicalChangesetResponseSchema,
    { input },
    {
      method: 'POST',
      idempotencyKey,
    },
  )
}

export function restoreClinicalChangeset(
  input: RestoreClinicalChangesetInput,
  idempotencyKey: string,
): Promise<RestoreClinicalChangesetResponse> {
  return apiMutation(
    '/api/his/v1/clinical-changesets/actions/restore',
    restoreClinicalChangesetResponseSchema,
    { input },
    {
      method: 'POST',
      idempotencyKey,
    },
  )
}

export function previewClinicalChangesetSign(
  input: PreviewClinicalChangesetSignInput,
): Promise<PreviewClinicalChangesetSignResponse> {
  return apiMutation(
    '/api/his/v1/clinical-changesets/actions/preview-sign',
    previewClinicalChangesetSignResponseSchema,
    { input },
    { method: 'POST' },
  )
}

export async function signClinicalChangeset(
  input: SignClinicalChangesetInput,
  idempotencyKey: string,
  lookup = readSignReceipt,
): Promise<SignClinicalChangesetResponse> {
  try {
    return await apiMutation(
      '/api/his/v1/clinical-changesets/actions/sign',
      signClinicalChangesetResponseSchema,
      { input },
      { method: 'POST', idempotencyKey },
    )
  } catch (error) {
    if (!(error instanceof ApiClientError) || (error.code !== 'NETWORK_ERROR' && error.code !== 'REQUEST_TIMEOUT')) throw error
    const result = await lookup(input, idempotencyKey).catch(() => null)
    if (!result) throw error
    return result
  }
}

export async function readSignReceipt(subject: Pick<SignClinicalChangesetInput, 'subjectKind' | 'subjectId'>, idempotencyKey: string) {
  const operationId = 'clinical-changeset.sign'
  const query = new URLSearchParams({ operationId, idempotencyKey })
  const receipt = await apiGet(`/api/his/v1/command-receipts?${query}`, commandReceiptLookupSchema)
  if (receipt.status !== 'completed' || receipt.operationId !== operationId || receipt.idempotencyKey !== idempotencyKey) return null
  const result = signClinicalChangesetResponseSchema.safeParse(receipt.response)
  if (!result.success || result.data.data.changeset.subjectKind !== subject.subjectKind
    || result.data.data.changeset.subjectId !== subject.subjectId) return null
  return result.data
}

export function recoverClinicalChangeset(
  input: RecoverClinicalChangesetInput,
  idempotencyKey: string,
): Promise<RecoverClinicalChangesetResponse> {
  return apiMutation(
    '/api/his/v1/clinical-changesets/actions/recover',
    recoverClinicalChangesetResponseSchema,
    { input },
    {
      method: 'POST',
      idempotencyKey,
    },
  )
}

export function acknowledgeClinicalDirective(
  input: AcknowledgeClinicalDirectiveInput,
  idempotencyKey: string,
): Promise<AcknowledgeClinicalDirectiveResponse> {
  return apiMutation(
    '/api/his/v1/clinical-changesets/directives/actions/acknowledge',
    acknowledgeClinicalDirectiveResponseSchema,
    { input },
    {
      method: 'POST',
      idempotencyKey,
    },
  )
}

export function listSubjectAgentActionProposals(
  query: Partial<AgentActionListQuery>,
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

export function approveSubjectAgentActionProposals(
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

export function rejectSubjectAgentActionProposal(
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
