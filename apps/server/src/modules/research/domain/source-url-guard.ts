export interface UrlGuardResult {
  readonly ok: boolean
  readonly normalizedUrl?: string
  readonly hostname?: string
  readonly reason?: string
}

const METADATA_HOSTNAMES = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'fd00:ec2::254',
])

const OFFICIAL_FIRECRAWL_HOSTNAMES = new Set([
  'api.firecrawl.dev',
])

function stripBracketsAndTrailingDots(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
}

function parseIpv4Octets(raw: string): readonly [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw)
  if (!match) return null
  const a = Number(match[1])
  const b = Number(match[2])
  const c = Number(match[3])
  const d = Number(match[4])
  if (
    !Number.isInteger(a) || a < 0 || a > 255
    || !Number.isInteger(b) || b < 0 || b > 255
    || !Number.isInteger(c) || c < 0 || c > 255
    || !Number.isInteger(d) || d < 0 || d > 255
  ) {
    return null
  }
  return [a, b, c, d]
}

function isPrivateOrReservedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets
  // 0.0.0.0/8 ("this network" / unspecified)
  if (a === 0) return true
  // 10.0.0.0/8 (RFC 1918)
  if (a === 10) return true
  // 100.64.0.0/10 (RFC 6598 CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true
  // 127.0.0.0/8 (Loopback)
  if (a === 127) return true
  // 169.254.0.0/16 (Link-local & cloud metadata)
  if (a === 169 && b === 254) return true
  // 172.16.0.0/12 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true
  // 192.0.0.0/24 (IETF Protocol Assignments) & 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  // 192.168.0.0/16 (RFC 1918)
  if (a === 192 && b === 168) return true
  // 198.18.0.0/15 (Benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true
  // 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && b === 51 && c === 100) return true
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return true
  // 224.0.0.0/4 (Multicast) & 240.0.0.0/4 (Reserved / Broadcast 255.255.255.255)
  if (a >= 224) return true
  return false
}

function parseIpv6Hextets(raw: string): readonly number[] | null {
  const withoutZone = raw.split('%', 1)[0] ?? ''
  if (!withoutZone.includes(':')) return null

  let working = withoutZone
  let trailingHextets: number[] = []

  // Handle IPv4-embedded IPv6 suffix (e.g. ::ffff:169.254.169.254, 64:ff9b::10.0.0.1)
  const lastColon = working.lastIndexOf(':')
  const tail = working.slice(lastColon + 1)
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail)
    if (!octets) return null
    trailingHextets = [((octets[0] << 8) | octets[1]), ((octets[2] << 8) | octets[3])]
    working = working.slice(0, lastColon)
    // Preserve leading `::` when input was `::127.0.0.1` (working became `:`!)
    if (working === ':') {
      working = '::'
    }
  }

  const doubleColonParts = working.split('::')
  if (doubleColonParts.length > 2) return null

  const parseSegmentList = (segment: string): number[] | null => {
    if (segment.length === 0) return []
    const parts = segment.split(':')
    const nums: number[] = []
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return null
      nums.push(Number.parseInt(part, 16))
    }
    return nums
  }

  if (doubleColonParts.length === 2) {
    const left = parseSegmentList(doubleColonParts[0] ?? '')
    const right = parseSegmentList(doubleColonParts[1] ?? '')
    if (left === null || right === null) return null
    const rightCombined = [...right, ...trailingHextets]
    const missing = 8 - (left.length + rightCombined.length)
    if (missing < 1) return null
    return [...left, ...Array<number>(missing).fill(0), ...rightCombined]
  }

  const single = parseSegmentList(working)
  if (single === null) return null
  const all = [...single, ...trailingHextets]
  return all.length === 8 ? all : null
}

function isPrivateOrReservedIpv6(hextets: readonly number[]): boolean {
  const h0 = hextets[0] ?? 0
  const h1 = hextets[1] ?? 0
  const h2 = hextets[2] ?? 0
  const h3 = hextets[3] ?? 0
  const h4 = hextets[4] ?? 0
  const h5 = hextets[5] ?? 0
  const h6 = hextets[6] ?? 0
  const h7 = hextets[7] ?? 0

  // Unspecified ::/128
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 0) {
    return true
  }
  // Loopback ::1/128
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 1) {
    return true
  }
  // IPv4-mapped IPv6 ::ffff:0:0/96 (both dotted ::ffff:a.b.c.d and WHATWG hex ::ffff:a9fe:a9fe / ::ffff:7f00:1)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return true
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return true
  }
  // Deprecated IPv4-compatible ::/96
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true
  }
  // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)) {
    return true
  }
  // Discard prefix 100::/64
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true
  }
  // 6to4 2002::/16 (embeds IPv4 in h1..h2)
  if (h0 === 0x2002) {
    const embedded: readonly [number, number, number, number] = [
      (h1 >> 8) & 0xff,
      h1 & 0xff,
      (h2 >> 8) & 0xff,
      h2 & 0xff,
    ]
    return isPrivateOrReservedIpv4(embedded)
  }
  // Teredo 2001:0000::/32 & Documentation 2001:db8::/32
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) {
    return true
  }
  // Unique Local Addresses fc00::/7 (fc00:: - fdff::)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true
  }
  // Link-Local Unicast fe80::/10 (fe80:: - febf::, i.e. fe8x/fe9x/feax/febx)
  if ((h0 & 0xffc0) === 0xfe80) {
    return true
  }
  // Deprecated Site-Local fec0::/10
  if ((h0 & 0xffc0) === 0xfec0) {
    return true
  }
  // Multicast ff00::/8
  if ((h0 & 0xff00) === 0xff00) {
    return true
  }
  return false
}

/**
 * Pure IPv4/IPv6 SSRF classifier reused by both URL validation and infra DNS lookup checks.
 * Returns `false` for non-IP hostnames (e.g. `fda.gov`, `www.fda.gov`) so IPv6 prefix rules
 * NEVER trigger false positives on domain names starting with `fc`/`fd`/`fe80`.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = stripBracketsAndTrailingDots(ip)
  if (cleaned.length === 0) return true

  if (cleaned.includes(':')) {
    const hextets = parseIpv6Hextets(cleaned)
    // Fail-closed on malformed IPv6-like literals
    if (!hextets) return true
    return isPrivateOrReservedIpv6(hextets)
  }

  const ipv4 = parseIpv4Octets(cleaned)
  if (ipv4) {
    return isPrivateOrReservedIpv4(ipv4)
  }

  return false
}

export function isLoopbackHost(hostname: string): boolean {
  const cleaned = stripBracketsAndTrailingDots(hostname)
  if (cleaned === 'localhost' || cleaned.endsWith('.localhost')) return true

  if (cleaned.includes(':')) {
    const hextets = parseIpv6Hextets(cleaned)
    if (!hextets) return false
    return (
      hextets[0] === 0
      && hextets[1] === 0
      && hextets[2] === 0
      && hextets[3] === 0
      && hextets[4] === 0
      && hextets[5] === 0
      && hextets[6] === 0
      && hextets[7] === 1
    )
  }

  const ipv4 = parseIpv4Octets(cleaned)
  return ipv4 !== null && ipv4[0] === 127
}

export function isOfficialOrLoopbackFirecrawlUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return false
  }
  const normalizedHost = stripBracketsAndTrailingDots(parsed.hostname)
  if (isLoopbackHost(normalizedHost)) return true
  return parsed.protocol === 'https:' && OFFICIAL_FIRECRAWL_HOSTNAMES.has(normalizedHost)
}

export function normalizeDomainPattern(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+|\.+$/g, '')
}

export function hostnameMatchesAllowedDomains(
  hostname: string,
  allowedDomains: readonly string[],
): boolean {
  const normalizedHost = stripBracketsAndTrailingDots(hostname)
  for (const raw of allowedDomains) {
    const pattern = normalizeDomainPattern(raw)
    if (pattern.length === 0) continue
    if (normalizedHost === pattern || normalizedHost.endsWith(`.${pattern}`)) {
      return true
    }
  }
  return false
}

/**
 * Validates the target URL passed to Firecrawl HTTP scraping:
 * - Only `http:` / `https:` schemes allowed
 * - Rejects embedded credentials (`user:pass@host`)
 * - Blocks cloud metadata endpoints (including trailing-dot forms like `metadata.google.internal.`)
 * - Blocks loopback, RFC1918, link-local, ULA, IPv4-mapped IPv6, and NAT64 SSRF addresses
 * - Enforces explicit domain allowlist
 */
export function validateFirecrawlTargetUrl(
  rawUrl: string,
  allowedDomains: readonly string[],
): UrlGuardResult {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { ok: false, reason: '目标地址不是合法 URL。' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `禁止的协议 ${parsed.protocol}，仅允许 http/https。` }
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: '目标 URL 不允许内嵌凭据。' }
  }

  const normalizedHost = stripBracketsAndTrailingDots(parsed.hostname)
  if (
    normalizedHost.length === 0
    || METADATA_HOSTNAMES.has(normalizedHost)
    || isLoopbackHost(normalizedHost)
    || isPrivateOrReservedIp(normalizedHost)
  ) {
    return { ok: false, reason: `目标地址 ${parsed.hostname} 命中内网/云元数据 SSRF 防护拦截规则。` }
  }

  if (allowedDomains.length === 0) {
    return { ok: false, reason: '尚未配置 Firecrawl 允许域名白名单（allowedDomains）。' }
  }

  if (!hostnameMatchesAllowedDomains(normalizedHost, allowedDomains)) {
    return { ok: false, reason: `域名 ${normalizedHost} 不在已配置的 Firecrawl 白名单内。` }
  }

  return { ok: true, normalizedUrl: parsed.toString(), hostname: normalizedHost }
}

/**
 * Validates the configured Firecrawl HTTP server endpoint:
 * - Only `http:` / `https:` schemes allowed, zero embedded credentials
 * - Allows explicit loopback (`http(s)://127.0.0.1`, `localhost`, `[::1]`) for self-hosted local Firecrawl
 * - Otherwise requires `https:` AND a public (non-private/non-metadata/non-reserved) host
 */
export function validateFirecrawlBaseUrl(rawUrl: string): UrlGuardResult {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { ok: false, reason: 'Firecrawl 端点地址不是合法 URL。' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Firecrawl 端点仅允许 http/https 协议。' }
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Firecrawl 端点 URL 不允许内嵌凭据。' }
  }

  const normalizedHost = stripBracketsAndTrailingDots(parsed.hostname)
  if (normalizedHost.length === 0 || METADATA_HOSTNAMES.has(normalizedHost)) {
    return { ok: false, reason: 'Firecrawl 端点禁止指向云元数据地址。' }
  }

  if (!isLoopbackHost(normalizedHost)) {
    if (parsed.protocol !== 'https:') {
      return { ok: false, reason: '非本机回环的 Firecrawl 端点必须使用 https://。' }
    }
    if (isPrivateOrReservedIp(normalizedHost)) {
      return { ok: false, reason: `Firecrawl 端点禁止指向私网/保留地址 ${parsed.hostname}。` }
    }
  }

  return {
    ok: true,
    normalizedUrl: parsed.toString().replace(/\/+$/, ''),
    hostname: normalizedHost,
  }
}

/**
 * Validates Zotero Local HTTP API base URL: strictly loopback-only (`127.0.0.1`, `localhost`, `[::1]`)
 * with zero embedded credentials.
 */
export function validateZoteroLocalBaseUrl(rawUrl: string): UrlGuardResult {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { ok: false, reason: 'Zotero Local 地址不是合法 URL。' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Zotero Local 仅允许 http/https 协议。' }
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Zotero Local URL 不允许内嵌凭据。' }
  }

  const normalizedHost = stripBracketsAndTrailingDots(parsed.hostname)
  if (!isLoopbackHost(normalizedHost)) {
    return { ok: false, reason: `Zotero Local 仅允许本机回环地址（127.0.0.1 / localhost），拒绝 ${parsed.hostname}。` }
  }

  return {
    ok: true,
    normalizedUrl: parsed.toString().replace(/\/+$/, ''),
    hostname: normalizedHost,
  }
}
