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
  isPrivateOrNonPublicIp,
  createPrivateHostAllowlistMatcher,
  type PrivateHostAllowlistMatcher,
} from '../infrastructure/agents/byok-ssrf-guard.ts'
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

function normalizeBaseUrl(rawUrl: string): { readonly origin: string; readonly path: string; readonly host: string } | null {
  const parsed = parseHttpBaseUrl(rawUrl)
  if (parsed === null) return null
  const path = parsed.pathname.replace(/\/+$/, '')
  const host = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1).toLowerCase()
    : parsed.hostname.toLowerCase()
  return {
    origin: parsed.origin.toLowerCase(),
    path,
    host,
  }
}

function isSameEndpointBase(candidate: string, registered: string): boolean {
  const left = normalizeBaseUrl(candidate)
  const right = normalizeBaseUrl(registered)
  if (left === null || right === null) return false
  if (left.origin !== right.origin) return false
  if (left.path === right.path) return true
  if (right.path === '') return true
  return left.path.startsWith(`${right.path}/`)
}

function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1).toLowerCase()
    : hostname.toLowerCase().replace(/\.$/, '')
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
}

function isRfc1918OrUlaPrivateIp(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1).toLowerCase()
    : hostname.toLowerCase()
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare)
  if (v4 !== null) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    const c = Number(v4[3])
    const d = Number(v4[4])
    if (a > 255 || b > 255 || c > 255 || d > 255) return false
    // 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16（排除 169.254.0.0/16 云元数据与 0.0.0.0/8）
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    return false
  }
  // IPv6 ULA fc00::/7（排除 fe80::/10 链路本地）
  return bare.startsWith('fc') || bare.startsWith('fd')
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

export function parseOnPremLlmEndpointsEnv(raw: string | undefined): string[] {
  if (raw === undefined) return []
  return raw
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
}

export function parseIntegrationProbeEndpointsEnv(raw: string | undefined): string[] {
  if (raw === undefined) return []
  const entries = raw
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
  for (const entry of entries) {
    const eqIndex = entry.indexOf('=')
    const hasExplicitId = eqIndex > 0 && !entry.slice(0, eqIndex).includes('://')
    const urlPart = hasExplicitId ? entry.slice(eqIndex + 1).trim() : entry
    const parsed = parseHttpBaseUrl(urlPart)
    if (parsed === null || parsed.username.length > 0 || parsed.password.length > 0) {
      throw new Error(
        `CLINMESH_INTEGRATION_PROBE_ENDPOINTS entry "${entry}" must be a valid HTTP/HTTPS URL (or <id>=<url>) without embedded credentials`,
      )
    }
  }
  return entries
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
  isLlmEndpointAllowed(input: LlmEndpointPolicyInput): boolean
  assertLlmEndpointAllowed(input: LlmEndpointPolicyInput): void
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
  readonly #onPremLlmEndpoints: readonly string[]
  readonly #privateHostMatcher: PrivateHostAllowlistMatcher
  #policy: DeploymentPolicy

  constructor(options: DeploymentPolicyServiceOptions) {
    this.worldMode = options.worldMode
    this.isDevelopmentMode = options.isDevelopmentMode ?? isServerDevelopmentMode()
    this.#onPremLlmEndpoints = (options.onPremLlmEndpoints ?? [])
      .map(entry => entry.trim())
      .filter(entry => entry.length > 0)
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

  isLlmEndpointAllowed(input: LlmEndpointPolicyInput): boolean {
    if (this.#policy.externalLlm) {
      return true
    }
    const candidate = input.baseUrl.trim()
    const parsed = parseHttpBaseUrl(candidate)
    if (parsed === null) return false

    if (this.#onPremLlmEndpoints.some(registered => isSameEndpointBase(candidate, registered))) {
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
    // 非院内网 / 非回环外部目标受部署出口策略约束（且防御公网地址冒充院内端点）
    if (isPrivateOrNonPublicIp(parsed.hostname)) {
      // 链路本地 / 元数据 / 保留段交由 SSRF 守卫拦截，不视为可放行院内目标
      return input.endpointSource === 'on-prem-llm' ? 'external-llm' : 'remote-distribution'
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
