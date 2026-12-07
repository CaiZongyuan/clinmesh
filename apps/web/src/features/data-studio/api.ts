import {
  analyticalBatchQueryRequestSchema,
  analyticalBatchQueryResponseSchema,
  listAnalyticsDatasetsResponseSchema,
  materializeSyntheticBenchmarkResponseSchema,
  mosaicQueryResponseSchema,
  perspectiveVirtualResponseSchema,
  type ListAnalyticsDatasetsResponse,
  type MaterializeSyntheticBenchmarkRequest,
  type MaterializeSyntheticBenchmarkResponse,
  type MosaicQueryRequest,
  type MosaicQueryResponse,
  type PerspectiveVirtualRequest,
  type PerspectiveVirtualResponse,
} from '@clinmesh/contracts/analytics'
import type { AnalyticalBatchQueryResponse } from '@clinmesh/contracts/applications'
import {
  trajectoryDetailSchema,
  trajectoryListResponseSchema,
  type ExportTrajectoryRequest,
  type TrajectoryDetail,
  type TrajectoryListResponse,
} from '@clinmesh/contracts/clinical-trajectory'
import {
  cancelComputeJobResponseSchema,
  computeJobLogBatchSchema,
  computeProvidersResponseSchema,
  getComputeJobResponseSchema,
  listComputeJobsResponseSchema,
  publishComputeJobResponseSchema,
  submitComputeJobResponseSchema,
  type CancelComputeJobResponse,
  type ComputeJobLogBatch,
  type ComputeLogStream,
  type ComputeProvidersResponse,
  type GetComputeJobResponse,
  type ListComputeJobsResponse,
  type PublishComputeJobResponse,
  type SubmitComputeJobRequest,
  type SubmitComputeJobResponse,
} from '@clinmesh/contracts/compute-job'
import {
  clinMeshAssetManifestSchema,
  type AssetCategory,
  type DataClassification,
} from '@clinmesh/contracts/data-foundation'
import {
  workspacePolicyConfigSchema,
  workspacePolicyResponseSchema,
  type DataNature,
  type PolicyEnforcementMode,
  type WorkspacePolicyConfig,
  type WorkspacePolicyResponse,
} from '@clinmesh/contracts/data-policy'
import {
  dataSourceConfigSchema,
  dataSourceListResponseSchema,
  dataSourceSyncResultSchema,
  datasetProfileReportSchema,
  deleteDataSourceResponseSchema,
  type DataSourceConfig,
  type DataSourceListResponse,
  type DataSourceSyncRequest,
  type DataSourceSyncResult,
  type DatasetProfileReport,
  type DeleteDataSourceResponse,
  type ProfileAssetRequest,
  type UpsertDataSourceRequest,
} from '@clinmesh/contracts/data-sources'
import {
  patientRecordListResponseSchema,
  patientRecordSnapshotDetailSchema,
  type ExportPatientRecordRequest,
  type PatientRecordListResponse,
  type PatientRecordSnapshotDetail,
} from '@clinmesh/contracts/patient-record'
import { z } from 'zod'
import { resolveApiPath } from '../../shell/api-client.ts'

export class DataStudioApiError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: unknown

  constructor(code: string, message: string, status: number, details?: unknown) {
    super(message)
    this.name = 'DataStudioApiError'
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

export const dataStudioCatalogAssetSchema = z.object({
  assetId: z.string(),
  version: z.string(),
  manifest: clinMeshAssetManifestSchema,
  registeredAt: z.string(),
})

export type DataStudioCatalogAsset = z.infer<typeof dataStudioCatalogAssetSchema>

export const dataStudioCatalogAssetsResponseSchema = z.object({
  items: z.array(dataStudioCatalogAssetSchema),
  total: z.number().int().nonnegative(),
})

export type DataStudioCatalogAssetsResponse = z.infer<typeof dataStudioCatalogAssetsResponseSchema>

const catalogSyncResponseSchema = z.object({
  registeredCount: z.number().int().nonnegative(),
  assets: z.array(dataStudioCatalogAssetSchema),
  missingRuntimeFiles: z.array(z.string()),
})

async function requestJson<T>(
  path: string,
  init: RequestInit | undefined,
  schema: z.ZodType<T>,
): Promise<T> {
  const method = init?.method ?? 'GET'
  const url = resolveApiPath(path, method)
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      accept: 'application/json',
      ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  })

  const rawText = await response.text()
  let parsedJson: unknown = {}
  if (rawText.trim().length > 0) {
    try {
      parsedJson = JSON.parse(rawText)
    } catch {
      if (!response.ok) {
        throw new DataStudioApiError(
          `HTTP_${response.status}`,
          `Request failed with HTTP ${response.status}`,
          response.status,
        )
      }
      throw new DataStudioApiError(
        'INVALID_JSON_RESPONSE',
        'Server returned unreadable JSON response',
        response.status,
      )
    }
  }

  if (!response.ok) {
    const envelope = apiErrorEnvelopeSchema.safeParse(parsedJson)
    const err = envelope.success ? envelope.data.error : undefined
    throw new DataStudioApiError(
      err?.code ?? `HTTP_${response.status}`,
      err?.message ?? `Request failed with HTTP ${response.status}`,
      response.status,
      err?.details,
    )
  }

  const validated = schema.safeParse(parsedJson)
  if (!validated.success) {
    const issuePreview = validated.error.issues
      .slice(0, 2)
      .map(issue => `${issue.path.join('.') || 'body'}: ${issue.message}`)
      .join('; ')
    throw new DataStudioApiError(
      'SCHEMA_VALIDATION_FAILED',
      `Response contract mismatch: ${issuePreview}`,
      response.status,
    )
  }
  return validated.data
}

export const dataStudioQueryKeys = {
  catalogAssets: (workspaceId: string) => ['data-studio', 'catalog-assets', workspaceId] as const,
  policy: (workspaceId: string) => ['data-studio', 'policy', workspaceId] as const,
  sources: (workspaceId: string) => ['data-studio', 'sources', workspaceId] as const,
  profile: (assetId: string, version?: string) => ['data-studio', 'profile', assetId, version ?? 'latest'] as const,
  clinicalRecords: (workspaceId: string) => ['data-studio', 'clinical-records', workspaceId] as const,
  clinicalRecordDetail: (exportId: string) => ['data-studio', 'clinical-record', exportId] as const,
  trajectories: (workspaceId: string) => ['data-studio', 'trajectories', workspaceId] as const,
  trajectoryDetail: (exportId: string) => ['data-studio', 'trajectory', exportId] as const,
  analyticsDatasets: (workspaceId: string, epoch: string) => ['data-studio', 'analytics-datasets', workspaceId, epoch] as const,
  analyticsInspect: (datasetKey: string) => ['data-studio', 'analytics-inspect', datasetKey] as const,
  analyticsProfile: (datasetKey: string) => ['data-studio', 'analytics-profile', datasetKey] as const,
  computeProviders: (workspaceId: string) => ['data-studio', 'compute-providers', workspaceId] as const,
  computeJobs: (workspaceId: string) => ['data-studio', 'compute-jobs', workspaceId] as const,
  computeJobLogs: (jobId: string, stream: ComputeLogStream) => ['data-studio', 'compute-job-logs', jobId, stream] as const,
}

// ── Analytics Gateway (/api/analytics/v1/*) ─────────────────────────────────

export function listAnalyticsDatasets(signal?: AbortSignal): Promise<ListAnalyticsDatasetsResponse> {
  return requestJson(
    '/api/analytics/v1/datasets',
    { method: 'GET', ...(signal ? { signal } : {}) },
    listAnalyticsDatasetsResponseSchema,
  )
}

export const analyticsDatasetInspectSchema = z.object({
  kind: z.enum(['catalog-asset', 'semantic-model']),
  datasetKey: z.string(),
  title: z.string(),
  description: z.string().optional(),
  nature: z.string(),
  classification: z.string(),
  license: z.string().optional(),
  attribution: z.string().optional(),
  storageFormat: z.string().optional(),
  usagePolicy: z.unknown().optional(),
  columns: z.array(z.object({
    name: z.string(),
    type: z.string(),
    label: z.string().optional(),
  })),
  upstreamLineage: z.array(z.string()).optional(),
  downstreamLineage: z.array(z.string()).optional(),
})
export type AnalyticsDatasetInspect = z.infer<typeof analyticsDatasetInspectSchema>

export function inspectAnalyticsDataset(
  datasetKey: string,
  signal?: AbortSignal,
): Promise<AnalyticsDatasetInspect> {
  return requestJson(
    `/api/analytics/v1/datasets/${encodeURIComponent(datasetKey)}/inspect`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    analyticsDatasetInspectSchema,
  )
}

export function profileAnalyticsDataset(
  datasetKey: string,
  options?: { readonly forceRefresh?: boolean },
  signal?: AbortSignal,
): Promise<DatasetProfileReport> {
  const qs = options?.forceRefresh ? '?forceRefresh=true' : ''
  return requestJson(
    `/api/analytics/v1/datasets/${encodeURIComponent(datasetKey)}/profile${qs}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    datasetProfileReportSchema,
  )
}

export type AnalyticsSemanticBatchRequest = z.input<typeof analyticalBatchQueryRequestSchema>

export function runAnalyticsSemanticBatch(
  body: AnalyticsSemanticBatchRequest,
  signal?: AbortSignal,
): Promise<AnalyticalBatchQueryResponse> {
  return requestJson(
    '/api/analytics/v1/semantic/batch',
    { method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}) },
    analyticalBatchQueryResponseSchema,
  )
}

export function queryPerspectiveVirtual(
  body: PerspectiveVirtualRequest,
  signal?: AbortSignal,
): Promise<PerspectiveVirtualResponse> {
  return requestJson(
    '/api/analytics/v1/perspective/virtual',
    { method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}) },
    perspectiveVirtualResponseSchema,
  )
}

export function queryMosaicSandbox(
  body: MosaicQueryRequest,
  signal?: AbortSignal,
): Promise<MosaicQueryResponse> {
  return requestJson(
    '/api/analytics/v1/mosaic/query',
    { method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}) },
    mosaicQueryResponseSchema,
  )
}

export function materializeSyntheticBenchmarkTable(
  body: Partial<MaterializeSyntheticBenchmarkRequest> = {},
  signal?: AbortSignal,
): Promise<MaterializeSyntheticBenchmarkResponse> {
  return requestJson(
    '/api/analytics/v1/benchmark/synthetic-table',
    { method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}) },
    materializeSyntheticBenchmarkResponseSchema,
  )
}

// ── Data Governance (/api/data/v1/*) ────────────────────────────────────────

export function listCatalogAssets(
  filter?: {
    readonly nature?: DataNature | undefined
    readonly classification?: DataClassification | undefined
    readonly category?: AssetCategory | undefined
    readonly query?: string | undefined
  },
  signal?: AbortSignal,
): Promise<DataStudioCatalogAssetsResponse> {
  const qs = new URLSearchParams()
  if (filter?.nature) qs.set('nature', filter.nature)
  if (filter?.classification) qs.set('classification', filter.classification)
  if (filter?.category) qs.set('category', filter.category)
  if (filter?.query) qs.set('query', filter.query)
  const suffix = qs.size > 0 ? `?${qs.toString()}` : ''
  return requestJson(
    `/api/data/v1/catalog/assets${suffix}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    dataStudioCatalogAssetsResponseSchema,
  )
}

export function syncDataCatalog(): Promise<z.infer<typeof catalogSyncResponseSchema>> {
  return requestJson(
    '/api/data/v1/catalog/sync',
    { method: 'POST', body: JSON.stringify({}) },
    catalogSyncResponseSchema,
  )
}

export function getWorkspaceDataPolicy(
  limit?: number,
  signal?: AbortSignal,
): Promise<WorkspacePolicyResponse> {
  const suffix = limit !== undefined ? `?limit=${limit}` : ''
  return requestJson(
    `/api/data/v1/policy${suffix}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    workspacePolicyResponseSchema,
  )
}

export function updateWorkspaceDataPolicy(
  enforcementMode: PolicyEnforcementMode,
): Promise<WorkspacePolicyConfig> {
  return requestJson(
    '/api/data/v1/policy',
    { method: 'PUT', body: JSON.stringify({ enforcementMode }) },
    workspacePolicyConfigSchema,
  )
}

export function listDataSources(signal?: AbortSignal): Promise<DataSourceListResponse> {
  return requestJson(
    '/api/data/v1/sources',
    { method: 'GET', ...(signal ? { signal } : {}) },
    dataSourceListResponseSchema,
  )
}

export function upsertDataSource(body: UpsertDataSourceRequest): Promise<DataSourceConfig> {
  return requestJson(
    '/api/data/v1/sources',
    { method: 'POST', body: JSON.stringify(body) },
    dataSourceConfigSchema,
  )
}

export function deleteDataSource(sourceId: string): Promise<DeleteDataSourceResponse> {
  return requestJson(
    `/api/data/v1/sources/${encodeURIComponent(sourceId)}`,
    { method: 'DELETE', body: JSON.stringify({}) },
    deleteDataSourceResponseSchema,
  )
}

export function syncDataSource(
  sourceId: string,
  body: DataSourceSyncRequest,
): Promise<DataSourceSyncResult> {
  return requestJson(
    `/api/data/v1/sources/${encodeURIComponent(sourceId)}/sync`,
    { method: 'POST', body: JSON.stringify(body) },
    dataSourceSyncResultSchema,
  )
}

export function getAssetProfile(
  assetId: string,
  version?: string,
  signal?: AbortSignal,
): Promise<DatasetProfileReport> {
  const suffix = version ? `?version=${encodeURIComponent(version)}` : ''
  return requestJson(
    `/api/data/v1/profile/${encodeURIComponent(assetId)}${suffix}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    datasetProfileReportSchema,
  )
}

export function runAssetProfile(
  assetId: string,
  body: ProfileAssetRequest = {},
): Promise<DatasetProfileReport> {
  return requestJson(
    `/api/data/v1/profile/${encodeURIComponent(assetId)}`,
    { method: 'POST', body: JSON.stringify(body) },
    datasetProfileReportSchema,
  )
}

// ── Clinical Data Exports (/api/clinical-data/v1/*) ─────────────────────────

export function listClinicalRecordExports(signal?: AbortSignal): Promise<PatientRecordListResponse> {
  return requestJson(
    '/api/clinical-data/v1/records',
    { method: 'GET', ...(signal ? { signal } : {}) },
    patientRecordListResponseSchema,
  )
}

export function exportClinicalPatientRecord(
  body: ExportPatientRecordRequest,
): Promise<PatientRecordSnapshotDetail> {
  return requestJson(
    '/api/clinical-data/v1/records/export',
    { method: 'POST', body: JSON.stringify(body) },
    patientRecordSnapshotDetailSchema,
  )
}

export function inspectClinicalPatientRecord(
  exportId: string,
  signal?: AbortSignal,
): Promise<PatientRecordSnapshotDetail> {
  return requestJson(
    `/api/clinical-data/v1/records/${encodeURIComponent(exportId)}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    patientRecordSnapshotDetailSchema,
  )
}

export function listCollaborationTrajectories(signal?: AbortSignal): Promise<TrajectoryListResponse> {
  return requestJson(
    '/api/clinical-data/v1/trajectories',
    { method: 'GET', ...(signal ? { signal } : {}) },
    trajectoryListResponseSchema,
  )
}

export function exportCollaborationTrajectory(
  body: ExportTrajectoryRequest,
): Promise<TrajectoryDetail> {
  return requestJson(
    '/api/clinical-data/v1/trajectories/export',
    { method: 'POST', body: JSON.stringify(body) },
    trajectoryDetailSchema,
  )
}

export function inspectCollaborationTrajectory(
  exportId: string,
  signal?: AbortSignal,
): Promise<TrajectoryDetail> {
  return requestJson(
    `/api/clinical-data/v1/trajectories/${encodeURIComponent(exportId)}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    trajectoryDetailSchema,
  )
}

// ── Compute Runtime (/api/compute/v1/*) ─────────────────────────────────────

export function listComputeProviders(signal?: AbortSignal): Promise<ComputeProvidersResponse> {
  return requestJson(
    '/api/compute/v1/providers',
    { method: 'GET', ...(signal ? { signal } : {}) },
    computeProvidersResponseSchema,
  )
}

export function listComputeJobs(
  limit = 50,
  signal?: AbortSignal,
): Promise<ListComputeJobsResponse> {
  return requestJson(
    `/api/compute/v1/jobs?limit=${limit}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    listComputeJobsResponseSchema,
  )
}

export function submitComputeJob(
  body: SubmitComputeJobRequest,
  wait = true,
): Promise<SubmitComputeJobResponse> {
  const qs = wait ? '?wait=true' : ''
  return requestJson(
    `/api/compute/v1/jobs${qs}`,
    { method: 'POST', body: JSON.stringify(body) },
    submitComputeJobResponseSchema,
  )
}

export function getComputeJob(jobId: string, signal?: AbortSignal): Promise<GetComputeJobResponse> {
  return requestJson(
    `/api/compute/v1/jobs/${encodeURIComponent(jobId)}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    getComputeJobResponseSchema,
  )
}

export function getComputeJobLogs(
  jobId: string,
  options?: { readonly cursor?: number; readonly limit?: number; readonly stream?: ComputeLogStream },
  signal?: AbortSignal,
): Promise<ComputeJobLogBatch> {
  const qs = new URLSearchParams()
  if (options?.cursor !== undefined) qs.set('cursor', String(options.cursor))
  if (options?.limit !== undefined) qs.set('limit', String(options.limit))
  if (options?.stream !== undefined) qs.set('stream', options.stream)
  const suffix = qs.size > 0 ? `?${qs.toString()}` : ''
  return requestJson(
    `/api/compute/v1/jobs/${encodeURIComponent(jobId)}/logs${suffix}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    computeJobLogBatchSchema,
  )
}

export function cancelComputeJob(jobId: string): Promise<CancelComputeJobResponse> {
  return requestJson(
    `/api/compute/v1/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST', body: JSON.stringify({}) },
    cancelComputeJobResponseSchema,
  )
}

export function publishComputeJob(
  jobId: string,
  overwriteExisting = false,
): Promise<PublishComputeJobResponse> {
  return requestJson(
    `/api/compute/v1/jobs/${encodeURIComponent(jobId)}/publish`,
    { method: 'POST', body: JSON.stringify({ overwriteExisting }) },
    publishComputeJobResponseSchema,
  )
}
