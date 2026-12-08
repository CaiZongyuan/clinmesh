import type { Server as HttpServer } from 'node:http'
import { serve } from '@hono/node-server'
import type { Hono } from 'hono'
import { createApp, type CreateAppOptions } from './app.ts'

export const SUPERVISED_RESTART_EXIT_CODE = 75

export interface StartServerOptions extends CreateAppOptions {
  app?: Hono
  hostname: string
  port: number
}

export interface SupervisedRestartServerHandle {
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
    readonly runtime: SupervisedRestartRuntimeHandle
  } | undefined
  let restarting = false

  const executeGracefulRestart = async (): Promise<void> => {
    logger.info('ClinMesh supervised restart: stopping HTTP listener and draining runtime handles…')
    try {
      if (target !== undefined) {
        await closeHttpServerGracefully(target.server, drainTimeoutMs)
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
      setTimeout(() => {
        void executeGracefulRestart()
      }, flushDelayMs)
    },
    isRestarting() {
      return restarting
    },
  }
}

export function startServer(options: StartServerOptions) {
  const app = options.app ?? createApp(options)

  const server = serve({
    fetch: app.fetch,
    hostname: options.hostname,
    port: options.port,
  })
  // Disable Node's default 300s request timeout so long-lived clinician SSE event streams are never dropped mid-chunk.
  if ('requestTimeout' in server) {
    ;(server as HttpServer).requestTimeout = 0
  }

  if (options.identity !== undefined && options.voice !== undefined) {
    options.voice.attachSttWebSocket?.(server as HttpServer, options.identity)
  }

  return server
}
