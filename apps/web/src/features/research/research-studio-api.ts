import {
  listAnalyticsDatasetsResponseSchema,
  type ListAnalyticsDatasetsResponse,
} from '@clinmesh/contracts/analytics'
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
import { requestResearchJson } from './api.ts'

export function listStudioAvailableDatasets(signal?: AbortSignal): Promise<ListAnalyticsDatasetsResponse> {
  return requestResearchJson(
    '/api/analytics/v1/datasets',
    { method: 'GET', ...(signal ? { signal } : {}) },
    listAnalyticsDatasetsResponseSchema,
  )
}

export function listResearchProjects(signal?: AbortSignal): Promise<ListResearchProjectsResponse> {
  return requestResearchJson(
    '/api/research/v1/projects',
    { method: 'GET', ...(signal ? { signal } : {}) },
    listResearchProjectsResponseSchema,
  )
}

export function getResearchProjectDetail(
  projectId: string,
  signal?: AbortSignal,
): Promise<ResearchProjectDetailResponse> {
  return requestResearchJson(
    `/api/research/v1/projects/${encodeURIComponent(projectId)}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    researchProjectDetailResponseSchema,
  )
}

export function createResearchProject(
  input: CreateResearchProjectRequest,
): Promise<ResearchProject> {
  return requestResearchJson(
    '/api/research/v1/projects',
    { method: 'POST', body: JSON.stringify(input) },
    researchProjectSchema,
  )
}

export function updateResearchProject(
  projectId: string,
  input: UpdateResearchProjectRequest,
): Promise<ResearchProject> {
  return requestResearchJson(
    `/api/research/v1/projects/${encodeURIComponent(projectId)}`,
    { method: 'PATCH', body: JSON.stringify(input) },
    researchProjectSchema,
  )
}

export function deleteResearchProject(
  projectId: string,
): Promise<{ deleted: true; projectId: string; clinicalFirewallNotice: 'exploratory-research-only' }> {
  return requestResearchJson(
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
  return requestResearchJson(
    `/api/research/v1/projects/${encodeURIComponent(projectId)}/feasibility`,
    { method: 'POST', body: JSON.stringify(input) },
    studyFeasibilityReportSchema,
  )
}

export function listResearchExperiments(
  projectId: string,
  signal?: AbortSignal,
): Promise<ListResearchExperimentsResponse> {
  return requestResearchJson(
    `/api/research/v1/projects/${encodeURIComponent(projectId)}/experiments`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    listResearchExperimentsResponseSchema,
  )
}

export function createResearchExperiment(
  projectId: string,
  input: CreateResearchExperimentRequest,
): Promise<ResearchExperiment> {
  return requestResearchJson(
    `/api/research/v1/projects/${encodeURIComponent(projectId)}/experiments`,
    { method: 'POST', body: JSON.stringify(input) },
    researchExperimentSchema,
  )
}

export function verifyAndBundleResearchExperiment(
  experimentId: string,
  input: VerifyAndBundleExperimentRequest = {},
): Promise<VerifyAndBundleExperimentResponse> {
  return requestResearchJson(
    `/api/research/v1/experiments/${encodeURIComponent(experimentId)}/verify-and-bundle`,
    { method: 'POST', body: JSON.stringify(input) },
    verifyAndBundleExperimentResponseSchema,
  )
}

export function getResearchExperimentBundle(
  experimentId: string,
  signal?: AbortSignal,
): Promise<ResearchBundleArchiveResponse> {
  return requestResearchJson(
    `/api/research/v1/experiments/${encodeURIComponent(experimentId)}/bundle`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    researchBundleArchiveResponseSchema,
  )
}

export function handoffResearchAppDraft(
  experimentId: string,
): Promise<ResearchAppDraftHandoffResponse> {
  return requestResearchJson(
    `/api/research/v1/experiments/${encodeURIComponent(experimentId)}/handoff/app-draft`,
    { method: 'POST', body: JSON.stringify({}) },
    researchAppDraftHandoffResponseSchema,
  )
}

export function handoffResearchOpenArtifact(
  experimentId: string,
): Promise<ResearchOpenArtifactHandoffResponse> {
  return requestResearchJson(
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
  return requestResearchJson(
    `/api/research/v1/models${suffix}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    listResearchModelsResponseSchema,
  )
}

export function registerResearchModel(
  input: RegisterResearchModelRequest,
): Promise<ResearchModelRegistryEntry> {
  return requestResearchJson(
    '/api/research/v1/models',
    { method: 'POST', body: JSON.stringify(input) },
    researchModelRegistryEntrySchema,
  )
}
