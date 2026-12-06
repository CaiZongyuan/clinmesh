import {
  acquireWebResponseSchema,
  evidenceRecordSchema,
  listEvidenceRecordsResponseSchema,
  listLlmWikiResponseSchema,
  listResearchPapersResponseSchema,
  listResearchTopicsResponseSchema,
  llmWikiPageSchema,
  offlineKnowledgeCandidateDraftSchema,
  researchPaperSchema,
  researchSourceConfigSchema,
  researchTopicSchema,
  syncResearchTopicResponseSchema,
  unifiedResearchSearchResultSchema,
  type AcademicApiSourceKind,
  type AcquireWebRequest,
  type AcquireWebResponse,
  type CreateEvidenceRecordRequest,
  type CreateResearchTopicRequest,
  type EvidenceRecord,
  type LlmWikiPage,
  type LlmWikiSearchHit,
  type OfflineKnowledgeCandidateDraft,
  type ResearchPaper,
  type ResearchReadingStatus,
  type ResearchSourceConfig,
  type ResearchTopic,
  type SaveResearchPaperRequest,
  type SyncResearchTopicResponse,
  type UnifiedResearchSearchResult,
  type UpdateEvidenceRecordRequest,
  type UpdatePaperStatusRequest,
  type UpdateResearchSourceConfigRequest,
  type UpdateResearchTopicRequest,
  type UpsertLlmWikiPageRequest,
} from '@clinmesh/contracts/research'
import { z } from 'zod'
import { resolveApiPath } from '../../shell/api-client.ts'

export class ResearchApiError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: unknown

  constructor(code: string, message: string, status: number, details?: unknown) {
    super(message)
    this.name = 'ResearchApiError'
    this.code = code
    this.status = status
    this.details = details
  }
}

const apiErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
    details: z.unknown().optional(),
  }).optional(),
})

export async function requestResearchJson<T>(
  input: string,
  init: RequestInit | undefined,
  schema: z.ZodType<T>,
): Promise<T> {
  const response = await fetch(resolveApiPath(input), {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  })
  const text = await response.text()
  let parsedJson: unknown = {}
  if (text.length > 0) {
    try {
      parsedJson = JSON.parse(text)
    } catch {
      if (!response.ok) {
        throw new ResearchApiError(
          `HTTP_${response.status}`,
          `请求失败（HTTP ${response.status}）`,
          response.status,
        )
      }
      throw new ResearchApiError(
        'INVALID_JSON_RESPONSE',
        '服务端返回了无法解析的 JSON 响应。',
        response.status,
      )
    }
  }
  if (!response.ok) {
    const parsedErr = apiErrorEnvelopeSchema.safeParse(parsedJson)
    const errObj = parsedErr.success ? parsedErr.data.error : undefined
    throw new ResearchApiError(
      errObj?.code ?? `HTTP_${response.status}`,
      errObj?.message ?? `请求失败（HTTP ${response.status}）`,
      response.status,
      errObj?.details,
    )
  }
  return schema.parse(parsedJson)
}

export function searchUnifiedResearch(
  params: {
    readonly q: string
    readonly sources?: readonly AcademicApiSourceKind[]
    readonly includeExternal?: boolean
    readonly includeSaved?: boolean
    readonly includeGuidelines?: boolean
    readonly limit?: number
  },
  signal?: AbortSignal,
): Promise<UnifiedResearchSearchResult> {
  const qs = new URLSearchParams()
  qs.set('q', params.q)
  if (params.sources && params.sources.length > 0) qs.set('sources', params.sources.join(','))
  if (params.includeExternal === false) qs.set('includeExternal', 'false')
  if (params.includeSaved === false) qs.set('includeSaved', 'false')
  if (params.includeGuidelines === false) qs.set('includeGuidelines', 'false')
  if (params.limit !== undefined) qs.set('limit', String(params.limit))
  return requestResearchJson(
    `/api/research/v1/search?${qs.toString()}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    unifiedResearchSearchResultSchema,
  )
}

export function listResearchTopics(signal?: AbortSignal): Promise<{ topics: ResearchTopic[] }> {
  return requestResearchJson(
    '/api/research/v1/topics',
    { method: 'GET', ...(signal ? { signal } : {}) },
    listResearchTopicsResponseSchema,
  )
}

export function createResearchTopic(input: CreateResearchTopicRequest): Promise<ResearchTopic> {
  return requestResearchJson(
    '/api/research/v1/topics',
    { method: 'POST', body: JSON.stringify(input) },
    researchTopicSchema,
  )
}

export function updateResearchTopic(
  topicId: string,
  input: UpdateResearchTopicRequest,
): Promise<ResearchTopic> {
  return requestResearchJson(
    `/api/research/v1/topics/${encodeURIComponent(topicId)}`,
    { method: 'PATCH', body: JSON.stringify(input) },
    researchTopicSchema,
  )
}

export function deleteResearchTopic(topicId: string): Promise<{ deleted: true; topicId: string }> {
  return requestResearchJson(
    `/api/research/v1/topics/${encodeURIComponent(topicId)}`,
    { method: 'DELETE' },
    z.object({ deleted: z.literal(true), topicId: z.string() }),
  )
}

export function syncResearchTopic(topicId: string): Promise<SyncResearchTopicResponse> {
  return requestResearchJson(
    `/api/research/v1/topics/${encodeURIComponent(topicId)}/sync`,
    { method: 'POST', body: JSON.stringify({}) },
    syncResearchTopicResponseSchema,
  )
}

export function listResearchPapers(
  filter?: {
    readonly topicId?: string
    readonly readingStatus?: ResearchReadingStatus
    readonly q?: string
    readonly limit?: number
  },
  signal?: AbortSignal,
): Promise<{ papers: ResearchPaper[] }> {
  const qs = new URLSearchParams()
  if (filter?.topicId) qs.set('topicId', filter.topicId)
  if (filter?.readingStatus) qs.set('readingStatus', filter.readingStatus)
  if (filter?.q) qs.set('q', filter.q)
  if (filter?.limit !== undefined) qs.set('limit', String(filter.limit))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return requestResearchJson(
    `/api/research/v1/papers${suffix}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    listResearchPapersResponseSchema,
  )
}

export function saveResearchPaper(
  input: SaveResearchPaperRequest,
): Promise<{ paper: ResearchPaper; action: 'inserted' | 'updated' | 'deduplicated' }> {
  return requestResearchJson(
    '/api/research/v1/papers',
    { method: 'POST', body: JSON.stringify(input) },
    z.object({
      paper: researchPaperSchema,
      action: z.enum(['inserted', 'updated', 'deduplicated']),
    }),
  )
}

export function updateResearchPaperStatus(
  paperId: string,
  input: UpdatePaperStatusRequest,
): Promise<ResearchPaper> {
  return requestResearchJson(
    `/api/research/v1/papers/${encodeURIComponent(paperId)}/status`,
    { method: 'PATCH', body: JSON.stringify(input) },
    researchPaperSchema,
  )
}

export function acquireResearchWebDocument(input: AcquireWebRequest): Promise<AcquireWebResponse> {
  return requestResearchJson(
    '/api/research/v1/acquire/web',
    { method: 'POST', body: JSON.stringify(input) },
    acquireWebResponseSchema,
  )
}

export function listEvidenceRecords(
  filter?: {
    readonly paperId?: string
    readonly reviewStatus?: 'draft' | 'reviewed' | 'rejected'
    readonly q?: string
  },
  signal?: AbortSignal,
): Promise<{ evidence: EvidenceRecord[]; clinicalFirewallNotice: 'exploratory-research-only' }> {
  const qs = new URLSearchParams()
  if (filter?.paperId) qs.set('paperId', filter.paperId)
  if (filter?.reviewStatus) qs.set('reviewStatus', filter.reviewStatus)
  if (filter?.q) qs.set('q', filter.q)
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return requestResearchJson(
    `/api/research/v1/evidence${suffix}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    listEvidenceRecordsResponseSchema,
  )
}

export function createEvidenceRecord(input: CreateEvidenceRecordRequest): Promise<EvidenceRecord> {
  return requestResearchJson(
    '/api/research/v1/evidence',
    { method: 'POST', body: JSON.stringify(input) },
    evidenceRecordSchema,
  )
}

export function updateEvidenceRecord(
  evidenceId: string,
  input: UpdateEvidenceRecordRequest,
): Promise<EvidenceRecord> {
  return requestResearchJson(
    `/api/research/v1/evidence/${encodeURIComponent(evidenceId)}`,
    { method: 'PATCH', body: JSON.stringify(input) },
    evidenceRecordSchema,
  )
}

export function exportOfflineKnowledgeCandidateDraft(
  evidenceId: string,
): Promise<OfflineKnowledgeCandidateDraft> {
  return requestResearchJson(
    `/api/research/v1/evidence/${encodeURIComponent(evidenceId)}/offline-candidate-draft`,
    { method: 'GET' },
    offlineKnowledgeCandidateDraftSchema,
  )
}

export function listLlmWikiPages(
  query?: string,
  signal?: AbortSignal,
): Promise<{
  pages: LlmWikiPage[]
  hits?: LlmWikiSearchHit[] | undefined
  clinicalFirewallNotice: 'exploratory-research-only'
}> {
  const qs = query && query.trim().length > 0 ? `?q=${encodeURIComponent(query.trim())}` : ''
  return requestResearchJson(
    `/api/research/v1/wiki${qs}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    listLlmWikiResponseSchema,
  )
}

export function upsertLlmWikiPage(
  slug: string,
  input: UpsertLlmWikiPageRequest,
): Promise<LlmWikiPage> {
  return requestResearchJson(
    `/api/research/v1/wiki/${encodeURIComponent(slug)}`,
    { method: 'PUT', body: JSON.stringify(input) },
    llmWikiPageSchema,
  )
}

export function getResearchSourceConfig(signal?: AbortSignal): Promise<ResearchSourceConfig> {
  return requestResearchJson(
    '/api/research/v1/sources/config',
    { method: 'GET', ...(signal ? { signal } : {}) },
    researchSourceConfigSchema,
  )
}

export function updateResearchSourceConfig(
  input: UpdateResearchSourceConfigRequest,
): Promise<ResearchSourceConfig> {
  return requestResearchJson(
    '/api/research/v1/sources/config',
    { method: 'PUT', body: JSON.stringify(input) },
    researchSourceConfigSchema,
  )
}
