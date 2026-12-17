import { createServer } from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { createByokSsrfGuard } from '../src/infrastructure/agents/byok-ssrf-guard.ts'

vi.mock('node:dns', async importOriginal => ({
  ...await importOriginal<typeof import('node:dns')>(),
  lookup: (host: string, _opts: unknown, done: (error: null, ips: { address: string; family: number }[]) => void) =>
    done(null, [{ address: host === 'internal.example.com' ? '10.0.0.1' : '93.184.216.34', family: 4 }]),
}))

afterEach(() => vi.unstubAllEnvs())

it('仅为指定的公开 HTTPS 模型域名使用环境代理，禁止代理本机地址', async () => {
  const proxy = createServer()
  const targets: string[] = []
  proxy.on('connect', (req, socket) => {
    targets.push(req.url ?? '')
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const address = proxy.address()
  if (!address || typeof address === 'string') throw new Error('Missing test port')
  vi.stubEnv('https_proxy', `http://127.0.0.1:${address.port}`)
  vi.stubEnv('no_proxy', '')
  const guard = createByokSsrfGuard({ proxyHosts: ['example.com', 'localhost', 'internal.example.com'] })
  try {
    await expect(guard.fetch('https://localhost/')).rejects.toMatchObject({ code: 'LLM_SSRF_BLOCKED' })
    await expect(guard.fetch('https://internal.example.com/')).rejects.toMatchObject({ code: 'LLM_SSRF_BLOCKED' })
    await expect(guard.fetch('https://example.com/', { signal: AbortSignal.timeout(3000) })).rejects.toThrow()
    expect(targets).toEqual(['example.com:443'])
  } finally {
    await guard.close()
    proxy.closeAllConnections()
    proxy.close()
  }
})

it('遵循 redirect: "error" 策略并在遇 HTTP 重定向时取消响应体且阻断外发', async () => {
  const originalFetch = globalThis.fetch
  let canceled = false
  vi.stubGlobal('fetch', vi.fn(async () => ({
    status: 307,
    headers: new Headers({ location: 'https://other.example.com/v1/chat/completions' }),
    body: { cancel: async () => { canceled = true } },
  })))
  const guard = createByokSsrfGuard()
  try {
    await expect(
      guard.fetch('https://example.com/v1/chat/completions', { method: 'POST', redirect: 'error' }),
    ).rejects.toMatchObject({ code: 'LLM_SSRF_BLOCKED' })
    expect(canceled).toBe(true)
  } finally {
    vi.stubGlobal('fetch', originalFetch)
    await guard.close()
  }
})
