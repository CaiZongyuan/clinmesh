import {
  excludedHisRoutes,
  hisOperationCatalog,
} from '@clinmesh/contracts/his-operations'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { apiErrorBody } from '../http/http-helpers.ts'
import { VirtualBusinessClock, type BusinessClock } from './business-clock.ts'
import { calibrateSandboxClocks, type RegisterClockCalibration } from './clock-calibration.ts'
import {
  instrumentCapabilityPortByToken,
  registerUnconnectedCapabilityPortDefaults,
} from './capability-ports.ts'
import {
  CredentialStoreError,
  SERVER_CREDENTIAL_STORE_PORT,
  type ServerCredentialStorePort,
} from './credential-store.ts'
import {
  DEPLOYMENT_POLICY_PORT,
  DeploymentPolicyService,
  type DeploymentPolicyGuard,
  type MutableDeploymentPolicyGuard,
} from './deployment-policy.ts'
import {
  INBOUND_RELIABILITY_PORT,
  type InboundReliabilityPort,
} from './inbound-reliability.ts'
import {
  OutboxHandlerRegistry,
  type OutboxHandler,
} from './outbox-dispatcher.ts'
import {
  InTransactionHookError,
  type InTransactionHookRegistry,
  type InTransactionHookToken,
} from './in-transaction-hooks.ts'
import {
  ASSEMBLY_PRESET_DEFINITIONS,
  ASSEMBLY_PRESET_IDS,
  CLINMESH_MODULE_CATALOG,
  CLINMESH_MODULE_CATALOG_BY_ID,
  CLINMESH_MODULE_IDS,
  DEFAULT_ENABLED_MODULE_IDS,
  FULL_HOSPITAL_DEFAULT_OPTIONAL_MODULE_IDS,
  MODULE_LAYER_MAP,
  NON_OPTIONAL_MODULE_IDS,
  OPTIONAL_PLUGIN_MODULE_IDS,
  SPECIALIST_LITE_DEFAULT_OPTIONAL_MODULE_IDS,
  assemblyPresetIdSchema,
  clinMeshModuleIdSchema,
  getAssemblyPresetDefinition,
  getClinMeshModuleCatalogEntry,
  getPresetDefaultEnabledModuleIds,
  isClinMeshModuleId,
  isOptionalPluginModuleId,
  type AssemblyPresetDefinition,
  type AssemblyPresetId,
  type ClinMeshModuleCatalogEntry,
  type ClinMeshModuleCatalogItem,
  type ClinMeshModuleId,
  type ModuleLayer,
  type ModuleTier,
  type ModuleWorld,
  type OptionalPluginModuleId,
} from './module-catalog.ts'
import {
  WorldModeBootError,
  createDefaultRuntimeAssemblyProfile,
  parseRuntimeAssemblyProfile,
  resolveDemoProfile,
  runtimeAssemblyProfileV2Schema,
  type BootRollbackRecord,
  type CapabilityBindings,
  type CapabilityScope,
  type DemoProfileId,
  type DeploymentPolicyKey,
  type PaymentGatePolicy,
  type RuntimeAssemblyProfile,
  type RuntimeAssemblyProfileV1,
  type RuntimeAssemblyStore,
} from './runtime-assembly.ts'
import { getTableOwnership } from './table-ownership.ts'
import type { ClinMeshTelemetry } from './telemetry.ts'
import {
  PortRegistry,
  PortRegistryError,
  type CommandExecutor,
  type FhirRepository,
  type PortToken,
  type UnitOfWork,
} from './unit-of-work.ts'

export {
  ASSEMBLY_PRESET_DEFINITIONS,
  ASSEMBLY_PRESET_IDS,
  CLINMESH_MODULE_CATALOG,
  CLINMESH_MODULE_CATALOG_BY_ID,
  CLINMESH_MODULE_IDS,
  DEFAULT_ENABLED_MODULE_IDS,
  FULL_HOSPITAL_DEFAULT_OPTIONAL_MODULE_IDS,
  MODULE_LAYER_MAP,
  NON_OPTIONAL_MODULE_IDS,
  OPTIONAL_PLUGIN_MODULE_IDS,
  SPECIALIST_LITE_DEFAULT_OPTIONAL_MODULE_IDS,
  assemblyPresetIdSchema,
  clinMeshModuleIdSchema,
  getAssemblyPresetDefinition,
  getClinMeshModuleCatalogEntry,
  getPresetDefaultEnabledModuleIds,
  isClinMeshModuleId,
  isOptionalPluginModuleId,
  type AssemblyPresetDefinition,
  type AssemblyPresetId,
  type ClinMeshModuleCatalogEntry,
  type ClinMeshModuleCatalogItem,
  type ClinMeshModuleId,
  type ModuleLayer,
  type ModuleTier,
  type ModuleWorld,
  type OptionalPluginModuleId,
}

export interface ModuleHealthStatus {
  readonly ok: boolean
  readonly message?: string
  readonly details?: Record<string, unknown>
}

export type ModuleHealthCheck = () => Promise<ModuleHealthStatus> | ModuleHealthStatus

export interface RouteMount {
  readonly moduleId: ClinMeshModuleId
  readonly basePath: string
  readonly router: Hono
}

export interface DisabledModuleRouteGuard {
  readonly moduleId: ClinMeshModuleId
  readonly prefix: string
}

export interface ModuleKernelServices {
  readonly businessClock?: BusinessClock
  readonly deploymentPolicy?: MutableDeploymentPolicyGuard
  readonly credentials?: ServerCredentialStorePort
  readonly inTransactionHooks?: InTransactionHookRegistry
  readonly commands?: CommandExecutor
  readonly unitOfWork?: UnitOfWork
  readonly outbox: OutboxHandlerRegistry
  readonly fhir?: FhirRepository
  readonly telemetry?: ClinMeshTelemetry
  readonly inboundReliability?: InboundReliabilityPort
}

export interface ModuleRegistrationContext {
  readonly moduleId: ClinMeshModuleId
  readonly worldMode: ModuleWorld
  readonly capabilityScope?: CapabilityScope
  readonly preset?: AssemblyPresetId
  readonly demoProfile?: DemoProfileId
  readonly paymentGatePolicy?: PaymentGatePolicy
  readonly capabilityBindings?: CapabilityBindings
  readonly kernel: ModuleKernelServices
  readonly ports: PortRegistry
  readonly outbox: OutboxHandlerRegistry
  readonly unitOfWork?: UnitOfWork
  readonly businessClock?: BusinessClock
  readonly deploymentPolicy?: MutableDeploymentPolicyGuard
  readonly credentials?: ServerCredentialStorePort
  readonly inTransactionHooks?: InTransactionHookRegistry
  readonly commands?: CommandExecutor
  readonly fhir?: FhirRepository
  readonly telemetry?: ClinMeshTelemetry
  mountRoutes(basePath: string, router: Hono): void
  registerHealthCheck(name: string, check: ModuleHealthCheck): void
}

export interface ModuleLinkContext {
  readonly moduleId: ClinMeshModuleId
  readonly worldMode: ModuleWorld
  readonly capabilityScope?: CapabilityScope
  readonly preset?: AssemblyPresetId
  readonly demoProfile?: DemoProfileId
  readonly paymentGatePolicy?: PaymentGatePolicy
  readonly capabilityBindings?: CapabilityBindings
  readonly bootedModules: readonly ClinMeshModuleId[]
  readonly kernel: ModuleKernelServices
  readonly ports: PortRegistry
  readonly outbox: OutboxHandlerRegistry
  readonly unitOfWork?: UnitOfWork
  readonly businessClock?: BusinessClock
  readonly deploymentPolicy?: MutableDeploymentPolicyGuard
  readonly credentials?: ServerCredentialStorePort
  readonly inTransactionHooks?: InTransactionHookRegistry
  readonly commands?: CommandExecutor
  readonly fhir?: FhirRepository
  readonly telemetry?: ClinMeshTelemetry
  isModuleEnabled(moduleId: ClinMeshModuleId): boolean
  optionalPort<T extends object>(
    token: PortToken<T>,
    options?: { readonly moduleId?: ClinMeshModuleId },
  ): T
  registerHealthCheck(name: string, check: ModuleHealthCheck): void
}

export interface ModuleStartContext {
  readonly moduleId: ClinMeshModuleId
  readonly worldMode: ModuleWorld
  readonly demoProfile?: DemoProfileId
  readonly bootedModules: readonly ClinMeshModuleId[]
  readonly kernel: ModuleKernelServices
  readonly ports: PortRegistry
  readonly outbox: OutboxHandlerRegistry
  readonly unitOfWork?: UnitOfWork
  readonly businessClock?: BusinessClock
  readonly deploymentPolicy?: MutableDeploymentPolicyGuard
  readonly credentials?: ServerCredentialStorePort
  readonly inTransactionHooks?: InTransactionHookRegistry
  readonly commands?: CommandExecutor
  readonly fhir?: FhirRepository
  readonly telemetry?: ClinMeshTelemetry
}

export type KernelStartupTaskStopFn = () => void

export type SyncKernelStartupResult<T> = T extends PromiseLike<unknown>
  ? never
  : T extends KernelStartupTaskStopFn | void
    ? T
    : never

export interface KernelStartupTask<Result = KernelStartupTaskStopFn | undefined> {
  readonly name: string
  start(): SyncKernelStartupResult<Result>
}

type ValidateKernelStartupTasks<
  Tasks extends readonly {
    readonly name: string
    start(): unknown
  }[],
> = {
  readonly [K in keyof Tasks]: Tasks[K] extends { readonly name: string; start(): infer R }
    ? { readonly name: string; start(): SyncKernelStartupResult<R> }
    : never
}

export interface ModuleInstance {
  readonly link?: (context: ModuleLinkContext) => Promise<void> | void
  readonly start?: (context: ModuleStartContext) => Promise<void> | void
  readonly stop?: () => Promise<void> | void
  readonly close?: () => Promise<void> | void
  readonly shutdown?: () => Promise<void> | void
  readonly healthCheck?: ModuleHealthCheck
}

export interface ModuleDefinition {
  readonly registerClockCalibration?: RegisterClockCalibration
  readonly id: ClinMeshModuleId
  readonly layer: ModuleLayer
  readonly tier: ModuleTier
  readonly worlds: readonly ModuleWorld[]
  readonly requires: readonly ClinMeshModuleId[]
  readonly optionalConsumes?: readonly ClinMeshModuleId[]
  readonly ownedTables?: readonly string[]
  readonly providesPorts?: readonly PortToken<unknown>[]
  readonly consumesPorts?: readonly PortToken<unknown>[]
  readonly publishesHooks?: readonly InTransactionHookToken<unknown>[]
  readonly subscribesHooks?: readonly InTransactionHookToken<unknown>[]
  register(context: ModuleRegistrationContext): Promise<ModuleInstance | void> | ModuleInstance | void
  link?(context: ModuleLinkContext): Promise<void> | void
  start?(context: ModuleStartContext): Promise<void> | void
  stop?(): Promise<void> | void
  close?(): Promise<void> | void
}

export class ModuleDisabledError extends Error {
  readonly code = 'MODULE_DISABLED' as const
  readonly status = 503 as const
  readonly portId: string
  readonly moduleId?: string

  constructor(portId: string, moduleId?: string, message?: string) {
    super(
      message
        ?? (moduleId === undefined
          ? `Optional port "${portId}" is unavailable because its owning module is disabled`
          : `Optional module "${moduleId}" is disabled; port "${portId}" is unavailable`),
    )
    this.name = 'ModuleDisabledError'
    this.portId = portId
    if (moduleId !== undefined) this.moduleId = moduleId
  }
}

const PROMISE_KEYS = new Set<PropertyKey>(['then', 'catch', 'finally'])

function createDisabledCallableProxy(portId: string, moduleId?: string): (...args: unknown[]) => never {
  const fnTarget = (..._args: unknown[]): never => {
    throw new ModuleDisabledError(portId, moduleId)
  }

  const callableProxy: (...args: unknown[]) => never = new Proxy(fnTarget, {
    apply() {
      throw new ModuleDisabledError(portId, moduleId)
    },
    construct() {
      throw new ModuleDisabledError(portId, moduleId)
    },
    get(target, prop) {
      if (PROMISE_KEYS.has(prop)) return undefined
      if (prop === Symbol.toStringTag) return 'LazyOptionalPortMethod'
      if (typeof prop === 'symbol') return undefined
      if (prop === 'call' || prop === 'apply' || prop === 'bind') {
        return Reflect.get(target, prop, target)
      }
      if (prop === 'toString') {
        return () => `[LazyOptionalPortMethod ${portId}]`
      }
      if (prop === 'toJSON' || prop === 'valueOf') return undefined
      return callableProxy
    },
  })

  return callableProxy
}

/**
 * Shared Proxy placeholder for disabled optional ports.
 * Reuses `PROMISE_KEYS` (`then`/`catch`/`finally`) and symbol guards so
 * returning or passing the proxy across `async` boundaries never throws
 * `ModuleDisabledError`, while any method call deterministically throws
 * `ModuleDisabledError` (`503 MODULE_DISABLED`).
 */
export function createDisabledPortProxy<T extends object>(portId: string, moduleId?: string): T {
  const callable = createDisabledCallableProxy(portId, moduleId)
  return new Proxy({} as T, {
    get(_target, prop) {
      if (PROMISE_KEYS.has(prop)) return undefined
      if (prop === Symbol.toStringTag) return 'DisabledPortProxy'
      if (typeof prop === 'symbol') return undefined
      if (prop === 'toJSON' || prop === 'valueOf') return undefined
      if (prop === 'toString') {
        return () => `[DisabledPortProxy ${portId}]`
      }
      return callable
    },
    has() {
      return false
    },
  })
}

/**
 * Creates a typed lazy proxy backed by `PortRegistry` for an optional cross-module
 * port. When the target module is enabled and its port is registered, property
 * reads and method invocations forward transparently to the live implementation
 * (preserving `this` binding for class instances and private fields). When the
 * target module is disabled or unregistered, any method invocation deterministically
 * throws `ModuleDisabledError` (`code: 'MODULE_DISABLED'`, `status: 503`) without
 * trapping Promise `then`/`catch`/`finally` resolution.
 */
export function createLazyOptionalPortProxy<T extends object>(
  ports: PortRegistry,
  token: PortToken<T>,
  options: { readonly moduleId?: ClinMeshModuleId | string } = {},
): T {
  const resolvedModuleId = options.moduleId ?? token.owner
  const disabledCallable = createDisabledCallableProxy(token.id, resolvedModuleId)

  return new Proxy({} as T, {
    get(_stub, prop) {
      const target = ports.tryResolve(token)
      if (target !== undefined) {
        const value: unknown = Reflect.get(target, prop, target)
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            const current = ports.tryResolve(token)
            if (current === undefined) {
              throw new ModuleDisabledError(token.id, resolvedModuleId)
            }
            const currentMethod: unknown = Reflect.get(current, prop, current)
            if (typeof currentMethod !== 'function') {
              throw new TypeError(`Optional port "${token.id}" property "${String(prop)}" is no longer callable`)
            }
            return Reflect.apply(currentMethod as (...fnArgs: unknown[]) => unknown, current, args)
          }
        }
        return value
      }

      if (PROMISE_KEYS.has(prop)) return undefined
      if (prop === Symbol.toStringTag) return 'LazyOptionalPortProxy'
      if (typeof prop === 'symbol') return undefined
      if (prop === 'constructor') return Object
      if (prop === 'toString') {
        return () => `[LazyOptionalPortProxy ${token.id}]`
      }
      if (prop === 'toJSON' || prop === 'valueOf') return undefined

      return disabledCallable
    },
    has(_stub, prop) {
      const target = ports.tryResolve(token)
      return target === undefined ? false : Reflect.has(target, prop)
    },
    ownKeys() {
      const target = ports.tryResolve(token)
      return target === undefined ? [] : Reflect.ownKeys(target)
    },
    getOwnPropertyDescriptor(_stub, prop) {
      const target = ports.tryResolve(token)
      if (target === undefined) return undefined
      const descriptor = Reflect.getOwnPropertyDescriptor(target, prop)
      if (descriptor === undefined) return undefined
      return descriptor.configurable ? descriptor : { ...descriptor, configurable: true }
    },
  })
}

export type ModuleGraphErrorCode =
  | 'DUPLICATE_MODULE'
  | 'UNKNOWN_MODULE'
  | 'MISSING_DEPENDENCY'
  | 'LAYER_VIOLATION'
  | 'CYCLIC_DEPENDENCY'
  | 'OWNED_TABLE_MISMATCH'
  | 'WORLD_NOT_SUPPORTED'
  | 'CROSS_WORLD_DEPENDENCY'

export class ModuleGraphError extends Error {
  readonly code: ModuleGraphErrorCode
  readonly moduleId?: string
  readonly missingDependencies?: readonly ClinMeshModuleId[]
  readonly cycle?: readonly ClinMeshModuleId[]
  readonly worldMode?: ModuleWorld
  readonly targetModuleId?: ClinMeshModuleId
  readonly portId?: string

  constructor(
    code: ModuleGraphErrorCode,
    message: string,
    details: {
      moduleId?: string
      missingDependencies?: readonly ClinMeshModuleId[]
      cycle?: readonly ClinMeshModuleId[]
      worldMode?: ModuleWorld
      targetModuleId?: ClinMeshModuleId
      portId?: string
    } = {},
  ) {
    super(message)
    this.name = 'ModuleGraphError'
    this.code = code
    if (details.moduleId !== undefined) this.moduleId = details.moduleId
    if (details.missingDependencies !== undefined) this.missingDependencies = details.missingDependencies
    if (details.cycle !== undefined) this.cycle = details.cycle
    if (details.worldMode !== undefined) this.worldMode = details.worldMode
    if (details.targetModuleId !== undefined) this.targetModuleId = details.targetModuleId
    if (details.portId !== undefined) this.portId = details.portId
  }
}

export type ModuleLoaderErrorCode =
  | 'MODULE_NOT_WHITELISTED'
  | 'PLUGIN_NOT_INSTALLED'
  | 'INVALID_MODULE_ID'
  | 'MODULE_ID_MISMATCH'
  | 'MODULE_TIER_INVALID'

export class ModuleLoaderError extends Error {
  readonly code: ModuleLoaderErrorCode
  readonly moduleId: string

  constructor(code: ModuleLoaderErrorCode, moduleId: string, message: string) {
    super(message)
    this.name = 'ModuleLoaderError'
    this.code = code
    this.moduleId = moduleId
  }
}

/**
 * Thrown by a module (including `optional` modules) when explicit deployment or
 * compliance configuration fails fail-closed verification (for example tampered
 * or mismatched DRG review/rules packages). Unlike transient optional runtime
 * errors, `FatalModuleConfigurationError` refuses boot rather than degrading to
 * Safe Mode.
 */
export class FatalModuleConfigurationError extends Error {
  readonly code = 'FATAL_MODULE_CONFIGURATION' as const
  readonly moduleId: ClinMeshModuleId

  constructor(moduleId: ClinMeshModuleId, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'FatalModuleConfigurationError'
    this.moduleId = moduleId
  }
}

export type OptionalModuleLoaderFn = () => Promise<ModuleDefinition>

export interface OptionalModuleLoaderRegistration {
  readonly load: OptionalModuleLoaderFn
  readonly isInstalled?: (() => boolean) | undefined
}

export type OptionalModuleLoaderEntry =
  | readonly [ClinMeshModuleId, OptionalModuleLoaderFn]
  | readonly [ClinMeshModuleId, OptionalModuleLoaderRegistration]

/**
 * Static whitelist loader for lazy dynamic `import()` of heavy optional modules
 * (`drg-cn`, `remote-distribution`, `voice`, `fhir-interop`, `collaboration-canvas`,
 * `imaging-viewer`, `lakehouse`, `agent-mirage`). Never scans arbitrary filesystem
 * directories or loads unknown plugin paths.
 */
export class OptionalModuleLoader {
  readonly #loaders = new Map<ClinMeshModuleId, OptionalModuleLoaderRegistration>()

  constructor(entries: ReadonlyArray<OptionalModuleLoaderEntry> = []) {
    for (const [id, entry] of entries) {
      if (typeof entry === 'function') {
        this.register(id, entry)
      } else {
        this.register(id, entry.load, { isInstalled: entry.isInstalled })
      }
    }
  }

  register(
    id: ClinMeshModuleId,
    loader: OptionalModuleLoaderFn,
    options?: { readonly isInstalled?: (() => boolean) | undefined },
  ): void {
    if (!isClinMeshModuleId(id)) {
      throw new ModuleLoaderError(
        'INVALID_MODULE_ID',
        String(id),
        `Cannot register unknown module id "${String(id)}" in OptionalModuleLoader`,
      )
    }
    this.#loaders.set(id, {
      load: loader,
      ...(options?.isInstalled === undefined ? {} : { isInstalled: options.isInstalled }),
    })
  }

  has(id: string): boolean {
    return isClinMeshModuleId(id) && this.#loaders.has(id)
  }

  isInstalled(id: string): boolean {
    if (!isClinMeshModuleId(id)) return false
    const entry = this.#loaders.get(id)
    if (entry === undefined) return false
    return entry.isInstalled === undefined ? true : entry.isInstalled()
  }

  listWhitelisted(): ClinMeshModuleId[] {
    return [...this.#loaders.keys()].toSorted()
  }

  async load(id: ClinMeshModuleId): Promise<ModuleDefinition> {
    if (!isClinMeshModuleId(id)) {
      throw new ModuleLoaderError(
        'INVALID_MODULE_ID',
        String(id),
        `Unknown module id "${String(id)}"`,
      )
    }
    const entry = this.#loaders.get(id)
    if (entry === undefined) {
      throw new ModuleLoaderError(
        'MODULE_NOT_WHITELISTED',
        id,
        `Optional module "${id}" is not registered in the static whitelist loader`,
      )
    }
    if (entry.isInstalled !== undefined && !entry.isInstalled()) {
      throw new ModuleLoaderError(
        'PLUGIN_NOT_INSTALLED',
        id,
        `Optional plugin "${id}" is not installed on this server`,
      )
    }
    const definition = await entry.load()
    if (definition.id !== id) {
      throw new ModuleLoaderError(
        'MODULE_ID_MISMATCH',
        id,
        `Whitelist loader for "${id}" returned module definition with mismatched id "${definition.id}"`,
      )
    }
    if (definition.tier !== 'optional') {
      throw new ModuleLoaderError(
        'MODULE_TIER_INVALID',
        id,
        `Whitelist loader for "${id}" returned non-optional tier "${definition.tier}"`,
      )
    }
    return definition
  }
}

function indexDefinitions(definitions: readonly ModuleDefinition[]): Map<ClinMeshModuleId, ModuleDefinition> {
  const map = new Map<ClinMeshModuleId, ModuleDefinition>()
  for (const definition of definitions) {
    if (map.has(definition.id)) {
      throw new ModuleGraphError(
        'DUPLICATE_MODULE',
        `Duplicate module definition for "${definition.id}"`,
        { moduleId: definition.id },
      )
    }
    map.set(definition.id, definition)
  }
  return map
}

function indexPortProviders(
  definitions: readonly ModuleDefinition[],
): Map<string, ModuleDefinition[]> {
  const map = new Map<string, ModuleDefinition[]>()
  for (const definition of definitions) {
    for (const token of definition.providesPorts ?? []) {
      const list = map.get(token.id)
      if (list !== undefined) {
        list.push(definition)
      } else {
        map.set(token.id, [definition])
      }
    }
  }
  return map
}

function isValidModuleWorld(value: string): value is ModuleWorld {
  return value === 'sandbox' || value === 'live'
}

function findCyclePath(
  enabledIds: readonly ClinMeshModuleId[],
  byId: ReadonlyMap<ClinMeshModuleId, ModuleDefinition>,
  enabledSet: ReadonlySet<ClinMeshModuleId>,
): ClinMeshModuleId[] {
  const state = new Map<ClinMeshModuleId, 'visiting' | 'visited'>()
  const stack: ClinMeshModuleId[] = []

  const visit = (id: ClinMeshModuleId): ClinMeshModuleId[] | undefined => {
    state.set(id, 'visiting')
    stack.push(id)

    const definition = byId.get(id)
    if (definition !== undefined) {
      for (const dependency of definition.requires) {
        if (!enabledSet.has(dependency)) continue
        const depState = state.get(dependency)
        if (depState === 'visiting') {
          const cycleStart = stack.indexOf(dependency)
          return [...stack.slice(cycleStart), dependency]
        }
        if (depState === undefined) {
          const found = visit(dependency)
          if (found !== undefined) return found
        }
      }
    }

    stack.pop()
    state.set(id, 'visited')
    return undefined
  }

  for (const id of [...enabledIds].toSorted()) {
    if (state.get(id) === undefined) {
      const cycle = visit(id)
      if (cycle !== undefined) return cycle
    }
  }
  return []
}

export interface ValidateModulesOptions {
  readonly worldMode?: ModuleWorld
}

/**
 * Validates that every enabled module exists, declares its canonical layer,
 * supports the active world mode, obeys live-to-sandbox cross-world isolation
 * across `requires`, `optionalConsumes`, and `consumesPorts`, only claims
 * tables it owns in `table-ownership.ts`, has all hard `requires` dependencies
 * enabled without upward layer violations, and forms an acyclic `requires` DAG.
 * Returns modules in deterministic topological boot order (`optionalConsumes`
 * never participates in topological ordering or cycle detection).
 */
export function validateAndSortModules(
  definitions: readonly ModuleDefinition[],
  enabledIds: readonly ClinMeshModuleId[],
  options: ValidateModulesOptions = {},
): ModuleDefinition[] {
  const worldMode: ModuleWorld = options.worldMode ?? 'sandbox'
  const byId = indexDefinitions(definitions)
  const portProviders = indexPortProviders(definitions)
  const uniqueEnabledIds: ClinMeshModuleId[] = []
  const seenEnabled = new Set<string>()

  for (const id of enabledIds) {
    if (!isClinMeshModuleId(id)) {
      throw new ModuleGraphError(
        'UNKNOWN_MODULE',
        `Unknown module id "${String(id)}" is not a valid ClinMeshModuleId`,
        { moduleId: String(id) },
      )
    }
    if (!seenEnabled.has(id)) {
      seenEnabled.add(id)
      uniqueEnabledIds.push(id)
    }
  }

  const enabledSet = new Set<ClinMeshModuleId>(uniqueEnabledIds)

  for (const id of uniqueEnabledIds) {
    if (!byId.has(id)) {
      throw new ModuleGraphError(
        'UNKNOWN_MODULE',
        `Enabled module "${id}" has no registered ModuleDefinition`,
        { moduleId: id },
      )
    }
  }

  for (const id of uniqueEnabledIds) {
    const mod = byId.get(id)!
    const expectedLayer = getClinMeshModuleCatalogEntry(mod.id).layer
    if (mod.layer !== expectedLayer) {
      throw new ModuleGraphError(
        'LAYER_VIOLATION',
        `Module "${mod.id}" declares layer L${mod.layer}, expected canonical layer L${expectedLayer}`,
        { moduleId: mod.id },
      )
    }

    if (
      mod.worlds.length === 0
      || !mod.worlds.every(world => isValidModuleWorld(world))
      || !mod.worlds.includes(worldMode)
    ) {
      throw new ModuleGraphError(
        'WORLD_NOT_SUPPORTED',
        `Module "${mod.id}" supports worlds [${mod.worlds.join(', ')}] and cannot be activated in world "${worldMode}"`,
        { moduleId: mod.id, worldMode },
      )
    }

    if (mod.ownedTables !== undefined) {
      for (const tableName of mod.ownedTables) {
        const ownership = getTableOwnership(tableName)
        const allowed = ownership !== undefined
          && (ownership.owner === mod.id || ownership.subModule === mod.id)
        if (!allowed) {
          throw new ModuleGraphError(
            'OWNED_TABLE_MISMATCH',
            `Module "${mod.id}" declared owned table "${tableName}", which is owned by "${ownership?.owner ?? 'unregistered'}"`,
            { moduleId: mod.id },
          )
        }
      }
    }

    const modSupportsLive = mod.worlds.includes('live')

    for (const depId of mod.requires) {
      if (!isClinMeshModuleId(depId)) {
        throw new ModuleGraphError(
          'UNKNOWN_MODULE',
          `Module "${mod.id}" requires unknown module id "${String(depId)}"`,
          { moduleId: mod.id },
        )
      }
      if (modSupportsLive) {
        const depWorlds = byId.get(depId)?.worlds ?? getClinMeshModuleCatalogEntry(depId).worlds
        if (!depWorlds.includes('live')) {
          throw new ModuleGraphError(
            'CROSS_WORLD_DEPENDENCY',
            `Live-capable module "${mod.id}" cannot require sandbox-only module "${depId}"`,
            { moduleId: mod.id, targetModuleId: depId },
          )
        }
      }
    }

    const missing = mod.requires.filter(dep => !enabledSet.has(dep))
    if (missing.length > 0) {
      throw new ModuleGraphError(
        'MISSING_DEPENDENCY',
        `Module "${mod.id}" requires disabled or missing module(s): ${missing.join(', ')}`,
        { moduleId: mod.id, missingDependencies: missing },
      )
    }

    for (const depId of mod.requires) {
      const dep = byId.get(depId)!
      if (dep.layer > mod.layer) {
        throw new ModuleGraphError(
          'LAYER_VIOLATION',
          `Module "${mod.id}" (L${mod.layer}) cannot require higher-layer module "${dep.id}" (L${dep.layer})`,
          { moduleId: mod.id, targetModuleId: dep.id },
        )
      }
    }

    for (const optId of mod.optionalConsumes ?? []) {
      if (!isClinMeshModuleId(optId)) {
        throw new ModuleGraphError(
          'UNKNOWN_MODULE',
          `Module "${mod.id}" declares optionalConsumes for unknown module id "${String(optId)}"`,
          { moduleId: mod.id },
        )
      }
      if (modSupportsLive) {
        const targetWorlds = byId.get(optId)?.worlds ?? getClinMeshModuleCatalogEntry(optId).worlds
        if (!targetWorlds.includes('live')) {
          throw new ModuleGraphError(
            'CROSS_WORLD_DEPENDENCY',
            `Live-capable module "${mod.id}" cannot declare optionalConsumes on sandbox-only module "${optId}"`,
            { moduleId: mod.id, targetModuleId: optId },
          )
        }
      }
    }

    if (modSupportsLive && mod.consumesPorts !== undefined) {
      for (const token of mod.consumesPorts) {
        if (token.owner !== undefined && isClinMeshModuleId(token.owner)) {
          const ownerWorlds = byId.get(token.owner)?.worlds
            ?? getClinMeshModuleCatalogEntry(token.owner).worlds
          if (!ownerWorlds.includes('live')) {
            throw new ModuleGraphError(
              'CROSS_WORLD_DEPENDENCY',
              `Live-capable module "${mod.id}" cannot consume port "${token.id}" owned by sandbox-only module "${token.owner}"`,
              { moduleId: mod.id, targetModuleId: token.owner, portId: token.id },
            )
          }
        }
        for (const provider of portProviders.get(token.id) ?? []) {
          if (!provider.worlds.includes('live')) {
            throw new ModuleGraphError(
              'CROSS_WORLD_DEPENDENCY',
              `Live-capable module "${mod.id}" cannot consume port "${token.id}" provided by sandbox-only module "${provider.id}"`,
              { moduleId: mod.id, targetModuleId: provider.id, portId: token.id },
            )
          }
        }
      }
    }
  }

  // Kahn's topological sort over hard `requires` edges ONLY with deterministic (layer, id) ordering.
  const inDegree = new Map<ClinMeshModuleId, number>()
  const dependents = new Map<ClinMeshModuleId, ClinMeshModuleId[]>()

  for (const id of uniqueEnabledIds) {
    const mod = byId.get(id)!
    const uniqueDeps = [...new Set(mod.requires)]
    inDegree.set(id, uniqueDeps.length)
    for (const dep of uniqueDeps) {
      const list = dependents.get(dep) ?? []
      list.push(id)
      dependents.set(dep, list)
    }
  }

  const compareModules = (left: ClinMeshModuleId, right: ClinMeshModuleId): number => {
    const leftDef = byId.get(left)!
    const rightDef = byId.get(right)!
    if (leftDef.layer !== rightDef.layer) return leftDef.layer - rightDef.layer
    return left.localeCompare(right)
  }

  const ready: ClinMeshModuleId[] = uniqueEnabledIds
    .filter(id => (inDegree.get(id) ?? 0) === 0)
    .toSorted(compareModules)

  const sorted: ModuleDefinition[] = []
  while (ready.length > 0) {
    const currentId = ready.shift()!
    sorted.push(byId.get(currentId)!)
    for (const nextId of dependents.get(currentId) ?? []) {
      const remaining = (inDegree.get(nextId) ?? 0) - 1
      inDegree.set(nextId, remaining)
      if (remaining === 0) {
        ready.push(nextId)
        ready.sort(compareModules)
      }
    }
  }

  if (sorted.length !== uniqueEnabledIds.length) {
    const cycle = findCyclePath(uniqueEnabledIds, byId, enabledSet)
    throw new ModuleGraphError(
      'CYCLIC_DEPENDENCY',
      `Cyclic module dependency detected: ${cycle.join(' -> ')}`,
      { cycle },
    )
  }

  return sorted
}

export interface ToggleOffValidationResult {
  readonly canDisable: boolean
  readonly targetId: ClinMeshModuleId
  readonly reason?: 'core-module' | 'depended-upon' | 'not-enabled'
  readonly dependentModules: readonly ClinMeshModuleId[]
  readonly dependentChains: readonly (readonly ClinMeshModuleId[])[]
}

/**
 * Checks whether disabling `targetId` in the current enabled module set would
 * break any enabled hard-dependent (`requires`) modules (directly or
 * transitively) or disable a mandatory `core` module. Returns both the flat
 * sorted `dependentModules` list and ordered `dependentChains` from `targetId`
 * to each affected leaf dependent.
 */
export function validateToggleOff(
  definitions: readonly ModuleDefinition[],
  enabledIds: readonly ClinMeshModuleId[],
  targetId: ClinMeshModuleId,
): ToggleOffValidationResult {
  const byId = indexDefinitions(definitions)
  const enabledSet = new Set<ClinMeshModuleId>(enabledIds)

  if (!enabledSet.has(targetId)) {
    return {
      canDisable: true,
      targetId,
      reason: 'not-enabled',
      dependentModules: [],
      dependentChains: [],
    }
  }

  // Build reverse hard-dependency map (`requires` only) over currently enabled modules.
  const reverseDeps = new Map<ClinMeshModuleId, ClinMeshModuleId[]>()
  for (const id of enabledSet) {
    const mod = byId.get(id)
    if (mod === undefined) continue
    for (const dep of mod.requires) {
      if (!enabledSet.has(dep)) continue
      const list = reverseDeps.get(dep) ?? []
      list.push(id)
      reverseDeps.set(dep, list)
    }
  }
  for (const [key, children] of reverseDeps) {
    reverseDeps.set(key, [...new Set(children)].toSorted())
  }

  const dependentSet = new Set<ClinMeshModuleId>()
  const dependentChains: ClinMeshModuleId[][] = []

  const dfsChains = (current: ClinMeshModuleId, path: readonly ClinMeshModuleId[]): void => {
    const nextChildren = (reverseDeps.get(current) ?? []).filter(child => !path.includes(child))
    if (nextChildren.length === 0) {
      if (path.length > 1) {
        dependentChains.push([...path])
      }
      return
    }
    for (const child of nextChildren) {
      dependentSet.add(child)
      dfsChains(child, [...path, child])
    }
  }

  dfsChains(targetId, [targetId])

  const dependentModules = [...dependentSet].toSorted()
  const targetDef = byId.get(targetId)

  if (targetDef?.tier === 'core') {
    return {
      canDisable: false,
      targetId,
      reason: 'core-module',
      dependentModules,
      dependentChains,
    }
  }

  if (dependentModules.length > 0) {
    return {
      canDisable: false,
      targetId,
      reason: 'depended-upon',
      dependentModules,
      dependentChains,
    }
  }

  return {
    canDisable: true,
    targetId,
    dependentModules: [],
    dependentChains: [],
  }
}

function disabledModuleResponse(context: Context, moduleId: ClinMeshModuleId, tier: ModuleTier) {
  const prefix = tier === 'optional' ? 'Optional module' : 'Module'
  return context.json(
    apiErrorBody(context, 'MODULE_DISABLED', `${prefix} "${moduleId}" is disabled in the active Runtime Assembly Profile`),
    503,
  )
}

const DISABLED_DOMAIN_EXTRA_PREFIXES: Readonly<Partial<Record<ClinMeshModuleId, readonly string[]>>> = {
  'case-simulation': [
    '/api/sim/v1/scenario-runs/*',
    '/api/sim/v1/scenarios/*',
    '/api/sim/v1/synthetic-cases/*',
    '/api/sim/v1/synthetic-patients',
    '/api/sim/v1/synthetic-patients/*',
    '/api/sim/v1/case-packs/*',
    '/api/sim/v1/admin/synthetic-cases/*',
    '/api/sim/v1/admin/imaging-preparations',
    '/api/sim/v1/admin/imaging-coverage',
    '/api/sim/v1/admin/pathology-preparations',
    '/api/sim/v1/admin/pathology-coverage',
  ],
  'agent-runtime': [
    '/api/agents/*',
    '/api/agent-runtime/*',
    '/api/model-usage/*',
    '/api/artifacts',
    '/api/artifacts/*',
    '/api/his/v1/evaluation/*',
  ],
  diagnostics: [
    '/api/sim/v1/admin/imaging-assets/*',
    '/api/sim/v1/admin/pathology-assets/*',
  ],
}

/**
 * Mounts 503 `MODULE_DISABLED` route guards on `targetApp` for every catalog
 * module not present in `bootedModules`:
 * 1. Explicit `disabledRoutePrefixes` declared in `CLINMESH_MODULE_CATALOG`;
 * 2. Exact `(method, path)` guards for every HIS / FHIR / Sim catalog operation
 *    and excluded HIS route owned by a disabled module;
 * 3. Non-catalog prefix guards for disabled domain modules (`case-simulation`,
 *    `agent-runtime`).
 */
export function mountDisabledModuleRouteGuards(
  targetApp: Hono,
  bootedModules: readonly ClinMeshModuleId[],
): DisabledModuleRouteGuard[] {
  const bootedSet = new Set<ClinMeshModuleId>(bootedModules)
  const mounted: DisabledModuleRouteGuard[] = []
  for (const mod of CLINMESH_MODULE_CATALOG) {
    if (bootedSet.has(mod.id)) continue
    for (const prefix of mod.disabledRoutePrefixes) {
      targetApp.all(prefix, context => disabledModuleResponse(context, mod.id, mod.tier))
      if (!prefix.endsWith('/*')) {
        const wildcard = `${prefix.replace(/\/+$/, '')}/*`
        targetApp.all(wildcard, context => disabledModuleResponse(context, mod.id, mod.tier))
      }
      mounted.push({ moduleId: mod.id, prefix })
    }
    for (const extraPrefix of DISABLED_DOMAIN_EXTRA_PREFIXES[mod.id] ?? []) {
      targetApp.all(extraPrefix, context => disabledModuleResponse(context, mod.id, mod.tier))
      mounted.push({ moduleId: mod.id, prefix: extraPrefix })
    }
  }

  const guardedExactRoutes = new Set<string>()
  const mountExact = (method: string, path: string, ownerModule: string): void => {
    if (ownerModule === 'kernel' || !isClinMeshModuleId(ownerModule)) return
    if (bootedSet.has(ownerModule)) return
    const key = `${method.toUpperCase()} ${path}`
    if (guardedExactRoutes.has(key)) return
    guardedExactRoutes.add(key)
    const mod = getClinMeshModuleCatalogEntry(ownerModule)
    targetApp.on(method.toUpperCase(), path, context => disabledModuleResponse(context, mod.id, mod.tier))
  }

  for (const operation of hisOperationCatalog) {
    mountExact(operation.http.method, operation.http.path, operation.ownerModule)
  }
  for (const route of excludedHisRoutes) {
    mountExact(route.method, route.path, route.ownerModule)
  }

  return mounted
}

export interface ExternalPortRegistration<T = unknown> {
  readonly token: PortToken<T>
  readonly value: T
  readonly providerModuleId?: string
}

export interface ModuleHostBootOptions {
  readonly modules: readonly ModuleDefinition[]
  readonly optionalLoader?: OptionalModuleLoader
  readonly assemblyStore?: RuntimeAssemblyStore
  readonly profile?: RuntimeAssemblyProfile | RuntimeAssemblyProfileV1
  readonly enabledModules?: readonly ClinMeshModuleId[]
  /**
   * Controls whether `ModuleHost.boot()` may boot only `core` modules plus the
   * explicitly requested subset of `domain`/`optional` modules rather than
   * force-enabling every catalog `domain` module.
   * When omitted, defaults to `baseProfile.capabilityScope === 'specialist-lite'`.
   * Explicit `false` forces all non-optional world-compatible modules to boot
   * even if a persisted profile specifies `specialist-lite`.
   */
  readonly allowDomainSubset?: boolean
  readonly externalPorts?: readonly ExternalPortRegistration[]
  readonly externalOutboxHandlers?: Readonly<Record<string, OutboxHandler>>
  readonly worldMode?: ModuleWorld
  readonly unitOfWork?: UnitOfWork
  readonly businessClock?: BusinessClock
  readonly deploymentPolicy?: MutableDeploymentPolicyGuard
  readonly credentials?: ServerCredentialStorePort
  readonly inTransactionHooks?: InTransactionHookRegistry
  readonly commands?: CommandExecutor
  readonly fhir?: FhirRepository
  readonly telemetry?: ClinMeshTelemetry
  readonly inboundReliability?: InboundReliabilityPort
  readonly app?: Hono
  readonly now?: () => Date
}

export interface ModuleHostHealthReport {
  readonly ok: boolean
  readonly safeMode: boolean
  readonly bootedModules: readonly ClinMeshModuleId[]
  readonly lastBootRollback?: BootRollbackRecord
  readonly checks: Readonly<Record<string, ModuleHealthStatus>>
}

interface RegisteredModuleRecord {
  readonly definition: ModuleDefinition
  readonly instance: ModuleInstance
  started: boolean
  stopped: boolean
  closed: boolean
}

class OptionalModuleBootFailure extends Error {
  readonly failedModuleId: ClinMeshModuleId
  readonly reason: string

  constructor(failedModuleId: ClinMeshModuleId, reason: string, cause?: unknown) {
    super(`Optional module "${failedModuleId}" failed during boot: ${reason}`, { cause })
    this.name = 'OptionalModuleBootFailure'
    this.failedModuleId = failedModuleId
    this.reason = reason
  }
}

function formatErrorReason(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim().length > 0 ? error.message : error.name
  }
  const text = String(error).trim()
  return text.length > 0 ? text : 'Unknown boot error'
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function'
  )
}

function validateExplicitModuleIds(rawIds: readonly string[]): ClinMeshModuleId[] {
  const result: ClinMeshModuleId[] = []
  const seen = new Set<string>()
  for (const rawId of rawIds) {
    if (!isClinMeshModuleId(rawId)) {
      throw new ModuleGraphError(
        'UNKNOWN_MODULE',
        `Unknown module id "${rawId}" is not a valid ClinMeshModuleId`,
        { moduleId: rawId },
      )
    }
    if (!seen.has(rawId)) {
      seen.add(rawId)
      result.push(rawId)
    }
  }
  return result
}

interface BootAttemptResult {
  readonly sorted: readonly ModuleDefinition[]
  readonly registered: readonly RegisteredModuleRecord[]
  readonly ports: PortRegistry
  readonly outbox: OutboxHandlerRegistry
  readonly inTransactionHooks?: InTransactionHookRegistry
  readonly hookDisposers: Array<() => void>
  readonly declaredHookModuleIds: ClinMeshModuleId[]
  readonly routes: readonly RouteMount[]
  readonly healthChecks: ReadonlyMap<string, ModuleHealthCheck>
}

function createScopedInTransactionHooks(
  target: InTransactionHookRegistry,
  ownerModuleId: ClinMeshModuleId,
  hookDisposers: Array<() => void>,
  declaredHookModuleIds: ClinMeshModuleId[],
): InTransactionHookRegistry {
  const declareWithTracking = (declaration: Parameters<InTransactionHookRegistry['declareModule']>[0]): void => {
    if (declaration.id !== ownerModuleId) {
      throw new InTransactionHookError(
        'SUBSCRIBER_MISMATCH',
        `Module "${ownerModuleId}" cannot declare hooks for module "${String(declaration.id)}"`,
        {
          publisherModuleId: String(declaration.id),
          subscriberModuleId: ownerModuleId,
        },
      )
    }
    const alreadyDeclared = isClinMeshModuleId(declaration.id)
      && target.hasModuleDeclaration(declaration.id)
    target.declareModule(declaration)
    if (!alreadyDeclared && isClinMeshModuleId(declaration.id)) {
      declaredHookModuleIds.push(declaration.id)
    }
  }

  return new Proxy(target, {
    get(registry, prop) {
      if (prop === 'register') {
        return (
          token: Parameters<InTransactionHookRegistry['register']>[0],
          options: Parameters<InTransactionHookRegistry['register']>[1],
        ) => {
          if (options.subscriberModuleId !== ownerModuleId) {
            throw new InTransactionHookError(
              'SUBSCRIBER_MISMATCH',
              `Module "${ownerModuleId}" cannot register hook "${token.id}" as subscriber "${String(options.subscriberModuleId)}"`,
              {
                hookId: token.id,
                publisherModuleId: token.publisherModuleId,
                subscriberModuleId: String(options.subscriberModuleId),
              },
            )
          }
          const rawDisposer = registry.register(token, options)
          let disposed = false
          const idempotentDisposer = () => {
            if (disposed) return
            disposed = true
            rawDisposer()
          }
          hookDisposers.push(idempotentDisposer)
          return idempotentDisposer
        }
      }
      if (prop === 'declareModule') {
        return declareWithTracking
      }
      if (prop === 'declareModules') {
        return (declarations: Parameters<InTransactionHookRegistry['declareModules']>[0]) => {
          for (const declaration of declarations) {
            declareWithTracking(declaration)
          }
        }
      }
      if (prop === 'unregisterByModule') {
        return (subscriberModuleId: Parameters<InTransactionHookRegistry['unregisterByModule']>[0]) => {
          if (subscriberModuleId !== ownerModuleId) {
            throw new InTransactionHookError(
              'SUBSCRIBER_MISMATCH',
              `Module "${ownerModuleId}" cannot unregister hooks for module "${String(subscriberModuleId)}"`,
              {
                subscriberModuleId: String(subscriberModuleId),
              },
            )
          }
          return registry.unregisterByModule(subscriberModuleId)
        }
      }
      if (prop === 'undeclareModule') {
        return (moduleId: Parameters<InTransactionHookRegistry['undeclareModule']>[0]) => {
          if (moduleId !== ownerModuleId) {
            throw new InTransactionHookError(
              'SUBSCRIBER_MISMATCH',
              `Module "${ownerModuleId}" cannot undeclare hooks for module "${String(moduleId)}"`,
              {
                publisherModuleId: String(moduleId),
                subscriberModuleId: ownerModuleId,
              },
            )
          }
          return registry.undeclareModule(moduleId)
        }
      }
      const value: unknown = Reflect.get(registry, prop, registry)
      if (typeof value === 'function') {
        return (...args: unknown[]) => Reflect.apply(value as (...fnArgs: unknown[]) => unknown, registry, args)
      }
      return value
    },
  })
}

async function stopStartedReverse(records: readonly RegisteredModuleRecord[]): Promise<unknown[]> {
  const errors: unknown[] = []
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]
    if (record === undefined || !record.started || record.stopped) continue
    record.stopped = true
    const seen = new Set<() => Promise<void> | void>()
    if (record.instance.stop !== undefined) {
      seen.add(record.instance.stop)
      try {
        await record.instance.stop()
      } catch (error) {
        errors.push(error)
      }
    }
    if (record.definition.stop !== undefined && !seen.has(record.definition.stop)) {
      seen.add(record.definition.stop)
      try {
        await record.definition.stop()
      } catch (error) {
        errors.push(error)
      }
    }
  }
  return errors
}

async function closeRegisteredReverse(records: readonly RegisteredModuleRecord[]): Promise<unknown[]> {
  const errors: unknown[] = []
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]
    if (record === undefined || record.closed) continue
    record.closed = true
    const seen = new Set<() => Promise<void> | void>()
    if (record.instance.close !== undefined) {
      seen.add(record.instance.close)
      try {
        await record.instance.close()
      } catch (error) {
        errors.push(error)
      }
    }
    if (record.definition.close !== undefined && !seen.has(record.definition.close)) {
      seen.add(record.definition.close)
      try {
        await record.definition.close()
      } catch (error) {
        errors.push(error)
      }
    }
    if (record.instance.shutdown !== undefined && !seen.has(record.instance.shutdown)) {
      seen.add(record.instance.shutdown)
      try {
        await record.instance.shutdown()
      } catch (error) {
        errors.push(error)
      }
    }
  }
  return errors
}

async function teardownBootRecords(params: {
  readonly registered: readonly RegisteredModuleRecord[]
  readonly ports: PortRegistry
  readonly outbox: OutboxHandlerRegistry
  readonly inTransactionHooks?: InTransactionHookRegistry
  readonly hookDisposers?: Array<() => void>
  readonly declaredHookModuleIds?: ClinMeshModuleId[]
}): Promise<unknown[]> {
  const errors: unknown[] = []
  errors.push(...(await stopStartedReverse(params.registered)))

  if (params.hookDisposers !== undefined && params.hookDisposers.length > 0) {
    const disposers = params.hookDisposers.splice(0)
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      try {
        disposers[index]?.()
      } catch (error) {
        errors.push(error)
      }
    }
  }

  errors.push(...(await closeRegisteredReverse(params.registered)))

  if (
    params.inTransactionHooks !== undefined
    && params.declaredHookModuleIds !== undefined
    && params.declaredHookModuleIds.length > 0
  ) {
    const declaredIds = params.declaredHookModuleIds.splice(0)
    for (let index = declaredIds.length - 1; index >= 0; index -= 1) {
      const moduleId = declaredIds[index]
      if (moduleId === undefined) continue
      try {
        params.inTransactionHooks.undeclareModule(moduleId)
      } catch (error) {
        errors.push(error)
      }
    }
  }

  params.ports.clear()
  params.outbox.clear()
  return errors
}

function pruneUnsatisfiedModules(
  definitions: ReadonlyMap<ClinMeshModuleId, ModuleDefinition>,
  candidateIds: readonly ClinMeshModuleId[],
  excludedIds: ReadonlySet<ClinMeshModuleId>,
): ClinMeshModuleId[] {
  const remaining = new Set<ClinMeshModuleId>(
    candidateIds.filter(id => !excludedIds.has(id)),
  )
  let changed = true
  while (changed) {
    changed = false
    for (const id of remaining) {
      const def = definitions.get(id)
      if (def === undefined) {
        remaining.delete(id)
        changed = true
        continue
      }
      if (def.requires.some(dep => !remaining.has(dep))) {
        remaining.delete(id)
        changed = true
      }
    }
  }
  return [...remaining]
}

function buildKernelServices(
  options: ModuleHostBootOptions,
  outbox: OutboxHandlerRegistry,
  resolvedDeploymentPolicy: MutableDeploymentPolicyGuard,
): ModuleKernelServices {
  const unitOfWork = options.unitOfWork
  const commands = options.commands ?? unitOfWork?.commands
  const businessClock = options.businessClock ?? unitOfWork?.businessClock ?? commands?.businessClock
  const inTransactionHooks = options.inTransactionHooks
    ?? unitOfWork?.inTransactionHooks
    ?? commands?.inTransactionHooks
  const fhir = options.fhir ?? unitOfWork?.fhir
  const telemetry = options.telemetry ?? unitOfWork?.telemetry
  const inboundReliability = options.inboundReliability

  if (unitOfWork !== undefined) {
    if (options.businessClock !== undefined && options.businessClock !== unitOfWork.businessClock) {
      throw new Error('ModuleHost.boot received mismatched businessClock and unitOfWork.businessClock instances')
    }
    if (options.inTransactionHooks !== undefined && options.inTransactionHooks !== unitOfWork.inTransactionHooks) {
      throw new Error('ModuleHost.boot received mismatched inTransactionHooks and unitOfWork.inTransactionHooks instances')
    }
    if (options.commands !== undefined && options.commands !== unitOfWork.commands) {
      throw new Error('ModuleHost.boot received mismatched commands and unitOfWork.commands instances')
    }
    if (options.fhir !== undefined && options.fhir !== unitOfWork.fhir) {
      throw new Error('ModuleHost.boot received mismatched fhir and unitOfWork.fhir instances')
    }
  }

  if (commands !== undefined) {
    if (businessClock !== undefined && businessClock !== commands.businessClock) {
      throw new Error('ModuleHost.boot received mismatched businessClock and commands.businessClock instances')
    }
    if (inTransactionHooks !== undefined && inTransactionHooks !== commands.inTransactionHooks) {
      throw new Error('ModuleHost.boot received mismatched inTransactionHooks and commands.inTransactionHooks instances')
    }
  }

  return Object.freeze({
    ...(businessClock === undefined ? {} : { businessClock }),
    deploymentPolicy: resolvedDeploymentPolicy,
    ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
    ...(inTransactionHooks === undefined ? {} : { inTransactionHooks }),
    ...(commands === undefined ? {} : { commands }),
    ...(unitOfWork === undefined ? {} : { unitOfWork }),
    outbox,
    ...(fhir === undefined ? {} : { fhir }),
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(inboundReliability === undefined ? {} : { inboundReliability }),
  })
}

export class ModuleHost {
  readonly app: Hono
  readonly ports: PortRegistry
  readonly outbox: OutboxHandlerRegistry
  readonly worldMode: ModuleWorld
  readonly demoProfile: DemoProfileId
  readonly bootedModules: readonly ClinMeshModuleId[]
  readonly disabledRouteGuards: readonly DisabledModuleRouteGuard[]
  readonly safeMode: boolean
  readonly lastBootRollback?: BootRollbackRecord
  readonly activeProfile: RuntimeAssemblyProfile

  readonly #registered: readonly RegisteredModuleRecord[]
  readonly #routes: BootAttemptResult['routes']
  readonly #healthChecks: ReadonlyMap<string, ModuleHealthCheck>
  readonly #inTransactionHooks?: InTransactionHookRegistry
  readonly #hookDisposers: Array<() => void>
  readonly #declaredHookModuleIds: ClinMeshModuleId[]
  readonly #kernelStopDisposers = new Set<() => void>()
  readonly #mountedApps = new WeakSet<Hono>()
  #shutdownCompleted = false

  private constructor(params: {
    app: Hono
    worldMode: ModuleWorld
    attempt: BootAttemptResult
    disabledRouteGuards: readonly DisabledModuleRouteGuard[]
    safeMode: boolean
    lastBootRollback?: BootRollbackRecord
    activeProfile: RuntimeAssemblyProfile
  }) {
    this.app = params.app
    this.ports = params.attempt.ports
    this.outbox = params.attempt.outbox
    this.worldMode = params.worldMode
    this.demoProfile = resolveDemoProfile(params.activeProfile.demoProfile)
    this.bootedModules = Object.freeze(params.attempt.sorted.map(mod => mod.id))
    this.disabledRouteGuards = Object.freeze([...params.disabledRouteGuards])
    this.safeMode = params.safeMode
    if (params.lastBootRollback !== undefined) {
      this.lastBootRollback = params.lastBootRollback
    }
    this.activeProfile = params.activeProfile
    this.#registered = params.attempt.registered
    this.#routes = Object.freeze([...params.attempt.routes])
    this.#healthChecks = params.attempt.healthChecks
    if (params.attempt.inTransactionHooks !== undefined) {
      this.#inTransactionHooks = params.attempt.inTransactionHooks
    }
    this.#hookDisposers = params.attempt.hookDisposers
    this.#declaredHookModuleIds = params.attempt.declaredHookModuleIds
  }

  static async boot(options: ModuleHostBootOptions): Promise<ModuleHost> {
    const now = options.now ?? (() => new Date())
    const staticById = indexDefinitions(options.modules)

    const explicitEnabledIds = options.enabledModules === undefined
      ? undefined
      : validateExplicitModuleIds(options.enabledModules)

    const storedProfile = options.assemblyStore?.read()
    const explicitOrStoredProfile = options.profile !== undefined
      ? parseRuntimeAssemblyProfile(options.profile)
      : storedProfile
    if (
      explicitOrStoredProfile !== undefined
      && options.worldMode !== undefined
      && options.worldMode !== explicitOrStoredProfile.worldMode
    ) {
      throw new WorldModeBootError(
        'WORLD_MODE_MISMATCH',
        `ModuleHost.boot worldMode "${options.worldMode}" does not match assembly profile worldMode "${explicitOrStoredProfile.worldMode}"`,
        {
          configuredWorldMode: explicitOrStoredProfile.worldMode,
          databaseWorldModes: [],
        },
      )
    }
    const baseProfile = explicitOrStoredProfile ?? createDefaultRuntimeAssemblyProfile({
      worldMode: options.worldMode ?? 'sandbox',
      enabledModules: explicitEnabledIds ?? options.modules.map(mod => mod.id),
      now,
    })
    const worldMode: ModuleWorld = options.worldMode ?? baseProfile.worldMode
    const allowDomainSubset = options.allowDomainSubset
      ?? (baseProfile.capabilityScope === 'specialist-lite')

    const validatedDesired = explicitEnabledIds ?? validateExplicitModuleIds(baseProfile.enabledModules)
    const validatedDesiredSet = new Set<ClinMeshModuleId>(validatedDesired)

    const mandatoryModuleIds = allowDomainSubset
      ? options.modules
          .filter(mod => (
            mod.worlds.includes(worldMode)
            && (mod.tier === 'core' || (mod.tier === 'domain' && validatedDesiredSet.has(mod.id)))
          ))
          .map(mod => mod.id)
      : options.modules
          .filter(mod => mod.tier !== 'optional' && mod.worlds.includes(worldMode))
          .map(mod => mod.id)
    const mandatoryModuleSet = new Set<ClinMeshModuleId>(mandatoryModuleIds)

    const desiredIds = [...new Set<ClinMeshModuleId>([
      ...mandatoryModuleIds,
      ...validatedDesired,
    ])]

    // Cache successfully loaded optional definitions within a single boot call.
    const resolvedCache = new Map<ClinMeshModuleId, ModuleDefinition>(staticById)

    const resolveSingleDefinition = async (
      id: ClinMeshModuleId,
      allowOptionalRollback: boolean,
    ): Promise<ModuleDefinition> => {
      const cached = resolvedCache.get(id)
      if (cached !== undefined) return cached

      if (options.optionalLoader !== undefined && options.optionalLoader.has(id)) {
        try {
          const loaded = await options.optionalLoader.load(id)
          resolvedCache.set(id, loaded)
          return loaded
        } catch (error) {
          if (
            allowOptionalRollback
            && !(error instanceof ModuleGraphError)
            && !(error instanceof FatalModuleConfigurationError)
            && !(error instanceof ModuleLoaderError && error.code === 'PLUGIN_NOT_INSTALLED')
          ) {
            throw new OptionalModuleBootFailure(id, formatErrorReason(error), error)
          }
          throw error
        }
      }

      throw new ModuleGraphError(
        'UNKNOWN_MODULE',
        `Enabled module "${id}" has no registered ModuleDefinition or optional whitelist loader`,
        { moduleId: id },
      )
    }

    const executeSortedBoot = async (
      sorted: readonly ModuleDefinition[],
      allowOptionalRollback: boolean,
    ): Promise<BootAttemptResult> => {
      const frozenCapabilityBindings: CapabilityBindings = Object.freeze({
        ...baseProfile.capabilityBindings,
      })
      const resolvedTelemetry = options.telemetry ?? options.unitOfWork?.telemetry
      const ports = new PortRegistry(
        resolvedTelemetry === undefined
          ? undefined
          : {
              transformOnRegister: (token, implementation) => (
                instrumentCapabilityPortByToken(token, implementation, resolvedTelemetry, frozenCapabilityBindings)
              ),
            },
      )
      const resolvedDeploymentPolicy = options.deploymentPolicy ?? new DeploymentPolicyService({
        worldMode,
        initialPolicy: baseProfile.deploymentPolicy,
      })
      ports.register(DEPLOYMENT_POLICY_PORT, resolvedDeploymentPolicy, {
        providerModuleId: 'kernel',
      })
      if (options.credentials !== undefined) {
        ports.register(SERVER_CREDENTIAL_STORE_PORT, options.credentials, {
          providerModuleId: 'kernel',
        })
      }
      if (options.externalPorts !== undefined) {
        for (const externalPort of options.externalPorts) {
          ports.register(externalPort.token, externalPort.value, {
            providerModuleId: externalPort.providerModuleId ?? 'external',
          })
        }
      }
      if (options.inboundReliability !== undefined && !ports.has(INBOUND_RELIABILITY_PORT)) {
        ports.register(INBOUND_RELIABILITY_PORT, options.inboundReliability, {
          providerModuleId: 'kernel',
        })
      }
      const outbox = new OutboxHandlerRegistry()
      if (options.externalOutboxHandlers !== undefined) {
        for (const [key, handler] of Object.entries(options.externalOutboxHandlers)) {
          outbox.registerExternalRouteHandler(key, handler)
        }
      }
      const kernel = buildKernelServices(options, outbox, resolvedDeploymentPolicy)
      const hookDisposers: Array<() => void> = []
      const declaredHookModuleIds: ClinMeshModuleId[] = []
      const routes: RouteMount[] = []
      const healthChecks = new Map<string, ModuleHealthCheck>()
      const registered: RegisteredModuleRecord[] = []
      const sortedIds = Object.freeze(sorted.map(mod => mod.id))
      const sortedIdSet = new Set<ClinMeshModuleId>(sortedIds)
      const sortedById = new Map<ClinMeshModuleId, ModuleDefinition>(sorted.map(mod => [mod.id, mod]))
      const portProviders = indexPortProviders(sorted)

      const sharedKernelProps = {
        ...(kernel.unitOfWork === undefined ? {} : { unitOfWork: kernel.unitOfWork }),
        ...(kernel.businessClock === undefined ? {} : { businessClock: kernel.businessClock }),
        ...(kernel.deploymentPolicy === undefined ? {} : { deploymentPolicy: kernel.deploymentPolicy }),
        ...(kernel.credentials === undefined ? {} : { credentials: kernel.credentials }),
        ...(kernel.inTransactionHooks === undefined ? {} : { inTransactionHooks: kernel.inTransactionHooks }),
        ...(kernel.commands === undefined ? {} : { commands: kernel.commands }),
        ...(kernel.fhir === undefined ? {} : { fhir: kernel.fhir }),
        ...(kernel.telemetry === undefined ? {} : { telemetry: kernel.telemetry }),
      }

      const failPhase = async (
        failingDefinition: ModuleDefinition,
        error: unknown,
      ): Promise<never> => {
        await teardownBootRecords({
          registered,
          ports,
          outbox,
          ...(kernel.inTransactionHooks === undefined ? {} : { inTransactionHooks: kernel.inTransactionHooks }),
          hookDisposers,
          declaredHookModuleIds,
        })
        for (const def of sorted) {
          if (def.tier === 'optional' && !staticById.has(def.id)) {
            resolvedCache.delete(def.id)
          }
        }
        if (
          allowOptionalRollback
          && failingDefinition.tier === 'optional'
          && !(error instanceof ModuleGraphError)
          && !(error instanceof FatalModuleConfigurationError)
        ) {
          throw new OptionalModuleBootFailure(failingDefinition.id, formatErrorReason(error), error)
        }
        throw error
      }

      // Phase 1: register (in `requires` topological order)
      for (const definition of sorted) {
        const registerContext: ModuleRegistrationContext = Object.freeze({
          moduleId: definition.id,
          worldMode,
          capabilityScope: baseProfile.capabilityScope,
          ...(baseProfile.preset === undefined ? {} : { preset: baseProfile.preset }),
          demoProfile: resolveDemoProfile(baseProfile.demoProfile),
          paymentGatePolicy: baseProfile.paymentGatePolicy,
          capabilityBindings: frozenCapabilityBindings,
          kernel,
          ports,
          outbox,
          ...sharedKernelProps,
          mountRoutes(basePath: string, router: Hono) {
            routes.push({ moduleId: definition.id, basePath, router })
          },
          registerHealthCheck(name: string, check: ModuleHealthCheck) {
            healthChecks.set(`${definition.id}:${name}`, check)
          },
        })

        try {
          if (definition.consumesPorts !== undefined) {
            for (const consumedToken of definition.consumesPorts) {
              if (!ports.has(consumedToken)) {
                throw new PortRegistryError(
                  'PORT_NOT_REGISTERED',
                  consumedToken.id,
                  `Module "${definition.id}" requires consumed port "${consumedToken.id}" to be registered before boot`,
                )
              }
            }
          }

          const instance = (await definition.register(registerContext)) ?? {}
          registered.push({
            definition,
            instance,
            started: false,
            stopped: false,
            closed: false,
          })

          if (definition.providesPorts !== undefined) {
            for (const providedToken of definition.providesPorts) {
              if (!ports.has(providedToken)) {
                throw new PortRegistryError(
                  'PORT_NOT_REGISTERED',
                  providedToken.id,
                  `Module "${definition.id}" declared providesPorts "${providedToken.id}" but did not register it`,
                )
              }
            }
          }

          if (instance.healthCheck !== undefined) {
            healthChecks.set(definition.id, instance.healthCheck)
          }
        } catch (error) {
          await failPhase(definition, error)
        }
      }

      // Synchronize hook declarations into InTransactionHookRegistry (if supplied) before link runs.
      if (kernel.inTransactionHooks !== undefined) {
        for (const record of registered) {
          const { definition } = record
          if (
            (definition.publishesHooks !== undefined || definition.subscribesHooks !== undefined)
            && !kernel.inTransactionHooks.hasModuleDeclaration(definition.id)
          ) {
            try {
              kernel.inTransactionHooks.declareModule({
                id: definition.id,
                layer: definition.layer,
                ...(definition.publishesHooks === undefined ? {} : { publishesHooks: definition.publishesHooks }),
                ...(definition.subscribesHooks === undefined ? {} : { subscribesHooks: definition.subscribesHooks }),
              })
              declaredHookModuleIds.push(definition.id)
            } catch (error) {
              await failPhase(definition, error)
            }
          }
        }
      }

      // Phase 2: link (after ALL enabled modules completed register; resolves optional ports, hooks & outbox handlers)
      for (const record of registered) {
        const { definition, instance } = record
        if (definition.link === undefined && instance.link === undefined) continue

        const scopedLinkHooks = kernel.inTransactionHooks === undefined
          ? undefined
          : createScopedInTransactionHooks(
              kernel.inTransactionHooks,
              definition.id,
              hookDisposers,
              declaredHookModuleIds,
            )
        const linkKernel: ModuleKernelServices = scopedLinkHooks === undefined
          ? kernel
          : Object.freeze({
              ...kernel,
              inTransactionHooks: scopedLinkHooks,
            })
        const linkKernelProps = {
          ...sharedKernelProps,
          ...(scopedLinkHooks === undefined ? {} : { inTransactionHooks: scopedLinkHooks }),
        }

        const linkContext: ModuleLinkContext = Object.freeze({
          moduleId: definition.id,
          worldMode,
          capabilityScope: baseProfile.capabilityScope,
          ...(baseProfile.preset === undefined ? {} : { preset: baseProfile.preset }),
          demoProfile: resolveDemoProfile(baseProfile.demoProfile),
          paymentGatePolicy: baseProfile.paymentGatePolicy,
          capabilityBindings: frozenCapabilityBindings,
          bootedModules: sortedIds,
          kernel: linkKernel,
          ports,
          outbox,
          ...linkKernelProps,
          isModuleEnabled(targetId: ClinMeshModuleId): boolean {
            return sortedIdSet.has(targetId)
          },
          optionalPort<T extends object>(
            token: PortToken<T>,
            portOptions?: { readonly moduleId?: ClinMeshModuleId },
          ): T {
            if (portOptions?.moduleId !== undefined && !isClinMeshModuleId(portOptions.moduleId)) {
              throw new ModuleGraphError(
                'UNKNOWN_MODULE',
                `Module "${definition.id}" passed unknown moduleId "${String(portOptions.moduleId)}" to optionalPort("${token.id}")`,
                {
                  moduleId: definition.id,
                  portId: token.id,
                },
              )
            }

            const candidateIds = new Set<ClinMeshModuleId>()
            if (portOptions?.moduleId !== undefined) {
              candidateIds.add(portOptions.moduleId)
            }
            if (token.owner !== undefined && isClinMeshModuleId(token.owner)) {
              candidateIds.add(token.owner)
            }
            for (const provider of portProviders.get(token.id) ?? []) {
              candidateIds.add(provider.id)
            }
            const registeredProviderId = ports.getMetadata(token)?.providerModuleId
            if (registeredProviderId !== undefined && isClinMeshModuleId(registeredProviderId)) {
              candidateIds.add(registeredProviderId)
            }

            if (definition.worlds.includes('live')) {
              for (const candidateId of candidateIds) {
                const targetWorlds = sortedById.get(candidateId)?.worlds
                  ?? getClinMeshModuleCatalogEntry(candidateId).worlds
                if (!targetWorlds.includes('live')) {
                  throw new ModuleGraphError(
                    'CROSS_WORLD_DEPENDENCY',
                    `Live-capable module "${definition.id}" cannot acquire optional port "${token.id}" owned by sandbox-only module "${candidateId}"`,
                    {
                      moduleId: definition.id,
                      targetModuleId: candidateId,
                      portId: token.id,
                    },
                  )
                }
              }
            }

            const primaryOwner = portOptions?.moduleId
              ?? (token.owner !== undefined && isClinMeshModuleId(token.owner) ? token.owner : undefined)
              ?? (registeredProviderId !== undefined && isClinMeshModuleId(registeredProviderId) ? registeredProviderId : undefined)
              ?? portProviders.get(token.id)?.[0]?.id

            return createLazyOptionalPortProxy(
              ports,
              token,
              primaryOwner === undefined ? undefined : { moduleId: primaryOwner },
            )
          },
          registerHealthCheck(name: string, check: ModuleHealthCheck) {
            healthChecks.set(`${definition.id}:${name}`, check)
          },
        })

        try {
          if (definition.link !== undefined) {
            await definition.link(linkContext)
          }
          if (instance.link !== undefined && instance.link !== definition.link) {
            await instance.link(linkContext)
          }
        } catch (error) {
          await failPhase(definition, error)
        }
      }

      // Post-link kernel defaults: register contract-level `unconnected` providers
      // for any of the 11 capability ports still lacking an external or internal provider.
      registerUnconnectedCapabilityPortDefaults(ports, frozenCapabilityBindings)

      // Phase 3: start (after ALL enabled modules completed link, in topological order)
      for (const record of registered) {
        const { definition, instance } = record
        if (definition.start === undefined && instance.start === undefined) continue

        const startContext: ModuleStartContext = Object.freeze({
          moduleId: definition.id,
          worldMode,
          demoProfile: resolveDemoProfile(baseProfile.demoProfile),
          bootedModules: sortedIds,
          kernel,
          ports,
          outbox,
          ...sharedKernelProps,
        })

        record.started = true
        try {
          if (definition.start !== undefined) {
            await definition.start(startContext)
          }
          if (instance.start !== undefined && instance.start !== definition.start) {
            await instance.start(startContext)
          }
        } catch (error) {
          await failPhase(definition, error)
        }
      }

      return {
        sorted,
        registered,
        ports,
        outbox,
        ...(kernel.inTransactionHooks === undefined ? {} : { inTransactionHooks: kernel.inTransactionHooks }),
        hookDisposers,
        declaredHookModuleIds,
        routes,
        healthChecks,
      }
    }

    const finalizeHost = async (
      attempt: BootAttemptResult,
      nextProfile: RuntimeAssemblyProfile,
      safeMode: boolean,
      lastBootRollback?: BootRollbackRecord,
    ): Promise<ModuleHost> => {
      try {
        // A failed optional module must not advance the clock of the fallback assembly.
        const unit = options.unitOfWork
        if (worldMode === 'sandbox' && unit?.businessClock instanceof VirtualBusinessClock) {
          calibrateSandboxClocks(unit, unit.businessClock, attempt.sorted)
        }
        options.assemblyStore?.write(nextProfile)
        const app = options.app ?? new Hono()
        if (options.app === undefined) {
          app.onError((error, context) => {
            if (error instanceof ModuleDisabledError) {
              const body = apiErrorBody(context, error.code, error.message)
              context.header('X-Correlation-Id', body.error.correlationId)
              return context.json(body, error.status)
            }
            if (error instanceof HTTPException) {
              return error.getResponse()
            }
            console.error(error)
            return context.text('Internal Server Error', 500)
          })
        } else {
          app.use('*', async (context, next) => {
            await next()
            if (context.error instanceof ModuleDisabledError) {
              const error = context.error
              context.error = undefined
              const body = apiErrorBody(context, error.code, error.message)
              context.res = context.json(body, error.status, {
                'X-Correlation-Id': body.error.correlationId,
              })
            }
          })
        }
        for (const mount of attempt.routes) {
          app.route(mount.basePath, mount.router)
        }
        const bootedIds = attempt.sorted.map(mod => mod.id)
        const disabledRouteGuards = mountDisabledModuleRouteGuards(app, bootedIds)
        return new ModuleHost({
          app,
          worldMode,
          attempt,
          disabledRouteGuards,
          safeMode,
          ...(lastBootRollback === undefined ? {} : { lastBootRollback }),
          activeProfile: nextProfile,
        })
      } catch (error) {
        await teardownBootRecords({
          registered: attempt.registered,
          ports: attempt.ports,
          outbox: attempt.outbox,
          ...(attempt.inTransactionHooks === undefined ? {} : { inTransactionHooks: attempt.inTransactionHooks }),
          hookDisposers: attempt.hookDisposers,
          declaredHookModuleIds: attempt.declaredHookModuleIds,
        })
        throw error
      }
    }

    const bootRollbackFallback = async (
      initialFailure: OptionalModuleBootFailure,
    ): Promise<BootAttemptResult> => {
      const excluded = new Set<ClinMeshModuleId>([initialFailure.failedModuleId])
      const lastKnownGoodModules = baseProfile.lastKnownGood?.enabledModules ?? []
      const filteredLastKnownGood = allowDomainSubset
        ? lastKnownGoodModules.filter(id => validatedDesiredSet.has(id))
        : lastKnownGoodModules
      let candidateIds = baseProfile.lastKnownGood !== undefined
        ? [...new Set<ClinMeshModuleId>([
            ...mandatoryModuleIds,
            ...filteredLastKnownGood,
          ])]
        : [...mandatoryModuleIds]

      const maxIterations = candidateIds.length + 2
      for (let iteration = 0; iteration < maxIterations; iteration += 1) {
        candidateIds = candidateIds.filter(id => !excluded.has(id))
        const availableDefs = new Map<ClinMeshModuleId, ModuleDefinition>()
        let prunedDuringResolve = false

        for (const id of candidateIds) {
          if (
            !mandatoryModuleSet.has(id)
            && !staticById.has(id)
            && !getClinMeshModuleCatalogEntry(id).worlds.includes(worldMode)
          ) {
            excluded.add(id)
            prunedDuringResolve = true
            continue
          }
          try {
            const def = await resolveSingleDefinition(id, true)
            if (!mandatoryModuleSet.has(id) && !def.worlds.includes(worldMode)) {
              excluded.add(id)
              prunedDuringResolve = true
              continue
            }
            availableDefs.set(id, def)
          } catch (resolveError) {
            if (resolveError instanceof FatalModuleConfigurationError) {
              throw resolveError
            }
            if (!mandatoryModuleSet.has(id) && resolveError instanceof OptionalModuleBootFailure) {
              excluded.add(id)
              prunedDuringResolve = true
              continue
            }
            if (!mandatoryModuleSet.has(id)) {
              // Stale non-mandatory entry in lastKnownGood -> drop and fall back cleanly.
              excluded.add(id)
              prunedDuringResolve = true
              continue
            }
            throw resolveError
          }
        }

        if (prunedDuringResolve) continue

        const prunedIds = pruneUnsatisfiedModules(availableDefs, candidateIds, excluded)
        const prunedSet = new Set<ClinMeshModuleId>(prunedIds)
        for (const mandatoryId of mandatoryModuleIds) {
          if (!prunedSet.has(mandatoryId)) {
            const def = availableDefs.get(mandatoryId) ?? staticById.get(mandatoryId)
            const missingDependencies = def === undefined
              ? []
              : def.requires.filter(dep => !prunedSet.has(dep))
            throw new ModuleGraphError(
              'MISSING_DEPENDENCY',
              `Mandatory module "${mandatoryId}" lost required dependencies during safe-mode rollback: ${missingDependencies.join(', ') || 'unknown'}`,
              {
                moduleId: mandatoryId,
                missingDependencies,
              },
            )
          }
        }
        const prunedDefs = prunedIds.map(id => availableDefs.get(id)!)
        const sorted = validateAndSortModules(prunedDefs, prunedIds, { worldMode })

        try {
          return await executeSortedBoot(sorted, true)
        } catch (attemptError) {
          if (attemptError instanceof OptionalModuleBootFailure) {
            excluded.add(attemptError.failedModuleId)
            candidateIds = prunedIds
            continue
          }
          // Core/domain module failures, FatalModuleConfigurationError, or structural errors fail closed immediately.
          throw attemptError
        }
      }

      // Final mandatory (core + domain) safety net after all optional modules have been pruned.
      const mandatoryDefs = mandatoryModuleIds.map(id => staticById.get(id)!)
      const sortedMandatory = validateAndSortModules(mandatoryDefs, mandatoryModuleIds, { worldMode })
      return executeSortedBoot(sortedMandatory, false)
    }

    try {
      const resolvedDefinitions: ModuleDefinition[] = []
      for (const id of desiredIds) {
        resolvedDefinitions.push(await resolveSingleDefinition(id, true))
      }
      const sorted = validateAndSortModules(resolvedDefinitions, desiredIds, { worldMode })
      const attempt = await executeSortedBoot(sorted, true)
      const bootedIds = attempt.sorted.map(mod => mod.id)
      const verifiedAt = now().toISOString()

      const nextProfile: RuntimeAssemblyProfile = runtimeAssemblyProfileV2Schema.parse({
        schemaVersion: 2,
        worldMode,
        capabilityScope: baseProfile.capabilityScope,
        ...(baseProfile.preset === undefined ? {} : { preset: baseProfile.preset }),
        ...(baseProfile.demoProfile === undefined ? {} : { demoProfile: baseProfile.demoProfile }),
        enabledModules: bootedIds,
        paymentGatePolicy: baseProfile.paymentGatePolicy,
        capabilityBindings: baseProfile.capabilityBindings,
        ...(baseProfile.deploymentPolicy === undefined ? {} : { deploymentPolicy: baseProfile.deploymentPolicy }),
        ...(baseProfile.agentWriteApproval === undefined ? {} : { agentWriteApproval: baseProfile.agentWriteApproval }),
        activatedPacks: baseProfile.activatedPacks,
        lastKnownGood: {
          enabledModules: bootedIds,
          verifiedAt,
        },
        updatedAt: verifiedAt,
      })

      return await finalizeHost(attempt, nextProfile, false)
    } catch (error) {
      if (!(error instanceof OptionalModuleBootFailure)) {
        throw error
      }

      const rolledBackAt = now().toISOString()
      const rollbackRecord: BootRollbackRecord = {
        failedModuleId: error.failedModuleId,
        reason: error.reason,
        rolledBackAt,
        attemptedModules: [...desiredIds],
      }

      const fallbackAttempt = await bootRollbackFallback(error)
      const fallbackBootedIds = fallbackAttempt.sorted.map(mod => mod.id)

      const rolledBackProfile: RuntimeAssemblyProfile = runtimeAssemblyProfileV2Schema.parse({
        schemaVersion: 2,
        worldMode,
        capabilityScope: baseProfile.capabilityScope,
        ...(baseProfile.preset === undefined ? {} : { preset: baseProfile.preset }),
        ...(baseProfile.demoProfile === undefined ? {} : { demoProfile: baseProfile.demoProfile }),
        enabledModules: fallbackBootedIds,
        paymentGatePolicy: baseProfile.paymentGatePolicy,
        capabilityBindings: baseProfile.capabilityBindings,
        ...(baseProfile.deploymentPolicy === undefined ? {} : { deploymentPolicy: baseProfile.deploymentPolicy }),
        ...(baseProfile.agentWriteApproval === undefined ? {} : { agentWriteApproval: baseProfile.agentWriteApproval }),
        activatedPacks: baseProfile.activatedPacks,
        ...(baseProfile.lastKnownGood === undefined ? {} : { lastKnownGood: baseProfile.lastKnownGood }),
        lastBootRollback: rollbackRecord,
        updatedAt: rolledBackAt,
      })

      return await finalizeHost(fallbackAttempt, rolledBackProfile, true, rollbackRecord)
    }
  }

  /**
   * Mounts this host's sub-application (including all enabled module routes
   * and 503 `MODULE_DISABLED` guards for disabled modules) onto `targetApp`.
   * Self-mounting and repeated mounts onto the same Hono instance are no-ops.
   */
  mountRoutes(targetApp: Hono): void {
    if (targetApp === this.app || this.#mountedApps.has(targetApp)) return
    this.#mountedApps.add(targetApp)
    for (const mount of this.#routes) {
      targetApp.route(mount.basePath, mount.router)
    }
    mountDisabledModuleRouteGuards(targetApp, this.bootedModules)
  }

  /**
   * Mounts 503 `MODULE_DISABLED` route guards onto `targetApp` for all catalog
   * modules not included in `this.bootedModules`.
   */
  mountDisabledModuleRouteGuards(targetApp: Hono): DisabledModuleRouteGuard[] {
    return mountDisabledModuleRouteGuards(targetApp, this.bootedModules)
  }

  async healthCheck(): Promise<ModuleHostHealthReport> {
    const checks: Record<string, ModuleHealthStatus> = {}
    let allOk = true

    for (const [name, check] of this.#healthChecks) {
      try {
        const result = await check()
        checks[name] = result
        if (!result.ok) allOk = false
      } catch (error) {
        checks[name] = {
          ok: false,
          message: formatErrorReason(error),
        }
        allOk = false
      }
    }

    return {
      ok: allOk,
      safeMode: this.safeMode,
      bootedModules: this.bootedModules,
      ...(this.lastBootRollback === undefined ? {} : { lastBootRollback: this.lastBootRollback }),
      checks,
    }
  }

  /**
   * Starts synchronous kernel-owned background tasks (such as centralized
   * dispatch/retention timers and recovery subscriptions) after all enabled
   * modules have completed `register`, `link`, and `start`.
   *
   * - Tasks must be synchronous and return either a stop function or `undefined`;
   *   thenable or invalid return values fail closed.
   * - If any task throws or `shutdown()` races during `start()`, all previously
   *   started tasks in this batch are stopped immediately in reverse order before
   *   re-throwing.
   * - Returns an idempotent stop handle that also releases disposer references
   *   from the host; any remaining active tasks are stopped in reverse order at
   *   the start of `shutdown()`.
   */
  startKernelTasks<
    const Tasks extends readonly {
      readonly name: string
      start(): unknown
    }[],
  >(
    tasks: Tasks & ValidateKernelStartupTasks<NoInfer<Tasks>>,
  ): () => void {
    if (this.#shutdownCompleted) {
      throw new Error('Cannot start kernel tasks after ModuleHost has shut down')
    }

    const batchEntries: Array<{ readonly name: string; readonly stop: () => void }> = []
    const stopBatch = (): void => {
      if (batchEntries.length === 0) return
      const entries = batchEntries.splice(0)
      const errors: unknown[] = []
      const failedNames: string[] = []
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index]
        if (entry === undefined) continue
        try {
          entry.stop()
        } catch (error) {
          failedNames.push(entry.name)
          errors.push(error)
        }
      }
      if (errors.length === 1) {
        throw errors[0]
      }
      if (errors.length > 1) {
        throw new AggregateError(
          errors,
          `Stopping kernel startup tasks (${failedNames.join(', ')}) encountered ${errors.length} errors`,
        )
      }
    }

    try {
      for (const task of tasks) {
        const rawStop: unknown = task.start()
        if (isThenable(rawStop)) {
          // Consume potential rejection so an async task does not emit UnhandledPromiseRejection.
          rawStop.then(undefined, () => undefined)
          throw new TypeError(
            `Kernel startup task "${task.name}" must be synchronous; Promise/thenable return values are forbidden`,
          )
        }
        if (rawStop !== undefined && typeof rawStop !== 'function') {
          throw new TypeError(
            `Kernel startup task "${task.name}" must return a stop function or undefined (got ${typeof rawStop})`,
          )
        }
        if (typeof rawStop === 'function') {
          let stopFn: (() => void) | undefined = rawStop as () => void
          const idempotentStop = (): void => {
            const fn = stopFn
            if (fn === undefined) return
            stopFn = undefined
            this.#kernelStopDisposers.delete(idempotentStop)
            fn()
          }
          batchEntries.push({ name: task.name, stop: idempotentStop })
        }
      }

      if (this.#shutdownCompleted) {
        throw new Error('Cannot finish starting kernel tasks because ModuleHost shut down during startup')
      }
    } catch (error) {
      try {
        stopBatch()
      } catch {
        // Preserve startup failure while unwinding already-started kernel tasks.
      }
      throw error
    }

    for (const entry of batchEntries) {
      this.#kernelStopDisposers.add(entry.stop)
    }

    return stopBatch
  }

  async shutdown(): Promise<void> {
    if (this.#shutdownCompleted) return
    this.#shutdownCompleted = true
    const errors: unknown[] = []
    if (this.#kernelStopDisposers.size > 0) {
      const kernelDisposers = [...this.#kernelStopDisposers]
      this.#kernelStopDisposers.clear()
      for (let index = kernelDisposers.length - 1; index >= 0; index -= 1) {
        try {
          kernelDisposers[index]?.()
        } catch (error) {
          errors.push(error)
        }
      }
    }
    errors.push(
      ...(await teardownBootRecords({
        registered: this.#registered,
        ports: this.ports,
        outbox: this.outbox,
        ...(this.#inTransactionHooks === undefined ? {} : { inTransactionHooks: this.#inTransactionHooks }),
        hookDisposers: this.#hookDisposers,
        declaredHookModuleIds: this.#declaredHookModuleIds,
      })),
    )
    if (errors.length === 1) {
      throw errors[0]
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, `ModuleHost shutdown encountered ${errors.length} errors`)
    }
  }
}

export interface LiveModuleCredentialReadinessOptions {
  readonly moduleId: ClinMeshModuleId
  readonly featureName: string
  readonly policyKey: DeploymentPolicyKey
  readonly startContext: ModuleStartContext
  readonly credentials?: ServerCredentialStorePort | undefined
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
}

/**
 * `live` 模式下需解密服务端凭据的模块启动前守卫：对应策略已启用或凭据文件已存在时，
 * 验证主密钥已配置且可解密全部条目，否则抛出 `FatalModuleConfigurationError` 阻断启动。
 */
export function assertLiveModuleCredentialsReady(options: LiveModuleCredentialReadinessOptions): void {
  const credentials = options.credentials ?? options.startContext.credentials
  const policy = options.deploymentPolicy ?? options.startContext.deploymentPolicy
  if (
    options.startContext.worldMode !== 'live'
    || credentials === undefined
    || (policy?.isAllowed(options.policyKey) !== true && !credentials.exists())
  ) {
    return
  }
  try {
    credentials.assertReadyForDecryption(options.featureName)
  } catch (error) {
    if (error instanceof CredentialStoreError) {
      throw new FatalModuleConfigurationError(options.moduleId, error.message, { cause: error })
    }
    throw error
  }
}
