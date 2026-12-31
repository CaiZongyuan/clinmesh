import {
  medicalSpatialClinicalAiAdvisoryResponseSchema,
  medicalSpatialReleaseLeaseResponseSchema,
  medicalSpatialRenewLeaseResponseSchema,
  medicalSpatialSessionResponseSchema,
  medicalSpatialStatusResponseSchema,
  medicalSpatialStudyResearchHandoffResponseSchema,
  type MedicalSpatialClinicalAiAdvisoryRequest,
  type MedicalSpatialClinicalAiAdvisoryResponse,
  type MedicalSpatialCreateSessionRequest,
  type MedicalSpatialReleaseLeaseResponse,
  type MedicalSpatialRenewLeaseResponse,
  type MedicalSpatialSessionResponse,
  type MedicalSpatialStatusResponse,
  type MedicalSpatialStudyResearchHandoffResponse,
} from '@clinmesh/contracts/medical-spatial'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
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

const medicalSpatialErrorBodySchema = z.object({
  error: z.object({
    code: z.string().min(1).optional(),
    message: z.string().min(1).optional(),
    reason: z.string().min(1).optional(),
  }).passthrough().optional(),
}).passthrough()

async function parseErrorResponse(response: Response, path: string): Promise<ApiClientError> {
  let code = 'MEDICAL_SPATIAL_REQUEST_FAILED'
  let message = `Medical Spatial request failed (HTTP ${response.status})`
  let reason: string | undefined
  try {
    const parsed = medicalSpatialErrorBodySchema.safeParse(await response.json())
    if (parsed.success && parsed.data.error !== undefined) {
      if (parsed.data.error.code !== undefined) code = parsed.data.error.code
      if (parsed.data.error.message !== undefined) message = parsed.data.error.message
      if (parsed.data.error.reason !== undefined) reason = parsed.data.error.reason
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

export async function probeMedicalSpatialClinicalStatus(
  signal?: AbortSignal,
  practitionerRoleId?: string | null,
): Promise<{ readonly clinicalBridgeAvailable: boolean; readonly writeAllowed: boolean }> {
  try {
    const status = await getMedicalSpatialStatus(signal, practitionerRoleId)
    return {
      clinicalBridgeAvailable: status.enabled && status.available && status.clinicalBridgeAvailable && status.pythonWorkerAvailable,
      writeAllowed: status.writeAllowed,
    }
  } catch {
    return {
      clinicalBridgeAvailable: false,
      writeAllowed: false,
    }
  }
}

export async function probeMedicalSpatialClinicalAvailable(
  signal?: AbortSignal,
  practitionerRoleId?: string | null,
): Promise<boolean> {
  const probed = await probeMedicalSpatialClinicalStatus(signal, practitionerRoleId)
  return probed.clinicalBridgeAvailable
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

export async function handoffMedicalSpatialStudyToResearch(
  studyId: string,
  options: {
    readonly title?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly practitionerRoleId?: string | null | undefined
  } = {},
): Promise<MedicalSpatialStudyResearchHandoffResponse> {
  const path = `/api/medical-spatial/v1/studies/${encodeURIComponent(studyId)}/research-handoff`
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...buildPractitionerRoleHeader(options.practitionerRoleId),
    },
    body: JSON.stringify(options.title === undefined ? {} : { title: options.title }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!response.ok) {
    throw await parseErrorResponse(response, path)
  }
  return medicalSpatialStudyResearchHandoffResponseSchema.parse(await response.json())
}

export async function getMedicalSpatialStudyAiAdvisory(
  studyId: string,
  options: {
    readonly modelId?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly practitionerRoleId?: string | null | undefined
  } = {},
): Promise<MedicalSpatialClinicalAiAdvisoryResponse> {
  const query = options.modelId ? `?modelId=${encodeURIComponent(options.modelId)}` : ''
  const path = `/api/medical-spatial/v1/studies/${encodeURIComponent(studyId)}/ai-advisory${query}`
  const response = await fetch(path, {
    method: 'GET',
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
  return medicalSpatialClinicalAiAdvisoryResponseSchema.parse(await response.json())
}

export async function runMedicalSpatialStudyAiAdvisory(
  studyId: string,
  request: MedicalSpatialClinicalAiAdvisoryRequest = {},
  options: {
    readonly signal?: AbortSignal | undefined
    readonly practitionerRoleId?: string | null | undefined
  } = {},
): Promise<MedicalSpatialClinicalAiAdvisoryResponse> {
  const path = `/api/medical-spatial/v1/studies/${encodeURIComponent(studyId)}/ai-advisory`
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
  return medicalSpatialClinicalAiAdvisoryResponseSchema.parse(await response.json())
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
 * 托管原生三维影像租约生命周期：
 * - 周期性调用 `POST /api/medical-spatial/v1/leases/:leaseId/renew` 保活；
 * - 注册 `sign-out` 清理钩子（退登立即销毁客户端状态并释放租约）；
 * - 监听 `pagehide` 与组件卸载，单次幂等释放服务端租约。
 */
export function useMedicalSpatialLeaseLifecycle(options: {
  readonly session: MedicalSpatialSessionResponse | null
  readonly practitionerRoleId?: string | null | undefined
  readonly onRenewError?: ((message: string) => void) | undefined
  readonly onInvalidated?: (() => void) | undefined
}): { readonly invalidated: boolean; readonly renewError: string | null } {
  const { session, practitionerRoleId, onRenewError, onInvalidated } = options
  const [invalidated, setInvalidated] = useState(false)
  const [renewError, setRenewError] = useState<string | null>(null)
  const callbacksRef = useRef({ onRenewError, onInvalidated })
  callbacksRef.current = { onRenewError, onInvalidated }

  useEffect(() => {
    setInvalidated(false)
    setRenewError(null)
    if (session === null) return

    let disposed = false
    let leaseReleased = false

    const releaseOnce = () => {
      if (leaseReleased) return
      leaseReleased = true
      void releaseMedicalSpatialLease(session.leaseId, {
        keepalive: true,
        practitionerRoleId,
      }).catch(() => undefined)
    }

    const unregisterSignOut = registerActiveMedicalSpatialLease({
      leaseId: session.leaseId,
      practitionerRoleId: practitionerRoleId ?? undefined,
      onInvalidate: () => {
        disposed = true
        leaseReleased = true
        setInvalidated(true)
        callbacksRef.current.onInvalidated?.()
      },
    })

    const handlePageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) {
        disposed = true
        releaseOnce()
      }
    }

    window.addEventListener('pagehide', handlePageHide)

    const heartbeatTimer = window.setInterval(() => {
      if (disposed) return
      void renewMedicalSpatialLease(session.leaseId, { practitionerRoleId }).catch(() => {
        if (disposed) return
        const msg = '三维影像租约续期失败，请重新连接会话。'
        setRenewError(msg)
        callbacksRef.current.onRenewError?.(msg)
      })
    }, session.renewIntervalMs)

    return () => {
      disposed = true
      window.clearInterval(heartbeatTimer)
      window.removeEventListener('pagehide', handlePageHide)
      unregisterSignOut()
      releaseOnce()
    }
  }, [practitionerRoleId, session?.leaseId, session?.renewIntervalMs])

  return { invalidated, renewError }
}
