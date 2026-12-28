import http from 'node:http'
import https from 'node:https'
import { isIP, type Socket } from 'node:net'
import tls from 'node:tls'
import WebSocket from 'ws'
import { VOICE_RUNTIME_HEADERS, type VoiceId } from '@clinmesh/contracts/voice'
import {
  compileAllowlist,
  effectivePort,
  hostnameMatchesRules,
  isAlwaysBlockedMetadataHost,
  isAlwaysForbiddenIp,
  isBlockedSpecialHostname,
  isPrivateOrNonPublicIp,
  parseAllowPrivateHostsEnv,
  stripIpv6Brackets,
  type AllowlistRule,
} from '../../kernel/ip-address-guard.ts'
import {
  OutboundProxyError,
  assertHostnameResolvesToAllowedIps,
  makeGuardedDnsLookup,
  resolveOutboundProxy,
  sanitizeProxyErrorMessage,
  type OutboundDnsLookup,
  type ResolvedOutboundProxy,
} from '../../kernel/outbound-proxy.ts'
import { DEFAULT_SAMBERT_VOICE, sambertVoiceIdSchema, type SambertVoiceId } from './bailian-voices.ts'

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
  | 'VOICE_OPTION_UNSUPPORTED'

export type VoiceServiceErrorStatus = 400 | 401 | 429 | 502 | 503 | 504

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
      code === 'VOICE_OPTION_UNSUPPORTED' ? 400 : code === 'VOICE_PROVIDER_UNCONFIGURED'
        ? 503
        : code === 'VOICE_UPSTREAM_AUTH_FAILED'
          ? 401
          : code === 'VOICE_RATE_LIMITED' || code === 'VOICE_CONCURRENCY_LIMIT'
            ? 429
            : code === 'VOICE_UPSTREAM_TIMEOUT'
              ? 504
              : code === 'VOICE_SESSION_ABORTED'
                ? 400
                : 502
    )
    if (retryAfterSec !== undefined) {
      this.retryAfterSec = Math.max(1, Math.ceil(retryAfterSec))
    }
  }
}

export interface ServerVoiceConfig {
  sttProvider?: 'bailian' | 'funasr' | 'disabled' | undefined
  ttsProvider?: 'bailian' | 'cosyvoice' | 'disabled' | undefined
  sttEndpointId?: string | undefined
  ttsEndpointId?: string | undefined
  sttToken?: string | undefined
  ttsToken?: string | undefined
  upstreamTimeoutMs?: number | undefined
  finishTimeoutMs?: number | undefined
  fileTrial?: boolean | undefined
  bailianToken?: string | undefined
  bailianWorkspace?: string | undefined
  bailianWsUrl?: string | undefined
  defaultVoice?: VoiceId | undefined
}

export interface VoiceCredentialOverrides {
  actorId?: string | undefined
  apiKey?: string | undefined
  workspace?: string | undefined
  wsUrl?: string | undefined
  sttModel?: string | undefined
  ttsModel?: string | undefined
}

export interface ResolvedBailianCredentials {
  token: string
  wsUrl: string
  workspace?: string | undefined
  source: 'byok' | 'server'
}

export interface VoiceUpstreamSocket {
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
      wsUrl: overrides?.wsUrl ?? serverConfig?.bailianWsUrl,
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
  return sambertVoiceIdSchema.parse(serverConfig?.defaultVoice ?? DEFAULT_SAMBERT_VOICE)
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

export interface ConnectDashScopeWebSocketOptions {
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly lookup?: OutboundDnsLookup | undefined
  readonly allowPrivateHosts?: readonly string[] | undefined
  readonly isRegisteredDestination?: ((url: URL) => boolean) | undefined
  readonly tlsOptions?: tls.ConnectionOptions | undefined
  readonly proxyTlsOptions?: tls.ConnectionOptions | undefined
}

function assertSafeDashScopeWsUrl(
  rawUrl: string,
  isPrivateAllowed: (url: URL) => boolean,
): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new VoiceServiceError('VOICE_UPSTREAM_FAILED', 'Bailian voice WebSocket URL is invalid.', 502)
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new VoiceServiceError('VOICE_UPSTREAM_FAILED', 'Bailian voice WebSocket URL must not embed credentials.', 502)
  }
  const bareHost = stripIpv6Brackets(parsed.hostname)
  const explicitlyAllowed = isPrivateAllowed(parsed)
  if (isAlwaysBlockedMetadataHost(bareHost) || (isIP(bareHost) !== 0 && isAlwaysForbiddenIp(bareHost))) {
    throw new VoiceServiceError('VOICE_UPSTREAM_FAILED', 'Bailian voice WebSocket target is forbidden.', 502)
  }
  if (parsed.protocol === 'wss:') {
    // Allowed by default when public or explicitly allowlisted.
  } else if (parsed.protocol === 'ws:') {
    if (!explicitlyAllowed) {
      throw new VoiceServiceError('VOICE_UPSTREAM_FAILED', 'Unregistered Bailian voice endpoint must use wss://.', 502)
    }
  } else {
    throw new VoiceServiceError('VOICE_UPSTREAM_FAILED', 'Bailian voice endpoint must use wss://.', 502)
  }
  if (!explicitlyAllowed) {
    if (isIP(bareHost) !== 0) {
      if (isPrivateOrNonPublicIp(bareHost)) {
        throw new VoiceServiceError('VOICE_UPSTREAM_FAILED', 'Bailian voice target resolves to a private or loopback IP.', 502)
      }
    } else if (isBlockedSpecialHostname(bareHost)) {
      throw new VoiceServiceError('VOICE_UPSTREAM_FAILED', 'Bailian voice target uses a blocked local hostname.', 502)
    }
  }
  return parsed
}

function openHttpConnectTunnel(
  proxy: ResolvedOutboundProxy,
  targetUrl: URL,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  proxyTlsOptions?: tls.ConnectionOptions,
): Promise<Socket> {
  return new Promise<Socket>((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled'))
      return
    }
    const targetPort = effectivePort(targetUrl)
    const bareTargetHost = stripIpv6Brackets(targetUrl.hostname)
    const connectAuthority = isIP(bareTargetHost) === 6
      ? `[${bareTargetHost}]:${targetPort}`
      : `${bareTargetHost}:${targetPort}`

    const headers: Record<string, string> = {
      Host: connectAuthority,
    }
    if (proxy.authorizationHeader !== undefined) {
      headers['Proxy-Authorization'] = proxy.authorizationHeader
    }

    const proxyHost = stripIpv6Brackets(proxy.proxyUrl.hostname)
    const proxyPort = effectivePort(proxy.proxyUrl)
    const requester = proxy.proxyUrl.protocol === 'https:' ? https.request : http.request
    const req = requester({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: connectAuthority,
      headers,
      timeout: timeoutMs,
      ...(proxy.proxyUrl.protocol === 'https:'
        ? {
            ...(isIP(proxyHost) === 0
              ? { servername: proxyHost }
              : {
                  servername: '',
                  checkServerIdentity: (_host: string, cert: tls.PeerCertificate) => (
                    tls.checkServerIdentity(proxyHost, cert)
                  ),
                }),
            ...proxyTlsOptions,
          }
        : {}),
    })

    let settled = false
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error: VoiceServiceError) => {
      if (settled) return
      settled = true
      cleanup()
      try { req.destroy() } catch { /* ignore */ }
      rejectPromise(error)
    }
    const onAbort = () => {
      fail(new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    req.once('timeout', () => {
      fail(new VoiceServiceError(
        'VOICE_UPSTREAM_TIMEOUT',
        `Timed out establishing proxy tunnel via ${proxy.sanitizedProxy}.`,
        504,
      ))
    })

    req.once('error', (error) => {
      const safeMsg = sanitizeProxyErrorMessage(error.message || 'proxy connection failed', proxy.proxyUrl)
      const isTimeout = /timeout|timed out/i.test(safeMsg)
      fail(new VoiceServiceError(
        isTimeout ? 'VOICE_UPSTREAM_TIMEOUT' : 'VOICE_UPSTREAM_FAILED',
        `Failed to connect via voice proxy ${proxy.sanitizedProxy}: ${safeMsg}`,
        isTimeout ? 504 : 502,
      ))
    })

    req.once('connect', (res, socket, head) => {
      if (settled) {
        try { socket.destroy() } catch { /* ignore */ }
        return
      }
      if (res.statusCode !== 200) {
        try { socket.destroy() } catch { /* ignore */ }
        const statusCode = res.statusCode ?? 502
        fail(new VoiceServiceError(
          'VOICE_UPSTREAM_FAILED',
          statusCode === 407
            ? `Voice proxy ${proxy.sanitizedProxy} rejected proxy authentication (HTTP 407).`
            : `Voice proxy ${proxy.sanitizedProxy} rejected CONNECT tunnel with HTTP ${statusCode}.`,
          502,
        ))
        return
      }
      settled = true
      cleanup()
      socket.setTimeout(0)
      if (head.length > 0) {
        socket.unshift(head)
      }
      resolvePromise(socket)
    })

    req.end()
  })
}

function createPreconnectedWsAgent(
  targetUrl: URL,
  tunnelSocket: Socket,
  tlsOptions?: tls.ConnectionOptions,
): http.Agent {
  let consumed = false
  if (targetUrl.protocol === 'wss:') {
    const bareHost = stripIpv6Brackets(targetUrl.hostname)
    const agent = new https.Agent({ keepAlive: false })
    agent.createConnection = () => {
      if (consumed) {
        throw new Error('Preconnected WebSocket proxy tunnel already consumed')
      }
      consumed = true
      return tls.connect({
        socket: tunnelSocket,
        ...(isIP(bareHost) === 0 ? { servername: bareHost } : {}),
        ...tlsOptions,
      })
    }
    return agent
  }
  const agent = new http.Agent({ keepAlive: false })
  agent.createConnection = () => {
    if (consumed) {
      throw new Error('Preconnected WebSocket proxy tunnel already consumed')
    }
    consumed = true
    return tunnelSocket
  }
  return agent
}

/**
 * Opens an authenticated DashScope inference WebSocket using Node `ws`.
 * Honors NODE_USE_ENV_PROXY=1 with pre-flight URL and DNS SSRF validation,
 * and never leaks the Bearer token or proxy credentials into error messages or URLs.
 */
export async function connectDashScopeWebSocket(
  credentials: ResolvedBailianCredentials,
  signal?: AbortSignal,
  handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  options: ConnectDashScopeWebSocketOptions = {},
): Promise<VoiceUpstreamSocket> {
  if (signal?.aborted) {
    throw new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled')
  }

  const activeEnv = options.env ?? process.env
  const rules: readonly AllowlistRule[] = compileAllowlist(
    options.allowPrivateHosts ?? parseAllowPrivateHostsEnv(activeEnv.CLINMESH_LLM_ALLOW_PRIVATE_HOSTS),
  )
  const isPrivateOrRegistered = (url: URL): boolean => {
    const bareHost = stripIpv6Brackets(url.hostname)
    const port = effectivePort(url)
    return options.isRegisteredDestination?.(url) === true
      || hostnameMatchesRules(bareHost, port, rules)
  }

  const targetUrl = assertSafeDashScopeWsUrl(credentials.wsUrl, isPrivateOrRegistered)
  const forceDirect = isPrivateOrRegistered(targetUrl)

  let proxy: ResolvedOutboundProxy | undefined
  try {
    proxy = resolveOutboundProxy(targetUrl, { env: activeEnv, forceDirect })
  } catch (error) {
    if (error instanceof OutboundProxyError) {
      throw new VoiceServiceError('VOICE_UPSTREAM_FAILED', error.message, 502)
    }
    throw error
  }

  const startedAt = Date.now()
  let proxyAgent: http.Agent | undefined
  let tunnelSocket: Socket | undefined

  if (proxy !== undefined) {
    // 经外部代理派发前仅允许解析为真实公网 IP，防止 CIDR 私网白名单把内网流量泄露到外部代理。
    await assertHostnameResolvesToAllowedIps(
      stripIpv6Brackets(targetUrl.hostname),
      effectivePort(targetUrl),
      {
        rules: [],
        registered: false,
        lookup: options.lookup,
        createError: message => new VoiceServiceError('VOICE_UPSTREAM_FAILED', message, 502),
      },
    )
    tunnelSocket = await openHttpConnectTunnel(
      proxy,
      targetUrl,
      handshakeTimeoutMs,
      signal,
      options.proxyTlsOptions ?? options.tlsOptions,
    )
    proxyAgent = createPreconnectedWsAgent(targetUrl, tunnelSocket, options.tlsOptions)
  }

  const remainingTimeoutMs = Math.max(250, handshakeTimeoutMs - (Date.now() - startedAt))

  return new Promise<VoiceUpstreamSocket>((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      try { tunnelSocket?.destroy() } catch { /* ignore */ }
      try { proxyAgent?.destroy() } catch { /* ignore */ }
      rejectPromise(new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled'))
      return
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${credentials.token}`,
    }
    if (credentials.workspace !== undefined && credentials.workspace.length > 0) {
      headers['X-DashScope-WorkSpace'] = credentials.workspace
    }

    const directLookup = proxy === undefined
      ? makeGuardedDnsLookup(effectivePort(targetUrl), {
          rules,
          registered: options.isRegisteredDestination?.(targetUrl) === true,
          lookup: options.lookup,
          createError: message => new VoiceServiceError('VOICE_UPSTREAM_FAILED', message, 502),
        })
      : undefined

    const ws = new WebSocket(targetUrl.href, {
      headers,
      handshakeTimeout: remainingTimeoutMs,
      ...(proxyAgent !== undefined
        ? { agent: proxyAgent }
        : {
            ...(directLookup !== undefined ? { lookup: directLookup } : {}),
            ...options.tlsOptions,
          }),
    })

    let settled = false
    let opened = false
    const releaseTunnelResources = () => {
      if (!opened) {
        try { tunnelSocket?.destroy() } catch { /* ignore */ }
      }
      try { proxyAgent?.destroy() } catch { /* ignore */ }
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      try { ws.terminate() } catch { /* ignore */ }
      try { tunnelSocket?.destroy() } catch { /* ignore */ }
      releaseTunnelResources()
      rejectPromise(new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    ws.once('unexpected-response', (_req, res) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      try { ws.terminate() } catch { /* ignore */ }
      releaseTunnelResources()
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
      releaseTunnelResources()
      if (error instanceof VoiceServiceError) {
        rejectPromise(error)
        return
      }
      const message = sanitizeProxyErrorMessage(error.message || 'DashScope voice connection failed', proxy?.proxyUrl)
      const isTimeout = /timeout|timed out/i.test(message)
      rejectPromise(new VoiceServiceError(
        isTimeout ? 'VOICE_UPSTREAM_TIMEOUT' : 'VOICE_UPSTREAM_FAILED',
        isTimeout
          ? 'Timed out connecting to Bailian voice service.'
          : 'Failed to connect to Bailian voice service.',
      ))
    })

    ws.once('open', () => {
      if (settled) {
        try { ws.close() } catch { /* ignore */ }
        releaseTunnelResources()
        return
      }
      settled = true
      opened = true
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
        releaseTunnelResources()
        const reason = reasonBuffer.toString('utf8')
        for (const handler of closeHandlers) handler(code, reason)
      })

      ws.on('error', (error) => {
        for (const handler of errorHandlers) handler(error)
      })

      resolvePromise({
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
