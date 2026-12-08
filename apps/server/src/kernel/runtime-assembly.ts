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
import { z } from 'zod'
import {
  CLINMESH_MODULE_CATALOG,
  CLINMESH_MODULE_CATALOG_BY_ID,
  CLINMESH_MODULE_IDS,
  MODULE_LAYER_MAP,
  clinMeshModuleIdSchema,
  getClinMeshModuleCatalogEntry,
  isClinMeshModuleId,
  moduleWorldSchema,
  type ClinMeshModuleCatalogEntry,
  type ClinMeshModuleCatalogItem,
  type ClinMeshModuleId,
  type ModuleLayer,
  type ModuleTier,
  type ModuleWorld,
} from './module-catalog.ts'

export {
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
}

export const DEFAULT_RUNTIME_ASSEMBLY_RELATIVE_PATH = '.data/runtime-assembly.json'

const nonBlankStringSchema = z.string().trim().min(1)

export const CAPABILITY_PORT_KEYS = [
  'staff-identity',
  'patient-encounter-feed',
  'service-request-feed',
  'diagnostic-report-feed',
  'critical-alert-status',
  'medication-list',
  'payment-gate-policy',
  'charge-capture',
  'external-clinical-write',
  'external-evidence-source',
  'patient-channel',
] as const

export const capabilityPortKeySchema = z.enum(CAPABILITY_PORT_KEYS)
export type CapabilityPortKey = z.infer<typeof capabilityPortKeySchema>

export const worldModeSchema = moduleWorldSchema
export type WorldMode = ModuleWorld

export const capabilityScopeSchema = z.enum(['full-hospital', 'specialist-lite'])
export type CapabilityScope = z.infer<typeof capabilityScopeSchema>

export const paymentGatePolicySchema = z.enum(['required', 'external', 'waived'])
export type PaymentGatePolicy = z.infer<typeof paymentGatePolicySchema>

export const CAPABILITY_PROVIDERS = ['internal', 'external-adapter', 'unconnected'] as const
export const capabilityProviderSchema = z.enum(CAPABILITY_PROVIDERS)
export type CapabilityProvider = z.infer<typeof capabilityProviderSchema>

export const CAPABILITY_ACCESS_LEVELS = [
  'L0.5-upload',
  'L1-readonly',
  'L2-context-launch',
  'L3-controlled-write',
  'full-internal',
] as const
export const capabilityAccessLevelSchema = z.enum(CAPABILITY_ACCESS_LEVELS)
export type CapabilityAccessLevel = z.infer<typeof capabilityAccessLevelSchema>

export const DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH = 'ClinMesh 内置模块'
export const DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH = '未接入'

export const capabilityBindingSchema = z.object({
  provider: capabilityProviderSchema,
  accessLevel: capabilityAccessLevelSchema,
  sourceLabelZh: nonBlankStringSchema,
}).strict()

export type CapabilityBinding = z.infer<typeof capabilityBindingSchema>

export const capabilityBindingsSchema = z.partialRecord(capabilityPortKeySchema, capabilityBindingSchema)

export type CapabilityBindings = z.infer<typeof capabilityBindingsSchema>

export const capabilityMatrixItemSchema = z.object({
  portKey: capabilityPortKeySchema,
  provider: capabilityProviderSchema,
  accessLevel: capabilityAccessLevelSchema,
  readOnly: z.boolean(),
  sourceLabelZh: nonBlankStringSchema,
}).strict()

export type CapabilityMatrixItem = z.infer<typeof capabilityMatrixItemSchema>

export const capabilityMatrixResponseSchema = z.object({
  items: z.array(capabilityMatrixItemSchema).length(CAPABILITY_PORT_KEYS.length),
}).strict()

export type CapabilityMatrixResponse = z.infer<typeof capabilityMatrixResponseSchema>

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
): readonly CapabilityMatrixItem[] {
  return CAPABILITY_PORT_KEYS.map((portKey) => {
    const binding = bindings[portKey]
    if (binding === undefined) {
      return {
        portKey,
        provider: 'unconnected' as const,
        accessLevel: 'L0.5-upload' as const,
        readOnly: true,
        sourceLabelZh: DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
      }
    }
    return {
      portKey,
      provider: binding.provider,
      accessLevel: binding.accessLevel,
      readOnly: computeCapabilityReadOnly(binding.provider, binding.accessLevel),
      sourceLabelZh: binding.sourceLabelZh,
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

export const runtimeAssemblyProfileV2Schema = z.object({
  schemaVersion: z.literal(2),
  worldMode: worldModeSchema,
  capabilityScope: capabilityScopeSchema,
  enabledModules: z.array(clinMeshModuleIdSchema),
  paymentGatePolicy: paymentGatePolicySchema.default('required'),
  capabilityBindings: capabilityBindingsSchema,
  activatedPacks: activatedPacksSchema,
  lastKnownGood: lastKnownGoodSnapshotSchema.optional(),
  lastBootRollback: bootRollbackRecordSchema.optional(),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()

export type RuntimeAssemblyProfileV2 = z.infer<typeof runtimeAssemblyProfileV2Schema>

export const runtimeAssemblyProfileSchema = runtimeAssemblyProfileV2Schema

export type RuntimeAssemblyProfile = RuntimeAssemblyProfileV2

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
    && (input as { schemaVersion?: unknown }).schemaVersion === 1
  ) {
    return upgradeRuntimeAssemblyProfileV1ToV2(runtimeAssemblyProfileV1Schema.parse(input))
  }
  return runtimeAssemblyProfileV2Schema.parse(input)
}

export type WorldModeBootErrorCode =
  | 'WORLD_MODE_MISMATCH'
  | 'LIVE_WORLD_NOT_YET_SUPPORTED'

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
  readonly workspaces: readonly WorkspaceWorldModeEntry[]
}): void {
  const { configuredWorldMode, workspaces } = input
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

  if (configuredWorldMode === 'live') {
    const message = workspaces.length === 0
      ? 'Configured runtime assembly worldMode "live" is not yet supported on an empty database'
      : `Database and runtime assembly worldMode "live" is not yet supported (${workspaces.map(ws => ws.workspaceId).join(', ')})`
    throw new WorldModeBootError(
      'LIVE_WORLD_NOT_YET_SUPPORTED',
      message,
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
    readonly paymentGatePolicy?: PaymentGatePolicy
    readonly capabilityBindings?: CapabilityBindings
    readonly activatedPacks?: ActivatedPacks
    readonly lastKnownGood?: LastKnownGoodSnapshot
    readonly lastBootRollback?: BootRollbackRecord
    readonly now?: () => Date
  } = {},
): RuntimeAssemblyProfile {
  const now = (options.now ?? (() => new Date()))().toISOString()
  return runtimeAssemblyProfileV2Schema.parse({
    schemaVersion: 2,
    worldMode: options.worldMode ?? 'sandbox',
    capabilityScope: options.capabilityScope ?? 'full-hospital',
    enabledModules: [...new Set(options.enabledModules ?? [])],
    paymentGatePolicy: options.paymentGatePolicy ?? 'required',
    capabilityBindings: options.capabilityBindings ?? createDefaultInternalCapabilityBindings(),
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

  const requiresRestart = addedModules.length > 0 || removedModules.length > 0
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
