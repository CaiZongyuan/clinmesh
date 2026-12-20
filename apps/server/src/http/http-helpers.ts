import { randomUUID } from 'node:crypto'
import type { Context } from 'hono'
import { z } from 'zod'

const requestCorrelationIds = new WeakMap<Request, string>()

export function ensureRequestCorrelationId(context: Context): string {
  const existing = requestCorrelationIds.get(context.req.raw)
  if (existing !== undefined) return existing
  const correlationId = randomUUID()
  requestCorrelationIds.set(context.req.raw, correlationId)
  return correlationId
}

export function requestCorrelationId(context: Context): string {
  return ensureRequestCorrelationId(context)
}

export function apiErrorBody(
  context: Context,
  code: string,
  message: string,
  conflict?: unknown,
  reason?: string,
  clinicalQuality?: unknown,
  details?: unknown,
) {
  return {
    error: {
      ...(clinicalQuality === undefined ? {} : { clinicalQuality }),
      code,
      ...(conflict === undefined ? {} : { conflict }),
      correlationId: requestCorrelationId(context),
      ...(details === undefined ? {} : { details }),
      message,
      ...(reason === undefined ? {} : { reason }),
    },
  }
}

export interface DeploymentPolicyErrorLike {
  readonly code: string
  readonly message: string
  readonly status: 403
  readonly policyKey: string
  readonly worldMode: string
  readonly roleCode?: string | undefined
}

export function deploymentPolicyErrorResponse(
  context: Context,
  error: DeploymentPolicyErrorLike,
) {
  return context.json(
    apiErrorBody(context, error.code, error.message, undefined, undefined, undefined, {
      policyKey: error.policyKey,
      worldMode: error.worldMode,
      ...(error.roleCode === undefined ? {} : { roleCode: error.roleCode }),
    }),
    error.status,
  )
}

export interface DemoProfileCapabilityErrorLike {
  readonly code: string
  readonly message: string
  readonly status: 403
  readonly demoProfile: string
  readonly capability: string
}

export function demoProfileCapabilityErrorResponse(
  context: Context,
  error: DemoProfileCapabilityErrorLike,
) {
  return context.json(
    apiErrorBody(context, error.code, error.message, undefined, undefined, undefined, {
      capability: error.capability,
      demoProfile: error.demoProfile,
    }),
    error.status,
  )
}

export function invalidInputResponse(context: Context, message = 'The request is invalid') {
  return context.json(apiErrorBody(context, 'INVALID_INPUT', message), 400)
}

export function requestIdempotencyKey(context: Context): string {
  return z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
}

export const WIDGET_RUNTIME_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ')

export function applyWidgetRuntimeSecurityHeaders(context: Context): void {
  context.header('Access-Control-Allow-Origin', '*')
  context.header('Content-Security-Policy', WIDGET_RUNTIME_CSP)
  context.header('X-Content-Type-Options', 'nosniff')
  context.header('Referrer-Policy', 'no-referrer')
}
