import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns'
import { isIP } from 'node:net'
import type { FetchFunction } from '@earendil-works/pi-ai'
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici'
import {
  compileAllowlist,
  createPrivateHostAllowlistMatcher,
  effectivePort,
  hostnameMatchesRules,
  ipMatchesRules,
  isBlockedSpecialHostname,
  isPrivateOrNonPublicIp,
  isPrivateOrNonPublicIpv4,
  parseAllowPrivateHostsEnv,
  stripIpv6Brackets,
  type PrivateHostAllowlistMatcher,
} from '../../kernel/ip-address-guard.ts'

export {
  createPrivateHostAllowlistMatcher,
  isPrivateOrNonPublicIp,
  isPrivateOrNonPublicIpv4,
  parseAllowPrivateHostsEnv,
  type PrivateHostAllowlistMatcher,
}

export class ByokSsrfError extends Error {
  readonly code = 'LLM_SSRF_BLOCKED'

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

export function createByokSsrfGuard(options: {
  allowPrivateHosts?: readonly string[] | undefined
  assertDestinationAllowed?: ((url: URL) => void) | undefined
} = {}): ByokSsrfGuard {
  const rules = compileAllowlist(options.allowPrivateHosts ?? [])

  const assertSafeUrl = (rawUrl: string | URL): URL => {
    let parsed: URL
    try {
      parsed = rawUrl instanceof URL ? rawUrl : new URL(rawUrl)
    } catch {
      throw new ByokSsrfError('BYOK Base URL 格式无效。')
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw new ByokSsrfError('BYOK Base URL 禁止内嵌用户名或密码凭据。')
    }

    const port = effectivePort(parsed)
    const bareHost = stripIpv6Brackets(parsed.hostname)
    const explicitlyAllowed = hostnameMatchesRules(bareHost, port, rules)

    if (parsed.protocol === 'https:') {
      // Allowed by default if public, or if allowlisted
    } else if (parsed.protocol === 'http:') {
      if (!explicitlyAllowed) {
        throw new ByokSsrfError(`BYOK Base URL 必须使用 HTTPS（${parsed.origin} 未列入允许的私有主机白名单）。`)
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

  const makeGuardedLookup = (port: number) => (
    hostname: string,
    lookupOptions: LookupOptions,
    callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ): void => {
    const bareHost = stripIpv6Brackets(hostname)
    const hostAllowlisted = hostnameMatchesRules(bareHost, port, rules)

    dnsLookup(hostname, { ...lookupOptions, all: true }, (err, addresses) => {
      if (err !== null) {
        callback(err, [])
        return
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        callback(new ByokSsrfError(`无法解析 BYOK 主机 "${hostname}"。`) as NodeJS.ErrnoException, [])
        return
      }
      for (const entry of addresses) {
        const ip = entry.address
        const allowed = hostAllowlisted || ipMatchesRules(ip, port, rules)
        if (!allowed && isPrivateOrNonPublicIp(ip)) {
          callback(
            new ByokSsrfError(`BYOK 主机 "${hostname}" 解析到受限地址 ${ip}（回环/私网/链路本地/元数据），已拦截。`) as NodeJS.ErrnoException,
            [],
          )
          return
        }
      }
      if (lookupOptions.all === true) {
        callback(null, addresses)
      } else {
        const first = addresses[0]!
        callback(null, first.address, first.family)
      }
    })
  }

  type AgentConnectLookup = NonNullable<ConstructorParameters<typeof Agent>[0]> extends { connect?: infer C }
    ? C extends { lookup?: infer L } ? L : never
    : never

  const agentsByPort = new Map<number, Agent>()
  const getAgentForPort = (port: number): Agent => {
    const existing = agentsByPort.get(port)
    if (existing !== undefined) return existing
    const created = new Agent({
      connect: {
        lookup: makeGuardedLookup(port) as AgentConnectLookup,
      },
    })
    agentsByPort.set(port, created)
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

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const targetPort = effectivePort(currentUrl)
      const response = globalThis.fetch !== ORIGINAL_GLOBAL_FETCH
        ? await globalThis.fetch(currentUrl, {
            ...(method === undefined ? {} : { method }),
            headers,
            ...(body === undefined || body === null ? {} : { body }),
            ...(signal === undefined || signal === null ? {} : { signal }),
            redirect: 'manual',
          })
        : await undiciFetch(currentUrl, {
            ...(method === undefined ? {} : { method }),
            headers: Array.from(headers.entries()),
            ...(body === undefined || body === null ? {} : { body: body as NonNullable<UndiciRequestInit['body']> }),
            ...(signal === undefined || signal === null ? {} : { signal }),
            redirect: 'manual',
            dispatcher: getAgentForPort(targetPort),
          })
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
      const agents = [...agentsByPort.values()]
      agentsByPort.clear()
      await Promise.all(agents.map(agent => agent.close().catch(() => undefined)))
    },
  }
}
