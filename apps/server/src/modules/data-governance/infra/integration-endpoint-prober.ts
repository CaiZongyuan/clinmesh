import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns'
import { isIP } from 'node:net'
import {
  MAX_READ_ONLY_QUERY_PARAMS,
  MAX_READ_ONLY_QUERY_VALUE_LENGTH,
  READ_ONLY_QUERY_KEY_PATTERN,
  SENSITIVE_QUERY_KEY_PATTERN,
  type AllowedProbeEndpointView,
  type IntegrationProbeEndpointSource,
  type IntegrationProbeHeadersSummary,
  type IntegrationProbeResult,
  type ProbeIntegrationEndpointInput,
} from '@clinmesh/contracts/integration-assessment'
import { Agent, fetch as undiciFetch } from 'undici'
import { v7 as uuidv7 } from 'uuid'
import {
  createPrivateHostAllowlistMatcher,
  effectivePort,
  isAlwaysBlockedMetadataHost,
  isAlwaysForbiddenIp,
  isHospitalIntranetUrl,
  isPrivateOrNonPublicIp,
  stripIpv6Brackets,
  type DeploymentPolicyGuard,
  type IntegrationProbeEgressPolicyKey,
  type PrivateHostAllowlistMatcher,
} from '../../../kernel/index.ts'
import { DataGovernanceError } from '../domain/schemas.ts'

export interface IntegrationProbeEndpointConfig {
  readonly endpointId?: string | undefined
  readonly baseUrl: string
  readonly requiredPolicyKey?: IntegrationProbeEgressPolicyKey | undefined
}

export type IntegrationProbeEndpointEntry = string | IntegrationProbeEndpointConfig

interface NormalizedProbeEndpoint {
  readonly endpointId: string
  readonly source: IntegrationProbeEndpointSource
  readonly baseUrl: string
  readonly origin: string
  readonly basePath: string
  readonly requiredPolicyKey?: IntegrationProbeEgressPolicyKey | undefined
}

const MAX_REDIRECT_HOPS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const ORIGINAL_GLOBAL_FETCH = globalThis.fetch

function parseHttpUrlStrict(raw: string): URL | null {
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username.length > 0 || parsed.password.length > 0) return null
    return parsed
  } catch {
    return null
  }
}

function normalizePathPrefix(pathname: string): string {
  return pathname.replace(/\/+$/, '')
}

function isSameEndpointBase(candidate: URL, registered: NormalizedProbeEndpoint): boolean {
  if (candidate.origin.toLowerCase() !== registered.origin) return false
  const candidatePath = normalizePathPrefix(candidate.pathname)
  if (candidatePath === registered.basePath) return true
  if (registered.basePath === '') return true
  return candidatePath.startsWith(`${registered.basePath}/`)
}

function assertSafeReadOnlySearchParams(searchParams: URLSearchParams): void {
  let count = 0
  for (const [key, value] of searchParams.entries()) {
    count += 1
    if (count > MAX_READ_ONLY_QUERY_PARAMS) {
      throw new DataGovernanceError(
        'PROBE_INVALID_QUERY',
        `只读探测 URL 查询参数数量不得超过 ${MAX_READ_ONLY_QUERY_PARAMS} 个`,
        400,
      )
    }
    if (!READ_ONLY_QUERY_KEY_PATTERN.test(key)) {
      throw new DataGovernanceError(
        'PROBE_INVALID_QUERY',
        '只读探测 URL 查询参数名仅允许字母、数字与 _ . - 且长度不超过 64',
        400,
      )
    }
    if (value.length > MAX_READ_ONLY_QUERY_VALUE_LENGTH) {
      throw new DataGovernanceError(
        'PROBE_INVALID_QUERY',
        `只读探测 URL 查询参数 "${key}" 长度超过上限（${MAX_READ_ONLY_QUERY_VALUE_LENGTH}）`,
        400,
      )
    }
    if (SENSITIVE_QUERY_KEY_PATTERN.test(key)) {
      throw new DataGovernanceError(
        'PROBE_SENSITIVE_QUERY_FORBIDDEN',
        `只读探测 URL 禁止携带敏感查询参数名：${key}`,
        400,
      )
    }
  }
}

function sanitizeEndpointErrorLabel(rawEndpoint: string): string {
  const parsed = parseHttpUrlStrict(rawEndpoint)
  if (parsed !== null) {
    return sanitizeObservedUrl(parsed)
  }
  const withoutQuery = rawEndpoint.split('?')[0]?.split('#')[0] ?? rawEndpoint
  return withoutQuery.slice(0, 128)
}

function sanitizeHeaderValue(value: string | null, maxLength: number): string | null {
  if (value === null) return null
  const trimmed = value.replace(/[\r\n\0]+/g, ' ').trim()
  if (trimmed.length === 0) return null
  return trimmed.slice(0, maxLength)
}

function extractFhirVersion(headers: Headers): string | null {
  const direct = sanitizeHeaderValue(headers.get('x-fhir-version'), 64)
  if (direct !== null) return direct
  const contentType = headers.get('content-type')
  if (contentType === null) return null
  const match = /fhirVersion\s*=\s*"?([0-9A-Za-z._-]+)"?/i.exec(contentType)
  return match?.[1] ? match[1].slice(0, 64) : null
}

function buildHeadersSummary(headers: Headers): IntegrationProbeHeadersSummary {
  return {
    contentType: sanitizeHeaderValue(headers.get('content-type'), 200),
    server: sanitizeHeaderValue(headers.get('server'), 200),
    date: sanitizeHeaderValue(headers.get('date'), 100),
    allow: sanitizeHeaderValue(headers.get('allow'), 200),
    cacheControl: sanitizeHeaderValue(headers.get('cache-control'), 200),
    etagPresent: headers.get('etag') !== null && headers.get('etag')!.trim().length > 0,
    fhirVersion: extractFhirVersion(headers),
  }
}

function computeClockSkewSeconds(dateHeader: string | null, nowDate: Date): number | null {
  if (dateHeader === null) return null
  const parsedMs = Date.parse(dateHeader)
  if (!Number.isFinite(parsedMs)) return null
  const diffSeconds = Math.round(((parsedMs - nowDate.getTime()) / 1000) * 100) / 100
  if (Math.abs(diffSeconds) > 86_400) return null
  return diffSeconds
}

function detectCapabilities(
  statusCode: number,
  method: 'GET' | 'HEAD',
  headersSummary: IntegrationProbeHeadersSummary,
): string[] {
  const tags: string[] = []
  if (statusCode >= 200 && statusCode < 300) {
    tags.push('http-2xx')
  } else if (statusCode >= 300 && statusCode < 400) {
    tags.push('http-3xx')
  } else if (statusCode >= 400 && statusCode < 500) {
    tags.push('http-4xx')
  } else if (statusCode >= 500) {
    tags.push('http-5xx')
  }
  if (method === 'HEAD' && statusCode < 405) {
    tags.push('head-supported')
  }
  const contentType = headersSummary.contentType?.toLowerCase() ?? ''
  if (contentType.includes('fhir+json') || contentType.includes('fhir+xml') || headersSummary.fhirVersion !== null) {
    tags.push('fhir-media-type')
  }
  if (contentType.includes('json')) {
    tags.push('json-media-type')
  }
  if (contentType.includes('xml')) {
    tags.push('xml-media-type')
  }
  if (headersSummary.date !== null) {
    tags.push('date-header-present')
  }
  if (headersSummary.etagPresent) {
    tags.push('etag-supported')
  }
  const allow = headersSummary.allow?.toUpperCase() ?? ''
  if (allow.includes('GET') || allow.includes('HEAD')) {
    tags.push('readonly-methods-advertised')
  }
  return tags
}

function deriveEndpointId(
  source: IntegrationProbeEndpointSource,
  parsed: URL,
  index: number,
): string {
  const hostSlug = stripIpv6Brackets(parsed.hostname)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  const portPart = parsed.port.length > 0 ? `-${parsed.port}` : ''
  const prefix = source === 'on-prem-llm' ? 'llm' : 'probe'
  return `${prefix}-${hostSlug || 'endpoint'}${portPart}-${index + 1}`
}

function normalizeEndpointEntries(
  integrationProbeEndpoints: readonly IntegrationProbeEndpointEntry[],
  onPremLlmEndpoints: readonly string[],
): NormalizedProbeEndpoint[] {
  const normalized: NormalizedProbeEndpoint[] = []
  const usedIds = new Set<string>()

  const pushEntry = (
    source: IntegrationProbeEndpointSource,
    rawUrl: string,
    explicitId: string | undefined,
    requiredPolicyKey: IntegrationProbeEgressPolicyKey | undefined,
    index: number,
  ): void => {
    const parsed = parseHttpUrlStrict(rawUrl)
    if (parsed === null) return
    const basePath = normalizePathPrefix(parsed.pathname)
    const canonicalBaseUrl = `${parsed.origin}${basePath || ''}`
    let endpointId = explicitId?.trim() || deriveEndpointId(source, parsed, index)
    if (usedIds.has(endpointId)) {
      let suffix = 2
      while (usedIds.has(`${endpointId}-${suffix}`)) {
        suffix += 1
      }
      endpointId = `${endpointId}-${suffix}`
    }
    usedIds.add(endpointId)
    normalized.push({
      endpointId,
      source,
      baseUrl: canonicalBaseUrl,
      origin: parsed.origin.toLowerCase(),
      basePath,
      ...(requiredPolicyKey === undefined ? {} : { requiredPolicyKey }),
    })
  }

  integrationProbeEndpoints.forEach((entry, index) => {
    if (typeof entry === 'string') {
      const trimmed = entry.trim()
      if (trimmed.length === 0) return
      const eqIndex = trimmed.indexOf('=')
      const hasExplicitId = eqIndex > 0 && !trimmed.slice(0, eqIndex).includes('://')
      const explicitId = hasExplicitId ? trimmed.slice(0, eqIndex).trim() : undefined
      const urlPart = hasExplicitId ? trimmed.slice(eqIndex + 1).trim() : trimmed
      pushEntry('integration-probe', urlPart, explicitId, undefined, index)
      return
    }
    pushEntry('integration-probe', entry.baseUrl, entry.endpointId, entry.requiredPolicyKey, index)
  })

  onPremLlmEndpoints.forEach((rawUrl, index) => {
    pushEntry('on-prem-llm', rawUrl, undefined, undefined, index)
  })

  return normalized
}

function joinReadOnlyTargetUrl(
  base: NormalizedProbeEndpoint,
  requestedUrl: URL | null,
  readOnlyPath: string | undefined,
  readOnlyQuery: Readonly<Record<string, string>> | undefined,
): URL {
  const target = requestedUrl !== null ? new URL(requestedUrl.toString()) : new URL(base.baseUrl)
  if (readOnlyPath !== undefined && readOnlyPath.length > 0) {
    const cleanSubpath = readOnlyPath.replace(/^\/+/, '')
    const currentBasePath = normalizePathPrefix(target.pathname)
    target.pathname = cleanSubpath.length === 0
      ? (currentBasePath || '/')
      : `${currentBasePath}/${cleanSubpath}`
  }
  if (readOnlyQuery !== undefined) {
    for (const [key, value] of Object.entries(readOnlyQuery)) {
      target.searchParams.set(key, value)
    }
  }
  return target
}

function sanitizeObservedUrl(url: URL): string {
  const clean = new URL(url.toString())
  clean.username = ''
  clean.password = ''
  clean.search = ''
  clean.hash = ''
  return clean.toString()
}

export interface IntegrationEndpointProberOptions {
  readonly deploymentPolicy: DeploymentPolicyGuard
  readonly integrationProbeEndpoints?: readonly IntegrationProbeEndpointEntry[] | undefined
  readonly onPremLlmEndpoints?: readonly string[] | undefined
  readonly allowPrivateHosts?: readonly string[] | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly now?: (() => Date) | undefined
}

/**
 * 受控只读接口探测器：
 * 1. 仅允许命中服务端已登记端点白名单（支持端点 ID 或规范化基准 URL）；
 * 2. 严格仅发送 `GET` / `HEAD` 且零请求体，绝不回传或落盘响应正文、查询串、Cookie 或密钥头；
 * 3. 逐跳校验重定向与 DNS 解析，防 SSRF、防元数据访问、防跳出白名单；
 * 4. 初始目标与每一跳重定向均受部署策略（`DeploymentPolicyGuard`）双重约束。
 */
export class IntegrationEndpointProber {
  readonly #deploymentPolicy: DeploymentPolicyGuard
  readonly #endpoints: readonly NormalizedProbeEndpoint[]
  readonly #privateHostMatcher: PrivateHostAllowlistMatcher
  readonly #fetchImpl: typeof fetch | undefined
  readonly #now: () => Date
  readonly #agentsByPort = new Map<number, Agent>()

  constructor(options: IntegrationEndpointProberOptions) {
    this.#deploymentPolicy = options.deploymentPolicy
    this.#endpoints = normalizeEndpointEntries(
      options.integrationProbeEndpoints ?? [],
      options.onPremLlmEndpoints ?? [],
    )
    this.#privateHostMatcher = createPrivateHostAllowlistMatcher(options.allowPrivateHosts ?? [])
    this.#fetchImpl = options.fetchImpl
    this.#now = options.now ?? (() => new Date())
  }

  listAllowedEndpoints(): AllowedProbeEndpointView[] {
    return this.#endpoints.map(entry => ({
      endpointId: entry.endpointId,
      source: entry.source,
      baseUrl: entry.baseUrl,
      egressPolicy: this.#deploymentPolicy.resolveIntegrationProbeEgressPolicy({
        url: entry.baseUrl,
        endpointSource: entry.source,
        requiredPolicyKey: entry.requiredPolicyKey,
      }),
    }))
  }

  /**
   * 同步预检请求端点是否在服务端白名单内、是否通过 SSRF 与部署策略守卫，
   * 供命令执行前拦截未登记端点或被策略关闭的出口。
   */
  resolveAndAuthorizeTarget(input: ProbeIntegrationEndpointInput): {
    readonly matched: NormalizedProbeEndpoint
    readonly targetUrl: URL
  } {
    const trimmed = input.endpoint.trim()
    let matched = this.#endpoints.find(entry => entry.endpointId === trimmed)
    let explicitUrl: URL | null = null

    if (matched === undefined) {
      explicitUrl = parseHttpUrlStrict(trimmed)
      if (explicitUrl !== null) {
        this.#assertSafeUrl(explicitUrl)
        matched = this.#endpoints.find(entry => isSameEndpointBase(explicitUrl!, entry))
      }
    }

    if (matched === undefined) {
      const explicitLabel = sanitizeEndpointErrorLabel(trimmed)
      throw new DataGovernanceError(
        'PROBE_ENDPOINT_NOT_ALLOWLISTED',
        `目标端点 "${explicitLabel}" 未在服务端只读探测白名单中登记，已拒绝探测`,
        403,
      )
    }

    if (explicitUrl !== null) {
      assertSafeReadOnlySearchParams(explicitUrl.searchParams)
    }

    const targetUrl = joinReadOnlyTargetUrl(matched, explicitUrl, input.readOnlyPath, input.readOnlyQuery)
    assertSafeReadOnlySearchParams(targetUrl.searchParams)
    if (!isSameEndpointBase(targetUrl, matched)) {
      throw new DataGovernanceError(
        'PROBE_ENDPOINT_NOT_ALLOWLISTED',
        '拼接只读子路径后的目标地址超出已登记端点基准路径，已拒绝探测',
        403,
      )
    }

    this.#assertSafeUrl(targetUrl)
    this.#deploymentPolicy.assertIntegrationProbeAllowed({
      url: targetUrl.toString(),
      endpointSource: matched.source,
      requiredPolicyKey: matched.requiredPolicyKey,
    })

    return { matched, targetUrl }
  }

  async probe(input: {
    readonly request: ProbeIntegrationEndpointInput
    readonly actorId: string
    readonly actorKind: 'human' | 'agent'
  }): Promise<IntegrationProbeResult> {
    const { matched, targetUrl } = this.resolveAndAuthorizeTarget(input.request)
    const method: 'GET' | 'HEAD' = input.request.method === 'HEAD' ? 'HEAD' : 'GET'
    const startedMs = Date.now()
    const deadlineMs = startedMs + input.request.timeoutMs
    const probeId = uuidv7()

    let currentUrl = targetUrl
    let currentMethod: 'GET' | 'HEAD' = method
    let redirectCount = 0

    try {
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
        const remainingMs = deadlineMs - Date.now()
        if (remainingMs <= 0) {
          const timeoutError = new Error('Integration probe total timeout budget exceeded')
          timeoutError.name = 'TimeoutError'
          throw timeoutError
        }
        const response = await this.#performReadOnlyFetch(
          currentUrl,
          currentMethod,
          remainingMs,
        )

        if (!REDIRECT_STATUSES.has(response.status)) {
          const headersSummary = buildHeadersSummary(response.headers)
          await response.body?.cancel().catch(() => undefined)
          const nowDate = this.#now()
          const latencyMs = Math.max(0, Date.now() - startedMs)
          return {
            probeId,
            probedAt: nowDate.toISOString(),
            probedByActorId: input.actorId,
            probedByActorKind: input.actorKind,
            endpointId: matched.endpointId,
            endpointSource: matched.source,
            endpointUrl: sanitizeObservedUrl(currentUrl),
            ...(input.request.portKey === undefined ? {} : { portKey: input.request.portKey }),
            method: currentMethod,
            reachable: true,
            statusCode: response.status,
            latencyMs,
            redirectCount,
            headersSummary,
            clockSkewObservedSeconds: computeClockSkewSeconds(headersSummary.date, nowDate),
            capabilitiesDetected: detectCapabilities(response.status, currentMethod, headersSummary),
            errorCode: null,
            errorSummary: null,
          }
        }

        const location = response.headers.get('location')
        await response.body?.cancel().catch(() => undefined)
        if (location === null || location.trim().length === 0) {
          const headersSummary = buildHeadersSummary(response.headers)
          const nowDate = this.#now()
          const latencyMs = Math.max(0, Date.now() - startedMs)
          return {
            probeId,
            probedAt: nowDate.toISOString(),
            probedByActorId: input.actorId,
            probedByActorKind: input.actorKind,
            endpointId: matched.endpointId,
            endpointSource: matched.source,
            endpointUrl: sanitizeObservedUrl(currentUrl),
            ...(input.request.portKey === undefined ? {} : { portKey: input.request.portKey }),
            method: currentMethod,
            reachable: true,
            statusCode: response.status,
            latencyMs,
            redirectCount,
            headersSummary,
            clockSkewObservedSeconds: computeClockSkewSeconds(headersSummary.date, nowDate),
            capabilitiesDetected: detectCapabilities(response.status, currentMethod, headersSummary),
            errorCode: null,
            errorSummary: null,
          }
        }

        if (hop >= MAX_REDIRECT_HOPS) {
          throw new DataGovernanceError(
            'PROBE_REDIRECT_LIMIT_EXCEEDED',
            '只读接口探测重定向次数超过安全上限，已拦截',
            403,
          )
        }

        let resolvedRedirect: URL
        try {
          resolvedRedirect = new URL(location, currentUrl)
        } catch {
          throw new DataGovernanceError(
            'PROBE_REDIRECT_NOT_ALLOWLISTED',
            '只读接口探测收到格式无效的重定向目标，已拦截',
            403,
          )
        }

        this.#assertSafeUrl(resolvedRedirect)
        const nextMatched = this.#endpoints.find(entry => isSameEndpointBase(resolvedRedirect, entry))
        if (nextMatched === undefined) {
          throw new DataGovernanceError(
            'PROBE_REDIRECT_NOT_ALLOWLISTED',
            `只读接口探测重定向目标 "${resolvedRedirect.origin}" 跳出服务端端点白名单，已拦截`,
            403,
          )
        }

        this.#deploymentPolicy.assertIntegrationProbeAllowed({
          url: resolvedRedirect.toString(),
          endpointSource: nextMatched.source,
          requiredPolicyKey: nextMatched.requiredPolicyKey,
        })

        redirectCount += 1
        currentUrl = resolvedRedirect
        if (response.status === 303) {
          currentMethod = 'GET'
        }
      }

      throw new DataGovernanceError(
        'PROBE_REDIRECT_LIMIT_EXCEEDED',
        '只读接口探测重定向次数超过安全上限，已拦截',
        403,
      )
    } catch (error) {
      if (error instanceof DataGovernanceError) throw error
      if (error instanceof Error && error.name === 'DeploymentPolicyError') throw error

      // 嵌套在 fetch cause 中的 SSRF 守卫拒绝仍按 403 确定性拒绝，绝不伪装成普通不可达
      const ssrfCause = findDataGovernanceCause(error)
      if (ssrfCause !== undefined) throw ssrfCause

      const nowDate = this.#now()
      const latencyMs = Math.max(0, Date.now() - startedMs)
      const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      return {
        probeId,
        probedAt: nowDate.toISOString(),
        probedByActorId: input.actorId,
        probedByActorKind: input.actorKind,
        endpointId: matched.endpointId,
        endpointSource: matched.source,
        endpointUrl: sanitizeObservedUrl(currentUrl),
        ...(input.request.portKey === undefined ? {} : { portKey: input.request.portKey }),
        method: currentMethod,
        reachable: false,
        statusCode: null,
        latencyMs,
        redirectCount,
        headersSummary: {
          contentType: null,
          server: null,
          date: null,
          allow: null,
          cacheControl: null,
          etagPresent: false,
          fhirVersion: null,
        },
        clockSkewObservedSeconds: null,
        capabilitiesDetected: [],
        errorCode: isTimeout ? 'PROBE_TIMEOUT' : 'PROBE_UNREACHABLE',
        errorSummary: isTimeout
          ? `只读接口探测超时（>${input.request.timeoutMs} ms）`
          : '只读接口探测连接失败，目标端点当前不可达',
      }
    }
  }

  async close(): Promise<void> {
    const agents = [...this.#agentsByPort.values()]
    this.#agentsByPort.clear()
    await Promise.all(agents.map(agent => agent.close().catch(() => undefined)))
  }

  #assertSafeUrl(parsed: URL): void {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new DataGovernanceError(
        'PROBE_SSRF_BLOCKED',
        `只读接口探测不支持协议 "${parsed.protocol}"，仅允许 HTTP/HTTPS`,
        403,
      )
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw new DataGovernanceError(
        'PROBE_SSRF_BLOCKED',
        '只读接口探测地址禁止内嵌用户名或密码凭据',
        403,
      )
    }
    const bareHost = stripIpv6Brackets(parsed.hostname.trim().toLowerCase()).replace(/\.$/, '')
    if (isAlwaysBlockedMetadataHost(bareHost)) {
      throw new DataGovernanceError(
        'PROBE_SSRF_BLOCKED',
        `只读接口探测禁止访问云元数据或保留主机 "${bareHost}"`,
        403,
      )
    }
    if (isIP(bareHost) !== 0 && isAlwaysForbiddenIp(bareHost)) {
      throw new DataGovernanceError(
        'PROBE_SSRF_BLOCKED',
        `只读接口探测禁止访问链路本地、云元数据、CGNAT、组播或未指定地址 "${bareHost}"`,
        403,
      )
    }
  }

  #getGuardedAgentForTarget(url: URL): Agent {
    const port = effectivePort(url)
    const existing = this.#agentsByPort.get(port)
    if (existing !== undefined) return existing

    const privateMatcher = this.#privateHostMatcher
    const guardedLookup = (
      hostname: string,
      lookupOptions: LookupOptions,
      callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
    ): void => {
      const bareHost = stripIpv6Brackets(hostname.trim().toLowerCase()).replace(/\.$/, '')
      if (isAlwaysBlockedMetadataHost(bareHost) || (isIP(bareHost) !== 0 && isAlwaysForbiddenIp(bareHost))) {
        callback(
          new DataGovernanceError(
            'PROBE_SSRF_BLOCKED',
            `只读接口探测禁止访问链路本地、云元数据、CGNAT、组播或未指定地址 "${bareHost}"`,
            403,
          ),
          [],
        )
        return
      }
      const syntheticUrl = new URL(`http://${bareHost.includes(':') ? `[${bareHost}]` : bareHost}:${port}/`)
      const hostAllowlistedPrivate = isHospitalIntranetUrl(syntheticUrl, privateMatcher)

      dnsLookup(hostname, { ...lookupOptions, all: true }, (err, addresses) => {
        if (err !== null) {
          callback(err, [])
          return
        }
        if (!Array.isArray(addresses) || addresses.length === 0) {
          callback(new DataGovernanceError('PROBE_SSRF_BLOCKED', `无法解析目标主机 "${hostname}"`, 403), [])
          return
        }
        for (const entry of addresses) {
          if (isAlwaysForbiddenIp(entry.address)) {
            callback(
              new DataGovernanceError(
                'PROBE_SSRF_BLOCKED',
                `目标主机 "${hostname}" 解析到禁止访问的地址 ${entry.address}，已拦截`,
                403,
              ),
              [],
            )
            return
          }
          if (!hostAllowlistedPrivate && isPrivateOrNonPublicIp(entry.address)) {
            callback(
              new DataGovernanceError(
                'PROBE_SSRF_BLOCKED',
                `目标公网主机 "${hostname}" 发生 DNS 重绑定至私网地址 ${entry.address}，已拦截`,
                403,
              ),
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

    const agent = new Agent({
      connect: {
        lookup: guardedLookup as AgentConnectLookup,
      },
    })
    this.#agentsByPort.set(port, agent)
    return agent
  }

  async #performReadOnlyFetch(
    url: URL,
    method: 'GET' | 'HEAD',
    timeoutMs: number,
  ): Promise<Response> {
    const signal = AbortSignal.timeout(timeoutMs)
    const headers: Record<string, string> = {
      accept: 'application/fhir+json, application/json;q=0.9, */*;q=0.1',
      'user-agent': 'ClinMesh-Integration-Probe/1.0',
    }
    if (this.#fetchImpl !== undefined) {
      return this.#fetchImpl(url, {
        method,
        headers,
        redirect: 'manual',
        signal,
      })
    }
    if (globalThis.fetch !== ORIGINAL_GLOBAL_FETCH) {
      return globalThis.fetch(url, {
        method,
        headers,
        redirect: 'manual',
        signal,
      })
    }
    const response = await undiciFetch(url, {
      method,
      headers,
      redirect: 'manual',
      signal,
      dispatcher: this.#getGuardedAgentForTarget(url),
    })
    return response as unknown as Response
  }
}

function findDataGovernanceCause(error: unknown): DataGovernanceError | undefined {
  let cursor: unknown = error
  for (let depth = 0; depth < 6 && cursor !== undefined && cursor !== null; depth += 1) {
    if (cursor instanceof DataGovernanceError) return cursor
    if (typeof cursor === 'object' && 'cause' in cursor) {
      cursor = (cursor as { cause?: unknown }).cause
    } else {
      break
    }
  }
  return undefined
}
