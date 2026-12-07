import {
  compileVirtualPatientResponseSchema,
  deleteVirtualPatientResponseSchema,
  draftAssistResponseSchema,
  exportCasePackResponseSchema,
  exportVirtualPatientRecordResponseSchema,
  materializeVirtualPatientResponseSchema,
  virtualPatientCaseSchema,
  virtualPatientDetailResponseSchema,
  virtualPatientListResponseSchema,
  virtualPatientLocalizationSchema,
  virtualPatientPersonaLeakCheckSchema,
  type CompileVirtualPatientResponse,
  type CreateVirtualPatientRequest,
  type DeleteVirtualPatientResponse,
  type DraftAssistRequest,
  type DraftAssistResponse,
  type ExportCasePackRequest,
  type ExportCasePackResponse,
  type ExportVirtualPatientRecordRequest,
  type ExportVirtualPatientRecordResponse,
  type LocalizePreviewRequest,
  type MaterializeVirtualPatientResponse,
  type UpdateVirtualPatientRequest,
  type ValidatePersonaRequest,
  type VirtualPatientCase,
  type VirtualPatientDetailResponse,
  type VirtualPatientListResponse,
  type VirtualPatientLocalization,
  type VirtualPatientOrigin,
  type VirtualPatientPersonaLeakCheck,
  type VirtualPatientReadiness,
} from '@clinmesh/contracts/virtual-patient'
import { z } from 'zod'
import { apiGet, apiMutation, newIdempotencyKey } from '../../../shell/api-client.ts'

const bootstrapStarterVirtualPatientsResponseSchema = z.object({
  created: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
})

export const virtualPatientKeys = {
  all: ['virtual-patients'] as const,
  list: (filters: VirtualPatientListFilters) => ['virtual-patients', 'list', filters] as const,
  detail: (id: string) => ['virtual-patients', 'detail', id] as const,
}

export interface VirtualPatientListFilters {
  readonly origin?: VirtualPatientOrigin | undefined
  readonly specialty?: string | undefined
  readonly readiness?: VirtualPatientReadiness | undefined
  readonly minCoverage?: number | undefined
  readonly maxCoverage?: number | undefined
  readonly q?: string | undefined
}

export function listVirtualPatients(
  filters: VirtualPatientListFilters = {},
  signal?: AbortSignal,
): Promise<VirtualPatientListResponse> {
  const params = new URLSearchParams()
  if (filters.origin !== undefined) params.set('origin', filters.origin)
  if (filters.specialty !== undefined && filters.specialty.trim().length > 0) {
    params.set('specialty', filters.specialty.trim())
  }
  if (filters.readiness !== undefined) params.set('readiness', filters.readiness)
  if (filters.minCoverage !== undefined) params.set('minCoverage', String(filters.minCoverage))
  if (filters.maxCoverage !== undefined) params.set('maxCoverage', String(filters.maxCoverage))
  if (filters.q !== undefined && filters.q.trim().length > 0) {
    params.set('q', filters.q.trim())
  }
  const queryString = params.toString()
  const path = queryString.length > 0
    ? `/api/sim/v1/virtual-patients?${queryString}`
    : '/api/sim/v1/virtual-patients'
  return apiGet(path, virtualPatientListResponseSchema, signal)
}

export function getVirtualPatient(
  id: string,
  signal?: AbortSignal,
): Promise<VirtualPatientDetailResponse> {
  return apiGet(
    `/api/sim/v1/virtual-patients/${encodeURIComponent(id)}`,
    virtualPatientDetailResponseSchema,
    signal,
  )
}

export function createVirtualPatient(
  payload: CreateVirtualPatientRequest,
): Promise<VirtualPatientCase> {
  return apiMutation('/api/sim/v1/virtual-patients', virtualPatientCaseSchema, payload, {
    method: 'POST',
  })
}

export function updateVirtualPatient(
  id: string,
  payload: UpdateVirtualPatientRequest,
): Promise<VirtualPatientCase> {
  return apiMutation(
    `/api/sim/v1/virtual-patients/${encodeURIComponent(id)}`,
    virtualPatientCaseSchema,
    payload,
    { method: 'PUT' },
  )
}

export function deleteVirtualPatient(id: string): Promise<DeleteVirtualPatientResponse> {
  return apiMutation(
    `/api/sim/v1/virtual-patients/${encodeURIComponent(id)}`,
    deleteVirtualPatientResponseSchema,
    {},
    { method: 'DELETE' },
  )
}

export function previewCnLocalization(
  payload: LocalizePreviewRequest,
): Promise<VirtualPatientLocalization> {
  return apiMutation(
    '/api/sim/v1/virtual-patients/localize-preview',
    virtualPatientLocalizationSchema,
    payload,
    { method: 'POST' },
  )
}

export function requestVirtualPatientDraftAssist(
  payload: DraftAssistRequest,
): Promise<DraftAssistResponse> {
  return apiMutation(
    '/api/sim/v1/virtual-patients/draft-assist',
    draftAssistResponseSchema,
    payload,
    { method: 'POST' },
  )
}

export function validateVirtualPatientPersona(
  id: string,
  payload: ValidatePersonaRequest = {},
): Promise<VirtualPatientPersonaLeakCheck> {
  return apiMutation(
    `/api/sim/v1/virtual-patients/${encodeURIComponent(id)}/validate-persona`,
    virtualPatientPersonaLeakCheckSchema,
    payload,
    { method: 'POST' },
  )
}

export function compileVirtualPatient(id: string): Promise<CompileVirtualPatientResponse> {
  return apiMutation(
    `/api/sim/v1/virtual-patients/${encodeURIComponent(id)}/compile`,
    compileVirtualPatientResponseSchema,
    {},
    { method: 'POST' },
  )
}

export function materializeVirtualPatient(id: string): Promise<MaterializeVirtualPatientResponse> {
  return apiMutation(
    `/api/sim/v1/virtual-patients/${encodeURIComponent(id)}/materialize`,
    materializeVirtualPatientResponseSchema,
    {},
    { idempotencyKey: newIdempotencyKey(), method: 'POST' },
  )
}

export function exportVirtualPatientCasePack(
  id: string,
  payload: ExportCasePackRequest = {},
): Promise<ExportCasePackResponse> {
  return apiMutation(
    `/api/sim/v1/virtual-patients/${encodeURIComponent(id)}/export-case-pack`,
    exportCasePackResponseSchema,
    payload,
    { method: 'POST' },
  )
}

export function exportVirtualPatientRecordSnapshot(
  id: string,
  payload: ExportVirtualPatientRecordRequest = {},
): Promise<ExportVirtualPatientRecordResponse> {
  return apiMutation(
    `/api/sim/v1/virtual-patients/${encodeURIComponent(id)}/export-patient-record`,
    exportVirtualPatientRecordResponseSchema,
    payload,
    { method: 'POST' },
  )
}

export function bootstrapStarterVirtualPatients(): Promise<{ readonly created: number; readonly total: number }> {
  return apiMutation(
    '/api/sim/v1/virtual-patients/bootstrap-starters',
    bootstrapStarterVirtualPatientsResponseSchema,
    {},
    { method: 'POST' },
  )
}
