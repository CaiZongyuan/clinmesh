import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import http2 from 'node:http2'
import https from 'node:https'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { readServerStartupConfig } from '../src/config.ts'
import { classifyLlmError } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import { ByokSsrfError, createByokSsrfGuard } from '../src/infrastructure/agents/byok-ssrf-guard.ts'
import { OpenAIChatCompletionsClient } from '../src/infrastructure/ai/openai-chat-completions.ts'
import {
  connectDashScopeWebSocket,
  VoiceServiceError,
} from '../src/infrastructure/voice/bailian-voice-config.ts'
import {
  CredentialStoreError,
  DEFAULT_DEVELOPMENT_ENV_FILENAME,
  DEFAULT_SANDBOX_MASTER_KEY_FILENAME,
  DEFAULT_SERVER_CREDENTIALS_FILENAME,
  OutboundProxyError,
  ServerCredentialStore,
  effectivePort,
  isEnvProxyEnabled,
  isHostBypassedByNoProxy,
  resolveOutboundProxy,
  sanitizeProxyErrorMessage,
  sanitizeProxyUrlForLogs,
  type OutboundDnsLookup,
} from '../src/kernel/index.ts'

const tempDirs: string[] = []
const closeHooks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function registerCleanup(hook: () => Promise<void> | void): void {
  closeHooks.push(hook)
}

afterEach(async () => {
  while (closeHooks.length > 0) {
    const hook = closeHooks.pop()!
    await Promise.resolve(hook()).catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function generateSelfSignedCert(
  hostnames: readonly string[],
  ips: readonly string[] = ['127.0.0.1'],
): { key: string; cert: string } {
  const dir = makeTempDir('clinmesh-proxy-tls-')
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  const sanEntries = [
    ...hostnames.map(host => `DNS:${host}`),
    ...ips.map(ip => `IP:${ip}`),
  ]
  const cn = hostnames[0] ?? ips[0] ?? 'localhost'
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '2',
    '-subj',
    `/CN=${cn}`,
    '-addext',
    `subjectAltName=${sanEntries.join(',')}`,
  ], { stdio: 'ignore' })
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
  }
}

function makeFixedLookup(addressByHost: Record<string, string | readonly string[]>): OutboundDnsLookup {
  return (hostname, options, callback) => {
    const entry = addressByHost[hostname.toLowerCase()]
    if (entry === undefined) {
      const err = new Error(`ENOTFOUND ${hostname}`) as NodeJS.ErrnoException
      err.code = 'ENOTFOUND'
      callback(err, [])
      return
    }
    const list = Array.isArray(entry) ? entry : [entry]
    if (options.all) {
      callback(
        null,
        list.map(address => ({ address, family: net.isIP(address) === 6 ? 6 : 4 })),
      )
      return
    }
    const first = list[0]!
    callback(null, first, net.isIP(first) === 6 ? 6 : 4)
  }
}

interface MockConnectProxy {
  readonly port: number
  readonly connectRequests: Array<{
    readonly target: string
    readonly proxyAuthorization?: string | undefined
  }>
  close(): Promise<void>
}

async function startMockConnectProxy(options: {
  readonly routeTarget: (authority: string) => { host: string; port: number } | undefined
  readonly expectedProxyAuth?: string | undefined
  readonly rejectWithStatus?: number | undefined
  readonly stallConnect?: boolean | undefined
  readonly tlsCert?: { key: string; cert: string } | undefined
}): Promise<MockConnectProxy> {
  const connectRequests: Array<{ target: string; proxyAuthorization?: string | undefined }> = []
  const openSockets = new Set<net.Socket>()

  const server = options.tlsCert === undefined
    ? http.createServer((_req, res) => {
        res.writeHead(405)
        res.end('CONNECT only')
      })
    : https.createServer(options.tlsCert, (_req, res) => {
        res.writeHead(405)
        res.end('CONNECT only')
      })

  server.on('connect', (req, clientSocket, head) => {
    const socket = clientSocket as net.Socket
    openSockets.add(socket)
    socket.once('close', () => openSockets.delete(socket))

    const target = req.url ?? ''
    const proxyAuthorization = typeof req.headers['proxy-authorization'] === 'string'
      ? req.headers['proxy-authorization']
      : undefined
    connectRequests.push({ target, proxyAuthorization })

    if (options.stallConnect) {
      return
    }

    if (options.rejectWithStatus !== undefined) {
      socket.write(`HTTP/1.1 ${options.rejectWithStatus} Proxy Rejected\r\nConnection: close\r\n\r\n`)
      socket.end()
      return
    }

    if (options.expectedProxyAuth !== undefined && proxyAuthorization !== options.expectedProxyAuth) {
      socket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nConnection: close\r\n\r\n')
      socket.end()
      return
    }

    const mapped = options.routeTarget(target)
    if (mapped === undefined) {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      socket.end()
      return
    }

    const upstream = net.connect(mapped.port, mapped.host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) {
        upstream.write(head)
      }
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    openSockets.add(upstream)
    upstream.once('close', () => openSockets.delete(upstream))
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })

  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()))
  const port = (server.address() as AddressInfo).port
  const close = async () => {
    for (const sock of openSockets) {
      try { sock.destroy() } catch { /* ignore */ }
    }
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
  }
  registerCleanup(close)
  return { port, connectRequests, close }
}

async function allocateClosedPort(): Promise<number> {
  const srv = net.createServer()
  await new Promise<void>((resolvePromise) => srv.listen(0, '127.0.0.1', () => resolvePromise()))
  const port = (srv.address() as AddressInfo).port
  await new Promise<void>((resolvePromise) => srv.close(() => resolvePromise()))
  return port
}

describe('outbound-proxy helpers and NO_PROXY matching', () => {
  it('enables proxy only when NODE_USE_ENV_PROXY=1 and honors forceDirect and NO_PROXY rules', () => {
    expect(isEnvProxyEnabled({})).toBe(false)
    expect(isEnvProxyEnabled({ NODE_USE_ENV_PROXY: '0' })).toBe(false)
    expect(isEnvProxyEnabled({ NODE_USE_ENV_PROXY: 'true' })).toBe(false)
    expect(isEnvProxyEnabled({ NODE_USE_ENV_PROXY: '1' })).toBe(true)

    const target = new URL('https://api.openai.com/v1/chat/completions')
    expect(resolveOutboundProxy(target, {
      env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
    })).toBeUndefined()
    expect(resolveOutboundProxy(target, {
      env: { NODE_USE_ENV_PROXY: '0', HTTPS_PROXY: 'http://127.0.0.1:7890' },
    })).toBeUndefined()
    expect(resolveOutboundProxy(target, {
      env: { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7890' },
      forceDirect: true,
    })).toBeUndefined()

    const resolved = resolveOutboundProxy(target, {
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: 'http://proxy-user:my%2Fsecret@127.0.0.1:7890',
      },
    })
    expect(resolved).toBeDefined()
    expect(resolved?.sanitizedProxy).toBe('http://127.0.0.1:7890')
    expect(resolved?.authorizationHeader).toBe(
      `Basic ${Buffer.from('proxy-user:my/secret', 'utf8').toString('base64')}`,
    )

    // Combines both lowercase no_proxy and uppercase NO_PROXY
    expect(resolveOutboundProxy(new URL('https://sub.corp.example/v1'), {
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        no_proxy: 'localhost,127.0.0.1',
        NO_PROXY: '*.corp.example',
      },
    })).toBeUndefined()

    expect(isHostBypassedByNoProxy(new URL('https://a.jd.com/v1'), '*jd.com')).toBe(true)
    expect(isHostBypassedByNoProxy(new URL('https://192.168.31.10:8000/v1'), '192.168.31.0/24')).toBe(true)
    expect(isHostBypassedByNoProxy(new URL('https://192.168.32.10:8000/v1'), '192.168.31.0/24')).toBe(false)
    expect(isHostBypassedByNoProxy(new URL('https://192.168.5.9/v1'), '192.168.*')).toBe(true)
    expect(isHostBypassedByNoProxy(new URL('https://api.example.com:8443/v1'), 'api.example.com:8443')).toBe(true)
    expect(isHostBypassedByNoProxy(new URL('https://api.example.com/v1'), 'api.example.com:8443')).toBe(false)
    expect(isHostBypassedByNoProxy(new URL('https://api.example.com/v1'), '*')).toBe(true)

    // Default wss:// port is 443 (not 80), matching :443 NO_PROXY rules
    expect(effectivePort(new URL('wss://dashscope.aliyuncs.com/api-ws/v1/inference'))).toBe(443)
    expect(effectivePort(new URL('ws://onprem.local/asr'))).toBe(80)
    expect(isHostBypassedByNoProxy(
      new URL('wss://dashscope.aliyuncs.com/api-ws/v1/inference'),
      'dashscope.aliyuncs.com:443',
    )).toBe(true)
    expect(isHostBypassedByNoProxy(
      new URL('wss://dashscope.aliyuncs.com/api-ws/v1/inference'),
      'dashscope.aliyuncs.com:80',
    )).toBe(false)
  })

  it('fails closed on unsupported or malformed proxy URLs and redacts proxy credentials', () => {
    const target = new URL('https://api.openai.com/v1')
    expect(() => resolveOutboundProxy(target, {
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: 'socks5://alice:super-secret-pass@127.0.0.1:1080',
      },
    })).toThrowError(OutboundProxyError)

    try {
      resolveOutboundProxy(target, {
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: 'socks5://alice:super-secret-pass@127.0.0.1:1080',
        },
      })
    } catch (error) {
      expect(error).toBeInstanceOf(OutboundProxyError)
      const proxyErr = error as OutboundProxyError
      expect(proxyErr.code).toBe('OUTBOUND_PROXY_INVALID')
      expect(proxyErr.status).toBe(502)
      expect(proxyErr.message).not.toContain('super-secret-pass')
      expect(proxyErr.message).not.toContain('alice')
    }

    for (const malformed of [
      'not-a-valid-proxy-url',
      'http://u:p@ss-secret@host:bad',
      'http://u:space secret@host:bad',
      '1u:raw-secret@host:7890',
      'alice:raw-secret@host:7890',
    ]) {
      try {
        resolveOutboundProxy(target, {
          env: {
            NODE_USE_ENV_PROXY: '1',
            HTTPS_PROXY: malformed,
          },
        })
        expect.unreachable(`should reject malformed proxy ${malformed}`)
      } catch (error) {
        expect(error).toBeInstanceOf(OutboundProxyError)
        const proxyErr = error as OutboundProxyError
        expect(proxyErr.code).toBe('OUTBOUND_PROXY_INVALID')
        expect(proxyErr.message).not.toContain('ss-secret')
        expect(proxyErr.message).not.toContain('space secret')
        expect(proxyErr.message).not.toContain('raw-secret')
        expect(proxyErr.message).not.toContain('alice:')
      }
    }

    const proxyUrl = new URL('http://alice:p%40ssword@127.0.0.1:7890')
    expect(sanitizeProxyUrlForLogs(proxyUrl)).toBe('http://127.0.0.1:7890')
    const token = Buffer.from('alice:p@ssword', 'utf8').toString('base64')
    const sanitized = sanitizeProxyErrorMessage(
      `Failed http://alice:p%40ssword@127.0.0.1:7890 with p@ssword and Basic ${token}`,
      proxyUrl,
    )
    expect(sanitized).not.toContain('p@ssword')
    expect(sanitized).not.toContain('p%40ssword')
    expect(sanitized).not.toContain(token)

    expect(classifyLlmError('OUTBOUND_PROXY_INVALID: bad proxy').code).toBe('OUTBOUND_PROXY_INVALID')
    expect(classifyLlmError('OUTBOUND_PROXY_FAILED: connection refused').code).toBe('OUTBOUND_PROXY_FAILED')
  })
})

describe('ByokSsrfGuard with NODE_USE_ENV_PROXY', () => {
  it('routes public HTTPS LLM calls through authenticated HTTP CONNECT proxy, strips cross-origin redirect auth, and blocks SSRF pre-proxy', async () => {
    const tlsCert = generateSelfSignedCert(['llm.public.test', 'other.public.test'])
    const receivedRequests: Array<{ path: string; host: string; auth?: string | undefined; apiKey?: string | undefined }> = []

    const httpsServer = https.createServer(tlsCert, (req, res) => {
      const host = req.headers.host ?? ''
      receivedRequests.push({
        path: req.url ?? '/',
        host,
        auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        apiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
      })
      if (req.url === '/redirect-public' || req.url === '/redirect-public/chat/completions') {
        res.writeHead(302, { location: `https://other.public.test:${httpsPort}/final` })
        res.end()
        return
      }
      if (req.url === '/redirect-private') {
        res.writeHead(302, { location: 'http://127.0.0.1:80/secret' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
    await new Promise<void>((resolvePromise) => httpsServer.listen(0, '127.0.0.1', () => resolvePromise()))
    const httpsPort = (httpsServer.address() as AddressInfo).port
    registerCleanup(() => new Promise<void>((resolvePromise) => httpsServer.close(() => resolvePromise())))

    const onPremServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ onPrem: true }))
    })
    await new Promise<void>((resolvePromise) => onPremServer.listen(0, '127.0.0.1', () => resolvePromise()))
    const onPremPort = (onPremServer.address() as AddressInfo).port
    registerCleanup(() => new Promise<void>((resolvePromise) => onPremServer.close(() => resolvePromise())))

    const expectedAuth = `Basic ${Buffer.from('clinmesh-proxy:proxy-secret-99', 'utf8').toString('base64')}`
    const proxy = await startMockConnectProxy({
      expectedProxyAuth: expectedAuth,
      routeTarget: (authority) => (
        authority === `llm.public.test:${httpsPort}` || authority === `other.public.test:${httpsPort}`
          ? { host: '127.0.0.1', port: httpsPort }
          : undefined
      ),
    })

    const lookup = makeFixedLookup({
      'llm.public.test': '93.184.216.34',
      'other.public.test': '93.184.216.35',
      'loopback.evil.test': '127.0.0.1',
      'private.evil.test': '10.0.0.5',
      'metadata.evil.test': '169.254.169.254',
      'fakeip.clash.test': '198.18.0.1',
    })

    const guard = createByokSsrfGuard({
      allowPrivateHosts: [`127.0.0.1:${onPremPort}`],
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: `http://clinmesh-proxy:proxy-secret-99@127.0.0.1:${proxy.port}`,
        HTTP_PROXY: `http://clinmesh-proxy:proxy-secret-99@127.0.0.1:${proxy.port}`,
        NO_PROXY: 'bypass.public.test',
      },
      lookup,
      proxyRequestTls: { ca: tlsCert.cert },
    })
    registerCleanup(() => guard.close())

    // 1. Proxied public HTTPS request with Proxy-Authorization
    const okRes = await guard.fetch(`https://llm.public.test:${httpsPort}/v1/chat`, {
      headers: { Authorization: 'Bearer sk-llm-test' },
    })
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ ok: true, path: '/v1/chat' })
    expect(proxy.connectRequests).toHaveLength(1)
    expect(proxy.connectRequests[0]).toEqual({
      target: `llm.public.test:${httpsPort}`,
      proxyAuthorization: expectedAuth,
    })

    // 2. Allowlisted on-prem private endpoint ALWAYS goes direct (zero new proxy connections)
    const beforeOnPremCount = proxy.connectRequests.length
    const onPremRes = await guard.fetch(`http://127.0.0.1:${onPremPort}/v1/models`)
    expect(onPremRes.status).toBe(200)
    expect(await onPremRes.json()).toEqual({ onPrem: true })
    expect(proxy.connectRequests.length).toBe(beforeOnPremCount)

    // 3. Pre-proxy local DNS SSRF block (loopback, private, metadata, Clash Fake-IP) NEVER touches proxy
    //    Even when a CIDR rule allows 10.0.0.0/8 for direct on-prem targets, a non-allowlisted hostname
    //    resolving to 10.0.0.5 MUST NOT be routed to an external proxy.
    const cidrGuard = createByokSsrfGuard({
      allowPrivateHosts: ['10.0.0.0/8'],
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: `http://clinmesh-proxy:proxy-secret-99@127.0.0.1:${proxy.port}`,
      },
      lookup,
      proxyRequestTls: { ca: tlsCert.cert },
    })
    registerCleanup(() => cidrGuard.close())
    const beforeSsrfCount = proxy.connectRequests.length
    for (const evilHost of [
      'loopback.evil.test',
      'private.evil.test',
      'metadata.evil.test',
      'fakeip.clash.test',
    ]) {
      await expect(guard.fetch(`https://${evilHost}:${httpsPort}/v1`)).rejects.toThrowError(ByokSsrfError)
    }
    await expect(cidrGuard.fetch(`https://private.evil.test:${httpsPort}/v1`)).rejects.toThrowError(ByokSsrfError)
    expect(proxy.connectRequests.length).toBe(beforeSsrfCount)

    // 4. Cross-origin 302 redirect strips Authorization / x-api-key headers
    receivedRequests.length = 0
    const redirectRes = await guard.fetch(`https://llm.public.test:${httpsPort}/redirect-public`, {
      headers: {
        Authorization: 'Bearer sk-top-secret',
        'x-api-key': 'sk-anthropic-secret',
      },
    })
    expect(redirectRes.status).toBe(200)
    expect(receivedRequests).toHaveLength(2)
    expect(receivedRequests[0]?.auth).toBe('Bearer sk-top-secret')
    expect(receivedRequests[1]?.path).toBe('/final')
    expect(receivedRequests[1]?.auth).toBeUndefined()
    expect(receivedRequests[1]?.apiKey).toBeUndefined()

    // 5. Redirect to private/loopback target is blocked before second hop
    const beforePrivRedirect = proxy.connectRequests.length
    await expect(guard.fetch(`https://llm.public.test:${httpsPort}/redirect-private`)).rejects.toThrowError(ByokSsrfError)
    expect(proxy.connectRequests.length).toBe(beforePrivRedirect)

    // 6. NO_PROXY bypass never touches proxy (fails direct lookup to non-routable IP or skips proxy)
    const noProxyGuard = createByokSsrfGuard({
      allowPrivateHosts: ['127.0.0.1'],
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: `http://clinmesh-proxy:proxy-secret-99@127.0.0.1:${proxy.port}`,
        NO_PROXY: 'onprem-bypass.local',
      },
      lookup: makeFixedLookup({ 'onprem-bypass.local': '127.0.0.1' }),
      isRegisteredDestination: url => url.hostname === 'onprem-bypass.local',
    })
    registerCleanup(() => noProxyGuard.close())
    const beforeBypass = proxy.connectRequests.length
    const bypassRes = await noProxyGuard.fetch(`http://onprem-bypass.local:${onPremPort}/v1`)
    expect(bypassRes.status).toBe(200)
    expect(proxy.connectRequests.length).toBe(beforeBypass)

    // 7. When NODE_USE_ENV_PROXY is unset, even with HTTP_PROXY/HTTPS_PROXY set, requests stay direct (0 proxy hits)
    const disabledProxyGuard = createByokSsrfGuard({
      allowPrivateHosts: [`127.0.0.1:${onPremPort}`],
      env: {
        HTTP_PROXY: `http://clinmesh-proxy:proxy-secret-99@127.0.0.1:${proxy.port}`,
        HTTPS_PROXY: `http://clinmesh-proxy:proxy-secret-99@127.0.0.1:${proxy.port}`,
      },
    })
    registerCleanup(() => disabledProxyGuard.close())
    const beforeDisabled = proxy.connectRequests.length
    const directRes = await disabledProxyGuard.fetch(`http://127.0.0.1:${onPremPort}/v1`)
    expect(directRes.status).toBe(200)
    expect(proxy.connectRequests.length).toBe(beforeDisabled)

    // 8. OpenAIChatCompletionsClient wired with followRedirects:false routes via HTTPS proxy and rejects 302
    const httpsProxyCert = generateSelfSignedCert(['proxy.corp.test'])
    const httpsProxy = await startMockConnectProxy({
      tlsCert: httpsProxyCert,
      expectedProxyAuth: expectedAuth,
      routeTarget: (authority) => (
        authority === `llm.public.test:${httpsPort}`
          ? { host: '127.0.0.1', port: httpsPort }
          : undefined
      ),
    })
    const chatGuard = createByokSsrfGuard({
      followRedirects: false,
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: `https://clinmesh-proxy:proxy-secret-99@127.0.0.1:${httpsProxy.port}`,
      },
      lookup,
      proxyTls: { ca: httpsProxyCert.cert },
      proxyRequestTls: { ca: tlsCert.cert },
    })
    registerCleanup(() => chatGuard.close())
    const chatDirect302 = await chatGuard.fetch(`https://llm.public.test:${httpsPort}/redirect-public`)
    expect(chatDirect302.status).toBe(302)
    expect(httpsProxy.connectRequests).toHaveLength(1)
    const chatClient = new OpenAIChatCompletionsClient({
      apiKey: 'sk-server-default',
      baseUrl: `https://llm.public.test:${httpsPort}/redirect-public`,
      fetch: chatGuard.fetch,
    })
    await expect(chatClient.completeJson({
      model: 'synthetic-model',
      schemaName: 'test',
      jsonSchema: { type: 'object', properties: {} },
      systemPrompt: 'sys',
      userPayload: { hello: true },
    })).rejects.toThrow(/redirects are disabled/)

    // 9. Pure HTTP/2 (ALPN h2, allowHTTP1: false) upstream behind HTTP CONNECT proxy succeeds cleanly
    const h2Cert = generateSelfSignedCert(['h2.public.test'])
    const h2Server = http2.createSecureServer({ key: h2Cert.key, cert: h2Cert.cert, allowHTTP1: false })
    h2Server.on('stream', (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
      stream.respond({ ':status': 200, 'content-type': 'application/json' })
      stream.end(JSON.stringify({ h2: true, path: headers[':path'] }))
    })
    await new Promise<void>((resolvePromise) => h2Server.listen(0, '127.0.0.1', () => resolvePromise()))
    const h2Port = (h2Server.address() as AddressInfo).port
    registerCleanup(() => new Promise<void>((resolvePromise) => h2Server.close(() => resolvePromise())))

    const h2Proxy = await startMockConnectProxy({
      expectedProxyAuth: expectedAuth,
      routeTarget: (authority) => (
        authority === `h2.public.test:${h2Port}`
          ? { host: '127.0.0.1', port: h2Port }
          : undefined
      ),
    })
    const h2Guard = createByokSsrfGuard({
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: `http://clinmesh-proxy:proxy-secret-99@127.0.0.1:${h2Proxy.port}`,
      },
      lookup: makeFixedLookup({ 'h2.public.test': '93.184.216.36' }),
      proxyRequestTls: { ca: h2Cert.cert },
    })
    registerCleanup(() => h2Guard.close())
    const h2Res = await h2Guard.fetch(`https://h2.public.test:${h2Port}/v1/h2-check`)
    expect(h2Res.status).toBe(200)
    expect(await h2Res.json()).toEqual({ h2: true, path: '/v1/h2-check' })
    expect(h2Proxy.connectRequests).toHaveLength(1)
  })

  it('fails closed when proxy is unreachable or invalid without leaking proxy credentials', async () => {
    const closedPort = await allocateClosedPort()
    const lookup = makeFixedLookup({ 'llm.public.test': '93.184.216.34' })

    const unreachableGuard = createByokSsrfGuard({
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: `http://ops:hidden-proxy-pw@127.0.0.1:${closedPort}`,
      },
      lookup,
    })
    registerCleanup(() => unreachableGuard.close())

    await expect(unreachableGuard.fetch('https://llm.public.test/v1')).rejects.toThrowError(OutboundProxyError)
    try {
      await unreachableGuard.fetch('https://llm.public.test/v1')
    } catch (error) {
      expect(error).toBeInstanceOf(OutboundProxyError)
      const proxyErr = error as OutboundProxyError
      expect(proxyErr.code).toBe('OUTBOUND_PROXY_FAILED')
      expect(proxyErr.message).not.toContain('hidden-proxy-pw')
      expect(proxyErr.message).not.toContain('ops:')
    }

    const invalidGuard = createByokSsrfGuard({
      env: {
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: 'socks5://ops:hidden-socks-pw@127.0.0.1:1080',
      },
      lookup,
    })
    registerCleanup(() => invalidGuard.close())

    try {
      await invalidGuard.fetch('https://llm.public.test/v1')
      expect.unreachable('should reject socks5 proxy')
    } catch (error) {
      expect(error).toBeInstanceOf(OutboundProxyError)
      const proxyErr = error as OutboundProxyError
      expect(proxyErr.code).toBe('OUTBOUND_PROXY_INVALID')
      expect(proxyErr.message).not.toContain('hidden-socks-pw')
    }
  })
})

describe('connectDashScopeWebSocket with NODE_USE_ENV_PROXY', () => {
  it('tunnels wss:// through authenticated HTTP CONNECT proxy, forwards headers and text/binary frames, and enforces SSRF/bypass/fail-closed rules', async () => {
    const tlsCert = generateSelfSignedCert(['dashscope.public.test'])
    const observedHeaders: Array<{ auth?: string | undefined; workspace?: string | undefined }> = []

    const wssHttpServer = https.createServer(tlsCert)
    const wss = new WebSocketServer({ server: wssHttpServer })
    wss.on('connection', (socket, req) => {
      observedHeaders.push({
        auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        workspace: typeof req.headers['x-dashscope-workspace'] === 'string'
          ? req.headers['x-dashscope-workspace']
          : undefined,
      })
      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          socket.send(data, { binary: true })
        } else {
          socket.send(`echo:${String(data)}`)
        }
      })
    })
    await new Promise<void>((resolvePromise) => wssHttpServer.listen(0, '127.0.0.1', () => resolvePromise()))
    const wssPort = (wssHttpServer.address() as AddressInfo).port
    registerCleanup(async () => {
      await new Promise<void>((resolvePromise) => wss.close(() => resolvePromise()))
      await new Promise<void>((resolvePromise) => wssHttpServer.close(() => resolvePromise()))
    })

    // Local direct WS server for registered on-prem speech endpoint test
    const directWsHttp = http.createServer()
    const directWss = new WebSocketServer({ server: directWsHttp })
    directWss.on('connection', (socket) => {
      socket.on('message', (data) => socket.send(`direct:${String(data)}`))
    })
    await new Promise<void>((resolvePromise) => directWsHttp.listen(0, '127.0.0.1', () => resolvePromise()))
    const directWsPort = (directWsHttp.address() as AddressInfo).port
    registerCleanup(async () => {
      await new Promise<void>((resolvePromise) => directWss.close(() => resolvePromise()))
      await new Promise<void>((resolvePromise) => directWsHttp.close(() => resolvePromise()))
    })

    const expectedAuth = `Basic ${Buffer.from('voice-proxy:voice-secret-42', 'utf8').toString('base64')}`
    const proxy = await startMockConnectProxy({
      expectedProxyAuth: expectedAuth,
      routeTarget: (authority) => (
        authority === `dashscope.public.test:${wssPort}`
          ? { host: '127.0.0.1', port: wssPort }
          : undefined
      ),
    })

    const lookup = makeFixedLookup({
      'dashscope.public.test': '47.95.10.20',
      'evil-loopback.voice.test': '127.0.0.1',
      'evil-fakeip.voice.test': '198.18.0.5',
    })

    // 1. Proxied WSS handshake (including portless default wss:// -> CONNECT :443) + text & binary frames
    const defaultPortProxy = await startMockConnectProxy({
      expectedProxyAuth: expectedAuth,
      routeTarget: (authority) => (
        authority === 'dashscope.public.test:443'
          ? { host: '127.0.0.1', port: wssPort }
          : undefined
      ),
    })
    const defaultPortUpstream = await connectDashScopeWebSocket(
      {
        token: 'sk-dashscope-token-xyz',
        workspace: 'ws-clinic-01',
        wsUrl: 'wss://dashscope.public.test/api-ws/v1/inference',
        source: 'server',
      },
      undefined,
      5_000,
      {
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: `http://voice-proxy:voice-secret-42@127.0.0.1:${defaultPortProxy.port}`,
        },
        lookup,
        tlsOptions: { ca: tlsCert.cert },
      },
    )
    expect(defaultPortProxy.connectRequests).toEqual([{
      target: 'dashscope.public.test:443',
      proxyAuthorization: expectedAuth,
    }])
    defaultPortUpstream.close()

    // 1b. HTTPS proxy with distinct proxy certificate validates proxy host/IP (not target Host header)
    const httpsProxyCert = generateSelfSignedCert(['proxy.corp.test'])
    const httpsVoiceProxy = await startMockConnectProxy({
      tlsCert: httpsProxyCert,
      expectedProxyAuth: expectedAuth,
      routeTarget: (authority) => (
        authority === `dashscope.public.test:${wssPort}`
          ? { host: '127.0.0.1', port: wssPort }
          : undefined
      ),
    })
    const httpsProxiedUpstream = await connectDashScopeWebSocket(
      {
        token: 'sk-dashscope-token-xyz',
        workspace: 'ws-clinic-01',
        wsUrl: `wss://dashscope.public.test:${wssPort}/api-ws/v1/inference`,
        source: 'server',
      },
      undefined,
      5_000,
      {
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: `https://voice-proxy:voice-secret-42@127.0.0.1:${httpsVoiceProxy.port}`,
        },
        lookup,
        proxyTlsOptions: { ca: httpsProxyCert.cert },
        tlsOptions: { ca: tlsCert.cert },
      },
    )
    expect(httpsVoiceProxy.connectRequests).toHaveLength(1)
    httpsProxiedUpstream.close()

    // 1b2. Proxied IP-literal wss:// validates certificate strictly against the target IP (not Node's default 'localhost')
    const publicIpCert = generateSelfSignedCert([], ['93.184.216.34'])
    const ipWssHttp = https.createServer(publicIpCert)
    const ipWss = new WebSocketServer({ server: ipWssHttp })
    await new Promise<void>((resolvePromise) => ipWssHttp.listen(0, '127.0.0.1', () => resolvePromise()))
    const ipWssPort = (ipWssHttp.address() as AddressInfo).port
    registerCleanup(async () => {
      await new Promise<void>((resolvePromise) => ipWss.close(() => resolvePromise()))
      await new Promise<void>((resolvePromise) => ipWssHttp.close(() => resolvePromise()))
    })
    const localhostOnlyCert = generateSelfSignedCert(['localhost'], [])
    const localhostWssHttp = https.createServer(localhostOnlyCert)
    const localhostWss = new WebSocketServer({ server: localhostWssHttp })
    await new Promise<void>((resolvePromise) => localhostWssHttp.listen(0, '127.0.0.1', () => resolvePromise()))
    const localhostWssPort = (localhostWssHttp.address() as AddressInfo).port
    registerCleanup(async () => {
      await new Promise<void>((resolvePromise) => localhostWss.close(() => resolvePromise()))
      await new Promise<void>((resolvePromise) => localhostWssHttp.close(() => resolvePromise()))
    })
    const ipTargetProxy = await startMockConnectProxy({
      expectedProxyAuth: expectedAuth,
      routeTarget: (authority) => {
        if (authority === `93.184.216.34:${ipWssPort}`) return { host: '127.0.0.1', port: ipWssPort }
        if (authority === `93.184.216.34:${localhostWssPort}`) return { host: '127.0.0.1', port: localhostWssPort }
        return undefined
      },
    })
    const ipOkUpstream = await connectDashScopeWebSocket(
      {
        token: 'sk-dashscope-token-xyz',
        wsUrl: `wss://93.184.216.34:${ipWssPort}/api-ws/v1/inference`,
        source: 'server',
      },
      undefined,
      5_000,
      {
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: `http://voice-proxy:voice-secret-42@127.0.0.1:${ipTargetProxy.port}`,
        },
        tlsOptions: { ca: publicIpCert.cert },
      },
    )
    ipOkUpstream.close()
    await expect(connectDashScopeWebSocket(
      {
        token: 'sk-dashscope-token-xyz',
        wsUrl: `wss://93.184.216.34:${localhostWssPort}/api-ws/v1/inference`,
        source: 'server',
      },
      undefined,
      5_000,
      {
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: `http://voice-proxy:voice-secret-42@127.0.0.1:${ipTargetProxy.port}`,
        },
        tlsOptions: { ca: localhostOnlyCert.cert },
      },
    )).rejects.toMatchObject({ code: 'VOICE_UPSTREAM_FAILED' })

    // 1c. Proxied WSS handshake + text & binary frames over HTTP CONNECT proxy
    const upstream = await connectDashScopeWebSocket(
      {
        token: 'sk-dashscope-token-xyz',
        workspace: 'ws-clinic-01',
        wsUrl: `wss://dashscope.public.test:${wssPort}/api-ws/v1/inference`,
        source: 'server',
      },
      undefined,
      5_000,
      {
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: `http://voice-proxy:voice-secret-42@127.0.0.1:${proxy.port}`,
        },
        lookup,
        tlsOptions: { ca: tlsCert.cert },
      },
    )

    expect(proxy.connectRequests).toHaveLength(1)
    expect(proxy.connectRequests[0]).toEqual({
      target: `dashscope.public.test:${wssPort}`,
      proxyAuthorization: expectedAuth,
    })
    expect(observedHeaders[0]).toEqual({
      auth: 'Bearer sk-dashscope-token-xyz',
      workspace: 'ws-clinic-01',
    })

    const receivedText = new Promise<string>((resolvePromise) => upstream.onText(resolvePromise))
    const receivedBinary = new Promise<Uint8Array>((resolvePromise) => upstream.onBinary(resolvePromise))
    upstream.sendText('hello-voice')
    upstream.sendBinary(new Uint8Array([1, 2, 3, 4]))
    expect(await receivedText).toBe('echo:hello-voice')
    expect(Array.from(await receivedBinary)).toEqual([1, 2, 3, 4])
    upstream.close()

    // 2. Registered on-prem speech endpoint bypasses proxy even when NODE_USE_ENV_PROXY=1
    const beforeDirectCount = proxy.connectRequests.length
    const directUpstream = await connectDashScopeWebSocket(
      {
        token: 'sk-local',
        wsUrl: `ws://127.0.0.1:${directWsPort}/asr`,
        source: 'server',
      },
      undefined,
      5_000,
      {
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTP_PROXY: `http://voice-proxy:voice-secret-42@127.0.0.1:${proxy.port}`,
        },
        isRegisteredDestination: url => url.hostname === '127.0.0.1' && Number(url.port) === directWsPort,
      },
    )
    const directReply = new Promise<string>((resolvePromise) => directUpstream.onText(resolvePromise))
    directUpstream.sendText('ping')
    expect(await directReply).toBe('direct:ping')
    directUpstream.close()
    expect(proxy.connectRequests.length).toBe(beforeDirectCount)

    // 3. Pre-proxy DNS SSRF block (loopback, Fake-IP, and CIDR-allowlisted private IP) NEVER hits proxy
    const beforeSsrfCount = proxy.connectRequests.length
    for (const evilHost of ['evil-loopback.voice.test', 'evil-fakeip.voice.test']) {
      await expect(connectDashScopeWebSocket(
        {
          token: 'sk-dashscope-token-xyz',
          wsUrl: `wss://${evilHost}:${wssPort}/api-ws/v1/inference`,
          source: 'server',
        },
        undefined,
        5_000,
        {
          env: {
            NODE_USE_ENV_PROXY: '1',
            HTTPS_PROXY: `http://voice-proxy:voice-secret-42@127.0.0.1:${proxy.port}`,
          },
          lookup,
        },
      )).rejects.toThrowError(VoiceServiceError)
    }
    await expect(connectDashScopeWebSocket(
      {
        token: 'sk-dashscope-token-xyz',
        wsUrl: `wss://rebind-cidr.voice.test:${wssPort}/api-ws/v1/inference`,
        source: 'server',
      },
      undefined,
      5_000,
      {
        allowPrivateHosts: ['10.0.0.0/8'],
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: `http://voice-proxy:voice-secret-42@127.0.0.1:${proxy.port}`,
        },
        lookup: makeFixedLookup({ 'rebind-cidr.voice.test': '10.0.0.5' }),
      },
    )).rejects.toThrowError(VoiceServiceError)
    expect(proxy.connectRequests.length).toBe(beforeSsrfCount)

    // 4. Proxy HTTP 407 auth failure fails closed and never leaks password or token
    try {
      await connectDashScopeWebSocket(
        {
          token: 'sk-dashscope-token-xyz',
          wsUrl: `wss://dashscope.public.test:${wssPort}/api-ws/v1/inference`,
          source: 'server',
        },
        undefined,
        5_000,
        {
          env: {
            NODE_USE_ENV_PROXY: '1',
            HTTPS_PROXY: `http://voice-proxy:wrong-secret-pw@127.0.0.1:${proxy.port}`,
          },
          lookup,
        },
      )
      expect.unreachable('expected HTTP 407 failure')
    } catch (error) {
      expect(error).toBeInstanceOf(VoiceServiceError)
      const voiceErr = error as VoiceServiceError
      expect(voiceErr.code).toBe('VOICE_UPSTREAM_FAILED')
      expect(voiceErr.message).toContain('407')
      expect(voiceErr.message).not.toContain('wrong-secret-pw')
      expect(voiceErr.message).not.toContain('sk-dashscope-token-xyz')
    }

    // 5. Invalid proxy protocol (socks5://) fails closed
    await expect(connectDashScopeWebSocket(
      {
        token: 'sk-dashscope-token-xyz',
        wsUrl: `wss://dashscope.public.test:${wssPort}/api-ws/v1/inference`,
        source: 'server',
      },
      undefined,
      5_000,
      {
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: 'socks5://voice-proxy:socks-secret@127.0.0.1:1080',
        },
        lookup,
      },
    )).rejects.toMatchObject({ code: 'VOICE_UPSTREAM_FAILED' })

    // 6. AbortSignal cancels a stalled CONNECT tunnel cleanly
    const stalledProxy = await startMockConnectProxy({
      routeTarget: () => undefined,
      stallConnect: true,
    })
    const abortController = new AbortController()
    setTimeout(() => abortController.abort(), 80)
    await expect(connectDashScopeWebSocket(
      {
        token: 'sk-dashscope-token-xyz',
        wsUrl: `wss://dashscope.public.test:${wssPort}/api-ws/v1/inference`,
        source: 'server',
      },
      abortController.signal,
      5_000,
      {
        env: {
          NODE_USE_ENV_PROXY: '1',
          HTTPS_PROXY: `http://127.0.0.1:${stalledProxy.port}`,
        },
        lookup,
      },
    )).rejects.toMatchObject({ code: 'VOICE_SESSION_ABORTED' })
  })
})

describe('sandbox credential master key alignment across dev and production start', () => {
  const DEV_ENV_KEY = 'sandbox-development-env-master-key-0001-abcdef'
  const STRAY_LEGACY_KEY = 'sandbox-stray-legacy-master-key-0002-ghijkl'
  const UNKNOWN_KEY = 'sandbox-unknown-external-master-key-0003-mnopqr'

  it('reuses .data/development.env key in production-like start without generating .dev-credential-master-key', () => {
    const dataDir = makeTempDir('clinmesh-sandbox-dev-to-start-')
    writeFileSync(
      join(dataDir, DEFAULT_DEVELOPMENT_ENV_FILENAME),
      `CLINMESH_CREDENTIAL_MASTER_KEY=${DEV_ENV_KEY}\n`,
      { mode: 0o600 },
    )

    // Step 1: Saved via dev (explicit masterKey from development.env)
    const devStore = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: dataDir,
      masterKey: DEV_ENV_KEY,
    })
    devStore.setLlmCredential('actor-doctor', {
      provider: 'openai-compatible',
      apiKey: 'sk-sandbox-dev-secret-1234',
      baseUrl: 'https://llm.example.invalid/v1',
    })

    // Step 2: Switched to `start` (no explicit masterKey in env)
    const startStore = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: dataDir,
    })
    expect(startStore.hasMasterKey()).toBe(true)
    expect(startStore.getActiveKeyVersion()).toBe(devStore.getActiveKeyVersion())
    expect(startStore.getLlmCredential('actor-doctor', 'openai-compatible')?.apiKey).toBe('sk-sandbox-dev-secret-1234')
    expect(existsSync(join(dataDir, DEFAULT_SANDBOX_MASTER_KEY_FILENAME))).toBe(false)
  })

  it('prevents a stray .dev-credential-master-key from shadowing the matching .data/development.env key in both start and dev', () => {
    const workspace = makeTempDir('clinmesh-sandbox-stray-key-')
    const dataDir = join(workspace, '.data')
    writeFileSync(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n')

    // 1. Initial `pnpm dev:server` run bootstraps .data/development.env
    const initialStartup = readServerStartupConfig({}, workspace)
    const devEnvKey = initialStartup.config.credentialMasterKey!
    expect(devEnvKey).toMatch(/^[\w-]{43}$/)

    // 2. Credentials encrypted with development.env key
    const initialStore = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: dataDir,
      masterKey: devEnvKey,
    })
    initialStore.setLlmCredential('actor-doctor', {
      provider: 'openai-compatible',
      apiKey: 'sk-key-encrypted-by-dev-env',
    })

    // 3. Simulate a stray conflicting .dev-credential-master-key created by an earlier build
    writeFileSync(join(dataDir, DEFAULT_SANDBOX_MASTER_KEY_FILENAME), `${STRAY_LEGACY_KEY}\n`, { mode: 0o600 })

    // 4. Production-start ServerCredentialStore matches development.env key by activeKeyVersion
    const startStore = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: dataDir,
    })
    expect(startStore.getLlmCredential('actor-doctor', 'openai-compatible')?.apiKey).toBe('sk-key-encrypted-by-dev-env')

    // 5. Development readServerStartupConfig ALSO picks development.env key instead of being shadowed
    const startup = readServerStartupConfig({}, workspace)
    expect(startup.config.credentialMasterKey).toBe(devEnvKey)
  })

  it('preserves legacy .dev-credential-master-key when existing credentials match it', () => {
    const workspace = makeTempDir('clinmesh-sandbox-legacy-key-')
    const dataDir = join(workspace, '.data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n')
    writeFileSync(join(dataDir, DEFAULT_SANDBOX_MASTER_KEY_FILENAME), `${STRAY_LEGACY_KEY}\n`, { mode: 0o600 })

    const legacyStore = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: dataDir,
      masterKey: STRAY_LEGACY_KEY,
    })
    legacyStore.setLlmCredential('actor-doctor', {
      provider: 'openai-compatible',
      apiKey: 'sk-legacy-secret',
    })

    const reopened = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: dataDir,
    })
    expect(reopened.getLlmCredential('actor-doctor', 'openai-compatible')?.apiKey).toBe('sk-legacy-secret')

    // readServerStartupConfig leaves CLINMESH_CREDENTIAL_MASTER_KEY unset so legacy key file stays authoritative
    const startup = readServerStartupConfig({}, workspace)
    expect(startup.config.credentialMasterKey).toBeUndefined()
  })

  it('fails closed with CREDENTIAL_MASTER_KEY_MISMATCH and does not create .dev-credential-master-key when existing store matches no candidate', () => {
    const dataDir = makeTempDir('clinmesh-sandbox-mismatch-')
    const originalStore = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: dataDir,
      masterKey: UNKNOWN_KEY,
    })
    originalStore.setLlmCredential('actor-doctor', {
      provider: 'openai-compatible',
      apiKey: 'sk-existing-secret-from-unknown-key',
    })
    expect(existsSync(join(dataDir, DEFAULT_SERVER_CREDENTIALS_FILENAME))).toBe(true)

    const mismatchStore = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: dataDir,
    })
    expect(mismatchStore.hasMasterKey()).toBe(false)
    expect(existsSync(join(dataDir, DEFAULT_SANDBOX_MASTER_KEY_FILENAME))).toBe(false)

    expect(() => mismatchStore.assertReadyForDecryption('BYOK provider')).toThrowError(CredentialStoreError)
    try {
      mismatchStore.getLlmCredential('actor-doctor', 'openai-compatible')
      expect.unreachable('should fail with CREDENTIAL_MASTER_KEY_MISMATCH')
    } catch (error) {
      expect(error).toBeInstanceOf(CredentialStoreError)
      expect((error as CredentialStoreError).code).toBe('CREDENTIAL_MASTER_KEY_MISMATCH')
    }
    expect(existsSync(join(dataDir, DEFAULT_SANDBOX_MASTER_KEY_FILENAME))).toBe(false)

    // Also verify `dev` startup (readServerStartupConfig) withholds non-matching development.env key
    // when .dev-credential-master-key is absent so writes cannot silently overwrite activeKeyVersion.
    const devWorkspace = makeTempDir('clinmesh-sandbox-dev-mismatch-')
    const devDataDir = join(devWorkspace, '.data')
    writeFileSync(join(devWorkspace, 'pnpm-workspace.yaml'), 'packages: []\n')
    readServerStartupConfig({}, devWorkspace)
    const externalStore = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: devDataDir,
      masterKey: UNKNOWN_KEY,
    })
    externalStore.setLlmCredential('actor-doctor', {
      provider: 'openai-compatible',
      apiKey: 'sk-unknown-key-secret',
    })
    const devStartup = readServerStartupConfig({}, devWorkspace)
    expect(devStartup.config.credentialMasterKey).toBeUndefined()
    const devMismatchStore = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: devDataDir,
      masterKey: devStartup.config.credentialMasterKey,
    })
    expect(devMismatchStore.hasMasterKey()).toBe(false)
    expect(() => devMismatchStore.setLlmCredential('actor-doctor', {
      provider: 'openai-compatible',
      apiKey: 'sk-should-not-overwrite',
    })).toThrowError(CredentialStoreError)
    expect(existsSync(join(devDataDir, DEFAULT_SANDBOX_MASTER_KEY_FILENAME))).toBe(false)
  })

  it('auto-generates 0600 .dev-credential-master-key only in fresh empty sandbox and keeps live strictly isolated', () => {
    const freshSandbox = makeTempDir('clinmesh-sandbox-fresh-')
    const freshStore = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: freshSandbox,
    })
    expect(freshStore.hasMasterKey()).toBe(true)
    const generatedKeyPath = join(freshSandbox, DEFAULT_SANDBOX_MASTER_KEY_FILENAME)
    expect(existsSync(generatedKeyPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(generatedKeyPath).mode & 0o777).toBe(0o600)
    }

    // Live mode MUST ignore both .data/development.env and .data/.dev-credential-master-key
    const liveDir = makeTempDir('clinmesh-live-isolated-')
    writeFileSync(
      join(liveDir, DEFAULT_DEVELOPMENT_ENV_FILENAME),
      `CLINMESH_CREDENTIAL_MASTER_KEY=${DEV_ENV_KEY}\n`,
      { mode: 0o600 },
    )
    writeFileSync(
      join(liveDir, DEFAULT_SANDBOX_MASTER_KEY_FILENAME),
      `${STRAY_LEGACY_KEY}\n`,
      { mode: 0o600 },
    )

    const liveStore = new ServerCredentialStore({
      worldMode: 'live',
      runtimeDataDir: liveDir,
    })
    expect(liveStore.hasMasterKey()).toBe(false)
    try {
      liveStore.assertReadyForDecryption('live startup')
      expect.unreachable('live without explicit masterKey must fail')
    } catch (error) {
      expect(error).toBeInstanceOf(CredentialStoreError)
      expect((error as CredentialStoreError).code).toBe('CREDENTIAL_MASTER_KEY_REQUIRED')
    }
  })
})
