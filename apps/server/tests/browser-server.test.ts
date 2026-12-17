import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { startServer } from '../src/server.ts'
import { startBrowserServer } from './browser-server.ts'

function requestWithAgent(
  url: string,
  agent: http.Agent,
  headers?: Record<string, string>,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string; reusedSocket: boolean }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          reusedSocket: req.reusedSocket,
        })
      })
    })
    req.on('error', reject)
  })
}

describe('HTTP keep-alive and browser-server shutdown lifecycle', () => {
  it('configures startServer keepAliveTimeout and headersTimeout above Node defaults', async () => {
    const server = startServer({ hostname: '127.0.0.1', port: 0 })
    try {
      await once(server, 'listening')
      const httpServer = server as http.Server
      expect(httpServer.keepAliveTimeout).toBeGreaterThanOrEqual(65_000)
      expect(httpServer.headersTimeout).toBeGreaterThan(httpServer.keepAliveTimeout)
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error === undefined ? resolve() : reject(error))
        if ('closeAllConnections' in server) server.closeAllConnections()
      })
    }
  })

  it('keeps browser-server HTTP keep-alive sockets open past Node default 6s cutoff without ECONNRESET', async () => {
    const webRoot = await mkdtemp(join(tmpdir(), 'clinmesh-browser-server-web-'))
    const app = await startBrowserServer(webRoot)
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    try {
      const first = await requestWithAgent(`${app.origin}/api/health`, agent)
      expect(first.statusCode).toBe(200)
      const keepAliveHeader = String(first.headers['keep-alive'] ?? '')
      const timeoutMatch = /timeout=(\d+)/.exec(keepAliveHeader)
      expect(Number(timeoutMatch?.[1] ?? '0')).toBeGreaterThanOrEqual(60)

      await new Promise(resolve => setTimeout(resolve, 6_200))

      const second = await requestWithAgent(`${app.origin}/api/health`, agent)
      expect(second.statusCode).toBe(200)
      expect(second.reusedSocket).toBe(true)
    } finally {
      agent.destroy()
      await app.close()
      await rm(webRoot, { recursive: true, force: true })
    }
  }, 30_000)

  it('drains in-flight requests before closing SQLite during browser-server shutdown', async () => {
    const webRoot = await mkdtemp(join(tmpdir(), 'clinmesh-browser-server-web-'))
    const app = await startBrowserServer(webRoot)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const signIn = await fetch(`${app.origin}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: app.origin },
        body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password: app.password }),
      })
      expect(signIn.status).toBe(200)
      const cookie = signIn.headers.getSetCookie().map(item => item.split(';', 1)[0]).join('; ')
      expect(cookie.length).toBeGreaterThan(0)

      let entered!: () => void
      let release!: () => void
      const requestEntered = new Promise<void>(resolve => { entered = resolve })
      const allowProceed = new Promise<void>(resolve => { release = resolve })
      const originalFetch = app.runtime.app.fetch.bind(app.runtime.app)
      let intercepted = false
      app.runtime.app.fetch = (async (request: Request, ...rest: unknown[]) => {
        if (!intercepted && new URL(request.url).pathname === '/api/his/v1/doctor/queue') {
          intercepted = true
          entered()
          await allowProceed
        }
        return await (originalFetch as (req: Request, ...args: unknown[]) => Promise<Response>)(request, ...rest)
      }) as typeof app.runtime.app.fetch

      const inFlightResponse = fetch(`${app.origin}/api/his/v1/doctor/queue?pageSize=20`, {
        headers: { cookie },
      })
      await requestEntered

      const closing = app.close()
      await new Promise(resolve => setTimeout(resolve, 50))
      release()

      const response = await inFlightResponse
      await closing
      await app.close()

      expect(response.status).toBe(200)
      const loggedErrors = errorSpy.mock.calls.map(args => args.map(String).join(' ')).join('\n')
      expect(loggedErrors).not.toContain('The database connection is not open')
    } finally {
      errorSpy.mockRestore()
      await app.close()
      await rm(webRoot, { recursive: true, force: true })
    }
  }, 30_000)
})
