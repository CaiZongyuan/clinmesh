import { isIP } from 'node:net'

export interface ParsedIpv4Cidr {
  readonly kind: 'ipv4-cidr'
  readonly base: number
  readonly mask: number
  readonly port: number | null
}

export interface ParsedIpv6Cidr {
  readonly kind: 'ipv6-cidr'
  readonly base: bigint
  readonly mask: bigint
  readonly port: number | null
}

export interface ParsedHostRule {
  readonly kind: 'host'
  readonly pattern: string
  readonly wildcard: boolean
  readonly port: number | null
}

export type AllowlistRule = ParsedIpv4Cidr | ParsedIpv6Cidr | ParsedHostRule
export type PrivateHostAllowlistMatcher = (url: URL) => boolean

export const ALWAYS_BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
])

const BLOCKED_LOCAL_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  ...ALWAYS_BLOCKED_METADATA_HOSTS,
])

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

const ALWAYS_FORBIDDEN_IPV4_CIDRS: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],          // Unspecified / current network
  ['100.64.0.0', 10],      // CGNAT (RFC6598)
  ['169.254.0.0', 16],     // Link-local & cloud metadata
  ['224.0.0.0', 4],        // Multicast
  ['240.0.0.0', 4],        // Reserved + broadcast
]

export function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

export function stripIpv6Zone(ip: string): string {
  const idx = ip.indexOf('%')
  return idx >= 0 ? ip.slice(0, idx) : ip
}

export function effectivePort(url: URL): number {
  if (url.port.length > 0) {
    return Number.parseInt(url.port, 10)
  }
  return url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80
}

export function parseIpv4ToUint32(ip: string): number | null {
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

export function parseIpv6ToBigInt(rawIp: string): bigint | null {
  const ip = stripIpv6Zone(stripIpv6Brackets(rawIp.trim().toLowerCase()))
  if (ip.length === 0) return null

  let working = ip
  // 处理内嵌点分十进制 IPv4 后缀（如 ::ffff:169.254.169.254 / 64:ff9b::169.254.169.254）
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
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null
      out.push(Number.parseInt(group, 16))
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
  for (const group of groups) {
    result = (result << 16n) | BigInt(group)
  }
  return result
}

export function ipv4Mask(prefix: number): number {
  if (prefix <= 0) return 0
  if (prefix >= 32) return 0xffffffff
  return (0xffffffff << (32 - prefix)) >>> 0
}

export function ipv6Mask(prefix: number): bigint {
  if (prefix <= 0) return 0n
  if (prefix >= 128) return (1n << 128n) - 1n
  return (((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix))
}

export function isIpv4InCidr(ip: number, cidrBase: string, prefix: number): boolean {
  const base = parseIpv4ToUint32(cidrBase)!
  const mask = ipv4Mask(prefix)
  return ((ip & mask) >>> 0) === ((base & mask) >>> 0)
}

export function uint32ToIpv4String(num: number): string {
  return [
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff,
  ].join('.')
}

/**
 * 提取全部内嵌 IPv4 地址形式：
 * - `::ffff:0:0/96`（IPv4 映射 IPv6，含十六进制写法如 `::ffff:a9fe:a9fe`）
 * - `::ffff:0:0:0/96`（RFC 2765 IPv4 转换前缀）
 * - `::0:0/96`（已废弃的 IPv4 兼容前缀，排除 `::` 与 `::1`）
 * - `64:ff9b::/96`（NAT64 知名转换前缀）
 * - `2002::/16`（6to4，在 16..47 位嵌入 IPv4）
 */
export function extractEmbeddedIpv4FromIpv6(v6: bigint): number | null {
  if ((v6 >> 32n) === 0xffffn) {
    return Number(v6 & 0xffffffffn) >>> 0
  }
  if ((v6 >> 32n) === 0xffff0000n) {
    return Number(v6 & 0xffffffffn) >>> 0
  }
  if ((v6 >> 32n) === 0n && v6 > 1n) {
    return Number(v6 & 0xffffffffn) >>> 0
  }
  if ((v6 >> 32n) === 0x0064ff9b0000000000000000n) {
    return Number(v6 & 0xffffffffn) >>> 0
  }
  if ((v6 >> 112n) === 0x2002n) {
    return Number((v6 >> 80n) & 0xffffffffn) >>> 0
  }
  return null
}

export function isPrivateOrNonPublicIpv4(ip: string): boolean {
  const num = parseIpv4ToUint32(ip)
  if (num === null) return true
  return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => isIpv4InCidr(num, base, prefix))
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
    // Embedded IPv4 addresses (::ffff:..., ::0:0/96, 64:ff9b::..., 2002::...)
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

export function isAlwaysForbiddenIpv4(v4: number): boolean {
  return ALWAYS_FORBIDDEN_IPV4_CIDRS.some(([base, prefix]) => isIpv4InCidr(v4, base, prefix))
}

/**
 * 判断 IP 是否属于无条件禁止访问的链路本地、云元数据、未指定、CGNAT 或组播/保留网段。
 * 使用精确位运算校验 IPv6 禁段及全部内嵌 IPv4 形式，绝不依赖脆弱的字符串前缀正则。
 */
export function isAlwaysForbiddenIp(rawIp: string): boolean {
  const cleaned = stripIpv6Zone(stripIpv6Brackets(rawIp.trim().toLowerCase()))
  const family = isIP(cleaned)
  if (family === 4) {
    const v4 = parseIpv4ToUint32(cleaned)
    if (v4 === null) return true
    return isAlwaysForbiddenIpv4(v4)
  }
  if (family === 6) {
    const v6 = parseIpv6ToBigInt(cleaned)
    if (v6 === null) return true
    // ::/128 未指定地址（::1 回环允许用于本机或受控测试桩）
    if (v6 === 0n) return true
    // 全部内嵌 IPv4 形式（::ffff:0:0/96、::ffff:0:0:0/96、::0:0/96、64:ff9b::/96、2002::/16）
    const embeddedV4 = extractEmbeddedIpv4FromIpv6(v6)
    if (embeddedV4 !== null) {
      return isAlwaysForbiddenIpv4(embeddedV4)
    }
    // NAT64 本地使用前缀 64:ff9b:1::/48 内嵌禁用 IPv4
    if ((v6 >> 80n) === 0x0064ff9b0001n) {
      return isAlwaysForbiddenIpv4(Number(v6 & 0xffffffffn) >>> 0)
    }
    // 链路本地 fe80::/10（精确位运算，不会把 fe8::1 误判为 fe80::/10）
    if ((v6 >> 118n) === (0xfe80n >> 6n)) return true
    // 已废弃站点本地 fec0::/10
    if ((v6 >> 118n) === (0xfec0n >> 6n)) return true
    // 组播 ff00::/8
    if ((v6 >> 120n) === 0xffn) return true
    return false
  }
  return true
}

export function isLoopbackHost(hostname: string): boolean {
  const bare = stripIpv6Brackets(hostname.trim().toLowerCase()).replace(/\.$/, '')
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
}

/**
 * 仅对真实 IPv4 RFC1918（10/8、172.16/12、192.168/16）或真实 IPv6 ULA（fc00::/7）返回 true；
 * 非 IP 域名（如 `fc.evil.com`、`fd-api.example.com`）与链路本地/云元数据段确定返回 false。
 */
export function isRfc1918OrUlaPrivateIp(hostname: string): boolean {
  const bare = stripIpv6Zone(stripIpv6Brackets(hostname.trim().toLowerCase()))
  const family = isIP(bare)
  if (family === 4) {
    const v4 = parseIpv4ToUint32(bare)
    if (v4 === null) return false
    return isIpv4InCidr(v4, '10.0.0.0', 8)
      || isIpv4InCidr(v4, '172.16.0.0', 12)
      || isIpv4InCidr(v4, '192.168.0.0', 16)
  }
  if (family === 6) {
    const v6 = parseIpv6ToBigInt(bare)
    if (v6 === null) return false
    return (v6 >> 121n) === (0xfcn >> 1n)
  }
  return false
}

export function isAlwaysBlockedMetadataHost(rawHostname: string): boolean {
  const host = stripIpv6Brackets(rawHostname.trim().toLowerCase()).replace(/\.$/, '')
  return ALWAYS_BLOCKED_METADATA_HOSTS.has(host)
}

export function isBlockedSpecialHostname(rawHostname: string): boolean {
  const host = stripIpv6Brackets(rawHostname.trim().toLowerCase()).replace(/\.$/, '')
  if (BLOCKED_LOCAL_HOSTNAMES.has(host)) return true
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }
  return false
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

export function compileAllowlist(entries: readonly string[]): readonly AllowlistRule[] {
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

export function ipMatchesRules(rawIp: string, port: number | null, rules: readonly AllowlistRule[]): boolean {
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

export function hostnameMatchesRules(rawHostname: string, port: number | null, rules: readonly AllowlistRule[]): boolean {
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

/**
 * 将 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` 白名单条目编译为统一的 URL 主机/IP/CIDR/端口匹配器，
 * 供 SSRF 守卫、部署策略校验与只读接口探测共用同一套精确匹配语义。
 */
export function createPrivateHostAllowlistMatcher(
  entries: readonly string[],
): PrivateHostAllowlistMatcher {
  const rules = compileAllowlist(entries)
  if (rules.length === 0) {
    return () => false
  }
  return (url: URL) => {
    const port = effectivePort(url)
    const bareHost = stripIpv6Brackets(url.hostname)
    return hostnameMatchesRules(bareHost, port, rules)
  }
}
