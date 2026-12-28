import { isIP } from 'node:net'
import type { FetchFunction } from '@earendil-works/pi-ai'
import { Agent, ProxyAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici'
import {
  compileAllowlist,
  createPrivateHostAllowlistMatcher,
  effectivePort,
  hostnameMatchesRules,
  ipMatchesRules,
  isAlwaysBlockedMetadataHost,
  isAlwaysForbiddenIp,
  isBlockedSpecialHostname,
  isPrivateOrNonPublicIp,
  isPrivateOrNonPublicIpv4,
  parseAllowPrivateHostsEnv,
  stripIpv6Brackets,
  type PrivateHostAllowlistMatcher,
} from '../../kernel/ip-address-guard.ts'
import {
  OutboundProxyError,
  assertHostnameResolvesToAllowedIps,
  makeGuardedDnsLookup,
  resolveOutboundProxy,
  sanitizeProxyErrorMessage,
  type OutboundDnsLookup,
} from '../../kernel/outbound-proxy.ts'

export {
  OutboundProxyError,
  createPrivateHostAllowlistMatcher,
  isPrivateOrNonPublicIp,
  isPrivateOrNonPublicIpv4,
  parseAllowPrivateHostsEnv,
  type PrivateHostAllowlistMatcher,
}

export class ByokSsrfError extends Error {
  readonly code = 'LLM_SSRF_BLOCKED'
  readonly status = 400 as const

  constructor(message: string) {
    super(`LLM_SSRF_BLOCKED: ${message}`)
    this.name = 'ByokSsrfError'
  }
}

const ORIGINAL_GLOBAL_FETCH = globalThis.fetch
const MAX_REDIRECT_HOPS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const SENSITIVE_REDIRECT_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key', 'cookie']

export interface ByokSsrfGuard {
  readonly assertSafeUrl: (rawUrl: string | URL) => URL
  readonly fetch: FetchFunction
  readonly close: () => Promise<void>
}

function assertSafeLlmUrl(
  rawUrl: string | URL,
  isPrivateAllowed: (url: URL) => boolean,
): URL {
  let parsed: URL
  try {
    parsed = rawUrl instanceof URL ? rawUrl : new URL(rawUrl)
  } catch {
    throw new ByokSsrfError('BYOK Base URL 格式无效。')
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new ByokSsrfError('BYOK Base URL 禁止内嵌用户名或密码凭据。')
  }

  const bareHost = stripIpv6Brackets(parsed.hostname)
  const explicitlyAllowed = isPrivateAllowed(parsed)
  if (isAlwaysBlockedMetadataHost(bareHost) || (isIP(bareHost) !== 0 && isAlwaysForbiddenIp(bareHost))) {
    throw new ByokSsrfError('模型端点属于禁止访问的地址。')
  }

  if (parsed.protocol === 'https:') {
    // Allowed by default if public, or if allowlisted
  } else if (parsed.protocol === 'http:') {
    if (!explicitlyAllowed) {
      throw new ByokSsrfError('未登记或未列入白名单的模型端点必须使用 HTTPS。')
    }
  } else {
    throw new ByokSsrfError(`BYOK Base URL 不支持协议 "${parsed.protocol}"，仅允许 HTTPS。`)
  }

  if (!explicitlyAllowed) {
    if (isIP(bareHost) !== 0) {
      if (isPrivateOrNonPublicIp(bareHost)) {
        throw new ByokSsrfError(`BYOK Base URL 目标地址 ${bareHost} 属于回环、内网或云元数据地址，已拦截。`)
      }
    } else if (isBlockedSpecialHostname(bareHost)) {
      throw new ByokSsrfError(`BYOK Base URL 目标主机 "${bareHost}" 属于本地或内网域名，已拦截。`)
    }
  }

  return parsed
}

export function assertSafeClientLlmUrl(rawUrl: string): URL {
  return assertSafeLlmUrl(rawUrl, () => false)
}

type ProxyAgentInitOptions = Exclude<ConstructorParameters<typeof ProxyAgent>[0], string>
type ProxyAgentTlsOptions = NonNullable<ProxyAgentInitOptions['requestTls']>

export function createByokSsrfGuard(options: {
  allowPrivateHosts?: readonly string[] | undefined
  isRegisteredDestination?: ((url: URL) => boolean) | undefined
  assertDestinationAllowed?: ((url: URL) => void) | undefined
  env?: NodeJS.ProcessEnv | undefined
  lookup?: OutboundDnsLookup | undefined
  proxyTls?: ProxyAgentTlsOptions | undefined
  proxyRequestTls?: ProxyAgentTlsOptions | undefined
} = {}): ByokSsrfGuard {
  const rules = compileAllowlist(options.allowPrivateHosts ?? [])

  const isExplicitlyPrivateOrRegistered = (url: URL): boolean => {
    const bareHost = stripIpv6Brackets(url.hostname)
    const port = effectivePort(url)
    return options.isRegisteredDestination?.(url) === true
      || hostnameMatchesRules(bareHost, port, rules)
      || (isIP(bareHost) !== 0 && ipMatchesRules(bareHost, port, rules))
  }

  const assertSafeUrl = (rawUrl: string | URL): URL => assertSafeLlmUrl(rawUrl, isExplicitlyPrivateOrRegistered)

  type AgentConnectLookup = NonNullable<ConstructorParameters<typeof Agent>[0]> extends { connect?: infer C }
    ? C extends { lookup?: infer L } ? L : never
    : never

  const agents = new Map<string, Agent>()
  const proxyAgents = new Map<string, ProxyAgent>()

  const getDirectAgent = (url: URL): Agent => {
    const port = effectivePort(url)
    const registered = options.isRegisteredDestination?.(url) === true
    const key = `${port}:${registered}`
    const existing = agents.get(key)
    if (existing !== undefined) return existing
    const created = new Agent({
      connect: {
        lookup: makeGuardedDnsLookup(port, {
          rules,
          registered,
          lookup: options.lookup,
          createError: message => new ByokSsrfError(message),
        }) as AgentConnectLookup,
      },
    })
    agents.set(key, created)
    return created
  }

  const getProxyAgent = (proxyUrl: URL, authorizationHeader: string | undefined): ProxyAgent => {
    const key = `${proxyUrl.origin}|${authorizationHeader ?? ''}`
    const existing = proxyAgents.get(key)
    if (existing !== undefined) return existing
    const created = new ProxyAgent({
      uri: proxyUrl.origin,
      ...(authorizationHeader === undefined ? {} : { token: authorizationHeader }),
      ...(options.proxyTls === undefined ? {} : { proxyTls: options.proxyTls }),
      ...(options.proxyRequestTls === undefined ? {} : { requestTls: options.proxyRequestTls }),
    })
    proxyAgents.set(key, created)
    return created
  }

  const safeFetch: FetchFunction = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    let currentUrl: URL
    let method = init?.method
    let headers = new Headers(init?.headers)
    let body = init?.body
    const signal = init?.signal

    if (input instanceof Request) {
      currentUrl = assertSafeUrl(input.url)
      options.assertDestinationAllowed?.(currentUrl)
      method = method ?? input.method
      if (init?.headers === undefined) {
        headers = new Headers(input.headers)
      }
      if (body === undefined && input.body !== null) {
        body = input.body
      }
    } else {
      currentUrl = assertSafeUrl(input)
      options.assertDestinationAllowed?.(currentUrl)
    }

    const activeEnv = options.env ?? process.env

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      let response: Awaited<ReturnType<typeof globalThis.fetch>> | Awaited<ReturnType<typeof undiciFetch>>

      if (globalThis.fetch !== ORIGINAL_GLOBAL_FETCH) {
        response = await globalThis.fetch(currentUrl, {
          ...(method === undefined ? {} : { method }),
          headers,
          ...(body === undefined || body === null ? {} : { body }),
          ...(signal === undefined || signal === null ? {} : { signal }),
          redirect: 'manual',
        })
      } else {
        const forceDirect = isExplicitlyPrivateOrRegistered(currentUrl)
        const proxy = resolveOutboundProxy(currentUrl, { env: activeEnv, forceDirect })
        if (proxy !== undefined) {
          await assertHostnameResolvesToAllowedIps(
            stripIpv6Brackets(currentUrl.hostname),
            effectivePort(currentUrl),
            {
              rules,
              registered: false,
              lookup: options.lookup,
              createError: message => new ByokSsrfError(message),
            },
          )
          response = await undiciFetch(currentUrl, {
            ...(method === undefined ? {} : { method }),
            headers: Array.from(headers.entries()),
            ...(body === undefined || body === null ? {} : { body: body as NonNullable<UndiciRequestInit['body']> }),
            ...(signal === undefined || signal === null ? {} : { signal }),
            redirect: 'manual',
            dispatcher: getProxyAgent(proxy.proxyUrl, proxy.authorizationHeader),
          }).catch((error: unknown) => {
            if (signal?.aborted) throw error
            if (error instanceof ByokSsrfError) throw error
            if (error instanceof Error && error.cause instanceof ByokSsrfError) throw error.cause
            const rawMsg = error instanceof Error ? error.message : String(error)
            const causeMsg = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : ''
            throw new OutboundProxyError(
              'OUTBOUND_PROXY_FAILED',
              sanitizeProxyErrorMessage(`通过环境代理 ${proxy.sanitizedProxy} 连接失败（${rawMsg}${causeMsg}）`, proxy.proxyUrl),
            )
          })
        } else {
          response = await undiciFetch(currentUrl, {
            ...(method === undefined ? {} : { method }),
            headers: Array.from(headers.entries()),
            ...(body === undefined || body === null ? {} : { body: body as NonNullable<UndiciRequestInit['body']> }),
            ...(signal === undefined || signal === null ? {} : { signal }),
            redirect: 'manual',
            dispatcher: getDirectAgent(currentUrl),
          }).catch((error: unknown) => {
            if (error instanceof Error && error.cause instanceof ByokSsrfError) throw error.cause
            throw error
          })
        }
      }

      if (!REDIRECT_STATUSES.has(response.status)) {
        return response as unknown as Response
      }

      const location = response.headers.get('location')
      if (!location) {
        return response as unknown as Response
      }
      if (hop >= MAX_REDIRECT_HOPS) {
        await response.body?.cancel().catch(() => undefined)
        throw new ByokSsrfError('BYOK 请求重定向次数超过安全上限，已拦截。')
      }

      let nextUrl: URL
      try {
        nextUrl = assertSafeUrl(new URL(location, currentUrl))
        options.assertDestinationAllowed?.(nextUrl)
      } finally {
        await response.body?.cancel().catch(() => undefined)
      }

      if (nextUrl.origin !== currentUrl.origin) {
        for (const sensitiveHeader of SENSITIVE_REDIRECT_HEADERS) {
          headers.delete(sensitiveHeader)
        }
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        method = 'GET'
        body = undefined
      }
      currentUrl = nextUrl
    }

    throw new ByokSsrfError('BYOK 请求重定向次数超过安全上限，已拦截。')
  }) as FetchFunction

  return {
    assertSafeUrl,
    fetch: safeFetch,
    close: async () => {
      await Promise.all([
        ...[...agents.values()].map(agent => agent.close().catch(() => undefined)),
        ...[...proxyAgents.values()].map(agent => agent.close().catch(() => undefined)),
      ])
      agents.clear()
      proxyAgents.clear()
    },
  }
}
