import { readFile, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { WEB_BUILD_VERSION_HEADER, parseAssetHashFromPath } from '@clinmesh/contracts/workspace-error'
import { serveStatic } from '@hono/node-server/serve-static'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { z } from 'zod'
import {
  AgentActionProposalError,
  CommandConflictError,
  CommandReceiptNotFoundError,
  DemoProfileCapabilityError,
  ModuleDisabledError,
  TELEMETRY_LOG_EVENTS,
  WorkspaceContextError,
  isDemoProfileCapabilityDisabled,
  readHisCommandReceipt,
  safeTelemetryErrorCode,
  safeTelemetryErrorType,
  type ClinMeshTelemetry,
  type CommandExecutor,
  type DemoProfileId,
} from '../kernel/index.ts'
import { IdentityError, bindHttpRequestMeta } from '../modules/identity/index.ts'
import type { IdentityPort } from '../modules/identity/ports.ts'
import { reportRuntimeError } from '../runtime-error-reporting.ts'
import {
  apiErrorBody,
  applyWidgetRuntimeSecurityHeaders,
  demoProfileCapabilityErrorResponse,
  ensureRequestCorrelationId,
  invalidInputResponse,
  requestCorrelationId,
} from './http-helpers.ts'

const commandReceiptQuerySchema = z.object({
  idempotencyKey: z.string().min(8).max(128),
  operationId: z.string().min(1).max(128),
}).strict()

const requestCorrelationIds = new WeakMap<Request, string>()
const requestWebBuildVersions = new WeakMap<Request, string>()

const HTML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g
const SCRIPT_ELEMENT_PATTERN = /<script\b([^>]*)>[\s\S]*?<\/script\s*>/gi
const HTML_ATTRIBUTE_PATTERN = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

export function parseWebBuildVersionFromHtml(html: string): string | null {
  const withoutComments = html.replaceAll(HTML_COMMENT_PATTERN, '')
  for (const elementMatch of withoutComments.matchAll(SCRIPT_ELEMENT_PATTERN)) {
    const rawAttributes = elementMatch[1] ?? ''
    let isModule = false
    let src: string | undefined
    for (const attrMatch of rawAttributes.matchAll(HTML_ATTRIBUTE_PATTERN)) {
      const name = attrMatch[1]?.toLowerCase()
      const value = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? ''
      if (name === 'type' && value.toLowerCase() === 'module') isModule = true
      else if (name === 'src') src = value
    }
    if (!isModule || src === undefined || !src.includes('/assets/main-')) continue
    const hash = parseAssetHashFromPath(src)
    if (hash !== null) return hash
  }
  return null
}

export function createWebBuildVersionReader(webRoot: string): () => Promise<string | null> {
  const indexPath = join(webRoot, 'index.html')
  let cachedKey: string | null = null
  let cachedVersion: string | null = null
  return async () => {
    try {
      const info = await stat(indexPath)
      const key = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
      if (key === cachedKey) return cachedVersion
      const version = parseWebBuildVersionFromHtml(await readFile(indexPath, 'utf8'))
      cachedKey = key
      cachedVersion = version
      return version
    } catch {
      cachedKey = null
      cachedVersion = null
      return null
    }
  }
}

function isApiOrFhirPath(path: string): boolean {
  return (
    path === '/api'
    || path.startsWith('/api/')
    || path === '/fhir'
    || path.startsWith('/fhir/')
  )
}

function isServicePath(path: string): boolean {
  return (
    isApiOrFhirPath(path)
    || path === '/metrics'
    || path.startsWith('/metrics/')
  )
}

function attachServiceResponseHeaders(
  context: Context,
  correlationId: string,
  webBuildVersion?: string,
): void {
  context.header('X-Correlation-Id', correlationId)
  if (webBuildVersion === undefined || !isApiOrFhirPath(context.req.path)) return
  context.header(WEB_BUILD_VERSION_HEADER, webBuildVersion)
  if (context.res.headers.has('access-control-allow-origin')) {
    const existing = context.res.headers.get('access-control-expose-headers')
    if (existing === null || existing.trim() === '') {
      context.header('Access-Control-Expose-Headers', WEB_BUILD_VERSION_HEADER)
    } else {
      const tokens = existing.split(',').map(item => item.trim().toLowerCase())
      if (!tokens.includes('*') && !tokens.includes(WEB_BUILD_VERSION_HEADER.toLowerCase())) {
        context.header('Access-Control-Expose-Headers', `${existing}, ${WEB_BUILD_VERSION_HEADER}`)
      }
    }
  }
}

function resolveTelemetryHttpRoute(context: Context): string {
  const matched = context.req.matchedRoutes
  for (let index = matched.length - 1; index >= 0; index -= 1) {
    const candidate = matched[index]?.path
    if (candidate !== undefined && candidate !== '*' && candidate !== '/*' && !candidate.endsWith('/*')) {
      return candidate
    }
  }
  const routePath = context.req.routePath
  if (routePath !== '*' && routePath !== '/*' && !routePath.endsWith('/*')) {
    return routePath
  }
  return '/unmatched'
}

export function createRequestContextMiddleware(
  telemetry?: ClinMeshTelemetry,
  readWebBuildVersion?: () => Promise<string | null>,
): MiddlewareHandler {
  return async (context, next) => {
    const correlationId = ensureRequestCorrelationId(context)
    requestCorrelationIds.set(context.req.raw, correlationId)
    const webBuildVersion = readWebBuildVersion !== undefined && isApiOrFhirPath(context.req.path)
      ? await readWebBuildVersion()
      : null
    if (webBuildVersion !== null) {
      requestWebBuildVersions.set(context.req.raw, webBuildVersion)
    }
    bindHttpRequestMeta(context.req.raw.headers, {
      method: context.req.raw.method,
      pathname: context.req.path,
    })
    if (telemetry === undefined) {
      await next()
      attachServiceResponseHeaders(context, correlationId, webBuildVersion ?? undefined)
      return
    }
    await telemetry.runHttpSpan(
      {
        method: context.req.method,
        route: '/unmatched',
        correlationId,
      },
      async (setResult) => {
        await next()
        attachServiceResponseHeaders(context, correlationId, webBuildVersion ?? undefined)
        setResult({
          route: resolveTelemetryHttpRoute(context),
          statusCode: context.res.status,
          ...(context.error === undefined ? {} : { error: context.error }),
        })
      },
    )
  }
}

export function createAppErrorHandler(telemetry?: ClinMeshTelemetry) {
  return function handleAppError(error: unknown, context: Context) {
    const correlationId = requestCorrelationIds.get(context.req.raw) ?? requestCorrelationId(context)
    const webBuildVersion = requestWebBuildVersions.get(context.req.raw)
    if (error instanceof DemoProfileCapabilityError) {
      attachServiceResponseHeaders(context, correlationId, webBuildVersion)
      return demoProfileCapabilityErrorResponse(context, error)
    }
    if (error instanceof ModuleDisabledError || error instanceof AgentActionProposalError) {
      attachServiceResponseHeaders(context, correlationId, webBuildVersion)
      return context.json(apiErrorBody(context, error.code, error.message), error.status)
    }
    reportRuntimeError({
      correlationId,
      error,
      method: context.req.method,
      route: context.req.routePath,
      scope: 'http',
    })
    telemetry?.log('error', TELEMETRY_LOG_EVENTS.runtimeError, {
      correlationId,
      scope: 'http',
      method: context.req.method.toUpperCase(),
      route: resolveTelemetryHttpRoute(context),
      errorType: safeTelemetryErrorType(error),
      errorCode: safeTelemetryErrorCode(error),
    })
    attachServiceResponseHeaders(context, correlationId, webBuildVersion)
    if (context.req.path === '/fhir' || context.req.path.startsWith('/fhir/')) {
      return context.json(
        {
          resourceType: 'OperationOutcome' as const,
          issue: [{ severity: 'error' as const, code: 'exception', diagnostics: 'The FHIR request could not be completed' }],
        },
        500,
        { 'Content-Type': 'application/fhir+json' },
      )
    }
    return context.json({
      error: { code: 'INTERNAL_ERROR', correlationId, message: 'The ClinMesh request could not be completed' },
    }, 500)
  }
}

export function createCommandReceiptsHandler(identity: IdentityPort, commands: CommandExecutor) {
  return async (context: Context) => {
    try {
      const query = commandReceiptQuerySchema.parse(context.req.query())
      const actor = await identity.resolveReceiptActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
        query.operationId,
      )
      return context.json(readHisCommandReceipt(commands, actor, query.operationId, query.idempotencyKey))
    } catch (error) {
      if (error instanceof z.ZodError) return invalidInputResponse(context)
      if (error instanceof IdentityError || error instanceof CommandReceiptNotFoundError) {
        return context.json(apiErrorBody(context, error.code, error.message), error.status)
      }
      if (error instanceof CommandConflictError || error instanceof WorkspaceContextError) {
        return context.json(apiErrorBody(context, error.code, error.message), 409)
      }
      throw error
    }
  }
}

export function mountStaticWebAssets(
  app: Hono,
  webRoot: string,
  launchFrameAncestors: readonly string[] = [],
): void {
  app.use('/assets/*', async (context, next) => {
    await next()
    if (context.req.method === 'GET' || context.req.method === 'HEAD') {
      context.header('Access-Control-Allow-Origin', '*')
    }
  })
  app.use('/widget-runtime/*', async (context, next) => {
    await next()
    if (context.req.method === 'GET' || context.req.method === 'HEAD') {
      applyWidgetRuntimeSecurityHeaders(context)
    }
  })
  const entryPointFrameAncestorsCsp = launchFrameAncestors.length > 0
    ? `frame-ancestors 'self' ${launchFrameAncestors.join(' ')}`
    : "frame-ancestors 'self'"
  app.use('*', async (context, next) => {
    await next()
    if (context.req.method !== 'GET' && context.req.method !== 'HEAD') return
    const path = context.req.path
    if (isServicePath(path) || path === '/widget-runtime' || path.startsWith('/widget-runtime/')) {
      return
    }
    if (context.res.headers.has('content-security-policy')) return
    const contentType = context.res.headers.get('content-type')?.toLowerCase() ?? ''
    if (path === '/' || path === '/index.html' || contentType.includes('text/html')) {
      const headers = new Headers(context.res.headers)
      headers.set('Content-Security-Policy', entryPointFrameAncestorsCsp)
      context.res = new Response(context.res.body, {
        headers,
        status: context.res.status,
        statusText: context.res.statusText,
      })
    }
  })
  app.use('*', serveStatic({ root: webRoot, precompressed: true }))
  const serveEntryPoint = serveStatic({ root: webRoot, path: 'index.html' })
  app.get('*', async (context, next) => {
    if (isServicePath(context.req.path) || extname(context.req.path) !== '') return context.notFound()
    const response = await serveEntryPoint(context, next)
    if (response === undefined) return context.notFound()
    const headers = new Headers(response.headers)
    headers.set('Content-Security-Policy', entryPointFrameAncestorsCsp)
    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    })
  })
}

export function mountPatientAssets(
  app: Hono,
  root?: string,
  allowRoleplay = false,
  demoProfile?: DemoProfileId,
): void {
  const assets = root && serveStatic({ root, rewriteRequestPath: path => path.slice(2) })
  const page = root && serveStatic({ root, path: 'index.html' })
  const followupAndResultsDisabled = isDemoProfileCapabilityDisabled(demoProfile, 'patient-followup-and-results')
  app.all('/p/*', async context => {
    context.header('Cache-Control', 'no-store')
    context.header('Referrer-Policy', 'no-referrer')
    context.header('X-Content-Type-Options', 'nosniff')
    context.header('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'")
    if (!assets || !page || !['GET', 'HEAD'].includes(context.req.method)) return context.notFound()
    const path = context.req.path
    if (!allowRoleplay && path === '/p/roleplay') return context.notFound()
    if (
      followupAndResultsDisabled
      && (
        path === '/p/followup'
        || path.startsWith('/p/followup/')
        || path === '/p/results'
        || path.startsWith('/p/results/')
      )
    ) {
      return context.notFound()
    }
    const serve = path.startsWith('/p/assets/') || extname(path) ? assets : page
    return await serve(context, async () => {}) ?? context.notFound()
  })
}
