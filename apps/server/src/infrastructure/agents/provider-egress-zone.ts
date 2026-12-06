import { isIP } from 'node:net'
import type { LlmLocalSource } from '@clinmesh/contracts/agent-sessions'
import type { ProviderEgressZone } from '@clinmesh/contracts/data-policy'
import {
  extractEmbeddedIpv4FromIpv6,
  parseIpv4ToUint32,
  parseIpv6ToBigInt,
  stripIpv6Brackets,
  stripIpv6Zone,
} from './byok-ssrf-guard.ts'

export interface ClassifyProviderEgressZoneInput {
  readonly provider?: string | undefined
  readonly source?: LlmLocalSource | undefined
  readonly baseUrl?: string | undefined
  readonly isMock?: boolean | undefined
  readonly isInjected?: boolean | undefined
  readonly override?: ProviderEgressZone | undefined
}

const CLOUD_METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
])

const SELF_HOSTED_LOOPBACK_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
])

function isSelfHostedIpv4Uint32(v4: number): boolean {
  const firstOctet = (v4 >>> 24) & 0xff
  const secondOctet = (v4 >>> 16) & 0xff
  // 127.0.0.0/8 loopback
  if (firstOctet === 127) return true
  // 10.0.0.0/8 RFC1918 LAN
  if (firstOctet === 10) return true
  // 172.16.0.0/12 RFC1918 LAN
  if (firstOctet === 172 && secondOctet >= 16 && secondOctet <= 31) return true
  // 192.168.0.0/16 RFC1918 LAN
  if (firstOctet === 192 && secondOctet === 168) return true
  // Explicitly NOT 169.254.0.0/16 (cloud metadata / link-local) or public ranges
  return false
}

function isSelfHostedIpv6(rawIp: string): boolean {
  const v6 = parseIpv6ToBigInt(rawIp)
  if (v6 === null) return false
  // Loopback ::1
  if (v6 === 1n) return true
  // Embedded IPv4 addresses (including WHATWG hex form ::ffff:7f00:1 and dotted ::ffff:127.0.0.1)
  const embeddedV4 = extractEmbeddedIpv4FromIpv6(v6)
  if (embeddedV4 !== null) {
    return isSelfHostedIpv4Uint32(embeddedV4)
  }
  // ULA fc00::/7
  if ((v6 >> 121n) === (0xfcn >> 1n)) return true
  return false
}

function isSelfHostedUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false

  const bareHost = stripIpv6Zone(stripIpv6Brackets(parsed.hostname.trim().toLowerCase())).replace(/\.$/, '')
  if (bareHost.length === 0) return false
  if (CLOUD_METADATA_HOSTNAMES.has(bareHost)) return false

  const ipFamily = isIP(bareHost)
  if (ipFamily === 4) {
    const v4 = parseIpv4ToUint32(bareHost)
    return v4 !== null && isSelfHostedIpv4Uint32(v4)
  }
  if (ipFamily === 6) {
    return isSelfHostedIpv6(bareHost)
  }

  if (SELF_HOSTED_LOOPBACK_HOSTNAMES.has(bareHost)) return true
  if (
    bareHost.endsWith('.localhost')
    || bareHost.endsWith('.local')
    || bareHost.endsWith('.lan')
    || bareHost.endsWith('.home.arpa')
  ) {
    return true
  }
  return false
}

export function normalizeEndpointOrigin(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined || rawUrl.trim().length === 0) return undefined
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.origin.toLowerCase()
  } catch {
    return undefined
  }
}

/**
 * Resolves an endpoint-scoped egressZone override without letting a blanket provider name
 * (e.g. `"openai-compatible"`) override arbitrary public cloud BYOK endpoints.
 *
 * Supported override keys:
 * - `"<providerId>@<origin>"` (e.g. `"claude:local@http://127.0.0.1:4000"`, `"openai-compatible@https://vllm.hospital.example"`)
 * - `"<origin>"` (e.g. `"https://vllm.hospital.example"`)
 * - Bare `"<providerId>"` ONLY when `baseUrl` is absent (e.g. synthetic mock/injected).
 */
export function resolveEndpointEgressZoneOverride(
  overrides: Readonly<Record<string, ProviderEgressZone>> | undefined,
  providerId: string | undefined,
  baseUrl: string | undefined,
): ProviderEgressZone | undefined {
  if (overrides === undefined) return undefined
  const origin = normalizeEndpointOrigin(baseUrl)
  if (origin !== undefined) {
    if (providerId !== undefined) {
      const exactKey = `${providerId}@${origin}`
      if (overrides[exactKey] !== undefined) return overrides[exactKey]
    }
    if (overrides[origin] !== undefined) return overrides[origin]
    return undefined
  }
  return providerId !== undefined ? overrides[providerId] : undefined
}

/**
 * Classifies an LLM provider / endpoint into `'self-hosted'` vs `'cloud'` egress zone.
 *
 * Security invariants:
 * - Explicit endpoint-scoped `override` always wins.
 * - Synthetic `isMock === true` and legacy in-process `isInjected === true` -> `'self-hosted'`
 *   (NEVER trusts unverified `provider === 'mock'` strings with external URLs).
 * - Local CLI runners `~/.claude` (`source === 'claude'`) and `~/.codex` (`source === 'codex'`)
 *   ALWAYS classify as `'cloud'` by default even behind a local forwarding proxy like
 *   `http://127.0.0.1:4000`, unless explicitly overridden for that exact endpoint.
 * - Loopback (`localhost`, `127.x`, `::1`, `[::ffff:7f00:1]`), RFC1918 LAN (`10.x`,
 *   `172.16-31.x`, `192.168.x`), IPv6 ULA (`fc00::/7`), and `.localhost`/`.local`/`.lan`/`.home.arpa`
 *   endpoints (excluding cloud metadata `169.254.0.0/16`, `metadata.*`, and `*.internal`) -> `'self-hosted'`.
 * - Everything else fails safe to `'cloud'`.
 */
export function classifyProviderEgressZone(
  input: ClassifyProviderEgressZoneInput,
): ProviderEgressZone {
  if (input.override !== undefined) {
    return input.override
  }
  if (input.isMock === true || input.isInjected === true) {
    return 'self-hosted'
  }
  if (input.source === 'claude' || input.source === 'codex') {
    return 'cloud'
  }
  if (input.baseUrl !== undefined && input.baseUrl.trim().length > 0) {
    return isSelfHostedUrl(input.baseUrl) ? 'self-hosted' : 'cloud'
  }
  return 'cloud'
}
