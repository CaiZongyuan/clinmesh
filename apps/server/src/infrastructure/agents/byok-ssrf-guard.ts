import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns'
import { isIP } from 'node:net'
import type { FetchFunction } from '@earendil-works/pi-ai'
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici'

export class ByokSsrfError extends Error {
  readonly code = 'LLM_SSRF_BLOCKED'

  constructor(message: string) {
    super(`LLM_SSRF_BLOCKED: ${message}`)
    this.name = 'ByokSsrfError'
  }
}

interface ParsedIpv4Cidr {
  readonly kind: 'ipv4-cidr'
  readonly base: number
  readonly mask: number
  readonly port: number | null
}

interface ParsedIpv6Cidr {
  readonly kind: 'ipv6-cidr'
  readonly base: bigint
  readonly mask: bigint
  readonly port: number | null
}

interface ParsedHostRule {
  readonly kind: 'host'
  readonly pattern: string
  readonly wildcard: boolean
  readonly port: number | null
}

type AllowlistRule = ParsedIpv4Cidr | ParsedIpv6Cidr | ParsedHostRule

const ORIGINAL_GLOBAL_FETCH = globalThis.fetch
const MAX_REDIRECT_HOPS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const SENSITIVE_REDIRECT_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key', 'cookie']

const BLOCKED_LOCAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
])

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function stripIpv6Zone(ip: string): string {
  const idx = ip.indexOf('%')
  return idx >= 0 ? ip.slice(0, idx) : ip
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number.parseInt(part, 10)
    if (octet < 0 || octet > 255) return null
    value = (value * 256) + octet
  }
  return value >>> 0
}

function parseIpv6ToBigInt(rawIp: string): bigint | null {
  const ip = stripIpv6Zone(stripIpv6Brackets(rawIp.trim().toLowerCase()))
  if (ip.length === 0) return null

  let working = ip
  // Handle embedded dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = working.lastIndexOf(':')
  if (lastColon >= 0 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1)
    const v4 = parseIpv4ToUint32(v4Part)
    if (v4 === null) return null
    const high = ((v4 >>> 16) & 0xffff).toString(16)
    const low = (v4 & 0xffff).toString(16)
    working = `${working.slice(0, lastColon)}:${high}:${low}`
  }

  const doubleColonParts = working.split('::')
  if (doubleColonParts.length > 2) return null

  const parseGroups = (segment: string): number[] | null => {
    if (segment === '') return []
    const groups = segment.split(':')
    const out: number[] = []
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null
      out.push(Number.parseInt(g, 16))
    }
    return out
  }

  let groups: number[]
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0]!)
    const right = parseGroups(doubleColonParts[1]!)
    if (left === null || right === null) return null
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    groups = [...left, ...Array.from({ length: missing }, () => 0), ...right]
  } else {
    const parsed = parseGroups(working)
    if (parsed === null || parsed.length !== 8) return null
    groups = parsed
  }

  let result = 0n
  for (const g of groups) {
    result = (result << 16n) | BigInt(g)
  }
  return result
}

function ipv4Mask(prefix: number): number {
  if (prefix <= 0) return 0
  if (prefix >= 32) return 0xffffffff
  return (0xffffffff << (32 - prefix)) >>> 0
}

function ipv6Mask(prefix: number): bigint {
  if (prefix <= 0) return 0n
  if (prefix >= 128) return (1n << 128n) - 1n
  return (((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix))
}

function isIpv4InCidr(ip: number, cidrBase: string, prefix: number): boolean {
  const base = parseIpv4ToUint32(cidrBase)!
  const mask = ipv4Mask(prefix)
  return ((ip & mask) >>> 0) === ((base & mask) >>> 0)
}

const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],          // Unspecified / current network
  ['10.0.0.0', 8],         // RFC1918 private
  ['100.64.0.0', 10],      // CGNAT (RFC6598)
  ['127.0.0.0', 8],        // Loopback
  ['169.254.0.0', 16],     // Link-local & cloud metadata
  ['172.16.0.0', 12],      // RFC1918 private
  ['192.0.0.0', 24],       // IETF protocol assignments
  ['192.0.2.0', 24],       // TEST-NET-1
  ['192.168.0.0', 16],     // RFC1918 private
  ['198.18.0.0', 15],      // Benchmarking
  ['198.51.100.0', 24],    // TEST-NET-2
  ['203.0.113.0', 24],     // TEST-NET-3
  ['224.0.0.0', 4],        // Multicast
  ['240.0.0.0', 4],        // Reserved + broadcast
]

export function isPrivateOrNonPublicIpv4(ip: string): boolean {
  const num = parseIpv4ToUint32(ip)
  if (num === null) return true
  return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => isIpv4InCidr(num, base, prefix))
}

function extractEmbeddedIpv4FromIpv6(v6: bigint): number | null {
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if ((v6 >> 32n) === 0xffffn) {
    return Number(v6 & 0xffffffffn) >>> 0
  }
  // ::0:0/96 (deprecated IPv4-compatible IPv6, excluding :: and ::1 handled separately)
  if ((v6 >> 32n) === 0n && v6 > 1n) {
    return Number(v6 & 0xffffffffn) >>> 0
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if ((v6 >> 32n) === 0x0064ff9b0000000000000000n) {
    return Number(v6 & 0xffffffffn) >>> 0
  }
  // 2002::/16 (6to4 embeds IPv4 in bits 16..47)
  if ((v6 >> 112n) === 0x2002n) {
    return Number((v6 >> 80n) & 0xffffffffn) >>> 0
  }
  return null
}

function uint32ToIpv4String(num: number): string {
  return [
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff,
  ].join('.')
}

export function isPrivateOrNonPublicIp(rawIp: string): boolean {
  const cleaned = stripIpv6Zone(stripIpv6Brackets(rawIp.trim()))
  const family = isIP(cleaned)
  if (family === 4) {
    return isPrivateOrNonPublicIpv4(cleaned)
  }
  if (family === 6) {
    const v6 = parseIpv6ToBigInt(cleaned)
    if (v6 === null) return true
    // Unspecified (::) and loopback (::1)
    if (v6 === 0n || v6 === 1n) return true
    // Embedded IPv4 addresses (::ffff:..., 64:ff9b::..., 2002::...)
    const embeddedV4 = extractEmbeddedIpv4FromIpv6(v6)
    if (embeddedV4 !== null) {
      return isPrivateOrNonPublicIpv4(uint32ToIpv4String(embeddedV4))
    }
    // ULA fc00::/7
    if ((v6 >> 121n) === (0xfcn >> 1n)) return true
    // Link-local fe80::/10
    if ((v6 >> 118n) === (0xfe80n >> 6n)) return true
    // Deprecated site-local fec0::/10
    if ((v6 >> 118n) === (0xfec0n >> 6n)) return true
    // Multicast ff00::/8
    if ((v6 >> 120n) === 0xffn) return true
    // Teredo 2001::/32
    if ((v6 >> 96n) === 0x20010000n) return true
    // Documentation 2001:db8::/32
    if ((v6 >> 96n) === 0x20010db8n) return true
    // NAT64 local-use 64:ff9b:1::/48
    if ((v6 >> 80n) === 0x0064ff9b0001n) return true
    return false
  }
  return true
}

export function parseAllowPrivateHostsEnv(raw: string | undefined): string[] {
  if (raw === undefined) return []
  return raw
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
}

function splitHostAndOptionalPort(raw: string): { hostPart: string; port: number | null } {
  const trimmed = raw.trim()
  // Bracketed IPv6 with optional port: [::1]:8080 or [::1]
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']')
    if (close > 0) {
      const hostPart = trimmed.slice(1, close)
      const rest = trimmed.slice(close + 1)
      if (rest.startsWith(':') && /^\d+$/.test(rest.slice(1))) {
        return { hostPart, port: Number.parseInt(rest.slice(1), 10) }
      }
      return { hostPart, port: null }
    }
  }
  // Single colon (not IPv6) -> host:port or ipv4:port
  const firstColon = trimmed.indexOf(':')
  const lastColon = trimmed.lastIndexOf(':')
  if (firstColon > 0 && firstColon === lastColon && !trimmed.includes('/')) {
    const portStr = trimmed.slice(lastColon + 1)
    if (/^\d+$/.test(portStr)) {
      return {
        hostPart: trimmed.slice(0, lastColon),
        port: Number.parseInt(portStr, 10),
      }
    }
  }
  return { hostPart: trimmed, port: null }
}

function compileAllowlist(entries: readonly string[]): readonly AllowlistRule[] {
  const rules: AllowlistRule[] = []
  for (const rawEntry of entries) {
    const trimmed = rawEntry.trim()
    if (trimmed.length === 0) continue

    const slashIdx = trimmed.indexOf('/')
    if (slashIdx > 0) {
      const ipPart = stripIpv6Brackets(trimmed.slice(0, slashIdx).trim())
      const prefixStr = trimmed.slice(slashIdx + 1).trim()
      if (!/^\d+$/.test(prefixStr)) continue
      const prefix = Number.parseInt(prefixStr, 10)
      const family = isIP(ipPart)
      if (family === 4 && prefix >= 0 && prefix <= 32) {
        const base = parseIpv4ToUint32(ipPart)
        if (base !== null) {
          rules.push({ kind: 'ipv4-cidr', base, mask: ipv4Mask(prefix), port: null })
        }
      } else if (family === 6 && prefix >= 0 && prefix <= 128) {
        const base = parseIpv6ToBigInt(ipPart)
        if (base !== null) {
          rules.push({ kind: 'ipv6-cidr', base, mask: ipv6Mask(prefix), port: null })
        }
      }
      continue
    }

    const { hostPart, port } = splitHostAndOptionalPort(trimmed)
    const family = isIP(hostPart)
    if (family === 4) {
      const base = parseIpv4ToUint32(hostPart)
      if (base !== null) {
        rules.push({ kind: 'ipv4-cidr', base, mask: 0xffffffff, port })
      }
      continue
    }
    if (family === 6) {
      const base = parseIpv6ToBigInt(hostPart)
      if (base !== null) {
        rules.push({ kind: 'ipv6-cidr', base, mask: (1n << 128n) - 1n, port })
      }
      continue
    }

    const lower = hostPart.toLowerCase().replace(/\.$/, '')
    if (lower.startsWith('*.') && lower.length > 2) {
      rules.push({ kind: 'host', pattern: lower.slice(2), wildcard: true, port })
    } else if (lower.length > 0) {
      rules.push({ kind: 'host', pattern: lower, wildcard: false, port })
    }
  }
  return rules
}

function effectivePort(url: URL): number {
  if (url.port.length > 0) {
    return Number.parseInt(url.port, 10)
  }
  return url.protocol === 'https:' ? 443 : 80
}

function ipMatchesRules(rawIp: string, port: number | null, rules: readonly AllowlistRule[]): boolean {
  const cleaned = stripIpv6Zone(stripIpv6Brackets(rawIp.trim()))
  const family = isIP(cleaned)
  if (family === 4) {
    const v4 = parseIpv4ToUint32(cleaned)
    if (v4 === null) return false
    for (const rule of rules) {
      if (rule.port !== null && (port === null || rule.port !== port)) continue
      if (rule.kind === 'ipv4-cidr' && ((v4 & rule.mask) >>> 0) === ((rule.base & rule.mask) >>> 0)) {
        return true
      }
    }
    return false
  }
  if (family === 6) {
    const v6 = parseIpv6ToBigInt(cleaned)
    if (v6 === null) return false
    const embeddedV4 = extractEmbeddedIpv4FromIpv6(v6)
    for (const rule of rules) {
      if (rule.port !== null && (port === null || rule.port !== port)) continue
      if (rule.kind === 'ipv6-cidr' && (v6 & rule.mask) === (rule.base & rule.mask)) {
        return true
      }
      if (embeddedV4 !== null && rule.kind === 'ipv4-cidr' && ((embeddedV4 & rule.mask) >>> 0) === ((rule.base & rule.mask) >>> 0)) {
        return true
      }
    }
  }
  return false
}

function hostnameMatchesRules(rawHostname: string, port: number | null, rules: readonly AllowlistRule[]): boolean {
  const host = stripIpv6Brackets(rawHostname.trim().toLowerCase()).replace(/\.$/, '')
  if (isIP(host) !== 0) {
    return ipMatchesRules(host, port, rules)
  }
  for (const rule of rules) {
    if (rule.kind !== 'host') continue
    if (rule.port !== null && (port === null || rule.port !== port)) continue
    if (rule.wildcard) {
      if (host.endsWith(`.${rule.pattern}`)) return true
    } else if (host === rule.pattern) {
      return true
    }
  }
  return false
}

function isBlockedSpecialHostname(rawHostname: string): boolean {
  const host = stripIpv6Brackets(rawHostname.trim().toLowerCase()).replace(/\.$/, '')
  if (BLOCKED_LOCAL_HOSTNAMES.has(host)) return true
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }
  return false
}

export interface ByokSsrfGuard {
  readonly assertSafeUrl: (rawUrl: string | URL) => URL
  readonly fetch: FetchFunction
  readonly close: () => Promise<void>
}

export function createByokSsrfGuard(options: {
  proxyHosts?: readonly string[] | undefined
  allowPrivateHosts?: readonly string[] | undefined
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

  // CONNECT resolves the destination at the proxy. Only explicitly trusted HTTPS
  // names may use that path. Validate every local DNS answer before each hop too.
  const proxyHosts = new Set((options.proxyHosts ?? []).map(host => host.trim().toLowerCase()).filter(Boolean))
  let proxy: EnvHttpProxyAgent | undefined
  const dispatcherFor = async (url: URL, port: number, signal?: AbortSignal | null) => {
    const host = stripIpv6Brackets(url.hostname)
    if (url.protocol !== 'https:' || port !== 443 || !proxyHosts.has(host) || isIP(host)
      || hostnameMatchesRules(host, port, rules) || !(process.env.https_proxy || process.env.HTTPS_PROXY)) {
      return getAgentForPort(port)
    }
    const lookup = makeGuardedLookup(port)
    signal?.throwIfAborted()
    await new Promise<void>((done, reject) => {
      const abort = () => reject(signal?.reason)
      signal?.addEventListener('abort', abort, { once: true })
      lookup(host, { all: true }, (error, addresses) => {
        signal?.removeEventListener('abort', abort)
        if (error) return reject(error)
        if (!Array.isArray(addresses) || addresses.some(entry => isPrivateOrNonPublicIp(entry.address))) {
          return reject(new ByokSsrfError('模型代理仅支持公开地址'))
        }
        done()
      })
    })
    proxy ??= new EnvHttpProxyAgent({ connect: { lookup: lookup as AgentConnectLookup } })
    return proxy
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
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow')

    if (input instanceof Request) {
      currentUrl = assertSafeUrl(input.url)
      method = method ?? input.method
      if (init?.headers === undefined) {
        headers = new Headers(input.headers)
      }
      if (body === undefined && input.body !== null) {
        body = input.body
      }
    } else {
      currentUrl = assertSafeUrl(input)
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
            dispatcher: await dispatcherFor(currentUrl, targetPort, signal),
          })
      if (!REDIRECT_STATUSES.has(response.status)) {
        return response as unknown as Response
      }
      if (redirectMode === 'manual') {
        return response as unknown as Response
      }
      if (redirectMode === 'error') {
        await response.body?.cancel().catch(() => undefined)
        throw new ByokSsrfError('BYOK 请求不允许重定向，已拦截。')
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
      await proxy?.close().catch(() => undefined)
      await Promise.all(agents.map(agent => agent.close().catch(() => undefined)))
    },
  }
}
