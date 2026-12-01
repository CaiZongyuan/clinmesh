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

export function invalidInputResponse(context: Context, message = 'The request is invalid') {
  return context.json(apiErrorBody(context, 'INVALID_INPUT', message), 400)
}

export function requestIdempotencyKey(context: Context): string {
  return z.string().min(8).max(128).parse(context.req.header('idempotency-key'))
}
