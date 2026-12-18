import { Agent as HttpAgent, request as httpRequest, type ClientRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
import WebSocket from 'ws'
import {
  DEFAULT_SAMBERT_VOICE,
  VOICE_RUNTIME_HEADERS,
  type SambertVoiceId,
} from '@clinmesh/contracts/voice'

export const DEFAULT_DASHSCOPE_WS_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000

export type VoiceServiceErrorCode =
  | 'VOICE_PROVIDER_UNCONFIGURED'
  | 'VOICE_UPSTREAM_AUTH_FAILED'
  | 'VOICE_UPSTREAM_FAILED'
  | 'VOICE_UPSTREAM_TIMEOUT'
  | 'VOICE_INVALID_AUDIO'
  | 'VOICE_SESSION_ABORTED'
  | 'VOICE_RATE_LIMITED'
  | 'VOICE_CONCURRENCY_LIMIT'
  | 'VOICE_FORBIDDEN'

export type VoiceServiceErrorStatus = 400 | 401 | 403 | 429 | 502 | 503 | 504

export class VoiceServiceError extends Error {
  readonly code: VoiceServiceErrorCode
  readonly status: VoiceServiceErrorStatus
  readonly retryAfterSec?: number | undefined

  constructor(
    code: VoiceServiceErrorCode,
    message: string,
    status?: VoiceServiceErrorStatus,
    retryAfterSec?: number,
  ) {
    super(message)
    this.name = 'VoiceServiceError'
    this.code = code
    this.status = status ?? (
      code === 'VOICE_PROVIDER_UNCONFIGURED'
        ? 503
        : code === 'VOICE_UPSTREAM_AUTH_FAILED'
          ? 401
          : code === 'VOICE_RATE_LIMITED' || code === 'VOICE_CONCURRENCY_LIMIT'
            ? 429
            : code === 'VOICE_UPSTREAM_TIMEOUT'
              ? 504
              : code === 'VOICE_SESSION_ABORTED'
                ? 400
                : code === 'VOICE_FORBIDDEN'
                  ? 403
                  : 502
    )
    if (retryAfterSec !== undefined) {
      this.retryAfterSec = Math.max(1, Math.ceil(retryAfterSec))
    }
  }
}

export interface ServerVoiceConfig {
  bailianToken?: string | undefined
  bailianWorkspace?: string | undefined
  bailianWsUrl?: string | undefined
  defaultVoice?: SambertVoiceId | undefined
}

export interface VoiceCredentialOverrides {
  apiKey?: string | undefined
  workspace?: string | undefined
}

export interface ResolvedBailianCredentials {
  token: string
  wsUrl: string
  workspace?: string | undefined
  source: 'byok' | 'server'
}

export interface VoiceUpstreamConnectTimings {
  readonly dnsMs?: number | undefined
  readonly tcpMs?: number | undefined
  readonly tlsMs?: number | undefined
  readonly wsUpgradeMs: number
  readonly totalConnectMs: number
  readonly ipFamily?: number | undefined
  readonly viaProxy: boolean
}

export interface VoiceUpstreamSocket {
  readonly connectTimings?: VoiceUpstreamConnectTimings | undefined
  sendText: (payload: string) => void
  sendBinary: (chunk: Uint8Array) => void
  close: (code?: number, reason?: string) => void
  onText: (handler: (payload: string) => void) => void
  onBinary: (handler: (chunk: Uint8Array) => void) => void
  onClose: (handler: (code: number, reason: string) => void) => void
  onError: (handler: (error: Error) => void) => void
}

export type ConnectVoiceUpstream = (
  credentials: ResolvedBailianCredentials,
  signal?: AbortSignal,
) => Promise<VoiceUpstreamSocket>

export function extractVoiceCredentialOverrides(headers: Headers): VoiceCredentialOverrides {
  const apiKey = headers.get(VOICE_RUNTIME_HEADERS.apiKey)?.trim()
  const workspace = headers.get(VOICE_RUNTIME_HEADERS.workspace)?.trim()
  return {
    ...(apiKey !== undefined && apiKey.length > 0 ? { apiKey } : {}),
    ...(workspace !== undefined && workspace.length > 0 ? { workspace } : {}),
  }
}

const VALID_BAILIAN_WORKSPACE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/

function sanitizeBailianWorkspace(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (trimmed === undefined || trimmed.length === 0) return undefined
  return VALID_BAILIAN_WORKSPACE_RE.test(trimmed) ? trimmed : undefined
}

export function resolveBailianEndpoint(options: {
  wsUrl?: string | undefined
  workspace?: string | undefined
}): { wsUrl: string; workspace?: string | undefined } {
  const workspace = sanitizeBailianWorkspace(options.workspace)
  const explicitUrl = options.wsUrl?.trim()
  if (explicitUrl !== undefined && explicitUrl.length > 0) {
    return {
      wsUrl: explicitUrl,
      ...(workspace !== undefined ? { workspace } : {}),
    }
  }
  if (workspace !== undefined) {
    return {
      wsUrl: `wss://${workspace}.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference`,
      workspace,
    }
  }
  return { wsUrl: DEFAULT_DASHSCOPE_WS_URL }
}

export function resolveBailianCredentials(
  serverConfig: ServerVoiceConfig | undefined,
  overrides: VoiceCredentialOverrides | undefined,
): ResolvedBailianCredentials | null {
  const byokToken = overrides?.apiKey?.trim()
  if (byokToken !== undefined && byokToken.length > 0) {
    const endpoint = resolveBailianEndpoint({
      wsUrl: serverConfig?.bailianWsUrl,
      workspace: overrides?.workspace ?? serverConfig?.bailianWorkspace,
    })
    return {
      token: byokToken,
      wsUrl: endpoint.wsUrl,
      ...(endpoint.workspace === undefined ? {} : { workspace: endpoint.workspace }),
      source: 'byok',
    }
  }
  const serverToken = serverConfig?.bailianToken?.trim()
  if (serverToken !== undefined && serverToken.length > 0) {
    const endpoint = resolveBailianEndpoint({
      wsUrl: serverConfig?.bailianWsUrl,
      workspace: serverConfig?.bailianWorkspace,
    })
    return {
      token: serverToken,
      wsUrl: endpoint.wsUrl,
      ...(endpoint.workspace === undefined ? {} : { workspace: endpoint.workspace }),
      source: 'server',
    }
  }
  return null
}

export function defaultSambertVoiceOf(serverConfig: ServerVoiceConfig | undefined): SambertVoiceId {
  return serverConfig?.defaultVoice ?? DEFAULT_SAMBERT_VOICE
}

function toUint8Array(data: WebSocket.RawData): Uint8Array {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (Array.isArray(data)) {
    const total = data.reduce((sum, item) => sum + item.byteLength, 0)
    const merged = new Uint8Array(total)
    let offset = 0
    for (const item of data) {
      merged.set(item, offset)
      offset += item.byteLength
    }
    return merged
  }
  return new Uint8Array(0)
}

/**
 * Resolves an HTTP/HTTPS proxy URL from environment variables, respecting `no_proxy` / `NO_PROXY`
 * and always bypassing loopback hosts so local tests and endpoints never hit external proxies.
 */
export function resolveVoiceProxyUrl(
  targetUrl: URL,
  env: NodeJS.ProcessEnv = process.env,
): URL | undefined {
  const bareHost = targetUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (bareHost === '' || bareHost === 'localhost' || bareHost === '127.0.0.1' || bareHost === '::1' || bareHost.startsWith('127.')) {
    return undefined
  }

  const isSecure = targetUrl.protocol === 'wss:' || targetUrl.protocol === 'https:'
  const effectivePort = targetUrl.port || (isSecure ? '443' : '80')

  const noProxyRaw = env.no_proxy ?? env.NO_PROXY ?? ''
  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*') return undefined

    let ruleHost = entry
    let rulePort: string | undefined
    if (entry.startsWith('[')) {
      const closeBracket = entry.indexOf(']')
      if (closeBracket !== -1) {
        ruleHost = entry.slice(1, closeBracket)
        if (entry[closeBracket + 1] === ':') {
          rulePort = entry.slice(closeBracket + 2)
        }
      }
    } else {
      const colonIdx = entry.indexOf(':')
      if (colonIdx !== -1 && entry.indexOf(':', colonIdx + 1) === -1) {
        ruleHost = entry.slice(0, colonIdx)
        rulePort = entry.slice(colonIdx + 1)
      }
    }
    if (rulePort !== undefined && rulePort !== '' && rulePort !== effectivePort) {
      continue
    }

    if (ruleHost.endsWith('.*')) {
      if (bareHost.startsWith(ruleHost.slice(0, -1))) return undefined
      continue
    }
    if (ruleHost.startsWith('*.')) {
      const domain = ruleHost.slice(2)
      if (bareHost === domain || bareHost.endsWith(`.${domain}`)) return undefined
      continue
    }
    if (ruleHost.startsWith('*')) {
      const suffix = ruleHost.slice(1)
      if (suffix.length > 0 && bareHost.endsWith(suffix)) return undefined
      continue
    }
    if (ruleHost.startsWith('.')) {
      const domain = ruleHost.slice(1)
      if (bareHost === domain || bareHost.endsWith(ruleHost)) return undefined
      continue
    }
    if (bareHost === ruleHost || bareHost.endsWith(`.${ruleHost}`)) {
      return undefined
    }
  }

  const rawProxy = isSecure
    ? (env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY)
    : (env.http_proxy || env.HTTP_PROXY)
  const trimmedProxy = rawProxy?.trim()
  if (!trimmedProxy) return undefined

  try {
    const parsedProxy = new URL(trimmedProxy)
    if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
      return undefined
    }
    return parsedProxy
  } catch {
    return undefined
  }
}

function createVoiceProxyAgent(
  proxyUrl: URL,
  targetUrl: URL,
  timeoutMs: number,
  signal?: AbortSignal,
  tlsOptions?: { ca?: string | Buffer | undefined },
): HttpAgent {
  const isSecureTarget = targetUrl.protocol === 'wss:' || targetUrl.protocol === 'https:'
  const bareTargetHost = targetUrl.hostname.replace(/^\[|\]$/g, '')
  const targetPort = targetUrl.port || (isSecureTarget ? '443' : '80')
  const authority = isIP(bareTargetHost) === 6
    ? `[${bareTargetHost}]:${targetPort}`
    : `${bareTargetHost}:${targetPort}`

  const isSecureProxy = proxyUrl.protocol === 'https:'
  const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/g, '')
  const proxyPort = Number(proxyUrl.port) || (isSecureProxy ? 443 : 80)
  const proxyHeaders: Record<string, string> = { Host: authority }
  if (proxyUrl.username !== '' || proxyUrl.password !== '') {
    const user = decodeURIComponent(proxyUrl.username)
    const pass = decodeURIComponent(proxyUrl.password)
    proxyHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
  }

  const agent = isSecureTarget
    ? new HttpsAgent({ keepAlive: false })
    : new HttpAgent({ keepAlive: false })

  agent.createConnection = (_options, callback) => {
    const notify = callback as ((err: Error | null, stream?: Duplex) => void) | undefined
    let settled = false
    let connectReq: ReturnType<typeof httpRequest> | undefined

    const cleanupSignal = () => {
      signal?.removeEventListener('abort', onAbort)
    }

    const finish = (err: Error | null, stream?: Duplex) => {
      if (settled) {
        if (stream && !stream.destroyed) {
          stream.destroy()
        }
        return
      }
      settled = true
      cleanupSignal()
      if (err !== null) {
        notify?.(err)
      } else if (stream !== undefined) {
        notify?.(null, stream)
      }
    }

    const onAbort = () => {
      connectReq?.destroy()
      finish(new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled'))
    }

    if (signal?.aborted) {
      finish(new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled'))
      return undefined
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const requestFn = isSecureProxy ? httpsRequest : httpRequest
    connectReq = requestFn({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: proxyHeaders,
      agent: false,
      timeout: timeoutMs,
    })

    connectReq.once('connect', (res, tunnelSocket, head) => {
      if (res.statusCode !== 200) {
        res.resume()
        tunnelSocket.destroy()
        finish(new Error(`Voice proxy CONNECT rejected with HTTP ${res.statusCode ?? 0}`))
        return
      }
      if (head.length > 0) {
        tunnelSocket.unshift(head)
      }
      if (!isSecureTarget) {
        finish(null, tunnelSocket)
        return
      }
      const tlsSocket = tlsConnect({
        socket: tunnelSocket,
        ...(isIP(bareTargetHost) === 0 ? { servername: bareTargetHost } : {}),
        ...(tlsOptions?.ca !== undefined ? { ca: tlsOptions.ca } : {}),
      })
      finish(null, tlsSocket)
    })

    connectReq.once('timeout', () => {
      connectReq?.destroy()
      finish(new Error('Timed out establishing HTTP CONNECT tunnel for Bailian voice service'))
    })

    connectReq.once('error', (error) => {
      finish(error instanceof Error ? error : new Error('Voice proxy CONNECT failed'))
    })

    connectReq.end()
    return undefined
  }

  return agent
}

/**
 * Opens an authenticated DashScope inference WebSocket using Node `ws`.
 * Automatically tunnels through HTTP(S) proxy (`https_proxy` / `http_proxy`) when configured
 * and never leaks the Bearer token or proxy credentials into error messages or URLs.
 */
export function connectDashScopeWebSocket(
  credentials: ResolvedBailianCredentials,
  signal?: AbortSignal,
  handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  env: NodeJS.ProcessEnv = process.env,
  tlsOptions?: { ca?: string | Buffer | undefined },
): Promise<VoiceUpstreamSocket> {
  return new Promise<VoiceUpstreamSocket>((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled'))
      return
    }

    let targetUrl: URL
    try {
      targetUrl = new URL(credentials.wsUrl)
    } catch {
      rejectPromise(new VoiceServiceError('VOICE_UPSTREAM_FAILED', 'Invalid Bailian voice WebSocket URL'))
      return
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${credentials.token}`,
    }
    if (credentials.workspace !== undefined && credentials.workspace.length > 0) {
      headers['X-DashScope-WorkSpace'] = credentials.workspace
    }

    const connectStartMs = performance.now()
    let socketAtMs: number | undefined
    let dnsAtMs: number | undefined
    let tcpAtMs: number | undefined
    let tlsAtMs: number | undefined
    let observedIpFamily: number | undefined

    const proxyUrl = resolveVoiceProxyUrl(targetUrl, env)
    const proxyAgent = proxyUrl !== undefined
      ? createVoiceProxyAgent(proxyUrl, targetUrl, handshakeTimeoutMs, signal, tlsOptions)
      : undefined

    const ws = new WebSocket(credentials.wsUrl, {
      headers,
      handshakeTimeout: handshakeTimeoutMs,
      ...(proxyAgent !== undefined ? { agent: proxyAgent } : {}),
    })

    const clientReq = (ws as unknown as { readonly _req?: ClientRequest })._req
    clientReq?.once('socket', (tcpOrTlsSocket) => {
      socketAtMs = performance.now()
      tcpOrTlsSocket.once('lookup', (_err, _address, family) => {
        dnsAtMs = performance.now()
        if (typeof family === 'number') observedIpFamily = family
      })
      tcpOrTlsSocket.once('connect', () => {
        tcpAtMs = performance.now()
      })
      tcpOrTlsSocket.once('secureConnect', () => {
        tlsAtMs = performance.now()
      })
    })

    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      try { ws.terminate() } catch { /* ignore */ }
      proxyAgent?.destroy()
      rejectPromise(new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    ws.once('unexpected-response', (_req, res) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      try { ws.terminate() } catch { /* ignore */ }
      proxyAgent?.destroy()
      const statusCode = res.statusCode ?? 502
      if (statusCode === 401 || statusCode === 403) {
        rejectPromise(new VoiceServiceError(
          'VOICE_UPSTREAM_AUTH_FAILED',
          'Bailian voice API key was rejected (HTTP 401/403). Please verify your BAILIAN_TOKEN.',
          401,
        ))
        return
      }
      rejectPromise(new VoiceServiceError(
        'VOICE_UPSTREAM_FAILED',
        `Bailian voice upstream rejected handshake with HTTP ${statusCode}.`,
        502,
      ))
    })

    ws.once('error', (error) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      proxyAgent?.destroy()
      const message = error.message || 'DashScope voice connection failed'
      const isTimeout = /timeout|timed out/i.test(message)
      rejectPromise(new VoiceServiceError(
        isTimeout ? 'VOICE_UPSTREAM_TIMEOUT' : 'VOICE_UPSTREAM_FAILED',
        isTimeout
          ? 'Timed out connecting to Bailian voice service.'
          : `Failed to connect to Bailian voice service: ${message}`,
      ))
    })

    ws.once('open', () => {
      if (settled) {
        try { ws.close() } catch { /* ignore */ }
        proxyAgent?.destroy()
        return
      }
      settled = true
      signal?.removeEventListener('abort', onAbort)

      const textHandlers = new Set<(payload: string) => void>()
      const binaryHandlers = new Set<(chunk: Uint8Array) => void>()
      const closeHandlers = new Set<(code: number, reason: string) => void>()
      const errorHandlers = new Set<(error: Error) => void>()

      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const bytes = toUint8Array(data)
          for (const handler of binaryHandlers) handler(bytes)
        } else {
          const text = typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Buffer.from(toUint8Array(data)).toString('utf8')
          for (const handler of textHandlers) handler(text)
        }
      })

      ws.on('close', (code, reasonBuffer) => {
        const reason = reasonBuffer.toString('utf8')
        proxyAgent?.destroy()
        for (const handler of closeHandlers) handler(code, reason)
      })

      ws.on('error', (error) => {
        proxyAgent?.destroy()
        for (const handler of errorHandlers) handler(error)
      })

      const openAtMs = performance.now()
      const roundMs = (value: number) => Math.max(0, Math.round(value))
      const tcpBaseMs = dnsAtMs ?? socketAtMs ?? connectStartMs
      const tlsBaseMs = tcpAtMs ?? dnsAtMs ?? socketAtMs ?? connectStartMs
      const upgradeBaseMs = tlsAtMs ?? tcpAtMs ?? dnsAtMs ?? connectStartMs
      const connectTimings: VoiceUpstreamConnectTimings = {
        ...(dnsAtMs === undefined ? {} : { dnsMs: roundMs(dnsAtMs - (socketAtMs ?? connectStartMs)) }),
        ...(tcpAtMs === undefined ? {} : { tcpMs: roundMs(tcpAtMs - tcpBaseMs) }),
        ...(tlsAtMs === undefined ? {} : { tlsMs: roundMs(tlsAtMs - tlsBaseMs) }),
        wsUpgradeMs: roundMs(openAtMs - upgradeBaseMs),
        totalConnectMs: roundMs(openAtMs - connectStartMs),
        ...(observedIpFamily === undefined ? {} : { ipFamily: observedIpFamily }),
        viaProxy: proxyUrl !== undefined,
      }

      resolvePromise({
        connectTimings,
        sendText: (payload) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(payload)
          }
        },
        sendBinary: (chunk) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(chunk, { binary: true })
          }
        },
        close: (code = 1000, reason = '') => {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            try { ws.close(code, reason) } catch { /* ignore */ }
          }
        },
        onText: (handler) => { textHandlers.add(handler) },
        onBinary: (handler) => { binaryHandlers.add(handler) },
        onClose: (handler) => { closeHandlers.add(handler) },
        onError: (handler) => { errorHandlers.add(handler) },
      })
    })
  })
}
