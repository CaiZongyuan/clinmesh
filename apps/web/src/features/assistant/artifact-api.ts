import {
  artifactMutationResponseSchema,
  getArtifactDetailResponseSchema,
  getArtifactVersionResponseSchema,
  listArtifactVersionsResponseSchema,
  listArtifactsResponseSchema,
  widgetContentResponseSchema,
  type ArtifactKind,
  type PromoteWidgetToArtifactRequest,
  type RestoreArtifactVersionRequest,
} from '@clinmesh/contracts/artifacts'
import { apiGet, apiMutation } from '../../shell/api-client.ts'

export function getSessionWidgetContent(
  sessionId: string,
  callId: string,
  signal?: AbortSignal,
) {
  return apiGet(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/widgets/${encodeURIComponent(callId)}`,
    widgetContentResponseSchema,
    signal,
  )
}

export function listArtifacts(
  params: {
    encounterId?: string | null | undefined
    caseId?: string | null | undefined
    kind?: ArtifactKind | undefined
    search?: string | undefined
    limit?: number | undefined
    cursor?: string | undefined
  } = {},
  signal?: AbortSignal,
) {
  const searchParams = new URLSearchParams()
  if (params.encounterId !== undefined) {
    searchParams.set('encounterId', params.encounterId ?? '__none__')
  }
  if (params.caseId !== undefined) {
    searchParams.set('caseId', params.caseId ?? '__none__')
  }
  if (params.kind !== undefined) {
    searchParams.set('kind', params.kind)
  }
  if (params.search !== undefined && params.search.trim().length > 0) {
    searchParams.set('search', params.search.trim())
  }
  if (params.limit !== undefined) {
    searchParams.set('limit', String(params.limit))
  }
  if (params.cursor !== undefined) {
    searchParams.set('cursor', params.cursor)
  }
  const qs = searchParams.toString()
  return apiGet(
    `/api/artifacts${qs.length > 0 ? `?${qs}` : ''}`,
    listArtifactsResponseSchema,
    signal,
  )
}

export function getArtifactDetail(artifactId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/artifacts/${encodeURIComponent(artifactId)}`,
    getArtifactDetailResponseSchema,
    signal,
  )
}

export function listArtifactVersions(
  artifactId: string,
  options?: {
    limit?: number | undefined
    cursor?: string | undefined
    offset?: number | undefined
    signal?: AbortSignal | undefined
  },
) {
  const searchParams = new URLSearchParams()
  if (options?.limit !== undefined) {
    searchParams.set('limit', String(options.limit))
  }
  if (options?.cursor !== undefined) {
    searchParams.set('cursor', options.cursor)
  }
  if (options?.offset !== undefined) {
    searchParams.set('offset', String(options.offset))
  }
  const qs = searchParams.toString()
  return apiGet(
    `/api/artifacts/${encodeURIComponent(artifactId)}/versions${qs.length > 0 ? `?${qs}` : ''}`,
    listArtifactVersionsResponseSchema,
    options?.signal,
  )
}

export function getArtifactVersion(
  artifactId: string,
  versionId: string,
  signal?: AbortSignal,
) {
  return apiGet(
    `/api/artifacts/${encodeURIComponent(artifactId)}/versions/${encodeURIComponent(versionId)}`,
    getArtifactVersionResponseSchema,
    signal,
  )
}

export function promoteWidgetToArtifact(input: PromoteWidgetToArtifactRequest) {
  return apiMutation(
    '/api/artifacts/from-widget',
    artifactMutationResponseSchema,
    input,
  )
}

export function restoreArtifactVersion(
  artifactId: string,
  versionId: string,
  input: RestoreArtifactVersionRequest,
) {
  return apiMutation(
    `/api/artifacts/${encodeURIComponent(artifactId)}/versions/${encodeURIComponent(versionId)}/restore`,
    artifactMutationResponseSchema,
    input,
  )
}
