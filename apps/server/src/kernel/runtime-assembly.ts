import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  AGENT_WRITE_APPROVAL_MODES,
  ASSEMBLY_PRESET_DEFINITIONS,
  ASSEMBLY_PRESET_IDS,
  CAPABILITY_ACCESS_LEVELS,
  CAPABILITY_OUTREACH_MODES,
  CAPABILITY_PORT_KEYS,
  CAPABILITY_PROVIDERS,
  CAPABILITY_SYNC_STATUSES,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_PATIENT_CHANNEL_SOURCE_LABEL_ZH,
  DEMO_PROFILE_CAPABILITY_KEYS,
  DEMO_PROFILE_CAPABILITY_LABELS_ZH,
  DEMO_PROFILE_DISABLED_CAPABILITIES,
  DEMO_PROFILE_ERROR_CODE,
  DEMO_PROFILE_IDS,
  DEPLOYMENT_POLICY_ERROR_CODE,
  DEPLOYMENT_POLICY_KEYS,
  agentWriteApprovalConfigSchema,
  agentWriteApprovalModeSchema,
  assemblyPresetIdSchema,
  capabilityAccessLevelSchema,
  capabilityAgentWriteApprovalItemSchema,
  capabilityBindingSchema,
  capabilityBindingsSchema,
  capabilityDeploymentPolicyItemSchema,
  capabilityMatrixItemSchema,
  capabilityMatrixResponseSchema,
  capabilityOutreachModeSchema,
  capabilityPluginStatusSchema,
  capabilityPortKeySchema,
  capabilityProviderSchema,
  capabilityScopeSchema,
  capabilitySyncStatusSchema,
  createDefaultDeploymentPolicy,
  demoProfileCapabilityKeySchema,
  demoProfileIdSchema,
  deploymentPolicyKeySchema,
  deploymentPolicyResponseSchema,
  deploymentPolicySchema,
  getAssemblyPresetDefinition,
  isDemoProfileCapabilityDisabled,
  isDemoProfileNoiseReductionEnabled,
  isDeploymentPolicyKeyAllowed,
  launchSignatureModeSchema,
  paymentGatePolicySchema,
  resolveDemoProfile,
  resolveDeploymentPolicy,
  updateDeploymentPolicyRequestSchema,
  updateDeploymentPolicyResponseSchema,
  worldModeSchema,
  type AgentWriteApprovalConfig,
  type AgentWriteApprovalMode,
  type AssemblyPresetDefinition,
  type AssemblyPresetId,
  type CapabilityAccessLevel,
  type CapabilityAgentWriteApprovalItem,
  type CapabilityBinding,
  type CapabilityBindings,
  type CapabilityDeploymentPolicyItem,
  type CapabilityMatrixItem,
  type CapabilityMatrixResponse,
  type CapabilityOutreachMode,
  type CapabilityPluginStatus,
  type CapabilityPortKey,
  type CapabilityProvider,
  type CapabilityScope,
  type CapabilitySyncStatus,
  type DemoProfileCapabilityKey,
  type DemoProfileId,
  type DeploymentPolicy,
  type DeploymentPolicyKey,
  type DeploymentPolicyResponse,
  type LaunchSignatureMode,
  type PaymentGatePolicy,
  type UpdateDeploymentPolicyRequest,
  type UpdateDeploymentPolicyResponse,
  type WorldMode,
} from '@clinmesh/contracts/runtime-assembly'
import { z } from 'zod'
import {
  CLINMESH_MODULE_CATALOG,
  CLINMESH_MODULE_CATALOG_BY_ID,
  CLINMESH_MODULE_IDS,
  MODULE_LAYER_MAP,
  clinMeshModuleIdSchema,
  getClinMeshModuleCatalogEntry,
  isClinMeshModuleId,
  type ClinMeshModuleCatalogEntry,
  type ClinMeshModuleCatalogItem,
  type ClinMeshModuleId,
  type ModuleLayer,
  type ModuleTier,
  type ModuleWorld,
} from './module-catalog.ts'

export {
  AGENT_WRITE_APPROVAL_MODES,
  ASSEMBLY_PRESET_DEFINITIONS,
  ASSEMBLY_PRESET_IDS,
  CAPABILITY_ACCESS_LEVELS,
  CAPABILITY_OUTREACH_MODES,
  CAPABILITY_PORT_KEYS,
  CAPABILITY_PROVIDERS,
  CAPABILITY_SYNC_STATUSES,
  CLINMESH_MODULE_CATALOG,
  CLINMESH_MODULE_CATALOG_BY_ID,
  CLINMESH_MODULE_IDS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_PATIENT_CHANNEL_SOURCE_LABEL_ZH,
  DEMO_PROFILE_CAPABILITY_KEYS,
  DEMO_PROFILE_CAPABILITY_LABELS_ZH,
  DEMO_PROFILE_DISABLED_CAPABILITIES,
  DEMO_PROFILE_ERROR_CODE,
  DEMO_PROFILE_IDS,
  DEPLOYMENT_POLICY_ERROR_CODE,
  DEPLOYMENT_POLICY_KEYS,
  MODULE_LAYER_MAP,
  agentWriteApprovalConfigSchema,
  agentWriteApprovalModeSchema,
  assemblyPresetIdSchema,
  capabilityAccessLevelSchema,
  capabilityAgentWriteApprovalItemSchema,
  capabilityBindingSchema,
  capabilityBindingsSchema,
  capabilityDeploymentPolicyItemSchema,
  capabilityMatrixItemSchema,
  capabilityMatrixResponseSchema,
  capabilityOutreachModeSchema,
  capabilityPluginStatusSchema,
  capabilityPortKeySchema,
  capabilityProviderSchema,
  capabilityScopeSchema,
  capabilitySyncStatusSchema,
  clinMeshModuleIdSchema,
  createDefaultDeploymentPolicy,
  demoProfileCapabilityKeySchema,
  demoProfileIdSchema,
  deploymentPolicyKeySchema,
  deploymentPolicyResponseSchema,
  deploymentPolicySchema,
  getAssemblyPresetDefinition,
  getClinMeshModuleCatalogEntry,
  isClinMeshModuleId,
  isDemoProfileCapabilityDisabled,
  isDemoProfileNoiseReductionEnabled,
  isDeploymentPolicyKeyAllowed,
  launchSignatureModeSchema,
  paymentGatePolicySchema,
  resolveDemoProfile,
  resolveDeploymentPolicy,
  updateDeploymentPolicyRequestSchema,
  updateDeploymentPolicyResponseSchema,
  worldModeSchema,
  type AgentWriteApprovalConfig,
  type AgentWriteApprovalMode,
  type AssemblyPresetDefinition,
  type AssemblyPresetId,
  type CapabilityAccessLevel,
  type CapabilityAgentWriteApprovalItem,
  type CapabilityBinding,
  type CapabilityBindings,
  type CapabilityDeploymentPolicyItem,
  type CapabilityMatrixItem,
  type CapabilityMatrixResponse,
  type CapabilityOutreachMode,
  type CapabilityPluginStatus,
  type CapabilityPortKey,
  type CapabilityProvider,
  type CapabilityScope,
  type CapabilitySyncStatus,
  type ClinMeshModuleCatalogEntry,
  type ClinMeshModuleCatalogItem,
  type ClinMeshModuleId,
  type DemoProfileCapabilityKey,
  type DemoProfileId,
  type DeploymentPolicy,
  type DeploymentPolicyKey,
  type DeploymentPolicyResponse,
  type LaunchSignatureMode,
  type ModuleLayer,
  type ModuleTier,
  type ModuleWorld,
  type PaymentGatePolicy,
  type UpdateDeploymentPolicyRequest,
  type UpdateDeploymentPolicyResponse,
  type WorldMode,
}

export const DEFAULT_RUNTIME_ASSEMBLY_RELATIVE_PATH = '.data/runtime-assembly.json'

const nonBlankStringSchema = z.string().trim().min(1)

export function createDefaultInternalCapabilityBindings(
  sourceLabelZh: string = DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
): Record<CapabilityPortKey, CapabilityBinding> {
  const validatedLabel = nonBlankStringSchema.parse(sourceLabelZh)
  const bindings = {} as Record<CapabilityPortKey, CapabilityBinding>
  for (const portKey of CAPABILITY_PORT_KEYS) {
    bindings[portKey] = {
      provider: 'internal',
      accessLevel: 'full-internal',
      sourceLabelZh: validatedLabel,
    }
  }
  return bindings
}

/**
 * Computes whether a narrow capability port is read-only.
 * Returns `false` ONLY when `provider !== 'unconnected'` AND `accessLevel` is
 * `'L3-controlled-write'` or `'full-internal'`; all other combinations return `true`.
 */
export function computeCapabilityReadOnly(
  provider: CapabilityProvider,
  accessLevel: CapabilityAccessLevel,
): boolean {
  if (provider === 'unconnected') return true
  return accessLevel !== 'L3-controlled-write' && accessLevel !== 'full-internal'
}

export function buildCapabilityMatrix(
  bindings: CapabilityBindings,
  syncStatusByPort?: Partial<Record<CapabilityPortKey, CapabilitySyncStatus>>,
): readonly CapabilityMatrixItem[] {
  return CAPABILITY_PORT_KEYS.map((portKey) => {
    const syncStatus = syncStatusByPort?.[portKey]
    const syncStatusField = syncStatus === undefined ? {} : { syncStatus }
    const binding = bindings[portKey]
    if (binding === undefined) {
      const isPatientChannel = portKey === 'patient-channel'
      return {
        portKey,
        provider: 'unconnected' as const,
        accessLevel: 'L0.5-upload' as const,
        readOnly: true,
        sourceLabelZh: isPatientChannel
          ? DEFAULT_UNCONNECTED_PATIENT_CHANNEL_SOURCE_LABEL_ZH
          : DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
        ...(isPatientChannel ? { outreachMode: 'manual-contact' as const } : {}),
        ...syncStatusField,
      }
    }
    const outreachModeField = portKey === 'patient-channel'
      ? { outreachMode: binding.provider === 'external-adapter' ? ('automatic-port' as const) : ('manual-contact' as const) }
      : {}
    return {
      portKey,
      provider: binding.provider,
      accessLevel: binding.accessLevel,
      readOnly: computeCapabilityReadOnly(binding.provider, binding.accessLevel),
      sourceLabelZh: binding.sourceLabelZh,
      ...outreachModeField,
      ...syncStatusField,
    }
  })
}

export const activatedPacksSchema = z.object({
  environmentBundle: nonBlankStringSchema.optional(),
  hospitalConfig: nonBlankStringSchema.optional(),
  reference: nonBlankStringSchema.optional(),
  knowledge: nonBlankStringSchema.optional(),
  casePacks: z.array(nonBlankStringSchema).optional(),
  datasetPackages: z.array(nonBlankStringSchema).optional(),
}).strict()

export type ActivatedPacks = z.infer<typeof activatedPacksSchema>

export const lastKnownGoodSnapshotSchema = z.object({
  enabledModules: z.array(clinMeshModuleIdSchema),
  verifiedAt: z.iso.datetime({ offset: true }),
}).strict()

export type LastKnownGoodSnapshot = z.infer<typeof lastKnownGoodSnapshotSchema>

export const bootRollbackRecordSchema = z.object({
  failedModuleId: clinMeshModuleIdSchema,
  reason: nonBlankStringSchema,
  rolledBackAt: z.iso.datetime({ offset: true }),
  attemptedModules: z.array(clinMeshModuleIdSchema),
}).strict()

export type BootRollbackRecord = z.infer<typeof bootRollbackRecordSchema>

export const runtimeAssemblyProfileV1Schema = z.object({
  schemaVersion: z.literal(1),
  enabledModules: z.array(clinMeshModuleIdSchema),
  activatedPacks: activatedPacksSchema,
  lastKnownGood: lastKnownGoodSnapshotSchema.optional(),
  lastBootRollback: bootRollbackRecordSchema.optional(),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()

export type RuntimeAssemblyProfileV1 = z.infer<typeof runtimeAssemblyProfileV1Schema>

const runtimeAssemblyProfileV2BaseSchema = z.object({
  schemaVersion: z.literal(2),
  worldMode: worldModeSchema,
  capabilityScope: capabilityScopeSchema,
  preset: assemblyPresetIdSchema.optional(),
  demoProfile: demoProfileIdSchema.optional(),
  enabledModules: z.array(clinMeshModuleIdSchema),
  paymentGatePolicy: paymentGatePolicySchema.default('required'),
  capabilityBindings: capabilityBindingsSchema,
  deploymentPolicy: deploymentPolicySchema.optional(),
  agentWriteApproval: agentWriteApprovalConfigSchema.optional(),
  activatedPacks: activatedPacksSchema,
  lastKnownGood: lastKnownGoodSnapshotSchema.optional(),
  lastBootRollback: bootRollbackRecordSchema.optional(),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()

export const runtimeAssemblyProfileV2Schema = runtimeAssemblyProfileV2BaseSchema.superRefine((profile, ctx) => {
  if (profile.worldMode === 'live' && profile.capabilityScope === 'full-hospital') {
    ctx.addIssue({
      code: 'custom',
      path: ['capabilityScope'],
      message: 'LIVE_FULL_HOSPITAL_NOT_ALLOWED: worldMode "live" only supports capabilityScope "specialist-lite"',
    })
  }
  if (profile.preset !== undefined) {
    const presetDefinition = getAssemblyPresetDefinition(profile.preset)
    if (profile.worldMode !== presetDefinition.worldMode) {
      ctx.addIssue({
        code: 'custom',
        path: ['worldMode'],
        message: `PRESET_WORLD_MODE_MISMATCH: preset "${profile.preset}" requires worldMode "${presetDefinition.worldMode}", got "${profile.worldMode}"`,
      })
    }
    if (profile.capabilityScope !== presetDefinition.capabilityScope) {
      ctx.addIssue({
        code: 'custom',
        path: ['capabilityScope'],
        message: `PRESET_CAPABILITY_SCOPE_MISMATCH: preset "${profile.preset}" requires capabilityScope "${presetDefinition.capabilityScope}", got "${profile.capabilityScope}"`,
      })
    }
  }
  if (
    profile.demoProfile === 'm1-outpatient'
    && (profile.worldMode !== 'sandbox' || profile.capabilityScope !== 'full-hospital')
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['demoProfile'],
      message: `DEMO_PROFILE_REQUIRES_SANDBOX_FULL_HOSPITAL: demoProfile "m1-outpatient" requires worldMode "sandbox" and capabilityScope "full-hospital" (got worldMode="${profile.worldMode}", capabilityScope="${profile.capabilityScope}")`,
    })
  }
})

export type RuntimeAssemblyProfileV2 = z.infer<typeof runtimeAssemblyProfileV2Schema>

export const runtimeAssemblyProfileSchema = runtimeAssemblyProfileV2Schema

export type RuntimeAssemblyProfile = RuntimeAssemblyProfileV2

/**
 * 解析当前装配切片生效的收费门禁策略：
 * - `specialist-lite` 范围无论处于哪个世界均无本系统内置缴费状态，也不向医院查缴费；
 *   显式配置为 `waived` 时保持 `waived`，其余情况生效为 `external`。
 * - `full-hospital` 范围采用配置的 `paymentGatePolicy`（缺省为 `required`）。
 * 策略差异仅由范围与门禁配置决定，与世界模式无关。
 */
export function resolveEffectivePaymentGatePolicy(input: {
  readonly capabilityScope?: CapabilityScope | undefined
  readonly paymentGatePolicy?: PaymentGatePolicy | undefined
}): PaymentGatePolicy {
  if (input.capabilityScope === 'specialist-lite') {
    return input.paymentGatePolicy === 'waived' ? 'waived' : 'external'
  }
  return input.paymentGatePolicy ?? 'required'
}

/**
 * 判断当前装配是否启用本系统自有的本地缴费状态机（仅全院范围、收费模块开启且门禁策略为 `required`）。
 */
export function hasBuiltInLocalPaymentState(input: {
  readonly billingEnabled: boolean
  readonly capabilityScope?: CapabilityScope | undefined
  readonly paymentGatePolicy?: PaymentGatePolicy | undefined
}): boolean {
  return input.billingEnabled && resolveEffectivePaymentGatePolicy(input) === 'required'
}

export function upgradeRuntimeAssemblyProfileV1ToV2(
  v1: RuntimeAssemblyProfileV1,
): RuntimeAssemblyProfileV2 {
  return runtimeAssemblyProfileV2Schema.parse({
    schemaVersion: 2,
    worldMode: 'sandbox',
    capabilityScope: 'full-hospital',
    enabledModules: [...v1.enabledModules],
    paymentGatePolicy: 'required',
    capabilityBindings: createDefaultInternalCapabilityBindings(),
    activatedPacks: v1.activatedPacks,
    ...(v1.lastKnownGood === undefined ? {} : { lastKnownGood: v1.lastKnownGood }),
    ...(v1.lastBootRollback === undefined ? {} : { lastBootRollback: v1.lastBootRollback }),
    updatedAt: v1.updatedAt,
  })
}

export function parseRuntimeAssemblyProfile(input: unknown): RuntimeAssemblyProfileV2 {
  if (
    typeof input === 'object'
    && input !== null
    && 'schemaVersion' in input
    && input.schemaVersion === 1
  ) {
    return upgradeRuntimeAssemblyProfileV1ToV2(runtimeAssemblyProfileV1Schema.parse(input))
  }
  const base = runtimeAssemblyProfileV2BaseSchema.parse(input)
  if (base.worldMode === 'live' && base.capabilityScope === 'full-hospital') {
    throw new WorldModeBootError(
      'LIVE_FULL_HOSPITAL_NOT_ALLOWED',
      'Configured runtime assembly profile cannot combine worldMode "live" with capabilityScope "full-hospital"; live world only supports "specialist-lite"',
      {
        configuredWorldMode: 'live',
        databaseWorldModes: [],
      },
    )
  }
  return runtimeAssemblyProfileV2Schema.parse(base)
}

export type WorldModeBootErrorCode =
  | 'WORLD_MODE_MISMATCH'
  | 'LIVE_FULL_HOSPITAL_NOT_ALLOWED'
  | 'LIVE_DEMO_PASSWORD_FORBIDDEN'
  | 'LIVE_ADMINISTRATOR_REQUIRED'

export interface WorkspaceWorldModeEntry {
  readonly workspaceId: string
  readonly worldMode: ModuleWorld
}

export class WorldModeBootError extends Error {
  readonly code: WorldModeBootErrorCode
  readonly configuredWorldMode: ModuleWorld
  readonly databaseWorldModes: readonly WorkspaceWorldModeEntry[]

  constructor(
    code: WorldModeBootErrorCode,
    message: string,
    details: {
      readonly configuredWorldMode: ModuleWorld
      readonly databaseWorldModes: readonly WorkspaceWorldModeEntry[]
    },
  ) {
    super(message)
    this.name = 'WorldModeBootError'
    this.code = code
    this.configuredWorldMode = details.configuredWorldMode
    this.databaseWorldModes = Object.freeze(
      details.databaseWorldModes.map(entry => Object.freeze({ ...entry })),
    )
  }
}

export function assertBootWorldModeCompatible(input: {
  readonly configuredWorldMode: ModuleWorld
  readonly configuredCapabilityScope?: CapabilityScope
  readonly demoPasswordConfigured?: boolean
  readonly workspaces: readonly WorkspaceWorldModeEntry[]
}): void {
  const {
    configuredWorldMode,
    configuredCapabilityScope,
    demoPasswordConfigured,
    workspaces,
  } = input
  const mismatched = workspaces.filter(ws => ws.worldMode !== configuredWorldMode)
  if (mismatched.length > 0) {
    const summary = workspaces.map(ws => `${ws.workspaceId}=${ws.worldMode}`).join(', ')
    throw new WorldModeBootError(
      'WORLD_MODE_MISMATCH',
      `Configured runtime assembly worldMode "${configuredWorldMode}" does not match database workspace world_mode (${summary})`,
      {
        configuredWorldMode,
        databaseWorldModes: workspaces,
      },
    )
  }

  if (configuredWorldMode === 'live' && configuredCapabilityScope === 'full-hospital') {
    throw new WorldModeBootError(
      'LIVE_FULL_HOSPITAL_NOT_ALLOWED',
      'Configured runtime assembly cannot combine worldMode "live" with capabilityScope "full-hospital"; live world only supports "specialist-lite"',
      {
        configuredWorldMode,
        databaseWorldModes: workspaces,
      },
    )
  }

  if (configuredWorldMode === 'live' && demoPasswordConfigured === true) {
    throw new WorldModeBootError(
      'LIVE_DEMO_PASSWORD_FORBIDDEN',
      'CLINMESH_DEMO_PASSWORD must not be configured when booting in worldMode "live"',
      {
        configuredWorldMode,
        databaseWorldModes: workspaces,
      },
    )
  }

  if (configuredWorldMode === 'live' && workspaces.length > 1) {
    throw new WorldModeBootError(
      'WORLD_MODE_MISMATCH',
      `Live world supports only a single workspace per node (found ${workspaces.map(ws => ws.workspaceId).join(', ')})`,
      {
        configuredWorldMode,
        databaseWorldModes: workspaces,
      },
    )
  }
}

export type ActivatedPackSlot =
  | 'environmentBundle'
  | 'hospitalConfig'
  | 'reference'
  | 'knowledge'
  | 'casePacks'
  | 'datasetPackages'

export interface PackChange {
  readonly slot: ActivatedPackSlot
  readonly previous: string | readonly string[] | undefined
  readonly next: string | readonly string[] | undefined
}

export interface AssemblyChangeDiff {
  readonly hasChanges: boolean
  readonly requiresRestart: boolean
  readonly hotApplicableOnNewEpoch: boolean
  readonly addedModules: readonly ClinMeshModuleId[]
  readonly removedModules: readonly ClinMeshModuleId[]
  readonly packChanges: readonly PackChange[]
}

export function createDefaultRuntimeAssemblyProfile(
  options: {
    readonly enabledModules?: readonly string[]
    readonly worldMode?: ModuleWorld
    readonly capabilityScope?: CapabilityScope
    readonly preset?: AssemblyPresetId
    readonly demoProfile?: DemoProfileId
    readonly paymentGatePolicy?: PaymentGatePolicy
    readonly capabilityBindings?: CapabilityBindings
    readonly deploymentPolicy?: DeploymentPolicy
    readonly agentWriteApproval?: AgentWriteApprovalConfig
    readonly activatedPacks?: ActivatedPacks
    readonly lastKnownGood?: LastKnownGoodSnapshot
    readonly lastBootRollback?: BootRollbackRecord
    readonly now?: () => Date
  } = {},
): RuntimeAssemblyProfile {
  const now = (options.now ?? (() => new Date()))().toISOString()
  const presetDefinition = options.preset === undefined
    ? undefined
    : getAssemblyPresetDefinition(options.preset)
  const worldMode = options.worldMode ?? presetDefinition?.worldMode ?? 'sandbox'
  const capabilityScope = options.capabilityScope
    ?? presetDefinition?.capabilityScope
    ?? (worldMode === 'live' ? 'specialist-lite' : 'full-hospital')
  const paymentGatePolicy = options.paymentGatePolicy
    ?? presetDefinition?.defaultPaymentGatePolicy
    ?? 'required'
  const enabledModules = options.enabledModules ?? presetDefinition?.defaultEnabledModules ?? []
  return runtimeAssemblyProfileV2Schema.parse({
    schemaVersion: 2,
    worldMode,
    capabilityScope,
    ...(options.preset === undefined ? {} : { preset: options.preset }),
    ...(options.demoProfile === undefined ? {} : { demoProfile: options.demoProfile }),
    enabledModules: [...new Set(enabledModules)],
    paymentGatePolicy,
    capabilityBindings: options.capabilityBindings ?? createDefaultInternalCapabilityBindings(),
    ...(options.deploymentPolicy === undefined ? {} : { deploymentPolicy: options.deploymentPolicy }),
    ...(options.agentWriteApproval === undefined ? {} : { agentWriteApproval: options.agentWriteApproval }),
    activatedPacks: options.activatedPacks ?? {},
    ...(options.lastKnownGood === undefined ? {} : { lastKnownGood: options.lastKnownGood }),
    ...(options.lastBootRollback === undefined ? {} : { lastBootRollback: options.lastBootRollback }),
    updatedAt: now,
  })
}

function normalizedList(values: readonly string[] | undefined): string[] {
  if (values === undefined || values.length === 0) return []
  return [...new Set(values)].toSorted()
}

function listsEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

/**
 * Compares two `RuntimeAssemblyProfile` snapshots and classifies changes across
 * the two independent tracks:
 * - Code module changes (`enabledModules`) -> `requiresRestart: true`
 * - Declarative data pack changes (`activatedPacks`) -> `hotApplicableOnNewEpoch: true`
 */
export function diffAssemblyChanges(
  active: RuntimeAssemblyProfile,
  desired: RuntimeAssemblyProfile,
): AssemblyChangeDiff {
  const activeModules = new Set<ClinMeshModuleId>(active.enabledModules)
  const desiredModules = new Set<ClinMeshModuleId>(desired.enabledModules)

  const addedModules = [...desiredModules].filter(id => !activeModules.has(id)).toSorted()
  const removedModules = [...activeModules].filter(id => !desiredModules.has(id)).toSorted()

  const packChanges: PackChange[] = []

  const scalarSlots = ['environmentBundle', 'hospitalConfig', 'reference', 'knowledge'] as const
  for (const slot of scalarSlots) {
    const previous = active.activatedPacks[slot]
    const next = desired.activatedPacks[slot]
    if (previous !== next) {
      packChanges.push({ slot, previous, next })
    }
  }

  const arraySlots = ['casePacks', 'datasetPackages'] as const
  for (const slot of arraySlots) {
    const previous = normalizedList(active.activatedPacks[slot])
    const next = normalizedList(desired.activatedPacks[slot])
    if (!listsEqual(previous, next)) {
      packChanges.push({
        slot,
        previous: previous.length === 0 ? undefined : previous,
        next: next.length === 0 ? undefined : next,
      })
    }
  }

  const requiresRestart = addedModules.length > 0
    || removedModules.length > 0
    || resolveDemoProfile(active.demoProfile) !== resolveDemoProfile(desired.demoProfile)
  const hotApplicableOnNewEpoch = packChanges.length > 0

  return {
    hasChanges: requiresRestart || hotApplicableOnNewEpoch,
    requiresRestart,
    hotApplicableOnNewEpoch,
    addedModules,
    removedModules,
    packChanges,
  }
}

const RETRYABLE_RENAME_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const COPY_FALLBACK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EXDEV'])

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(delayMs: number): void {
  if (delayMs <= 0) return
  Atomics.wait(SLEEP_ARRAY, 0, 0, delayMs)
}

export interface ReplaceFileSyncOptions {
  readonly maxRenameAttempts?: number
  readonly baseRetryDelayMs?: number
  readonly rename?: (from: string, to: string) => void
  readonly copy?: (from: string, to: string) => void
  readonly remove?: (path: string) => void
  readonly sleep?: (delayMs: number) => void
}

/**
 * Replaces `targetPath` with sibling temp file `tempPath`.
 *
 * Primary path: atomic `renameSync` with bounded synchronous retries on
 * transient Windows file-lock errors (`EBUSY` / `EPERM` / `EACCES`).
 *
 * Fallback path: if all rename retries fail due to persistent Windows handle
 * locks or cross-device boundaries (`EBUSY` / `EPERM` / `EACCES` / `EXDEV`),
 * falls back to a non-atomic `copyFileSync` overwrite followed by best-effort
 * temp-file removal whose cleanup errors are isolated so a completed write is
 * never masked.
 */
export function replaceFileSync(
  tempPath: string,
  targetPath: string,
  options: ReplaceFileSyncOptions = {},
): void {
  const maxAttempts = Math.max(1, options.maxRenameAttempts ?? 5)
  const baseRetryDelayMs = options.baseRetryDelayMs ?? 10
  const rename = options.rename ?? renameSync
  const copy = options.copy ?? copyFileSync
  const remove = options.remove ?? ((path: string) => rmSync(path, { force: true }))
  const sleep = options.sleep ?? sleepSync

  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      rename(tempPath, targetPath)
      return
    } catch (error) {
      lastError = error
      const code = getErrnoCode(error)
      if (code === undefined || !RETRYABLE_RENAME_ERROR_CODES.has(code)) {
        break
      }
      if (attempt < maxAttempts) {
        sleep(baseRetryDelayMs * 2 ** (attempt - 1))
      }
    }
  }

  const finalCode = getErrnoCode(lastError)
  if (finalCode !== undefined && COPY_FALLBACK_ERROR_CODES.has(finalCode)) {
    copy(tempPath, targetPath)
    try {
      remove(tempPath)
    } catch {
      // Best-effort cleanup: never mask a completed target write.
    }
    return
  }

  throw lastError
}

export interface RuntimeAssemblyStoreOptions {
  readonly filePath?: string
  readonly now?: () => Date
  readonly replaceFile?: (tempPath: string, targetPath: string) => void
}

/**
 * Persistent JSON file store for `RuntimeAssemblyProfile`. Writes to a sibling
 * temp file and replaces the target via `replaceFileSync` (atomic rename with
 * bounded Windows lock retries and non-atomic copy fallback if rename remains
 * blocked).
 */
export class RuntimeAssemblyStore {
  readonly filePath: string
  readonly #now: () => Date
  readonly #replaceFile: (tempPath: string, targetPath: string) => void

  constructor(options: RuntimeAssemblyStoreOptions = {}) {
    this.filePath = resolve(options.filePath ?? DEFAULT_RUNTIME_ASSEMBLY_RELATIVE_PATH)
    this.#now = options.now ?? (() => new Date())
    this.#replaceFile = options.replaceFile ?? replaceFileSync
  }

  exists(): boolean {
    return existsSync(this.filePath)
  }

  removeIfExists(): void {
    rmSync(this.filePath, { force: true })
  }

  read(): RuntimeAssemblyProfile | undefined {
    if (!existsSync(this.filePath)) return undefined
    const raw = readFileSync(this.filePath, 'utf8')
    const parsedJson: unknown = JSON.parse(raw)
    return parseRuntimeAssemblyProfile(parsedJson)
  }

  readOrDefault(defaultEnabledModules: readonly string[] = []): RuntimeAssemblyProfile {
    return this.read() ?? createDefaultRuntimeAssemblyProfile({
      enabledModules: defaultEnabledModules,
      now: this.#now,
    })
  }

  write(profile: RuntimeAssemblyProfile): RuntimeAssemblyProfile {
    const validated = runtimeAssemblyProfileV2Schema.parse(profile)
    const directory = dirname(this.filePath)
    mkdirSync(directory, { recursive: true })
    const tempPath = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`
    const serialized = `${JSON.stringify(validated, null, 2)}\n`
    try {
      writeFileSync(tempPath, serialized, 'utf8')
      this.#replaceFile(tempPath, this.filePath)
      return validated
    } catch (error) {
      try {
        rmSync(tempPath, { force: true })
      } catch {
        // Best-effort cleanup: never mask the original write/replace error.
      }
      throw error
    }
  }

  update(
    updater: (current: RuntimeAssemblyProfile) => RuntimeAssemblyProfile,
    defaultEnabledModules: readonly string[] = [],
  ): RuntimeAssemblyProfile {
    const current = this.readOrDefault(defaultEnabledModules)
    const next = updater(current)
    return this.write(next)
  }
}
