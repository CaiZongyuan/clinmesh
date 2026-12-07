import {
  analyticalBatchQueryResponseSchema,
  appDetailResponseSchema,
  appPackageImportPreflightResponseSchema,
  appPackagePayloadSchema,
  appPlatformAnalyticsResponseSchema,
  appPlatformComputeResponseSchema,
  appPlatformResearchResponseSchema,
  appPlatformRetrievalResponseSchema,
  appSourceExportResponseSchema,
  appTelemetrySummarySchema,
  appValidationReportSchema,
  clinicalPlaybookSummarySchema,
  compileAppTsxResponseSchema,
  type AnalyticalBatchQueryResponse,
  type AnalyticalModelDescriptor,
  type AnalyticalQueryDefinition,
  type AppDetailResponse,
  type AppManifest,
  type AppPackageImportPreflightResponse,
  type AppPackagePayload,
  type AppPlatformAnalyticsRequest,
  type AppPlatformAnalyticsResponse,
  type AppPlatformComputeRequest,
  type AppPlatformComputeResponse,
  type AppPlatformResearchRequest,
  type AppPlatformResearchResponse,
  type AppPlatformRetrievalRequest,
  type AppPlatformRetrievalResponse,
  type AppSourceExportResponse,
  type AppSummary,
  type AppTelemetryEventRequest,
  type AppTelemetrySummary,
  type AppValidationReport,
  type ClinicalPlaybookSummary,
  type CompileAppTsxResponse,
} from '@clinmesh/contracts/applications'
import type { ArtifactSource } from '@clinmesh/contracts/artifacts'
import { analyticalModelDescriptorSchema, appSummarySchema } from '@clinmesh/contracts/applications'
import { z } from 'zod'

const listAppsResponseSchema = z.object({
  apps: z.array(appSummarySchema),
  models: z.array(analyticalModelDescriptorSchema),
  playbooks: z.array(clinicalPlaybookSummarySchema),
})

export class ApplicationsApiError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: unknown

  constructor(code: string, message: string, status: number, details?: unknown) {
    super(message)
    this.name = 'ApplicationsApiError'
    this.code = code
    this.status = status
    this.details = details
  }
}

async function requestJson<T>(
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
  const json = text.length > 0 ? JSON.parse(text) as unknown : {}
  if (!response.ok) {
    const errObj = (json as { error?: { code?: string; message?: string; details?: unknown } })?.error
    throw new ApplicationsApiError(
      errObj?.code ?? `HTTP_${response.status}`,
      errObj?.message ?? `请求失败（HTTP ${response.status}）`,
      response.status,
      errObj?.details,
    )
  }
  return schema.parse(json)
}

export function listClinicalApps(signal?: AbortSignal): Promise<{
  apps: AppSummary[]
  models: AnalyticalModelDescriptor[]
  playbooks: ClinicalPlaybookSummary[]
}> {
  return requestJson('/api/apps/v1/apps', { method: 'GET', ...(signal ? { signal } : {}) }, listAppsResponseSchema)
}

export function getClinicalAppDetail(
  appId: string,
  versionNumber?: number,
  signal?: AbortSignal,
): Promise<AppDetailResponse> {
  const qs = versionNumber !== undefined ? `?version=${versionNumber}` : ''
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}${qs}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    appDetailResponseSchema,
  )
}

export function createClinicalApp(input: {
  title: string
  slug?: string
  specialty?: string
  runtimeMode?: 'host-native' | 'sandbox-tsx'
  manifest?: AppManifest
  sourceFiles?: Record<string, string>
  changeSummary?: string
}): Promise<AppDetailResponse> {
  return requestJson(
    '/api/apps/v1/apps',
    { method: 'POST', body: JSON.stringify(input) },
    appDetailResponseSchema,
  )
}

export function forkClinicalApp(
  sourceAppId: string,
  input: { title?: string; slug?: string } = {},
): Promise<AppDetailResponse> {
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(sourceAppId)}/fork`,
    { method: 'POST', body: JSON.stringify(input) },
    appDetailResponseSchema,
  )
}

export function saveClinicalAppDraft(
  appId: string,
  input: {
    manifest: AppManifest
    sourceFiles?: Record<string, string>
    changeSummary?: string
    authoredByKind?: 'human' | 'agent'
    compileTsx?: boolean
  },
): Promise<AppDetailResponse> {
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}/draft`,
    { method: 'PUT', body: JSON.stringify(input) },
    appDetailResponseSchema,
  )
}

export function validateClinicalAppDraft(
  appId: string,
  override?: { manifest?: AppManifest; sourceFiles?: Record<string, string> },
): Promise<AppValidationReport> {
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}/validate`,
    { method: 'POST', body: JSON.stringify(override ?? {}) },
    appValidationReportSchema,
  )
}

export function compileClinicalAppTsx(input: {
  entryFile?: string
  sourceFiles: Record<string, string>
}): Promise<CompileAppTsxResponse> {
  return requestJson(
    '/api/apps/v1/compile-tsx',
    { method: 'POST', body: JSON.stringify(input) },
    compileAppTsxResponseSchema,
  )
}

export function publishClinicalApp(
  appId: string,
  input: {
    versionNumber?: number
    shareScope: 'personal' | 'workspace'
    allowedRoles?: string[]
  },
): Promise<AppDetailResponse> {
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}/publish`,
    { method: 'POST', body: JSON.stringify(input) },
    appDetailResponseSchema,
  )
}

export function rollbackClinicalApp(
  appId: string,
  input: { targetVersionNumber: number; reason?: string },
): Promise<AppDetailResponse> {
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}/rollback`,
    { method: 'POST', body: JSON.stringify(input) },
    appDetailResponseSchema,
  )
}

export function deleteClinicalApp(appId: string): Promise<{ deleted: true; appId: string }> {
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}`,
    { method: 'DELETE' },
    z.object({ deleted: z.literal(true), appId: z.string() }),
  )
}

export function pinOpenUiToClinicalApp(input: {
  appId: string
  pageId?: string
  title: string
  program: string
  libraryVersion?: string
  sources?: readonly ArtifactSource[]
  sessionId?: string
  callId?: string
}): Promise<AppDetailResponse> {
  return requestJson(
    '/api/apps/v1/pin-openui',
    { method: 'POST', body: JSON.stringify(input) },
    appDetailResponseSchema,
  )
}

export function runBatchAnalyticalQueries(
  input: {
    queries: readonly AnalyticalQueryDefinition[]
    includeProfile?: boolean
    appId?: string
  },
  signal?: AbortSignal,
): Promise<AnalyticalBatchQueryResponse> {
  return requestJson(
    '/api/apps/v1/query/batch',
    { method: 'POST', body: JSON.stringify(input), ...(signal ? { signal } : {}) },
    analyticalBatchQueryResponseSchema,
  )
}

export function executeAppPlatformAnalytics(
  appId: string,
  input: AppPlatformAnalyticsRequest,
  signal?: AbortSignal,
): Promise<AppPlatformAnalyticsResponse> {
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}/platform/analytics`,
    { method: 'POST', body: JSON.stringify(input), ...(signal ? { signal } : {}) },
    appPlatformAnalyticsResponseSchema,
  )
}

export function executeAppPlatformResearch(
  appId: string,
  input: AppPlatformResearchRequest,
  signal?: AbortSignal,
): Promise<AppPlatformResearchResponse> {
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}/platform/research`,
    { method: 'POST', body: JSON.stringify(input), ...(signal ? { signal } : {}) },
    appPlatformResearchResponseSchema,
  )
}

export function executeAppPlatformRetrieval(
  appId: string,
  input: AppPlatformRetrievalRequest,
  signal?: AbortSignal,
): Promise<AppPlatformRetrievalResponse> {
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}/platform/retrieval`,
    { method: 'POST', body: JSON.stringify(input), ...(signal ? { signal } : {}) },
    appPlatformRetrievalResponseSchema,
  )
}

export function executeAppPlatformCompute(
  appId: string,
  input: AppPlatformComputeRequest,
  signal?: AbortSignal,
): Promise<AppPlatformComputeResponse> {
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}/platform/compute`,
    { method: 'POST', body: JSON.stringify(input), ...(signal ? { signal } : {}) },
    appPlatformComputeResponseSchema,
  )
}

export function recordClinicalAppTelemetry(
  appId: string,
  input: AppTelemetryEventRequest,
): Promise<AppTelemetrySummary> {
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}/telemetry`,
    { method: 'POST', body: JSON.stringify(input) },
    appTelemetrySummarySchema,
  )
}

export function exportClinicalAppPackage(appId: string, versionNumber?: number): Promise<AppPackagePayload> {
  const qs = versionNumber !== undefined ? `?version=${versionNumber}` : ''
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}/export-package${qs}`,
    { method: 'GET' },
    appPackagePayloadSchema,
  )
}

export function exportClinicalAppNativeSource(appId: string, versionNumber?: number): Promise<AppSourceExportResponse> {
  const qs = versionNumber !== undefined ? `?version=${versionNumber}` : ''
  return requestJson(
    `/api/apps/v1/apps/${encodeURIComponent(appId)}/export-source${qs}`,
    { method: 'GET' },
    appSourceExportResponseSchema,
  )
}

export function preflightImportClinicalAppPackage(packageJson: unknown): Promise<AppPackageImportPreflightResponse> {
  return requestJson(
    '/api/apps/v1/packages/import/preflight',
    { method: 'POST', body: JSON.stringify({ packageJson }) },
    appPackageImportPreflightResponseSchema,
  )
}

export function confirmImportClinicalAppPackage(input: {
  packageJson: unknown
  titleOverride?: string
}): Promise<AppDetailResponse> {
  return requestJson(
    '/api/apps/v1/packages/import/confirm',
    { method: 'POST', body: JSON.stringify(input) },
    appDetailResponseSchema,
  )
}
