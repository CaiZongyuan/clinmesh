import {
  isMedicalSpatialLoopbackOrigin,
  isMedicalSpatialParentOrigin,
  medicalSpatialReleaseLeaseResponseSchema,
  medicalSpatialRenewLeaseResponseSchema,
  medicalSpatialSessionResponseSchema,
  medicalSpatialStatusResponseSchema,
  type MedicalSpatialCreateSessionRequest,
  type MedicalSpatialReleaseLeaseResponse,
  type MedicalSpatialRenewLeaseResponse,
  type MedicalSpatialSessionResponse,
  type MedicalSpatialStatusResponse,
} from '@clinmesh/contracts/medical-spatial'
import { ApiClientError } from '../../shell/api-client.ts'
import { markModuleDisabledFromError } from '../../shell/module-availability.ts'
import { buildPractitionerRoleHeader } from '../../shell/page-practitioner-role.ts'
import { registerSignOutCleanup } from '../../shell/sign-out-cleanup.ts'

export const medicalSpatialQueryKeys = {
  status: ['medical-spatial-status'] as const,
}

interface ActiveLeaseEntry {
  readonly leaseId: string
  readonly practitionerRoleId?: string | undefined
  readonly onInvalidate?: (() => void) | undefined
}

const activeLeases = new Map<string, ActiveLeaseEntry>()

export function registerActiveMedicalSpatialLease(entry: ActiveLeaseEntry): () => void {
  activeLeases.set(entry.leaseId, entry)
  return () => {
    const current = activeLeases.get(entry.leaseId)
    if (current === entry) {
      activeLeases.delete(entry.leaseId)
    }
  }
}

export function invalidateAllMedicalSpatialLeases(): void {
  const entries = [...activeLeases.values()]
  activeLeases.clear()
  for (const entry of entries) {
    try {
      entry.onInvalidate?.()
    } catch {
      // Ignore individual cleanup errors during sign-out.
    }
    void releaseMedicalSpatialLease(entry.leaseId, {
      keepalive: true,
      practitionerRoleId: entry.practitionerRoleId,
    }).catch(() => undefined)
  }
}

registerSignOutCleanup(invalidateAllMedicalSpatialLeases, { priority: 'before' })

async function parseErrorResponse(response: Response, path: string): Promise<ApiClientError> {
  let code = 'MEDICAL_SPATIAL_REQUEST_FAILED'
  let message = `Medical Spatial request failed (HTTP ${response.status})`
  let reason: string | undefined
  try {
    const payload = await response.json() as {
      error?: {
        code?: unknown
        message?: unknown
        reason?: unknown
      }
    }
    if (typeof payload.error?.code === 'string' && payload.error.code.length > 0) {
      code = payload.error.code
    }
    if (typeof payload.error?.message === 'string' && payload.error.message.length > 0) {
      message = payload.error.message
    }
    if (typeof payload.error?.reason === 'string' && payload.error.reason.length > 0) {
      reason = payload.error.reason
    }
  } catch {
    // Non-JSON error response; keep default safe message.
  }
  const error = new ApiClientError(response.status, code, message, undefined, undefined, reason)
  markModuleDisabledFromError(error, path)
  return error
}

export async function getMedicalSpatialStatus(
  signal?: AbortSignal,
  practitionerRoleId?: string | null,
): Promise<MedicalSpatialStatusResponse> {
  const path = '/api/medical-spatial/v1/status'
  const response = await fetch(path, {
    method: 'GET',
    credentials: 'include',
    headers: {
      accept: 'application/json',
      ...buildPractitionerRoleHeader(practitionerRoleId),
    },
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) {
    throw await parseErrorResponse(response, path)
  }
  return medicalSpatialStatusResponseSchema.parse(await response.json())
}

export async function probeMedicalSpatialClinicalAvailable(
  signal?: AbortSignal,
  practitionerRoleId?: string | null,
): Promise<boolean> {
  try {
    const status = await getMedicalSpatialStatus(signal, practitionerRoleId)
    return status.enabled && status.available && status.clinicalBridgeAvailable && status.pythonWorkerAvailable
  } catch {
    return false
  }
}

export async function createMedicalSpatialResearchSession(
  request: MedicalSpatialCreateSessionRequest = {},
  options: {
    readonly signal?: AbortSignal | undefined
    readonly practitionerRoleId?: string | null | undefined
  } = {},
): Promise<MedicalSpatialSessionResponse> {
  const path = '/api/medical-spatial/v1/sessions'
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...buildPractitionerRoleHeader(options.practitionerRoleId),
    },
    body: JSON.stringify(request),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!response.ok) {
    throw await parseErrorResponse(response, path)
  }
  return medicalSpatialSessionResponseSchema.parse(await response.json())
}

export async function createMedicalSpatialStudySession(
  studyId: string,
  options: {
    readonly signal?: AbortSignal | undefined
    readonly practitionerRoleId?: string | null | undefined
  } = {},
): Promise<MedicalSpatialSessionResponse> {
  const path = `/api/medical-spatial/v1/studies/${encodeURIComponent(studyId)}/sessions`
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...buildPractitionerRoleHeader(options.practitionerRoleId),
    },
    body: '{}',
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!response.ok) {
    throw await parseErrorResponse(response, path)
  }
  return medicalSpatialSessionResponseSchema.parse(await response.json())
}

export async function renewMedicalSpatialLease(
  leaseId: string,
  options: {
    readonly signal?: AbortSignal | undefined
    readonly practitionerRoleId?: string | null | undefined
  } = {},
): Promise<MedicalSpatialRenewLeaseResponse> {
  const path = `/api/medical-spatial/v1/leases/${encodeURIComponent(leaseId)}/renew`
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: {
      accept: 'application/json',
      ...buildPractitionerRoleHeader(options.practitionerRoleId),
    },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!response.ok) {
    throw await parseErrorResponse(response, path)
  }
  return medicalSpatialRenewLeaseResponseSchema.parse(await response.json())
}

export async function releaseMedicalSpatialLease(
  leaseId: string,
  options: {
    readonly keepalive?: boolean | undefined
    readonly practitionerRoleId?: string | null | undefined
  } = {},
): Promise<MedicalSpatialReleaseLeaseResponse> {
  const path = `/api/medical-spatial/v1/leases/${encodeURIComponent(leaseId)}/release`
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    keepalive: options.keepalive === true,
    headers: {
      accept: 'application/json',
      ...buildPractitionerRoleHeader(options.practitionerRoleId),
    },
  })
  if (!response.ok) {
    throw await parseErrorResponse(response, path)
  }
  return medicalSpatialReleaseLeaseResponseSchema.parse(await response.json())
}

/**
 * 构造 Medical Spatial Studio 嵌入 iframe URL。
 * 安全不变量：`sessionToken` 绝不拼入 URL 查询参数或 hash，仅在 `ready` 握手后通过 `postMessage` 传递。
 */
export function buildMedicalSpatialIframeUrl(
  session: Pick<MedicalSpatialSessionResponse, 'origin' | 'workspaceId' | 'readOnly'>,
  parentOrigin: string,
): string | null {
  if (!isMedicalSpatialLoopbackOrigin(session.origin) || !isMedicalSpatialParentOrigin(parentOrigin)) {
    return null
  }
  const url = new URL(session.origin)
  url.searchParams.set('embed', '1')
  url.searchParams.set('parentOrigin', parentOrigin)
  url.searchParams.set('workspaceId', session.workspaceId)
  if (session.readOnly) {
    url.searchParams.set('readOnly', '1')
  }
  return url.href
}
