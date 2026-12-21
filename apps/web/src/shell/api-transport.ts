import { type ClinicalQualityCheck } from '@clinmesh/contracts/clinical-quality'
import { apiErrorSchema, correlationIdSchema, type ApiConflict } from '@clinmesh/contracts/his'
import { WEB_BUILD_VERSION_HEADER } from '@clinmesh/contracts/workspace-error'
import { z } from 'zod'
import { isModuleDisabledError, markModuleDisabledFromError } from './module-availability.ts'
import { buildPractitionerRoleHeader, shouldAttachPractitionerRoleHeader } from './page-practitioner-role.ts'
import { beginApiMutation, endApiMutation, observeServerBuildVersion } from './web-version-sync.ts'

let configuredApiBasePath = ''
let authenticationRevision = 0
let authenticationFailureHandler: ((error: ApiClientError) => void) | undefined

/** Bind authentication failures to the mounted application; disposed requests cannot notify a new owner. */
export function onAuthenticationFailure(handler: (error: ApiClientError) => void): () => void {
  let active = true
  const notify = (error: ApiClientError) => { if (active) handler(error) }
  authenticationFailureHandler = notify
  return () => {
    active = false
    if (authenticationFailureHandler === notify) authenticationFailureHandler = undefined
  }
}

export function configureApiBasePath(basePath: string): () => void {
  const normalized = basePath === '' ? '' : `/${basePath.replace(/^\/+|\/+$/g, '')}`
  const previous = configuredApiBasePath
  configuredApiBasePath = normalized
  return () => {
    if (configuredApiBasePath === normalized) configuredApiBasePath = previous
  }
}

export function resolveApiPath(path: string, method = 'GET'): string {
  if (configuredApiBasePath === '') return path
  if (method === 'GET' && /^\/fhir\/R5\/Patient\/(?!\.{1,2}$)[A-Za-z0-9.-]{1,64}$/.test(path)) {
    return `${configuredApiBasePath}/_${path.slice(1)}`
  }
  if (path !== '/api' && !path.startsWith('/api/')) return path
  return `${configuredApiBasePath}${path.slice('/api'.length)}`
}

export class ApiClientError extends Error {
  readonly clinicalQuality: ClinicalQualityCheck | undefined
  readonly code: string
  readonly conflict: ApiConflict | undefined
  readonly correlationId: string | undefined
  readonly details: Record<string, unknown> | undefined
  /** 服务端机器可读的拒绝成因（如处方开具拦截的具体原因）；多数错误不携带。 */
  readonly reason: string | undefined
  readonly status: number

  constructor(
    status: number,
    code: string,
    message: string,
    conflict?: ApiConflict,
    correlationId?: string,
    reasonOrDetails?: string | {
      reason?: string | undefined
      clinicalQuality?: ClinicalQualityCheck | undefined
      details?: Record<string, unknown> | undefined
    },
  ) {
    super(message)
    const extra = typeof reasonOrDetails === 'string' ? { reason: reasonOrDetails } : reasonOrDetails
    this.name = 'ApiClientError'
    this.clinicalQuality = extra?.clinicalQuality
    this.code = code
    this.conflict = conflict
    this.correlationId = correlationId
    this.details = extra?.details
    this.reason = extra?.reason
    this.status = status
  }
}

function responseCorrelationId(response: Response): string | undefined {
  const parsed = correlationIdSchema.safeParse(response.headers.get('x-correlation-id'))
  return parsed.success ? parsed.data : undefined
}

function mergeRequestHeaders(
  headers: HeadersInit | undefined,
  extra: Record<string, string>,
): HeadersInit | undefined {
  const extraEntries = Object.entries(extra)
  if (extraEntries.length === 0) return headers
  if (headers === undefined) return { ...extra }
  if (headers instanceof Headers) {
    const merged = new Headers(headers)
    for (const [key, value] of extraEntries) {
      if (!merged.has(key)) merged.set(key, value)
    }
    return merged
  }
  if (Array.isArray(headers)) {
    const existingKeys = new Set(headers.map(([key]) => key.toLowerCase()))
    const appended = extraEntries.filter(([key]) => !existingKeys.has(key.toLowerCase()))
    return [...headers, ...appended]
  }
  const existingKeys = new Set(Object.keys(headers).map(key => key.toLowerCase()))
  const merged: Record<string, string> = { ...headers }
  for (const [key, value] of extraEntries) {
    if (!existingKeys.has(key.toLowerCase())) merged[key] = value
  }
  return merged
}

async function requestApi<Result>(
  path: string,
  init: RequestInit,
  read: (response: Response) => Promise<Result>,
  options: { readonly practitionerRoleId?: string | undefined } = {},
): Promise<Result> {
  const notifyAuthenticationFailure = authenticationFailureHandler
  const requestAuthenticationRevision = authenticationRevision
  const callerSignal = init.signal ?? undefined
  const requestController = new AbortController()
  let timedOut = false
  const abortFromCaller = () => requestController.abort()
  if (callerSignal?.aborted === true) {
    abortFromCaller()
  } else {
    callerSignal?.addEventListener('abort', abortFromCaller, { once: true })
  }
  const timeout = setTimeout(() => {
    timedOut = true
    requestController.abort()
  }, 30_000)
  const roleHeaders = shouldAttachPractitionerRoleHeader(path)
    ? buildPractitionerRoleHeader(options.practitionerRoleId)
    : {}
  const requestHeaders = mergeRequestHeaders(init.headers, roleHeaders)
  const method = (init.method ?? 'GET').toUpperCase()
  const isMutation = method !== 'GET' && method !== 'HEAD'
  let serverBuild: string | null = null
  if (isMutation) beginApiMutation()
  try {
    const response = await fetch(resolveApiPath(path, init.method), {
      ...init,
      ...(requestHeaders === undefined ? {} : { headers: requestHeaders }),
      signal: requestController.signal,
    })
    serverBuild = response.headers.get(WEB_BUILD_VERSION_HEADER)
    const result = await read(response)
    if (path === '/api/auth/sign-in/email' || path === '/api/auth/sign-out') authenticationRevision += 1
    return result
  } catch (error) {
    if (timedOut) {
      throw new ApiClientError(0, 'REQUEST_TIMEOUT', 'The ClinMesh request timed out')
    }
    if (callerSignal?.aborted === true) {
      throw new ApiClientError(0, 'REQUEST_CANCELLED', 'The ClinMesh request was cancelled')
    }
    if (error instanceof ApiClientError) {
      if (isModuleDisabledError(error)) {
        markModuleDisabledFromError(error, path)
      }
      if (error.status === 401 && requestAuthenticationRevision === authenticationRevision && path.startsWith('/api/')
        && path !== '/api/auth/context' && path !== '/api/auth/sign-in/email') {
        notifyAuthenticationFailure?.(error)
      }
      throw error
    }
    throw new ApiClientError(0, 'NETWORK_ERROR', 'ClinMesh could not be reached')
  } finally {
    clearTimeout(timeout)
    callerSignal?.removeEventListener('abort', abortFromCaller)
    if (isMutation) endApiMutation()
    if (serverBuild !== null) observeServerBuildVersion(serverBuild)
  }
}

async function parseResponse<Schema extends z.ZodType>(
  response: Response,
  schema: Schema,
  reading = true,
): Promise<z.infer<Schema>> {
  const correlationId = responseCorrelationId(response)
  let body: unknown
  try {
    body = await response.json() as unknown
  } catch {
    throw new ApiClientError(
      response.status,
      'UNEXPECTED_RESPONSE',
      'ClinMesh returned an unreadable response',
      undefined,
      correlationId,
    )
  }
  if (!response.ok) {
    const parsed = apiErrorSchema.safeParse(body)
    throw new ApiClientError(
      response.status,
      parsed.success
        ? reading && response.status === 400 && parsed.data.error.code === 'INVALID_INPUT'
          ? 'INVALID_READ_REQUEST'
          : parsed.data.error.code
        : 'UNEXPECTED_RESPONSE',
      parsed.success ? parsed.data.error.message : `Request failed with status ${response.status}`,
      parsed.success ? parsed.data.error.conflict : undefined,
      parsed.success ? parsed.data.error.correlationId ?? correlationId : correlationId,
      parsed.success
        ? {
            reason: parsed.data.error.reason,
            clinicalQuality: parsed.data.error.clinicalQuality,
            details: parsed.data.error.details,
          }
        : undefined,
    )
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    throw new ApiClientError(
      response.status,
      'UNEXPECTED_RESPONSE',
      'ClinMesh returned a response that does not match the expected contract',
      undefined,
      correlationId,
    )
  }
  return parsed.data
}

/** 读取二进制响应；失败时响应仍是 JSON 错误信封。 */
async function parseBinaryResponse(response: Response): Promise<Uint8Array> {
  if (!response.ok) return await parseResponse(response, z.never())
  return new Uint8Array(await response.arrayBuffer())
}

export async function apiGetBinary(
  path: string,
  signal?: AbortSignal,
  options?: { readonly practitionerRoleId?: string | undefined },
): Promise<Uint8Array> {
  return requestApi(path, {
    credentials: 'same-origin',
    headers: { accept: 'application/octet-stream' },
    ...(signal === undefined ? {} : { signal }),
  }, parseBinaryResponse, options)
}

export async function apiGet<Schema extends z.ZodType>(
  path: string,
  schema: Schema,
  signal?: AbortSignal,
  options?: { readonly practitionerRoleId?: string | undefined },
): Promise<z.infer<Schema>> {
  return requestApi(path, {
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
    ...(signal === undefined ? {} : { signal }),
  }, response => parseResponse(response, schema), options)
}

export async function apiMutation<Schema extends z.ZodType>(
  path: string,
  schema: Schema,
  body?: unknown,
  options: {
    extraHeaders?: Record<string, string>
    idempotencyKey?: string
    method?: 'DELETE' | 'PATCH' | 'POST' | 'PUT'
    practitionerRoleId?: string | undefined
    signal?: AbortSignal
  } = {},
): Promise<z.infer<Schema>> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
    ...options.extraHeaders,
  }
  if (options.idempotencyKey !== undefined) {
    headers['idempotency-key'] = options.idempotencyKey
  }
  return requestApi(path, {
    body: JSON.stringify(body ?? {}),
    credentials: 'same-origin',
    headers,
    method: options.method ?? 'POST',
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }, response => parseResponse(response, schema, false), {
    practitionerRoleId: options.practitionerRoleId,
  })
}
