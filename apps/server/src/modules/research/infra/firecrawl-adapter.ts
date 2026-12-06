import { lookup as dnsLookupPromises } from 'node:dns/promises'
import type { ResearchPaperSection, ResearchSourceConfig } from '@clinmesh/contracts/research'
import { z } from 'zod'
import {
  isLoopbackHost,
  isOfficialOrLoopbackFirecrawlUrl,
  isPrivateOrReservedIp,
  validateFirecrawlBaseUrl,
  validateFirecrawlTargetUrl,
} from '../domain/source-url-guard.ts'
import type { ResearchSecretsPort } from '../ports.ts'
import type { FetchLike } from './connectors/types.ts'

export type FirecrawlErrorCode =
  | 'FIRECRAWL_NOT_CONFIGURED'
  | 'FIRECRAWL_CONFIG_INVALID'
  | 'FIRECRAWL_URL_BLOCKED'
  | 'FIRECRAWL_PAYWALL_BLOCKED'
  | 'FIRECRAWL_UNREACHABLE'

export type FirecrawlErrorStatus = 400 | 403 | 422 | 502 | 503

export class FirecrawlAdapterError extends Error {
  readonly code: FirecrawlErrorCode
  readonly status: FirecrawlErrorStatus

  constructor(code: FirecrawlErrorCode, message: string, status: FirecrawlErrorStatus) {
    super(message)
    this.name = 'FirecrawlAdapterError'
    this.code = code
    this.status = status
  }
}

export interface DnsResolvedAddress {
  readonly address: string
  readonly family?: number | undefined
}

export type DnsLookupLike = (hostname: string) => Promise<readonly DnsResolvedAddress[]>

async function defaultDnsLookup(hostname: string): Promise<readonly DnsResolvedAddress[]> {
  const results = await dnsLookupPromises(hostname, { all: true })
  return results.map(r => ({ address: r.address, family: r.family }))
}

const firecrawlScrapeResponseSchema = z.object({
  success: z.boolean().optional(),
  error: z.string().optional(),
  data: z.object({
    markdown: z.string().optional(),
    content: z.string().optional(),
    metadata: z.object({
      title: z.string().optional(),
      sourceURL: z.string().optional(),
      description: z.string().optional(),
      license: z.string().optional(),
      statusCode: z.number().int().optional(),
      isPaywalled: z.boolean().optional(),
      paywall: z.boolean().optional(),
      accessType: z.string().optional(),
    }).passthrough().optional(),
  }).optional(),
}).passthrough()

export interface FirecrawlScrapeResult {
  readonly url: string
  readonly domain: string
  readonly title: string
  readonly markdown: string
  readonly licenseNotice: string | null
  readonly sections: readonly ResearchPaperSection[]
}

const PAYWALL_PATTERN = /paywall|login[-_\s]?required|all[-_\s]?rights[-_\s]?reserved[-_\s]?paywall|subscription[-_\s]?required/i
const FIRECRAWL_TIMEOUT_MS = 15_000

export function splitMarkdownIntoSections(
  markdown: string,
  domain: string,
  fallbackTitle: string,
): ResearchPaperSection[] {
  const lines = markdown.split(/\r?\n/)
  const sections: ResearchPaperSection[] = []
  let currentHeading = fallbackTitle
  let buffer: string[] = []

  const flush = () => {
    const text = buffer.join('\n').trim()
    if (text.length > 0 && sections.length < 32) {
      sections.push({
        heading: currentHeading.slice(0, 200),
        text: text.slice(0, 16_000),
        locator: `Web:${domain} §${currentHeading.slice(0, 120)}`,
      })
    }
    buffer = []
  }

  for (const line of lines) {
    const headingMatch = /^#{1,3}\s+(.+)$/.exec(line.trim())
    if (headingMatch?.[1]) {
      flush()
      currentHeading = headingMatch[1].trim()
    } else {
      buffer.push(line)
    }
  }
  flush()

  return sections
}

function resolveScrapeEndpoint(normalizedBaseUrl: string): string {
  if (/\/v[12]$/i.test(normalizedBaseUrl)) {
    return `${normalizedBaseUrl}/scrape`
  }
  return `${normalizedBaseUrl}/v1/scrape`
}

function isPaywalledMetadata(
  metadata: z.infer<typeof firecrawlScrapeResponseSchema>['data'] extends infer D
    ? D extends { metadata?: infer M } ? M : undefined
    : undefined,
): boolean {
  if (!metadata) return false
  if (metadata.isPaywalled === true || metadata.paywall === true) return true
  if (metadata.statusCode === 401 || metadata.statusCode === 402 || metadata.statusCode === 403) {
    return true
  }
  if (metadata.license && PAYWALL_PATTERN.test(metadata.license)) return true
  if (metadata.accessType && PAYWALL_PATTERN.test(metadata.accessType)) return true
  return false
}

/**
 * Pure HTTP adapter calling an external Firecrawl Local (`http://127.0.0.1:3002`),
 * self-hosted, or cloud Firecrawl `/v1/scrape` or `/v2/scrape` endpoint.
 * Zero AGPL source code is embedded in ClinMesh.
 */
export class FirecrawlHttpAdapter {
  readonly #fetchImpl: FetchLike
  readonly #dnsLookup: DnsLookupLike

  constructor(
    fetchImpl: FetchLike = (input, init) => fetch(input, init),
    dnsLookup: DnsLookupLike = defaultDnsLookup,
  ) {
    this.#fetchImpl = fetchImpl
    this.#dnsLookup = dnsLookup
  }

  async #assertPublicDnsResolution(hostname: string, label: string): Promise<void> {
    let resolved: readonly DnsResolvedAddress[]
    try {
      resolved = await this.#dnsLookup(hostname)
    } catch {
      throw new FirecrawlAdapterError(
        'FIRECRAWL_URL_BLOCKED',
        `${label}（${hostname}）DNS 安全解析失败，已按 fail-closed 策略拦截。`,
        403,
      )
    }

    if (resolved.length === 0) {
      throw new FirecrawlAdapterError(
        'FIRECRAWL_URL_BLOCKED',
        `${label}（${hostname}）未解析到任何公网地址，已按 fail-closed 策略拦截。`,
        403,
      )
    }

    for (const record of resolved) {
      if (isPrivateOrReservedIp(record.address)) {
        throw new FirecrawlAdapterError(
          'FIRECRAWL_URL_BLOCKED',
          `${label}（${hostname}）DNS 解析命中内网/保留地址，已按 SSRF 防护策略拦截。`,
          403,
        )
      }
    }
  }

  async scrapeMarkdown(input: {
    readonly targetUrl: string
    readonly config: ResearchSourceConfig
    readonly secrets: ResearchSecretsPort
    readonly titleOverride?: string | undefined
  }): Promise<FirecrawlScrapeResult> {
    if (!input.config.firecrawl.enabled || !input.config.firecrawl.baseUrl) {
      throw new FirecrawlAdapterError(
        'FIRECRAWL_NOT_CONFIGURED',
        'Firecrawl HTTP 采集适配器未启用或未配置端点地址（可在科研数据源设置中配置本机 Firecrawl Local，例如 http://127.0.0.1:3002）。',
        503,
      )
    }

    const baseCheck = validateFirecrawlBaseUrl(input.config.firecrawl.baseUrl)
    if (!baseCheck.ok || !baseCheck.normalizedUrl || !baseCheck.hostname) {
      throw new FirecrawlAdapterError(
        'FIRECRAWL_CONFIG_INVALID',
        baseCheck.reason ?? 'Firecrawl 端点地址非法。',
        400,
      )
    }

    // Prevent DNS-rebinding SSRF via a non-loopback Firecrawl base URL
    if (!isLoopbackHost(baseCheck.hostname)) {
      await this.#assertPublicDnsResolution(baseCheck.hostname, 'Firecrawl 端点')
    }

    const targetCheck = validateFirecrawlTargetUrl(
      input.targetUrl,
      input.config.firecrawl.allowedDomains,
    )
    if (!targetCheck.ok || !targetCheck.normalizedUrl || !targetCheck.hostname) {
      throw new FirecrawlAdapterError(
        'FIRECRAWL_URL_BLOCKED',
        targetCheck.reason ?? '目标网页被安全策略拦截。',
        403,
      )
    }

    // DNS-resolve the target URL before calling Firecrawl to block DNS rebinding / private A/AAAA records
    await this.#assertPublicDnsResolution(targetCheck.hostname, '目标网页')

    const endpoint = resolveScrapeEndpoint(baseCheck.normalizedUrl)
    const apiKey = input.secrets.getFirecrawlApiKey()
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
    }

    // API Key Exfiltration Guard (HV-10): ONLY attach Authorization when endpoint is
    // official https://api.firecrawl.dev, explicit loopback, or explicitly trusted by admin secrets store.
    const isTrustedEndpointForApiKey =
      isOfficialOrLoopbackFirecrawlUrl(baseCheck.normalizedUrl)
      || input.secrets.isTrustedFirecrawlBaseUrl?.(baseCheck.normalizedUrl) === true
    if (apiKey && isTrustedEndpointForApiKey) {
      headers.authorization = `Bearer ${apiKey}`
    }

    let response: Response
    try {
      response = await this.#fetchImpl(endpoint, {
        method: 'POST',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(FIRECRAWL_TIMEOUT_MS),
        body: JSON.stringify({
          url: targetCheck.normalizedUrl,
          formats: ['markdown'],
          onlyMainContent: true,
        }),
      })
    } catch (error) {
      throw new FirecrawlAdapterError(
        'FIRECRAWL_UNREACHABLE',
        `无法连接到 Firecrawl 端点（${endpoint}）：${error instanceof Error ? error.message : String(error)}`,
        502,
      )
    }

    if (!response.ok) {
      throw new FirecrawlAdapterError(
        'FIRECRAWL_UNREACHABLE',
        `Firecrawl 端点返回异常状态 HTTP ${response.status}。`,
        502,
      )
    }

    let parsed: z.infer<typeof firecrawlScrapeResponseSchema>
    try {
      parsed = firecrawlScrapeResponseSchema.parse(await response.json())
    } catch {
      throw new FirecrawlAdapterError(
        'FIRECRAWL_UNREACHABLE',
        'Firecrawl 返回响应结构无法解析。',
        502,
      )
    }

    if (parsed.success === false) {
      throw new FirecrawlAdapterError(
        'FIRECRAWL_UNREACHABLE',
        parsed.error ?? 'Firecrawl 抓取返回失败状态。',
        502,
      )
    }

    const metadata = parsed.data?.metadata

    // Re-validate final sourceURL reported by Firecrawl (blocks upstream open-redirect bypasses)
    let resolvedUrl = targetCheck.normalizedUrl
    let resolvedDomain = targetCheck.hostname
    if (metadata?.sourceURL && metadata.sourceURL.trim().length > 0) {
      const sourceUrlCheck = validateFirecrawlTargetUrl(
        metadata.sourceURL,
        input.config.firecrawl.allowedDomains,
      )
      if (!sourceUrlCheck.ok || !sourceUrlCheck.normalizedUrl || !sourceUrlCheck.hostname) {
        throw new FirecrawlAdapterError(
          'FIRECRAWL_URL_BLOCKED',
          sourceUrlCheck.reason ?? 'Firecrawl 实际抓取的重定向目标地址被安全策略拦截。',
          403,
        )
      }
      if (sourceUrlCheck.hostname !== targetCheck.hostname) {
        await this.#assertPublicDnsResolution(sourceUrlCheck.hostname, '重定向目标网页')
      }
      resolvedUrl = sourceUrlCheck.normalizedUrl
      resolvedDomain = sourceUrlCheck.hostname
    }

    // Paywall / restricted-content compliance guard (fail-closed)
    if (isPaywalledMetadata(metadata)) {
      throw new FirecrawlAdapterError(
        'FIRECRAWL_PAYWALL_BLOCKED',
        '目标页面受付费墙、登录鉴权或受限许可保护，已按合规策略拦截采集。',
        422,
      )
    }

    const markdown = (parsed.data?.markdown ?? parsed.data?.content ?? '').trim()
    if (markdown.length === 0) {
      throw new FirecrawlAdapterError(
        'FIRECRAWL_UNREACHABLE',
        'Firecrawl 未返回有效 Markdown 正文内容。',
        502,
      )
    }

    const title = (
      input.titleOverride?.trim()
      || metadata?.title?.trim()
      || resolvedDomain
    ).slice(0, 1_000)
    const licenseNotice = metadata?.license?.trim() || null
    const sections = splitMarkdownIntoSections(markdown, resolvedDomain, title)

    return {
      url: resolvedUrl,
      domain: resolvedDomain,
      title,
      markdown,
      licenseNotice,
      sections,
    }
  }
}
