import { AsyncLocalStorage } from 'node:async_hooks'
import type { Server as HttpServer, ServerResponse } from 'node:http'
import { serve, type ServerType } from '@hono/node-server'
import { Hono } from 'hono'
import { createApp, type CreateAppOptions } from './app.ts'
import type { ClinMeshTelemetry } from './kernel/index.ts'

export const SUPERVISED_RESTART_EXIT_CODE = 75
export const DEFAULT_METRICS_HOST = '127.0.0.1'
export const DEFAULT_METRICS_PORT = 9464
export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8'
const HTTP_KEEP_ALIVE_TIMEOUT_MS = 65_000
const HTTP_HEADERS_TIMEOUT_MS = 66_000

const restartResponse = new AsyncLocalStorage<Promise<void>>()

export interface StartServerOptions extends CreateAppOptions {
  app?: Hono & { closeWorkspaceEvents?: () => void }
  hostname: string
  port: number
}

export interface StartMetricsServerOptions {
  /** 默认绑定本机回环 `127.0.0.1`，由部署方显式配置为院内网地址。 */
  hostname?: string
  port: number
  telemetry: ClinMeshTelemetry
}

export interface SupervisedRestartServerHandle {
  closeWorkspaceEvents?: () => void
  close(callback?: (error?: Error) => void): unknown
  closeIdleConnections?: () => void
  closeAllConnections?: () => void
}

export interface SupervisedRestartRuntimeHandle {
  close(): Promise<void>
}

export interface SupervisedRestartControllerOptions {
  readonly flushDelayMs?: number
  readonly drainTimeoutMs?: number
  readonly exit?: (code: number) => void
  readonly logger?: Pick<Console, 'info' | 'error'>
}

export interface SupervisedRestartController {
  bind(target: {
    readonly server: SupervisedRestartServerHandle
    readonly extraServers?: readonly SupervisedRestartServerHandle[]
    readonly runtime: SupervisedRestartRuntimeHandle
  }): void
  schedule(): void
  isRestarting(): boolean
}

function closeHttpServerGracefully(
  server: SupervisedRestartServerHandle,
  drainTimeoutMs: number,
): Promise<void> {
  return new Promise((resolveClose) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(forceTimer)
      resolveClose()
    }
    const forceTimer = setTimeout(() => {
      server.closeAllConnections?.()
      finish()
    }, drainTimeoutMs)
    forceTimer.unref()
    try {
      server.close(() => {
        finish()
      })
      server.closeWorkspaceEvents?.()
      server.closeIdleConnections?.()
    } catch {
      finish()
    }
  })
}

/**
 * Schedules a graceful drain-and-exit sequence for supervised restarts
 * (`CLINMESH_SUPERVISED_RESTART=1`):
 * 1. Yields briefly so the HTTP 200 `{ accepted: true, mode: 'supervised' }` response flushes.
 * 2. Stops accepting new HTTP connections and drains in-flight requests.
 * 3. Awaits `runtime.close()` (closing Operational/Catalog/Reference/Guideline SQLite,
 *    DuckDB/DuckLake handles, and `pi-durable` checkpoints cleanly — zero Windows `EBUSY`).
 * 4. Exits with sentinel code `SUPERVISED_RESTART_EXIT_CODE` (`75`).
 */
export function createSupervisedRestartController(
  options: SupervisedRestartControllerOptions = {},
): SupervisedRestartController {
  const flushDelayMs = Math.max(0, options.flushDelayMs ?? 50)
  const drainTimeoutMs = Math.max(50, options.drainTimeoutMs ?? 3_000)
  const exit = options.exit ?? ((code: number) => process.exit(code))
  const logger = options.logger ?? console

  let target: {
    readonly server: SupervisedRestartServerHandle
    readonly extraServers?: readonly SupervisedRestartServerHandle[]
    readonly runtime: SupervisedRestartRuntimeHandle
  } | undefined
  let restarting = false

  const executeGracefulRestart = async (): Promise<void> => {
    logger.info('ClinMesh supervised restart: stopping HTTP listener and draining runtime handles…')
    try {
      if (target !== undefined) {
        await Promise.all([
          closeHttpServerGracefully(target.server, drainTimeoutMs),
          ...(target.extraServers ?? []).map(extra => closeHttpServerGracefully(extra, drainTimeoutMs)),
        ])
        await target.runtime.close()
      }
    } catch (error) {
      logger.error('ClinMesh supervised restart encountered an error while closing runtime:', error)
    } finally {
      exit(SUPERVISED_RESTART_EXIT_CODE)
    }
  }

  return {
    bind(nextTarget) {
      target = nextTarget
    },
    schedule() {
      if (restarting) return
      restarting = true
      const scheduleDrain = () => {
        setTimeout(() => { void executeGracefulRestart() }, flushDelayMs)
      }
      const flushed = restartResponse.getStore()
      if (flushed) void flushed.then(() => { setImmediate(scheduleDrain) })
      else scheduleDrain()
    },
    isRestarting() {
      return restarting
    },
  }
}

function attachKeepAliveCloseDrain(server: ServerType): void {
  if (!('closeIdleConnections' in server)) return
  const httpServer = server as HttpServer
  const activeResponses = new Set<ServerResponse>()
  let closing = false

  const closeIdleIfClosing = (): void => {
    if (closing || !httpServer.listening) {
      httpServer.closeIdleConnections()
    }
  }

  const originalClose = httpServer.close.bind(httpServer)
  httpServer.close = function closeWithKeepAliveDrain(
    this: HttpServer,
    callback?: (error?: Error) => void,
  ): HttpServer {
    closing = true
    for (const response of activeResponses) {
      response.shouldKeepAlive = false
      if (!response.headersSent) {
        response.setHeader('connection', 'close')
      }
    }
    const result = callback === undefined ? originalClose() : originalClose(callback)
    httpServer.closeIdleConnections()
    return result
  }

  httpServer.on('request', (_request, response) => {
    if (closing || !httpServer.listening) {
      response.shouldKeepAlive = false
      if (!response.headersSent) {
        response.setHeader('connection', 'close')
      }
    }
    activeResponses.add(response)
    response.once('close', () => {
      activeResponses.delete(response)
      closeIdleIfClosing()
    })
  })
}

export function startServer(options: StartServerOptions) {
  const app = options.app ?? createApp(options)

  const server = serve({
    fetch(request, env) {
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/api/assembly/v1/restart') {
        return app.fetch(request, env)
      }
      const flushed = new Promise<void>(resolve => {
        env.outgoing.once('finish', resolve)
        env.outgoing.once('close', resolve)
      })
      return restartResponse.run(flushed, () => app.fetch(request, env))
    },
    hostname: options.hostname,
    port: options.port,
  })

  if ('keepAliveTimeout' in server) {
    server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS
    server.headersTimeout = Math.max(server.headersTimeout, HTTP_HEADERS_TIMEOUT_MS)
  }
  attachKeepAliveCloseDrain(server)

  if (options.identity !== undefined && options.voice !== undefined) {
    options.voice.attachSttWebSocket?.(server as HttpServer, options.identity)
  }

  return Object.assign(server, { closeWorkspaceEvents: () => app.closeWorkspaceEvents?.() })
}

/**
 * 构建仅挂载在独立指标监听器上的 Prometheus `/metrics` Hono 应用（绝不挂载到主业务 HTTP 端口）。
 */
export function createMetricsApp(telemetry: ClinMeshTelemetry): Hono {
  const app = new Hono()
  app.get('/metrics', (context) => {
    const body = telemetry.metrics.renderPrometheus()
    return context.body(body, 200, {
      'Cache-Control': 'no-store',
      'Content-Type': PROMETHEUS_CONTENT_TYPE,
    })
  })
  app.all('/metrics', (context) => {
    context.header('Allow', 'GET')
    return context.text('Method Not Allowed', 405)
  })
  app.notFound(context => context.text('Not Found', 404))
  return app
}

/**
 * 启动独立的 Prometheus `/metrics` HTTP 监听器。
 * 默认绑定本机回环 `127.0.0.1`，由部署方显式改为院内网地址后再对监控采集开放。
 */
export function startMetricsServer(options: StartMetricsServerOptions) {
  const metricsApp = createMetricsApp(options.telemetry)
  const server = serve({
    fetch: metricsApp.fetch,
    hostname: options.hostname ?? DEFAULT_METRICS_HOST,
    port: options.port,
  })
  attachKeepAliveCloseDrain(server)
  return server
}
