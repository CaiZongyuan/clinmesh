import { Hono } from 'hono'
import { DomainEventBus, OutboxHandlerRegistry } from './event-bus.ts'
import type { InTransactionHookToken } from './in-transaction-hooks.ts'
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
import {
  createDefaultRuntimeAssemblyProfile,
  runtimeAssemblyProfileSchema,
  type BootRollbackRecord,
  type RuntimeAssemblyProfile,
  type RuntimeAssemblyStore,
} from './runtime-assembly.ts'
import { getTableOwnership } from './table-ownership.ts'
import {
  PortRegistry,
  PortRegistryError,
  type PortToken,
  type UnitOfWork,
} from './unit-of-work.ts'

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

export interface ModuleRegistrationContext {
  readonly moduleId: ClinMeshModuleId
  readonly ports: PortRegistry
  readonly events: DomainEventBus
  readonly outbox: OutboxHandlerRegistry
  readonly unitOfWork?: UnitOfWork
  mountRoutes(basePath: string, router: Hono): void
  registerHealthCheck(name: string, check: ModuleHealthCheck): void
}

export interface ModuleInstance {
  readonly shutdown?: () => Promise<void> | void
  readonly healthCheck?: ModuleHealthCheck
}

export interface ModuleDefinition {
  readonly id: ClinMeshModuleId
  readonly layer: ModuleLayer
  readonly tier: ModuleTier
  readonly dependsOn: readonly ClinMeshModuleId[]
  readonly ownedTables?: readonly string[]
  readonly providesPorts?: readonly PortToken<unknown>[]
  readonly consumesPorts?: readonly PortToken<unknown>[]
  readonly publishesHooks?: readonly InTransactionHookToken<unknown>[]
  readonly subscribesHooks?: readonly InTransactionHookToken<unknown>[]
  register(context: ModuleRegistrationContext): Promise<ModuleInstance | void> | ModuleInstance | void
}

export type ModuleGraphErrorCode =
  | 'DUPLICATE_MODULE'
  | 'UNKNOWN_MODULE'
  | 'MISSING_DEPENDENCY'
  | 'LAYER_VIOLATION'
  | 'CYCLIC_DEPENDENCY'
  | 'OWNED_TABLE_MISMATCH'

export class ModuleGraphError extends Error {
  readonly code: ModuleGraphErrorCode
  readonly moduleId?: string
  readonly missingDependencies?: readonly ClinMeshModuleId[]
  readonly cycle?: readonly ClinMeshModuleId[]

  constructor(
    code: ModuleGraphErrorCode,
    message: string,
    details: {
      moduleId?: string
      missingDependencies?: readonly ClinMeshModuleId[]
      cycle?: readonly ClinMeshModuleId[]
    } = {},
  ) {
    super(message)
    this.name = 'ModuleGraphError'
    this.code = code
    if (details.moduleId !== undefined) this.moduleId = details.moduleId
    if (details.missingDependencies !== undefined) this.missingDependencies = details.missingDependencies
    if (details.cycle !== undefined) this.cycle = details.cycle
  }
}

export type ModuleLoaderErrorCode =
  | 'MODULE_NOT_WHITELISTED'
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

export type OptionalModuleLoaderFn = () => Promise<ModuleDefinition>

/**
 * Static whitelist loader for lazy dynamic `import()` of heavy optional modules
 * (`drg-cn`, `voice`, `lakehouse`, `agent-mirage`, etc.). Never scans arbitrary
 * filesystem directories or loads unknown plugin paths.
 */
export class OptionalModuleLoader {
  readonly #loaders = new Map<ClinMeshModuleId, OptionalModuleLoaderFn>()

  constructor(entries: ReadonlyArray<readonly [ClinMeshModuleId, OptionalModuleLoaderFn]> = []) {
    for (const [id, loader] of entries) {
      this.register(id, loader)
    }
  }

  register(id: ClinMeshModuleId, loader: OptionalModuleLoaderFn): void {
    if (!isClinMeshModuleId(id)) {
      throw new ModuleLoaderError(
        'INVALID_MODULE_ID',
        String(id),
        `Cannot register unknown module id "${String(id)}" in OptionalModuleLoader`,
      )
    }
    this.#loaders.set(id, loader)
  }

  has(id: string): boolean {
    return isClinMeshModuleId(id) && this.#loaders.has(id)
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
    const loader = this.#loaders.get(id)
    if (loader === undefined) {
      throw new ModuleLoaderError(
        'MODULE_NOT_WHITELISTED',
        id,
        `Optional module "${id}" is not registered in the static whitelist loader`,
      )
    }
    const definition = await loader()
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
      for (const dependency of definition.dependsOn) {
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

/**
 * Validates that every enabled module exists, declares its canonical layer,
 * only claims tables it owns in `table-ownership.ts`, has all required
 * dependencies enabled without upward layer violations, and forms an acyclic
 * DAG. Returns modules in deterministic topological boot order.
 */
export function validateAndSortModules(
  definitions: readonly ModuleDefinition[],
  enabledIds: readonly ClinMeshModuleId[],
): ModuleDefinition[] {
  const byId = indexDefinitions(definitions)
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

    const missing = mod.dependsOn.filter(dep => !enabledSet.has(dep))
    if (missing.length > 0) {
      throw new ModuleGraphError(
        'MISSING_DEPENDENCY',
        `Module "${mod.id}" depends on disabled or missing module(s): ${missing.join(', ')}`,
        { moduleId: mod.id, missingDependencies: missing },
      )
    }

    for (const depId of mod.dependsOn) {
      const dep = byId.get(depId)!
      if (dep.layer > mod.layer) {
        throw new ModuleGraphError(
          'LAYER_VIOLATION',
          `Module "${mod.id}" (L${mod.layer}) cannot depend on higher-layer module "${dep.id}" (L${dep.layer})`,
          { moduleId: mod.id },
        )
      }
    }
  }

  // Kahn's topological sort with deterministic (layer, id) ordering.
  const inDegree = new Map<ClinMeshModuleId, number>()
  const dependents = new Map<ClinMeshModuleId, ClinMeshModuleId[]>()

  for (const id of uniqueEnabledIds) {
    const mod = byId.get(id)!
    const uniqueDeps = [...new Set(mod.dependsOn)]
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
 * break any enabled dependent modules (directly or transitively) or disable a
 * mandatory `core` module. Returns both the flat sorted `dependentModules` list
 * and ordered `dependentChains` from `targetId` to each affected leaf dependent.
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

  // Build reverse dependency map over currently enabled modules.
  const reverseDeps = new Map<ClinMeshModuleId, ClinMeshModuleId[]>()
  for (const id of enabledSet) {
    const mod = byId.get(id)
    if (mod === undefined) continue
    for (const dep of mod.dependsOn) {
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

export interface ModuleHostBootOptions {
  readonly modules: readonly ModuleDefinition[]
  readonly optionalLoader?: OptionalModuleLoader
  readonly assemblyStore?: RuntimeAssemblyStore
  readonly profile?: RuntimeAssemblyProfile
  readonly enabledModules?: readonly ClinMeshModuleId[]
  readonly unitOfWork?: UnitOfWork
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

interface StartedModuleRecord {
  readonly definition: ModuleDefinition
  readonly instance: ModuleInstance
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
  readonly started: readonly StartedModuleRecord[]
  readonly ports: PortRegistry
  readonly events: DomainEventBus
  readonly outbox: OutboxHandlerRegistry
  readonly routes: readonly RouteMount[]
  readonly healthChecks: ReadonlyMap<string, ModuleHealthCheck>
}

async function shutdownStartedReverse(started: readonly StartedModuleRecord[]): Promise<unknown[]> {
  const errors: unknown[] = []
  for (let index = started.length - 1; index >= 0; index -= 1) {
    const entry = started[index]
    if (entry?.instance.shutdown === undefined) continue
    try {
      await entry.instance.shutdown()
    } catch (error) {
      errors.push(error)
    }
  }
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
      if (def.dependsOn.some(dep => !remaining.has(dep))) {
        remaining.delete(id)
        changed = true
      }
    }
  }
  return [...remaining]
}

export class ModuleHost {
  readonly app: Hono
  readonly ports: PortRegistry
  readonly events: DomainEventBus
  readonly outbox: OutboxHandlerRegistry
  readonly bootedModules: readonly ClinMeshModuleId[]
  readonly safeMode: boolean
  readonly lastBootRollback?: BootRollbackRecord
  readonly activeProfile: RuntimeAssemblyProfile

  readonly #started: readonly StartedModuleRecord[]
  readonly #healthChecks: ReadonlyMap<string, ModuleHealthCheck>
  #shutdownCompleted = false

  private constructor(params: {
    app: Hono
    attempt: BootAttemptResult
    safeMode: boolean
    lastBootRollback?: BootRollbackRecord
    activeProfile: RuntimeAssemblyProfile
  }) {
    this.app = params.app
    this.ports = params.attempt.ports
    this.events = params.attempt.events
    this.outbox = params.attempt.outbox
    this.bootedModules = params.attempt.sorted.map(mod => mod.id)
    this.safeMode = params.safeMode
    if (params.lastBootRollback !== undefined) {
      this.lastBootRollback = params.lastBootRollback
    }
    this.activeProfile = params.activeProfile
    this.#started = params.attempt.started
    this.#healthChecks = params.attempt.healthChecks
  }

  static async boot(options: ModuleHostBootOptions): Promise<ModuleHost> {
    const now = options.now ?? (() => new Date())
    const staticById = indexDefinitions(options.modules)
    const mandatoryCoreIds = options.modules
      .filter(mod => mod.tier === 'core')
      .map(mod => mod.id)
    const mandatoryCoreSet = new Set<ClinMeshModuleId>(mandatoryCoreIds)

    const explicitEnabledIds = options.enabledModules === undefined
      ? undefined
      : validateExplicitModuleIds(options.enabledModules)

    const storedProfile = options.assemblyStore?.read()
    const baseProfile = options.profile !== undefined
      ? runtimeAssemblyProfileSchema.parse(options.profile)
      : (storedProfile ?? createDefaultRuntimeAssemblyProfile({
          enabledModules: explicitEnabledIds ?? options.modules.map(mod => mod.id),
          now,
        }))

    const validatedDesired = explicitEnabledIds ?? validateExplicitModuleIds(baseProfile.enabledModules)
    const desiredIds = [...new Set<ClinMeshModuleId>([
      ...mandatoryCoreIds,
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
          if (allowOptionalRollback) {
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
      const ports = new PortRegistry()
      const events = new DomainEventBus({ now })
      const outbox = new OutboxHandlerRegistry()
      const routes: RouteMount[] = []
      const healthChecks = new Map<string, ModuleHealthCheck>()
      const started: StartedModuleRecord[] = []

      for (const definition of sorted) {
        const context: ModuleRegistrationContext = {
          moduleId: definition.id,
          ports,
          events,
          outbox,
          ...(options.unitOfWork === undefined ? {} : { unitOfWork: options.unitOfWork }),
          mountRoutes(basePath, router) {
            routes.push({ moduleId: definition.id, basePath, router })
          },
          registerHealthCheck(name, check) {
            healthChecks.set(`${definition.id}:${name}`, check)
          },
        }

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

          const instance = (await definition.register(context)) ?? {}
          started.push({ definition, instance })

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
          await shutdownStartedReverse(started)
          for (const startedEntry of started) {
            if (startedEntry.definition.tier === 'optional') {
              resolvedCache.delete(startedEntry.definition.id)
            }
          }
          ports.clear()
          events.clear()
          outbox.clear()
          if (allowOptionalRollback && definition.tier === 'optional') {
            throw new OptionalModuleBootFailure(definition.id, formatErrorReason(error), error)
          }
          throw error
        }
      }

      return {
        sorted,
        started,
        ports,
        events,
        outbox,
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
        options.assemblyStore?.write(nextProfile)
        const app = options.app ?? new Hono()
        for (const mount of attempt.routes) {
          app.route(mount.basePath, mount.router)
        }
        return new ModuleHost({
          app,
          attempt,
          safeMode,
          ...(lastBootRollback === undefined ? {} : { lastBootRollback }),
          activeProfile: nextProfile,
        })
      } catch (error) {
        await shutdownStartedReverse(attempt.started)
        attempt.ports.clear()
        attempt.events.clear()
        attempt.outbox.clear()
        throw error
      }
    }

    const bootRollbackFallback = async (
      initialFailure: OptionalModuleBootFailure,
    ): Promise<BootAttemptResult> => {
      const excluded = new Set<ClinMeshModuleId>([initialFailure.failedModuleId])
      let candidateIds = baseProfile.lastKnownGood !== undefined
        ? [...new Set<ClinMeshModuleId>([
            ...mandatoryCoreIds,
            ...baseProfile.lastKnownGood.enabledModules,
          ])]
        : [...mandatoryCoreIds]

      const maxIterations = candidateIds.length + 2
      for (let iteration = 0; iteration < maxIterations; iteration += 1) {
        candidateIds = candidateIds.filter(id => !excluded.has(id))
        const availableDefs = new Map<ClinMeshModuleId, ModuleDefinition>()
        let prunedDuringResolve = false

        for (const id of candidateIds) {
          try {
            const def = await resolveSingleDefinition(id, true)
            availableDefs.set(id, def)
          } catch (resolveError) {
            if (!mandatoryCoreSet.has(id) && resolveError instanceof OptionalModuleBootFailure) {
              excluded.add(id)
              prunedDuringResolve = true
              continue
            }
            if (!mandatoryCoreSet.has(id)) {
              // Stale non-core entry in lastKnownGood -> drop and fall back cleanly.
              excluded.add(id)
              prunedDuringResolve = true
              continue
            }
            throw resolveError
          }
        }

        if (prunedDuringResolve) continue

        const prunedIds = pruneUnsatisfiedModules(availableDefs, candidateIds, excluded)
        const prunedDefs = prunedIds.map(id => availableDefs.get(id)!)
        const sorted = validateAndSortModules(prunedDefs, prunedIds)

        try {
          return await executeSortedBoot(sorted, true)
        } catch (attemptError) {
          if (attemptError instanceof OptionalModuleBootFailure) {
            excluded.add(attemptError.failedModuleId)
            candidateIds = prunedIds
            continue
          }
          // If a non-core lastKnownGood domain module fails, fall back once to core-only.
          const hasNonCore = prunedIds.some(id => !mandatoryCoreSet.has(id))
          if (hasNonCore) {
            candidateIds = [...mandatoryCoreIds]
            continue
          }
          throw attemptError
        }
      }

      // Final core-only safety net.
      const coreDefs = mandatoryCoreIds.map(id => staticById.get(id)!)
      const sortedCore = validateAndSortModules(coreDefs, mandatoryCoreIds)
      return executeSortedBoot(sortedCore, false)
    }

    try {
      const resolvedDefinitions: ModuleDefinition[] = []
      for (const id of desiredIds) {
        resolvedDefinitions.push(await resolveSingleDefinition(id, true))
      }
      const sorted = validateAndSortModules(resolvedDefinitions, desiredIds)
      const attempt = await executeSortedBoot(sorted, true)
      const bootedIds = attempt.sorted.map(mod => mod.id)
      const verifiedAt = now().toISOString()

      const nextProfile: RuntimeAssemblyProfile = runtimeAssemblyProfileSchema.parse({
        schemaVersion: 1,
        enabledModules: bootedIds,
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

      const rolledBackProfile: RuntimeAssemblyProfile = runtimeAssemblyProfileSchema.parse({
        schemaVersion: 1,
        enabledModules: fallbackBootedIds,
        activatedPacks: baseProfile.activatedPacks,
        ...(baseProfile.lastKnownGood === undefined ? {} : { lastKnownGood: baseProfile.lastKnownGood }),
        lastBootRollback: rollbackRecord,
        updatedAt: rolledBackAt,
      })

      return await finalizeHost(fallbackAttempt, rolledBackProfile, true, rollbackRecord)
    }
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

  async shutdown(): Promise<void> {
    if (this.#shutdownCompleted) return
    this.#shutdownCompleted = true
    const errors = await shutdownStartedReverse(this.#started)
    this.ports.clear()
    this.events.clear()
    this.outbox.clear()
    if (errors.length === 1) {
      throw errors[0]
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, `ModuleHost shutdown encountered ${errors.length} errors`)
    }
  }
}
