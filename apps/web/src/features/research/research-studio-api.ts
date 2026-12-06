import {
  listResearchExperimentsResponseSchema,
  listResearchModelsResponseSchema,
  listResearchProjectsResponseSchema,
  researchAppDraftHandoffResponseSchema,
  researchBundleArchiveResponseSchema,
  researchExperimentSchema,
  researchModelRegistryEntrySchema,
  researchOpenArtifactHandoffResponseSchema,
  researchProjectDetailResponseSchema,
  researchProjectSchema,
  studyFeasibilityReportSchema,
  verifyAndBundleExperimentResponseSchema,
  type CheckStudyFeasibilityRequest,
  type CreateResearchExperimentRequest,
  type CreateResearchProjectRequest,
  type ListResearchExperimentsResponse,
  type ListResearchModelsResponse,
  type ListResearchProjectsResponse,
  type RegisterResearchModelRequest,
  type ResearchAppDraftHandoffResponse,
  type ResearchBundleArchiveResponse,
  type ResearchExperiment,
  type ResearchModelRegistryEntry,
  type ResearchModelRegistryStatus,
  type ResearchOpenArtifactHandoffResponse,
  type ResearchProject,
  type ResearchProjectDetailResponse,
  type StudyFeasibilityReport,
  type UpdateResearchProjectRequest,
  type VerifyAndBundleExperimentRequest,
  type VerifyAndBundleExperimentResponse,
} from '@clinmesh/contracts/research-studio'
import { z } from 'zod'
import { ResearchApiError } from './api.ts'

const apiErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
    details: z.unknown().optional(),
  }).optional(),
})

async function requestStudioJson<T>(
  input: string,
  init: RequestInit | undefined,
  schema: z.ZodType<T>,
): Promise<T> {
  const response = await fetch(input, {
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

export function listResearchProjects(signal?: AbortSignal): Promise<ListResearchProjectsResponse> {
  return requestStudioJson(
    '/api/research/v1/projects',
    { method: 'GET', ...(signal ? { signal } : {}) },
    listResearchProjectsResponseSchema,
  )
}

export function getResearchProjectDetail(
  projectId: string,
  signal?: AbortSignal,
): Promise<ResearchProjectDetailResponse> {
  return requestStudioJson(
    `/api/research/v1/projects/${encodeURIComponent(projectId)}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    researchProjectDetailResponseSchema,
  )
}

export function createResearchProject(
  input: CreateResearchProjectRequest,
): Promise<ResearchProject> {
  return requestStudioJson(
    '/api/research/v1/projects',
    { method: 'POST', body: JSON.stringify(input) },
    researchProjectSchema,
  )
}

export function updateResearchProject(
  projectId: string,
  input: UpdateResearchProjectRequest,
): Promise<ResearchProject> {
  return requestStudioJson(
    `/api/research/v1/projects/${encodeURIComponent(projectId)}`,
    { method: 'PATCH', body: JSON.stringify(input) },
    researchProjectSchema,
  )
}

export function deleteResearchProject(
  projectId: string,
): Promise<{ deleted: true; projectId: string; clinicalFirewallNotice: 'exploratory-research-only' }> {
  return requestStudioJson(
    `/api/research/v1/projects/${encodeURIComponent(projectId)}`,
    { method: 'DELETE' },
    z.object({
      deleted: z.literal(true),
      projectId: z.string(),
      clinicalFirewallNotice: z.literal('exploratory-research-only'),
    }),
  )
}

export function checkResearchProjectFeasibility(
  projectId: string,
  input: CheckStudyFeasibilityRequest = {},
): Promise<StudyFeasibilityReport> {
  return requestStudioJson(
    `/api/research/v1/projects/${encodeURIComponent(projectId)}/feasibility`,
    { method: 'POST', body: JSON.stringify(input) },
    studyFeasibilityReportSchema,
  )
}

export function listResearchExperiments(
  projectId: string,
  signal?: AbortSignal,
): Promise<ListResearchExperimentsResponse> {
  return requestStudioJson(
    `/api/research/v1/projects/${encodeURIComponent(projectId)}/experiments`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    listResearchExperimentsResponseSchema,
  )
}

export function createResearchExperiment(
  projectId: string,
  input: CreateResearchExperimentRequest,
): Promise<ResearchExperiment> {
  return requestStudioJson(
    `/api/research/v1/projects/${encodeURIComponent(projectId)}/experiments`,
    { method: 'POST', body: JSON.stringify(input) },
    researchExperimentSchema,
  )
}

export function verifyAndBundleResearchExperiment(
  experimentId: string,
  input: VerifyAndBundleExperimentRequest = {},
): Promise<VerifyAndBundleExperimentResponse> {
  return requestStudioJson(
    `/api/research/v1/experiments/${encodeURIComponent(experimentId)}/verify-and-bundle`,
    { method: 'POST', body: JSON.stringify(input) },
    verifyAndBundleExperimentResponseSchema,
  )
}

export function getResearchExperimentBundle(
  experimentId: string,
  signal?: AbortSignal,
): Promise<ResearchBundleArchiveResponse> {
  return requestStudioJson(
    `/api/research/v1/experiments/${encodeURIComponent(experimentId)}/bundle`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    researchBundleArchiveResponseSchema,
  )
}

export function handoffResearchAppDraft(
  experimentId: string,
): Promise<ResearchAppDraftHandoffResponse> {
  return requestStudioJson(
    `/api/research/v1/experiments/${encodeURIComponent(experimentId)}/handoff/app-draft`,
    { method: 'POST', body: JSON.stringify({}) },
    researchAppDraftHandoffResponseSchema,
  )
}

export function handoffResearchOpenArtifact(
  experimentId: string,
): Promise<ResearchOpenArtifactHandoffResponse> {
  return requestStudioJson(
    `/api/research/v1/experiments/${encodeURIComponent(experimentId)}/handoff/open-artifact`,
    { method: 'POST', body: JSON.stringify({}) },
    researchOpenArtifactHandoffResponseSchema,
  )
}

export function listResearchModels(
  filter?: {
    readonly projectId?: string
    readonly status?: ResearchModelRegistryStatus
  },
  signal?: AbortSignal,
): Promise<ListResearchModelsResponse> {
  const qs = new URLSearchParams()
  if (filter?.projectId) qs.set('projectId', filter.projectId)
  if (filter?.status) qs.set('status', filter.status)
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return requestStudioJson(
    `/api/research/v1/models${suffix}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    listResearchModelsResponseSchema,
  )
}

export function registerResearchModel(
  input: RegisterResearchModelRequest,
): Promise<ResearchModelRegistryEntry> {
  return requestStudioJson(
    '/api/research/v1/models',
    { method: 'POST', body: JSON.stringify(input) },
    researchModelRegistryEntrySchema,
  )
}
