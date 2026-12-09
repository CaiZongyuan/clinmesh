import { isIP } from 'node:net'
import {
  DEPLOYMENT_POLICY_ERROR_CODE,
  DEPLOYMENT_POLICY_KEYS,
  createDefaultDeploymentPolicy,
  isDeploymentPolicyKeyAllowed,
  resolveDeploymentPolicy,
  type CapabilityDeploymentPolicyItem,
  type DeploymentPolicy,
  type DeploymentPolicyKey,
  type WorldMode,
} from '@clinmesh/contracts/runtime-assembly'
import {
  createPrivateHostAllowlistMatcher,
  isAlwaysBlockedMetadataHost,
  isAlwaysForbiddenIp,
  isLoopbackHost,
  isRfc1918OrUlaPrivateIp,
  stripIpv6Brackets,
  type PrivateHostAllowlistMatcher,
} from './ip-address-guard.ts'
import { createPortToken } from './unit-of-work.ts'

declare const __CLINMESH_PRODUCTION_BUILD__: boolean | undefined
const IS_PRODUCTION_BUILD = typeof __CLINMESH_PRODUCTION_BUILD__ !== 'undefined' && __CLINMESH_PRODUCTION_BUILD__ === true

export function isServerDevelopmentMode(nodeEnv: string | undefined = process.env.NODE_ENV): boolean {
  if (IS_PRODUCTION_BUILD) return false
  return nodeEnv?.trim().toLowerCase() !== 'production'
}

export const DEPLOYMENT_POLICY_LABELS_ZH: Readonly<Record<DeploymentPolicyKey, string>> = {
  'external-llm': '调用院外大模型',
  'cloud-and-browser-voice': '云语音与浏览器内置语音识别',
  'remote-distribution': '远端分发推送与拉取',
  'local-file-export': '导出到本机文件',
  'plugin-write-business-db': '插件把数据写出业务库',
  'byok-model-keys': '自带模型密钥（BYOK）',
  'local-cli-credentials': '读取本机命令行工具凭证',
  'external-agent-grants': '签发外部智能体授权',
}

export class DeploymentPolicyError extends Error {
  readonly code = DEPLOYMENT_POLICY_ERROR_CODE
  readonly status = 403 as const
  readonly policyKey: DeploymentPolicyKey
  readonly worldMode: WorldMode
  readonly roleCode?: string | undefined

  constructor(options: {
    readonly policyKey: DeploymentPolicyKey
    readonly worldMode: WorldMode
    readonly roleCode?: string | undefined
    readonly message?: string | undefined
  }) {
    const label = DEPLOYMENT_POLICY_LABELS_ZH[options.policyKey]
    super(options.message ?? `${label}已被部署策略关闭（策略项：${options.policyKey}）。`)
    this.name = 'DeploymentPolicyError'
    this.policyKey = options.policyKey
    this.worldMode = options.worldMode
    if (options.roleCode !== undefined) {
      this.roleCode = options.roleCode
    }
  }
}

export interface DeploymentPolicyCheckOptions {
  readonly roleCode?: string | undefined
  readonly detail?: string | undefined
}

export function isDeploymentPolicyAllowed(
  policy: DeploymentPolicy,
  key: DeploymentPolicyKey,
  options: DeploymentPolicyCheckOptions = {},
): boolean {
  return options.roleCode === undefined
    ? isDeploymentPolicyKeyAllowed(policy, key)
    : isDeploymentPolicyKeyAllowed(policy, key, { roleCode: options.roleCode })
}

export function assertDeploymentPolicyAllowed(
  policy: DeploymentPolicy,
  key: DeploymentPolicyKey,
  options: DeploymentPolicyCheckOptions & { readonly worldMode: WorldMode },
): void {
  if (isDeploymentPolicyAllowed(policy, key, options)) return
  const label = DEPLOYMENT_POLICY_LABELS_ZH[key]
  const detailSuffix = options.detail ? `（${options.detail}）` : ''
  throw new DeploymentPolicyError({
    policyKey: key,
    worldMode: options.worldMode,
    roleCode: options.roleCode,
    message: `${label}已被部署策略关闭${detailSuffix}。`,
  })
}

function parseHttpBaseUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function isSameEndpointBase(candidate: URL, registered: URL): boolean {
  if (candidate.origin !== registered.origin) return false
  const path = candidate.pathname.replace(/\/+$/, '')
  const prefix = registered.pathname.replace(/\/+$/, '')
  return path === prefix || prefix === '' || path.startsWith(`${prefix}/`)
}

function parseEndpointUrl(rawUrl: string, allowWebSocket: boolean): URL | null {
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.username || parsed.password) return null
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed
    if (allowWebSocket && (parsed.protocol === 'ws:' || parsed.protocol === 'wss:')) return parsed
    return null
  } catch {
    return null
  }
}

export function isHospitalIntranetUrl(
  parsed: URL,
  privateHostMatcher: PrivateHostAllowlistMatcher,
): boolean {
  if (isLoopbackHost(parsed.hostname)) return true
  if (isRfc1918OrUlaPrivateIp(parsed.hostname)) return true
  if (privateHostMatcher(parsed)) return true
  return false
}

export type RegisteredEndpointCategory = 'llm' | 'recognition' | 'speech'

const ENDPOINT_ENV_NAMES = {
  llm: 'CLINMESH_ON_PREM_LLM_ENDPOINTS',
  recognition: 'CLINMESH_ON_PREM_RECOGNITION_ENDPOINTS',
  speech: 'CLINMESH_ON_PREM_SPEECH_ENDPOINTS',
  probe: 'CLINMESH_INTEGRATION_PROBE_ENDPOINTS',
} as const

function splitEndpointEntries(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map(entry => entry.trim()).filter(entry => entry.length > 0)
}

export function parseEndpointEntry(
  category: keyof typeof ENDPOINT_ENV_NAMES,
  entry: string | { readonly baseUrl: string; readonly endpointId?: string | undefined },
  index: number,
  usedIds?: { has(id: string): boolean },
): { id: string; url: URL; explicitId?: string } | { url: null; explicitId?: string } {
  let rawUrl: string
  let explicitId: string | undefined
  if (typeof entry === 'string') {
    const trimmed = entry.trim()
    const eqIndex = trimmed.indexOf('=')
    const hasId = category !== 'llm' && eqIndex > 0 && !trimmed.slice(0, eqIndex).includes('://')
    explicitId = hasId ? trimmed.slice(0, eqIndex).trim() : undefined
    rawUrl = hasId ? trimmed.slice(eqIndex + 1) : trimmed
  } else {
    explicitId = entry.endpointId?.trim()
    rawUrl = entry.baseUrl
  }

  const label = explicitId ? { explicitId } : {}
  const url = parseEndpointUrl(rawUrl, category === 'speech')
  if (url === null) return { url, ...label }
  const hostSlug = stripIpv6Brackets(url.hostname).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  const port = url.port ? `-${url.port}` : ''
  const id = explicitId || `${category}-${hostSlug || 'endpoint'}${port}-${index + 1}`
  let uniqueId = id
  for (let suffix = 2; usedIds?.has(uniqueId) === true; suffix += 1) {
    uniqueId = `${id}-${suffix}`
  }
  return { id: uniqueId, url, ...label }
}

function assertValidEndpointEntry(
  category: keyof typeof ENDPOINT_ENV_NAMES,
  entry: ReturnType<typeof parseEndpointEntry>,
  index: number,
): asserts entry is Extract<ReturnType<typeof parseEndpointEntry>, { url: URL }> {
  const label = `${ENDPOINT_ENV_NAMES[category]} entry #${index + 1}${entry.explicitId ? ` (${entry.explicitId})` : ''}`
  if (entry.url === null) {
    const protocols = category === 'speech' ? 'HTTP/HTTPS/WS/WSS' : 'HTTP/HTTPS'
    throw new Error(`${label} must be a valid ${protocols} URL without embedded credentials`)
  }
  const host = stripIpv6Brackets(entry.url.hostname).toLowerCase().replace(/\.$/, '')
  if (isAlwaysBlockedMetadataHost(host) || (isIP(host) !== 0 && isAlwaysForbiddenIp(host))) {
    throw new Error(`${label} targets a forbidden link-local, metadata, reserved, or unspecified address`)
  }
}

function parseEndpointEntriesEnv(category: keyof typeof ENDPOINT_ENV_NAMES, raw: string | undefined): string[] {
  const entries = splitEndpointEntries(raw)
  entries.forEach((entry, index) => assertValidEndpointEntry(category, parseEndpointEntry(category, entry, index), index))
  return entries
}

export function parseOnPremLlmEndpointsEnv(raw: string | undefined): string[] {
  return parseEndpointEntriesEnv('llm', raw)
}

export function parseOnPremRecognitionEndpointsEnv(raw: string | undefined): string[] {
  return parseEndpointEntriesEnv('recognition', raw)
}

export function parseOnPremSpeechEndpointsEnv(raw: string | undefined): string[] {
  return parseEndpointEntriesEnv('speech', raw)
}

export function parseIntegrationProbeEndpointsEnv(raw: string | undefined): string[] {
  return parseEndpointEntriesEnv('probe', raw)
}

function registerEndpoints(category: RegisteredEndpointCategory, entries: readonly string[] = []): ReadonlyMap<string, URL> {
  const endpoints = new Map<string, URL>()
  entries.map(entry => entry.trim()).filter(Boolean).forEach((entry, index) => {
    const parsed = parseEndpointEntry(category, entry, index, endpoints)
    assertValidEndpointEntry(category, parsed, index)
    endpoints.set(parsed.id, parsed.url)
  })
  return endpoints
}

export interface LlmEndpointPolicyInput {
  readonly baseUrl: string
}

export type IntegrationProbeEgressPolicyKey =
  | 'remote-distribution'
  | 'external-llm'
  | 'cloud-and-browser-voice'

export interface IntegrationProbePolicyInput {
  readonly url: string
  readonly endpointSource: 'integration-probe' | 'on-prem-llm'
  readonly requiredPolicyKey?: IntegrationProbeEgressPolicyKey | undefined
}

export interface DeploymentPolicyGuard {
  readonly worldMode: WorldMode
  readonly isDevelopmentMode: boolean
  getPolicy(): DeploymentPolicy
  isAllowed(key: DeploymentPolicyKey, options?: DeploymentPolicyCheckOptions): boolean
  assertAllowed(key: DeploymentPolicyKey, options?: DeploymentPolicyCheckOptions): void
  assertClientEndpointAllowed(endpointOverride: string | undefined): void
  getRegisteredEndpoint(category: RegisteredEndpointCategory, id: string): string | undefined
  isRegisteredEndpoint(category: RegisteredEndpointCategory, address: string): boolean
  assertRegisteredEndpoint(category: RegisteredEndpointCategory, address: string): void
  isLlmEndpointAllowed(input: LlmEndpointPolicyInput): boolean
  assertLlmEndpointAllowed(input: LlmEndpointPolicyInput): void
  assertServerLlmEndpointAllowed(address: string, defaultAddress: string | undefined): void
  isIntegrationProbeAllowed(input: IntegrationProbePolicyInput): boolean
  assertIntegrationProbeAllowed(input: IntegrationProbePolicyInput): void
  resolveIntegrationProbeEgressPolicy(input: IntegrationProbePolicyInput): 'intranet-only' | IntegrationProbeEgressPolicyKey
  toCapabilityMatrixItems(options?: { readonly roleCode?: string | undefined }): CapabilityDeploymentPolicyItem[]
}

export interface MutableDeploymentPolicyGuard extends DeploymentPolicyGuard {
  setPolicy(next: DeploymentPolicy): void
}

export interface DeploymentPolicyServiceOptions {
  readonly worldMode: WorldMode
  readonly initialPolicy?: DeploymentPolicy | undefined
  readonly isDevelopmentMode?: boolean | undefined
  readonly onPremLlmEndpoints?: readonly string[] | undefined
  readonly onPremRecognitionEndpoints?: readonly string[] | undefined
  readonly onPremSpeechEndpoints?: readonly string[] | undefined
  readonly allowPrivateHosts?: readonly string[] | undefined
}

/**
 * Live runtime evaluator for the 8 deployment egress policy items.
 * Stored in kernel services so L1–L4 modules and optional plugins share a single
 * authoritative policy view without cross-module circular dependencies.
 */
export class DeploymentPolicyService implements MutableDeploymentPolicyGuard {
  readonly worldMode: WorldMode
  readonly isDevelopmentMode: boolean
  readonly #registeredEndpoints: Readonly<Record<RegisteredEndpointCategory, ReadonlyMap<string, URL>>>
  readonly #privateHostMatcher: PrivateHostAllowlistMatcher
  #policy: DeploymentPolicy

  constructor(options: DeploymentPolicyServiceOptions) {
    this.worldMode = options.worldMode
    this.isDevelopmentMode = options.isDevelopmentMode ?? isServerDevelopmentMode()
    this.#registeredEndpoints = {
      llm: registerEndpoints('llm', options.onPremLlmEndpoints),
      recognition: registerEndpoints('recognition', options.onPremRecognitionEndpoints),
      speech: registerEndpoints('speech', options.onPremSpeechEndpoints),
    }
    this.#privateHostMatcher = createPrivateHostAllowlistMatcher(options.allowPrivateHosts ?? [])
    this.#policy = resolveDeploymentPolicy(options.initialPolicy, options.worldMode, {
      isDevelopmentMode: this.isDevelopmentMode,
    })
  }

  getPolicy(): DeploymentPolicy {
    return {
      ...this.#policy,
      localFileExportAllowedRoles: [...this.#policy.localFileExportAllowedRoles],
    }
  }

  setPolicy(next: DeploymentPolicy): void {
    this.#policy = resolveDeploymentPolicy(next, this.worldMode, {
      isDevelopmentMode: this.isDevelopmentMode,
    })
  }

  isAllowed(key: DeploymentPolicyKey, options: DeploymentPolicyCheckOptions = {}): boolean {
    return isDeploymentPolicyAllowed(this.#policy, key, options)
  }

  assertAllowed(key: DeploymentPolicyKey, options: DeploymentPolicyCheckOptions = {}): void {
    assertDeploymentPolicyAllowed(this.#policy, key, {
      ...options,
      worldMode: this.worldMode,
    })
  }

  assertClientEndpointAllowed(endpointOverride: string | undefined): void {
    if (!endpointOverride?.trim()) return
    if (this.worldMode === 'live') {
      throw new DeploymentPolicyError({
        policyKey: 'byok-model-keys',
        worldMode: this.worldMode,
        message: '真实诊疗世界仅允许使用服务端配置的端点。',
      })
    }
    this.assertAllowed('byok-model-keys')
  }

  getRegisteredEndpoint(category: RegisteredEndpointCategory, id: string): string | undefined {
    return this.#registeredEndpoints[category].get(id)?.href
  }

  isRegisteredEndpoint(category: RegisteredEndpointCategory, address: string): boolean {
    const candidate = parseEndpointUrl(address, category === 'speech')
    if (candidate === null) return false
    for (const registered of this.#registeredEndpoints[category].values()) {
      if (isSameEndpointBase(candidate, registered)) return true
    }
    return false
  }

  assertRegisteredEndpoint(category: RegisteredEndpointCategory, address: string): void {
    if (this.isRegisteredEndpoint(category, address)) return
    throw new DeploymentPolicyError({
      policyKey: category === 'speech' ? 'cloud-and-browser-voice' : 'external-llm',
      worldMode: this.worldMode,
      message: '仅允许访问该类别下已登记的服务端端点。',
    })
  }

  isLlmEndpointAllowed(input: LlmEndpointPolicyInput): boolean {
    if (this.#policy.externalLlm) {
      return true
    }
    const candidate = input.baseUrl.trim()
    const parsed = parseHttpBaseUrl(candidate)
    if (parsed === null) return false

    if (this.isRegisteredEndpoint('llm', candidate)) {
      return true
    }

    if (isLoopbackHost(parsed.hostname)) {
      return true
    }

    return this.#privateHostMatcher(parsed)
  }

  assertLlmEndpointAllowed(input: LlmEndpointPolicyInput): void {
    if (this.isLlmEndpointAllowed(input)) return
    throw new DeploymentPolicyError({
      policyKey: 'external-llm',
      worldMode: this.worldMode,
      message: '调用院外大模型已被部署策略关闭，仅允许访问服务端登记的院内推理端点。',
    })
  }

  assertServerLlmEndpointAllowed(address: string, defaultAddress: string | undefined): void {
    const target = parseEndpointUrl(address, false)
    const configured = defaultAddress === undefined ? null : parseEndpointUrl(defaultAddress, false)
    if (target === null || !(this.isRegisteredEndpoint('llm', address)
      || (configured !== null && isSameEndpointBase(target, configured)))) {
      throw new DeploymentPolicyError({
        policyKey: 'external-llm',
        worldMode: this.worldMode,
        message: '仅允许访问服务端配置的默认或已登记推理端点。',
      })
    }
    this.assertLlmEndpointAllowed({ baseUrl: address })
  }

  resolveIntegrationProbeEgressPolicy(
    input: IntegrationProbePolicyInput,
  ): 'intranet-only' | IntegrationProbeEgressPolicyKey {
    if (input.requiredPolicyKey !== undefined) {
      return input.requiredPolicyKey
    }
    const parsed = parseHttpBaseUrl(input.url)
    if (parsed === null) {
      return input.endpointSource === 'on-prem-llm' ? 'external-llm' : 'remote-distribution'
    }
    if (isHospitalIntranetUrl(parsed, this.#privateHostMatcher)) {
      return 'intranet-only'
    }
    return input.endpointSource === 'on-prem-llm' ? 'external-llm' : 'remote-distribution'
  }

  isIntegrationProbeAllowed(input: IntegrationProbePolicyInput): boolean {
    const parsed = parseHttpBaseUrl(input.url)
    if (parsed === null) return false
    const egressPolicy = this.resolveIntegrationProbeEgressPolicy(input)
    if (egressPolicy === 'intranet-only') return true
    return this.isAllowed(egressPolicy)
  }

  assertIntegrationProbeAllowed(input: IntegrationProbePolicyInput): void {
    const egressPolicy = this.resolveIntegrationProbeEgressPolicy(input)
    if (egressPolicy === 'intranet-only') return
    if (this.isAllowed(egressPolicy)) return
    throw new DeploymentPolicyError({
      policyKey: egressPolicy,
      worldMode: this.worldMode,
      message: `只读接口探测访问院外或策略受控端点已被部署策略关闭（策略项：${egressPolicy}）。`,
    })
  }

  toCapabilityMatrixItems(options: { readonly roleCode?: string | undefined } = {}): CapabilityDeploymentPolicyItem[] {
    return DEPLOYMENT_POLICY_KEYS.map(item => ({
      item,
      allowed: this.isAllowed(item, options),
    }))
  }
}

export function createDefaultDeploymentPolicyService(
  worldMode: WorldMode,
  options: Omit<DeploymentPolicyServiceOptions, 'worldMode'> = {},
): DeploymentPolicyService {
  return new DeploymentPolicyService({
    worldMode,
    initialPolicy: options.initialPolicy ?? createDefaultDeploymentPolicy(worldMode, {
      isDevelopmentMode: options.isDevelopmentMode ?? isServerDevelopmentMode(),
    }),
    ...options,
  })
}

export const DEPLOYMENT_POLICY_PORT = createPortToken<DeploymentPolicyGuard>(
  'kernel.deployment-policy',
  {
    description: 'Runtime deployment egress policy guard covering all 8 deployment policy items',
  },
)
