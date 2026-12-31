import type { MiddlewareHandler } from 'hono'
import {
  isDemoProfileCapabilityDisabled,
  resolveDemoProfile,
  type DemoProfileCapabilityKey,
  type DemoProfileId,
} from '../kernel/index.ts'
import { DemoProfileCapabilityError } from '../kernel/demo-profile.ts'
import { demoProfileCapabilityErrorResponse } from './http-helpers.ts'

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * Resolves whether an HTTP request targets a capability disabled by the active Demo Profile.
 * Covers static path-based write endpoints and patient follow-up / results H5 API endpoints;
 * body-dependent routes (role switch, patient-channel entry issuance, clinical changesets,
 * multi-pack toggle) enforce the same `DemoProfileCapabilityError` in their owning handlers.
 */
export function resolveDemoProfileBlockedCapability(
  method: string,
  pathname: string,
  demoProfile: DemoProfileId | undefined,
): DemoProfileCapabilityKey | undefined {
  const resolved = resolveDemoProfile(demoProfile)
  if (resolved === 'full-hospital') return undefined

  const isWrite = WRITE_METHODS.has(method.toUpperCase())

  if (
    pathname === '/api/patient-channel/followup'
    || pathname.startsWith('/api/patient-channel/followup/')
    || pathname === '/api/patient-channel/results'
    || pathname.startsWith('/api/patient-channel/results/')
  ) {
    return isDemoProfileCapabilityDisabled(resolved, 'patient-followup-and-results')
      ? 'patient-followup-and-results'
      : undefined
  }

  if (!isWrite) return undefined

  if (pathname === '/api/patient-channel/consent/opt-out') {
    return isDemoProfileCapabilityDisabled(resolved, 'patient-followup-and-results')
      ? 'patient-followup-and-results'
      : undefined
  }

  if (
    pathname === '/api/his/v1/longitudinal/work-items'
    || pathname.startsWith('/api/his/v1/longitudinal/work-items/')
  ) {
    return isDemoProfileCapabilityDisabled(resolved, 'followup-work-items')
      ? 'followup-work-items'
      : undefined
  }

  if (/^\/api\/his\/v1\/patients\/[^/]+\/disease-pack-bindings\/(?:confirm|exit|adopt|disable)$/.test(pathname)) {
    return isDemoProfileCapabilityDisabled(resolved, 'longitudinal-enrollment-and-multi-pack')
      ? 'longitudinal-enrollment-and-multi-pack'
      : undefined
  }

  if (
    /^\/api\/his\/v1\/encounters\/[^/]+\/pathology-request(?:\/|$)/.test(pathname)
    || /^\/api\/his\/v1\/pathology-requests(?:\/|$)/.test(pathname)
    || pathname === '/api/sim/v1/admin/pathology-preparations'
  ) {
    return isDemoProfileCapabilityDisabled(resolved, 'pathology-consultation')
      ? 'pathology-consultation'
      : undefined
  }

  if (
    pathname === '/api/his/v1/inpatient'
    || pathname.startsWith('/api/his/v1/inpatient/')
    || /^\/api\/his\/v1\/synthetic-cases\/[^/]+\/actions\/start-inpatient-visit$/.test(pathname)
    || pathname === '/api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare'
  ) {
    return isDemoProfileCapabilityDisabled(resolved, 'inpatient')
      ? 'inpatient'
      : undefined
  }

  return undefined
}

export function createDemoProfileGuardMiddleware(
  demoProfile: DemoProfileId | undefined,
): MiddlewareHandler {
  const resolved = resolveDemoProfile(demoProfile)
  return async (context, next) => {
    const blocked = resolveDemoProfileBlockedCapability(context.req.method, context.req.path, resolved)
    if (blocked !== undefined) {
      return demoProfileCapabilityErrorResponse(
        context,
        new DemoProfileCapabilityError({
          demoProfile: resolved,
          capability: blocked,
          detail: `${context.req.method.toUpperCase()} ${context.req.path}`,
        }),
      )
    }
    await next()
  }
}
