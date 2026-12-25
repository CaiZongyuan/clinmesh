import * as z from 'zod/mini'
import {
  previsitEntryErrorSchema,
  previsitTrialIssueResponseSchema,
  previsitTrialProfileSchema,
  type PrevisitEntryErrorCode,
  type PrevisitTrialIssueResponse,
  type PrevisitTrialProfile,
} from '@clinmesh/contracts/patient-channel'

export const TRIAL_ENTRY_ENDPOINT = '/api/patient-channel/previsit/trial'

export type TrialEntryResult =
  | { readonly kind: 'issued'; readonly session: PrevisitTrialIssueResponse; readonly page: string }
  | { readonly kind: 'disabled'; readonly code: PrevisitEntryErrorCode }

export function resolveTrialProfileFromSearch(search: string): PrevisitTrialProfile | undefined {
  const value = new URLSearchParams(search).get('profile')
  if (!value) return undefined
  const parsed = previsitTrialProfileSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

export async function requestTrialPrevisit(
  signal: AbortSignal,
  profile?: PrevisitTrialProfile,
): Promise<TrialEntryResult> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)])
  const response = await fetch(TRIAL_ENTRY_ENDPOINT, {
    method: 'POST',
    cache: 'no-store',
    signal: requestSignal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile ? { profile } : {}),
  })
  requestSignal.throwIfAborted()
  if (response.status === 403 || response.status === 404) {
    const parsedError = previsitEntryErrorSchema.safeParse(await response.json().catch(() => null))
    requestSignal.throwIfAborted()
    return {
      kind: 'disabled',
      code: parsedError.success ? parsedError.data.error.code : 'PATIENT_CHANNEL_ENTRY_INVALID',
    }
  }
  if (!response.ok) {
    const parsedError = previsitEntryErrorSchema.safeParse(await response.json().catch(() => null))
    requestSignal.throwIfAborted()
    if (parsedError.success) {
      return { kind: 'disabled', code: parsedError.data.error.code }
    }
    throw new Error('试诊入口请求失败')
  }
  const session = previsitTrialIssueResponseSchema.parse(await response.json())
  requestSignal.throwIfAborted()
  const headerPage = response.headers.get('x-patient-page')
  if (headerPage !== null) {
    const parsedHeaderPage = z.uuid().parse(headerPage)
    if (parsedHeaderPage !== session.sessionId) {
      throw new Error('试诊会话标识不匹配')
    }
  }
  return {
    kind: 'issued',
    session,
    page: session.sessionId,
  }
}
