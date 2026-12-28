import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns'
import { isIP } from 'node:net'
import {
  compileAllowlist,
  effectivePort,
  hostnameMatchesRules,
  ipMatchesRules,
  isAlwaysForbiddenIp,
  isPrivateOrNonPublicIp,
  stripIpv6Brackets,
  type AllowlistRule,
} from './ip-address-guard.ts'

export type OutboundProxyErrorCode = 'OUTBOUND_PROXY_INVALID' | 'OUTBOUND_PROXY_FAILED'

export class OutboundProxyError extends Error {
  readonly code: OutboundProxyErrorCode
  readonly status = 502 as const

  constructor(code: OutboundProxyErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = 'OutboundProxyError'
    this.code = code
  }
}

export type OutboundDnsLookup = (
  hostname: string,
  options: LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) => void

export interface ResolvedOutboundProxy {
  readonly proxyUrl: URL
  readonly sanitizedProxy: string
  readonly authorizationHeader?: string | undefined
}

export function isEnvProxyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_USE_ENV_PROXY?.trim() === '1'
}

export function sanitizeProxyUrlForLogs(raw: string | URL): string {
  try {
    const parsed = raw instanceof URL ? new URL(raw.href) : new URL(raw.trim())
    parsed.username = ''
    parsed.password = ''
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return String(raw).trim().replace(/:\/\/[^/@\s]+@/g, '://[redacted]@')
  }
}

export function sanitizeProxyErrorMessage(message: string, proxyUrl?: URL): string {
  let sanitized = message.replace(/:\/\/[^/@\s]+@/g, '://[redacted]@')
  if (proxyUrl !== undefined) {
    const secrets = new Set<string>()
    for (const raw of [proxyUrl.username, proxyUrl.password]) {
      if (raw.length > 0) {
        secrets.add(raw)
        try {
          const decoded = decodeURIComponent(raw)
          if (decoded.length > 0) secrets.add(decoded)
        } catch {
          // Ignore malformed percent-encoding during redaction.
        }
      }
    }
    const authHeader = buildProxyAuthorizationHeader(proxyUrl)
    if (authHeader !== undefined) {
      secrets.add(authHeader)
      const tokenPart = authHeader.replace(/^Basic\s+/i, '')
      if (tokenPart.length > 0) secrets.add(tokenPart)
    }
    for (const secret of secrets) {
      sanitized = sanitized.split(secret).join('[redacted]')
    }
  }
  return sanitized
}

export function buildProxyAuthorizationHeader(proxyUrl: URL): string | undefined {
  if (proxyUrl.username.length === 0 && proxyUrl.password.length === 0) {
    return undefined
  }
  const safeDecode = (value: string): string => {
    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }
  const raw = `${safeDecode(proxyUrl.username)}:${safeDecode(proxyUrl.password)}`
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`
}

function parseNoProxyHostPort(rawEntry: string): { host: string; port: number | null } | null {
  const trimmed = rawEntry.trim().toLowerCase()
  if (trimmed.length === 0) return null

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']')
    if (closeIdx < 0) return null
    const host = trimmed.slice(1, closeIdx)
    const rest = trimmed.slice(closeIdx + 1)
    if (rest.length === 0) return { host, port: null }
    if (!rest.startsWith(':')) return null
    const portNum = Number.parseInt(rest.slice(1), 10)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) return null
    return { host, port: portNum }
  }

  const firstColon = trimmed.indexOf(':')
  const lastColon = trimmed.lastIndexOf(':')
  if (firstColon >= 0 && firstColon === lastColon) {
    const host = trimmed.slice(0, firstColon)
    const portStr = trimmed.slice(firstColon + 1)
    if (/^\d+$/.test(portStr)) {
      const portNum = Number.parseInt(portStr, 10)
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) return null
      return { host, port: portNum }
    }
  }

  return { host: trimmed, port: null }
}

export function isHostBypassedByNoProxy(targetUrl: URL, noProxyRaw: string | undefined): boolean {
  if (!noProxyRaw || noProxyRaw.trim().length === 0) return false
  const targetHost = stripIpv6Brackets(targetUrl.hostname).toLowerCase()
  const targetPort = effectivePort(targetUrl)

  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim()
    if (entry.length === 0) continue
    if (entry === '*') return true

    if (entry.includes('/')) {
      const rules = compileAllowlist([entry])
      if (rules.length > 0 && isIP(targetHost) !== 0 && ipMatchesRules(targetHost, targetPort, rules)) {
        return true
      }
      continue
    }

    const parsed = parseNoProxyHostPort(entry)
    if (parsed === null || parsed.host.length === 0) continue
    if (parsed.port !== null && parsed.port !== targetPort) continue

    const pattern = parsed.host
    if (pattern.endsWith('.*')) {
      const prefix = pattern.slice(0, -1)
      if (targetHost.startsWith(prefix)) return true
      continue
    }
    if (pattern.startsWith('*.') || pattern.startsWith('.')) {
      const suffix = pattern.replace(/^\*?\./, '')
      if (suffix.length > 0 && (targetHost === suffix || targetHost.endsWith(`.${suffix}`))) {
        return true
      }
      continue
    }
    if (pattern.startsWith('*')) {
      const suffix = pattern.slice(1).replace(/^\./, '')
      if (suffix.length > 0 && (targetHost === suffix || targetHost.endsWith(`.${suffix}`))) {
        return true
      }
      continue
    }
    if (isIP(pattern) !== 0) {
      if (targetHost === pattern) return true
      continue
    }
    if (targetHost === pattern || targetHost.endsWith(`.${pattern}`)) {
      return true
    }
  }

  return false
}

function selectRawProxyEnvValue(protocol: string, env: NodeJS.ProcessEnv): string | undefined {
  const firstNonEmpty = (...values: ReadonlyArray<string | undefined>): string | undefined => {
    for (const value of values) {
      if (value === undefined) continue
      const trimmed = value.trim()
      if (trimmed.length > 0) return trimmed
    }
    return undefined
  }

  if (protocol === 'https:' || protocol === 'wss:') {
    return firstNonEmpty(env.https_proxy, env.HTTPS_PROXY, env.http_proxy, env.HTTP_PROXY)
  }
  if (protocol === 'http:' || protocol === 'ws:') {
    return firstNonEmpty(env.http_proxy, env.HTTP_PROXY)
  }
  return undefined
}

export function resolveOutboundProxy(
  targetUrl: URL,
  options: {
    readonly env?: NodeJS.ProcessEnv | undefined
    readonly forceDirect?: boolean | undefined
  } = {},
): ResolvedOutboundProxy | undefined {
  const env = options.env ?? process.env
  if (!isEnvProxyEnabled(env)) return undefined
  if (options.forceDirect === true) return undefined

  const combinedNoProxy = [env.no_proxy, env.NO_PROXY]
    .filter((value): value is string => value !== undefined && value.trim().length > 0)
    .join(',')
  if (isHostBypassedByNoProxy(targetUrl, combinedNoProxy)) {
    return undefined
  }

  const rawProxy = selectRawProxyEnvValue(targetUrl.protocol, env)
  if (rawProxy === undefined) return undefined

  let parsed: URL
  try {
    parsed = new URL(rawProxy)
  } catch {
    throw new OutboundProxyError(
      'OUTBOUND_PROXY_INVALID',
      `环境代理地址格式无效（${sanitizeProxyUrlForLogs(rawProxy)}），已拒绝回退直连。`,
    )
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname.trim().length === 0) {
    throw new OutboundProxyError(
      'OUTBOUND_PROXY_INVALID',
      `环境代理仅支持 http:// 或 https:// 协议（当前为 ${sanitizeProxyUrlForLogs(parsed)}），已拒绝回退直连。`,
    )
  }

  return {
    proxyUrl: parsed,
    sanitizedProxy: sanitizeProxyUrlForLogs(parsed),
    authorizationHeader: buildProxyAuthorizationHeader(parsed),
  }
}

export function makeGuardedDnsLookup(
  port: number,
  options: {
    readonly rules: readonly AllowlistRule[]
    readonly registered: boolean
    readonly lookup?: OutboundDnsLookup | undefined
    readonly createError: (message: string) => Error
  },
): OutboundDnsLookup {
  const lookupFn = options.lookup ?? dnsLookup
  return (hostname, lookupOptions, callback) => {
    const bareHost = stripIpv6Brackets(hostname)
    const hostAllowlisted = hostnameMatchesRules(bareHost, port, options.rules)

    lookupFn(hostname, { ...lookupOptions, all: true }, (err, addresses) => {
      if (err !== null) {
        callback(err, [])
        return
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        callback(options.createError(`无法解析目标主机 "${hostname}"。`) as NodeJS.ErrnoException, [])
        return
      }
      for (const entry of addresses) {
        const ip = entry.address
        const allowed = options.registered || hostAllowlisted || ipMatchesRules(ip, port, options.rules)
        if (isAlwaysForbiddenIp(ip) || (!allowed && isPrivateOrNonPublicIp(ip))) {
          callback(
            options.createError(
              `目标主机 "${hostname}" 解析到受限地址 ${ip}（回环/私网/链路本地/元数据/Fake-IP），已拦截。`,
            ) as NodeJS.ErrnoException,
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
}

export async function assertHostnameResolvesToAllowedIps(
  hostname: string,
  port: number,
  options: {
    readonly rules: readonly AllowlistRule[]
    readonly registered: boolean
    readonly lookup?: OutboundDnsLookup | undefined
    readonly createError: (message: string) => Error
  },
): Promise<void> {
  const bareHost = stripIpv6Brackets(hostname)
  if (isIP(bareHost) !== 0) {
    const allowed = options.registered || ipMatchesRules(bareHost, port, options.rules)
    if (isAlwaysForbiddenIp(bareHost) || (!allowed && isPrivateOrNonPublicIp(bareHost))) {
      throw options.createError(
        `目标地址 ${bareHost} 属于受限地址（回环/私网/链路本地/元数据/Fake-IP），已拦截。`,
      )
    }
    return
  }

  const guarded = makeGuardedDnsLookup(port, options)
  await new Promise<void>((resolvePromise, rejectPromise) => {
    guarded(bareHost, { all: true }, (err) => {
      if (err !== null) {
        rejectPromise(err)
        return
      }
      resolvePromise()
    })
  })
}
