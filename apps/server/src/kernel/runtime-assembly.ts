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

export const DEFAULT_RUNTIME_ASSEMBLY_RELATIVE_PATH = '.data/runtime-assembly.json'

export const CLINMESH_MODULE_IDS = [
  'identity',
  'hospital-catalog',
  'data-governance',
  'cds',
  'diagnostics',
  'pharmacy',
  'billing',
  'drg-cn',
  'outpatient',
  'inpatient',
  'case-simulation',
  'analytics',
  'clinical-data',
  'retrieval',
  'automation',
  'agent-runtime',
  'voice',
  'fhir-interop',
  'lakehouse',
  'agent-mirage',
  'applications',
  'compute',
  'research',
] as const

export type ClinMeshModuleId = (typeof CLINMESH_MODULE_IDS)[number]

export const clinMeshModuleIdSchema = z.enum(CLINMESH_MODULE_IDS)

const MODULE_ID_SET = new Set<string>(CLINMESH_MODULE_IDS)

export function isClinMeshModuleId(value: string): value is ClinMeshModuleId {
  return MODULE_ID_SET.has(value)
}

export type ModuleLayer = 1 | 2 | 3 | 4
export type ModuleTier = 'core' | 'domain' | 'optional'

export const MODULE_LAYER_MAP: Readonly<Record<ClinMeshModuleId, ModuleLayer>> = {
  identity: 1,
  'hospital-catalog': 1,
  'data-governance': 1,
  cds: 2,
  diagnostics: 2,
  pharmacy: 2,
  billing: 2,
  'drg-cn': 2,
  outpatient: 2,
  inpatient: 2,
  'case-simulation': 3,
  analytics: 3,
  'clinical-data': 3,
  retrieval: 3,
  automation: 3,
  'agent-runtime': 4,
  voice: 4,
  'fhir-interop': 4,
  lakehouse: 4,
  'agent-mirage': 4,
  applications: 4,
  compute: 4,
  research: 4,
} as const

const nonBlankStringSchema = z.string().trim().min(1)

export const activatedPacksSchema = z.object({
  environmentBundle: nonBlankStringSchema.optional(),
  hospitalConfig: nonBlankStringSchema.optional(),
  reference: nonBlankStringSchema.optional(),
  knowledge: nonBlankStringSchema.optional(),
  casePacks: z.array(nonBlankStringSchema).optional(),
  datasetPackages: z.array(nonBlankStringSchema).optional(),
  appPackages: z.array(nonBlankStringSchema).optional(),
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

export const runtimeAssemblyProfileSchema = z.object({
  schemaVersion: z.literal(1),
  enabledModules: z.array(clinMeshModuleIdSchema),
  activatedPacks: activatedPacksSchema,
  lastKnownGood: lastKnownGoodSnapshotSchema.optional(),
  lastBootRollback: bootRollbackRecordSchema.optional(),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()

export type RuntimeAssemblyProfile = z.infer<typeof runtimeAssemblyProfileSchema>

export type ActivatedPackSlot =
  | 'environmentBundle'
  | 'hospitalConfig'
  | 'reference'
  | 'knowledge'
  | 'casePacks'
  | 'datasetPackages'
  | 'appPackages'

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
  options: { enabledModules?: readonly string[]; now?: () => Date } = {},
): RuntimeAssemblyProfile {
  const now = (options.now ?? (() => new Date()))().toISOString()
  return runtimeAssemblyProfileSchema.parse({
    schemaVersion: 1,
    enabledModules: [...new Set(options.enabledModules ?? [])],
    activatedPacks: {},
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

  const arraySlots = ['casePacks', 'datasetPackages', 'appPackages'] as const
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
    return runtimeAssemblyProfileSchema.parse(parsedJson)
  }

  readOrDefault(defaultEnabledModules: readonly string[] = []): RuntimeAssemblyProfile {
    return this.read() ?? createDefaultRuntimeAssemblyProfile({
      enabledModules: defaultEnabledModules,
      now: this.#now,
    })
  }

  write(profile: RuntimeAssemblyProfile): RuntimeAssemblyProfile {
    const validated = runtimeAssemblyProfileSchema.parse(profile)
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
