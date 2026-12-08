import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import {
  MODULE_LAYER_MAP,
  isClinMeshModuleId,
  type ClinMeshModuleId,
  type ModuleLayer,
} from './module-catalog.ts'

declare const IN_TRANSACTION_HOOK_PAYLOAD: unique symbol

/** 同事务钩子令牌；声明唯一标识与所属发布模块，供静态门禁与运行期注册表共同校验。 */
export interface InTransactionHookToken<Payload = unknown> {
  readonly id: string
  readonly publisherModuleId: ClinMeshModuleId
  readonly description?: string
  readonly [IN_TRANSACTION_HOOK_PAYLOAD]?: Payload
}

export interface CreateInTransactionHookTokenOptions {
  readonly publisherModuleId: ClinMeshModuleId
  readonly description?: string
}

export interface InTransactionHookOutboxInput {
  readonly dedupKey: string
  readonly kind: string
  readonly payload: unknown
}

export type SyncHookResult<T> = T extends PromiseLike<unknown> ? never : T

/** 钩子运行期可访问的当前命令事务最小视图（结构上由 CommandTransaction 实现，避免内核文件环依赖）。 */
export interface InTransactionHookTransactionView {
  readonly fhir: FhirRepository
  enqueue(input: InTransactionHookOutboxInput): void
  onCommit(callback: () => void): void
  publishHook<Payload>(token: InTransactionHookToken<Payload>, payload: NoInfer<Payload>): void
}

export interface InTransactionHookContext {
  readonly database: ClinMeshDatabase
  readonly transaction?: InTransactionHookTransactionView
}

export type InTransactionHookHandler<Payload = unknown, Result = void> = (
  payload: Payload,
  context: InTransactionHookContext,
) => SyncHookResult<Result>

export interface ModuleHookDeclaration {
  readonly id: ClinMeshModuleId
  readonly layer?: ModuleLayer
  readonly publishesHooks?: readonly InTransactionHookToken<unknown>[]
  readonly subscribesHooks?: readonly InTransactionHookToken<unknown>[]
}

export interface RegisterInTransactionHookOptions<Payload, Result = void> {
  readonly subscriberModuleId: ClinMeshModuleId
  readonly handler: InTransactionHookHandler<Payload, Result>
}

export interface PublishInTransactionHookOptions {
  readonly publisherModuleId?: ClinMeshModuleId
  readonly transaction?: InTransactionHookTransactionView
}

export interface InTransactionHookRegistrationMetadata {
  readonly hookId: string
  readonly publisherModuleId: ClinMeshModuleId
  readonly subscriberModuleId: ClinMeshModuleId
  readonly subscriberLayer: ModuleLayer
}

export interface InTransactionHookEdge {
  readonly publisherModuleId: ClinMeshModuleId
  readonly subscriberModuleId: ClinMeshModuleId
}

export type InTransactionHookErrorCode =
  | 'INVALID_HOOK_TOKEN'
  | 'UNKNOWN_MODULE'
  | 'LAYER_MISMATCH'
  | 'PUBLISHER_MISMATCH'
  | 'SUBSCRIBER_MISMATCH'
  | 'DUPLICATE_MODULE_DECLARATION'
  | 'DUPLICATE_HOOK_DECLARATION'
  | 'HOOK_NOT_DECLARED_FOR_PUBLISH'
  | 'HOOK_NOT_DECLARED_FOR_SUBSCRIBE'
  | 'HOOK_DIRECTION_VIOLATION'
  | 'HOOK_SAME_LAYER_CYCLE'
  | 'HOOK_REENTRY_CYCLE'
  | 'OUTSIDE_TRANSACTION'
  | 'IN_TRANSACTION_HOOK_COMMAND_REENTRY_FORBIDDEN'
  | 'ASYNC_HOOK_FORBIDDEN'

export interface InTransactionHookErrorDetails {
  readonly hookId?: string
  readonly publisherModuleId?: string
  readonly subscriberModuleId?: string
  readonly operation?: string
  readonly cycle?: readonly ClinMeshModuleId[]
}

export class InTransactionHookError extends Error {
  readonly code: InTransactionHookErrorCode
  readonly hookId?: string
  readonly publisherModuleId?: string
  readonly subscriberModuleId?: string
  readonly operation?: string
  readonly cycle?: readonly ClinMeshModuleId[]

  constructor(
    code: InTransactionHookErrorCode,
    message: string,
    details: InTransactionHookErrorDetails = {},
  ) {
    super(message)
    this.name = 'InTransactionHookError'
    this.code = code
    if (details.hookId !== undefined) this.hookId = details.hookId
    if (details.publisherModuleId !== undefined) this.publisherModuleId = details.publisherModuleId
    if (details.subscriberModuleId !== undefined) this.subscriberModuleId = details.subscriberModuleId
    if (details.operation !== undefined) this.operation = details.operation
    if (details.cycle !== undefined) this.cycle = details.cycle
  }
}

export function createInTransactionHookToken<Payload>(
  id: string,
  options: CreateInTransactionHookTokenOptions,
): InTransactionHookToken<Payload> {
  const trimmed = id.trim()
  if (trimmed.length === 0) {
    throw new InTransactionHookError(
      'INVALID_HOOK_TOKEN',
      'InTransactionHookToken id must be a non-empty string',
      { hookId: id },
    )
  }
  if (!isClinMeshModuleId(options.publisherModuleId)) {
    throw new InTransactionHookError(
      'UNKNOWN_MODULE',
      `Unknown publisher module id "${String(options.publisherModuleId)}" for hook "${trimmed}"`,
      { hookId: trimmed, publisherModuleId: String(options.publisherModuleId) },
    )
  }
  return Object.freeze({
    id: trimmed,
    publisherModuleId: options.publisherModuleId,
    ...(options.description === undefined ? {} : { description: options.description }),
  }) as InTransactionHookToken<Payload>
}

export interface HookDirectionValidationResult {
  readonly ok: boolean
  readonly publisherLayer: ModuleLayer
  readonly subscriberLayer: ModuleLayer
}

/** 校验同事务钩子订阅方向：订阅方层级不得低于发布方（允许低层→高层与同层→同层，禁止高层→低层）。 */
export function validateInTransactionHookDirection(
  publisherModuleId: ClinMeshModuleId,
  subscriberModuleId: ClinMeshModuleId,
): HookDirectionValidationResult {
  const publisherLayer = MODULE_LAYER_MAP[publisherModuleId]
  const subscriberLayer = MODULE_LAYER_MAP[subscriberModuleId]
  return {
    ok: subscriberLayer >= publisherLayer,
    publisherLayer,
    subscriberLayer,
  }
}

export interface SameLayerHookCycle {
  readonly layer: ModuleLayer
  readonly cycle: readonly ClinMeshModuleId[]
}

function traceCycleInComponent(
  start: ClinMeshModuleId,
  component: ReadonlySet<ClinMeshModuleId>,
  graph: ReadonlyMap<ClinMeshModuleId, ReadonlySet<ClinMeshModuleId>>,
): ClinMeshModuleId[] {
  const path: ClinMeshModuleId[] = []
  const pathIndex = new Map<ClinMeshModuleId, number>()

  const dfs = (node: ClinMeshModuleId): ClinMeshModuleId[] | undefined => {
    pathIndex.set(node, path.length)
    path.push(node)

    const neighbors = [...(graph.get(node) ?? [])]
      .filter(neighbor => component.has(neighbor))
      .toSorted()

    for (const neighbor of neighbors) {
      const seenAt = pathIndex.get(neighbor)
      if (seenAt !== undefined) {
        return [...path.slice(seenAt), neighbor]
      }
      const found = dfs(neighbor)
      if (found !== undefined) return found
    }

    path.pop()
    pathIndex.delete(node)
    return undefined
  }

  return dfs(start) ?? [...component].toSorted()
}

/** 检测同层模块间同事务钩子订阅关系中的所有环（含自环与多节点环），供静态门禁与运行期共用。 */
export function findSameLayerHookCycles(
  edges: readonly InTransactionHookEdge[],
): SameLayerHookCycle[] {
  const graphsByLayer = new Map<ModuleLayer, Map<ClinMeshModuleId, Set<ClinMeshModuleId>>>()
  for (const edge of edges) {
    const pubLayer = MODULE_LAYER_MAP[edge.publisherModuleId]
    const subLayer = MODULE_LAYER_MAP[edge.subscriberModuleId]
    if (pubLayer !== subLayer) continue
    let layerGraph = graphsByLayer.get(pubLayer)
    if (layerGraph === undefined) {
      layerGraph = new Map<ClinMeshModuleId, Set<ClinMeshModuleId>>()
      graphsByLayer.set(pubLayer, layerGraph)
    }
    const targets = layerGraph.get(edge.publisherModuleId)
    if (targets !== undefined) {
      targets.add(edge.subscriberModuleId)
    } else {
      layerGraph.set(edge.publisherModuleId, new Set([edge.subscriberModuleId]))
    }
  }

  const cycles: SameLayerHookCycle[] = []
  const layers = [...graphsByLayer.keys()].toSorted((a, b) => a - b)

  for (const layer of layers) {
    const graph = graphsByLayer.get(layer)!
    const indexMap = new Map<ClinMeshModuleId, number>()
    const lowLink = new Map<ClinMeshModuleId, number>()
    const onStack = new Set<ClinMeshModuleId>()
    const stack: ClinMeshModuleId[] = []
    let currentIndex = 0

    const allNodes = new Set<ClinMeshModuleId>()
    for (const [node, neighbors] of graph) {
      allNodes.add(node)
      for (const neighbor of neighbors) allNodes.add(neighbor)
    }

    const strongConnect = (node: ClinMeshModuleId): void => {
      indexMap.set(node, currentIndex)
      lowLink.set(node, currentIndex)
      currentIndex += 1
      stack.push(node)
      onStack.add(node)

      const neighbors = [...(graph.get(node) ?? [])].toSorted()
      for (const neighbor of neighbors) {
        if (!indexMap.has(neighbor)) {
          strongConnect(neighbor)
          lowLink.set(node, Math.min(lowLink.get(node)!, lowLink.get(neighbor)!))
        } else if (onStack.has(neighbor)) {
          lowLink.set(node, Math.min(lowLink.get(node)!, indexMap.get(neighbor)!))
        }
      }

      if (lowLink.get(node) === indexMap.get(node)) {
        const component: ClinMeshModuleId[] = []
        while (stack.length > 0) {
          const member = stack.pop()!
          onStack.delete(member)
          component.push(member)
          if (member === node) break
        }

        if (component.length > 1) {
          const componentSet = new Set(component)
          const start = [...component].toSorted()[0]!
          cycles.push({
            layer,
            cycle: traceCycleInComponent(start, componentSet, graph),
          })
        } else if (component.length === 1) {
          const single = component[0]!
          if (graph.get(single)?.has(single) === true) {
            cycles.push({
              layer,
              cycle: [single, single],
            })
          }
        }
      }
    }

    for (const node of [...allNodes].toSorted()) {
      if (!indexMap.has(node)) {
        strongConnect(node)
      }
    }
  }

  return cycles
}

/** 按数据库实例追踪正在执行的同事务钩子深度；无活跃钩子时走零分配整型快路径。 */
const activeHookDepthByDatabase = new WeakMap<ClinMeshDatabase, number>()
let totalActiveHookExecutions = 0

function enterInTransactionHookExecution(database: ClinMeshDatabase): void {
  totalActiveHookExecutions += 1
  activeHookDepthByDatabase.set(database, (activeHookDepthByDatabase.get(database) ?? 0) + 1)
}

function leaveInTransactionHookExecution(database: ClinMeshDatabase): void {
  totalActiveHookExecutions = Math.max(0, totalActiveHookExecutions - 1)
  const next = (activeHookDepthByDatabase.get(database) ?? 1) - 1
  if (next <= 0) {
    activeHookDepthByDatabase.delete(database)
  } else {
    activeHookDepthByDatabase.set(database, next)
  }
}

export function isInTransactionHookExecuting(database: ClinMeshDatabase): boolean {
  if (totalActiveHookExecutions === 0) return false
  return (activeHookDepthByDatabase.get(database) ?? 0) > 0
}

export function assertNotReenteringFromInTransactionHook(
  database: ClinMeshDatabase,
  operation: string,
  extraExecutingFlag = false,
): void {
  if (extraExecutingFlag || isInTransactionHookExecuting(database)) {
    throw new InTransactionHookError(
      'IN_TRANSACTION_HOOK_COMMAND_REENTRY_FORBIDDEN',
      `Cannot reenter CommandExecutor ("${operation}") while an in-transaction hook is executing; write directly within the caller's active SQLite transaction instead`,
      { operation },
    )
  }
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function'
  )
}

interface RegisteredHookEntry {
  readonly registrationId: number
  readonly hookId: string
  readonly publisherModuleId: ClinMeshModuleId
  readonly subscriberModuleId: ClinMeshModuleId
  readonly subscriberLayer: ModuleLayer
  readonly handler: InTransactionHookHandler<unknown, unknown>
  active: boolean
}

function compareRegisteredEntries(left: RegisteredHookEntry, right: RegisteredHookEntry): number {
  if (left.subscriberLayer !== right.subscriberLayer) {
    return left.subscriberLayer - right.subscriberLayer
  }
  const byModule = left.subscriberModuleId.localeCompare(right.subscriberModuleId)
  if (byModule !== 0) return byModule
  return left.registrationId - right.registrationId
}

export interface InTransactionHookRegistryOptions {
  readonly database: ClinMeshDatabase
  readonly declarations?: readonly ModuleHookDeclaration[]
}

/**
 * 内核同事务钩子注册表：
 * 1. 所有钩子在调用方命令的同一 SQLite 事务内同步执行，抛错立即传播并触发整事务回滚；
 * 2. 运行期执行与静态门禁完全一致的声明完整性、跨层方向（仅低→高或同层）与同层无环校验；
 * 3. 执行钩子期间通过数据库级活跃深度守卫禁止重入 CommandExecutor。
 */
export class InTransactionHookRegistry {
  readonly database: ClinMeshDatabase
  readonly #declaredModules = new Set<ClinMeshModuleId>()
  readonly #declaredPublishedTokens = new Map<string, InTransactionHookToken<unknown>>()
  readonly #declaredSubscribesByModule = new Map<ClinMeshModuleId, Map<string, InTransactionHookToken<unknown>>>()
  readonly #registrationsByHookId = new Map<string, readonly RegisteredHookEntry[]>()
  readonly #activeHookIds = new Set<string>()
  #nextRegistrationId = 0
  #activeExecutionDepth = 0

  constructor(options: InTransactionHookRegistryOptions) {
    this.database = options.database
    if (options.declarations !== undefined) {
      this.declareModules(options.declarations)
    }
  }

  get isExecuting(): boolean {
    return this.#activeExecutionDepth > 0
  }

  hasModuleDeclaration(moduleId: ClinMeshModuleId): boolean {
    return this.#declaredModules.has(moduleId)
  }

  declareModules(declarations: readonly ModuleHookDeclaration[]): void {
    for (const declaration of declarations) {
      this.declareModule(declaration)
    }
  }

  declareModule(declaration: ModuleHookDeclaration): void {
    if (!isClinMeshModuleId(declaration.id)) {
      throw new InTransactionHookError(
        'UNKNOWN_MODULE',
        `Unknown module id "${String(declaration.id)}" in hook declaration`,
        { publisherModuleId: String(declaration.id) },
      )
    }
    const moduleId = declaration.id
    const canonicalLayer = MODULE_LAYER_MAP[moduleId]
    if (declaration.layer !== undefined && declaration.layer !== canonicalLayer) {
      throw new InTransactionHookError(
        'LAYER_MISMATCH',
        `Module "${moduleId}" declares layer L${declaration.layer}, expected canonical layer L${canonicalLayer}`,
        { publisherModuleId: moduleId },
      )
    }
    if (this.#declaredModules.has(moduleId)) {
      throw new InTransactionHookError(
        'DUPLICATE_MODULE_DECLARATION',
        `Hook declarations for module "${moduleId}" are already registered`,
        { publisherModuleId: moduleId },
      )
    }

    const publishedTokens = declaration.publishesHooks ?? []
    const subscribedTokens = declaration.subscribesHooks ?? []
    const localPublishedTokens = new Map<string, InTransactionHookToken<unknown>>()
    const localSubscribedMap = new Map<string, InTransactionHookToken<unknown>>()

    for (const token of publishedTokens) {
      this.#assertValidToken(token)
      if (token.publisherModuleId !== moduleId) {
        throw new InTransactionHookError(
          'PUBLISHER_MISMATCH',
          `Module "${moduleId}" cannot declare publishesHooks for "${token.id}" whose publisherModuleId is "${token.publisherModuleId}"`,
          {
            hookId: token.id,
            publisherModuleId: token.publisherModuleId,
            subscriberModuleId: moduleId,
          },
        )
      }
      if (localPublishedTokens.has(token.id) || this.#declaredPublishedTokens.has(token.id)) {
        throw new InTransactionHookError(
          'DUPLICATE_HOOK_DECLARATION',
          `In-transaction hook "${token.id}" is declared more than once in publishesHooks`,
          { hookId: token.id, publisherModuleId: moduleId },
        )
      }
      localPublishedTokens.set(token.id, token)
    }

    const tentativeSameLayerEdges = this.#collectSameLayerEdges()

    for (const token of subscribedTokens) {
      this.#assertValidToken(token)
      if (localSubscribedMap.has(token.id)) {
        throw new InTransactionHookError(
          'DUPLICATE_HOOK_DECLARATION',
          `Module "${moduleId}" declares subscribesHooks for "${token.id}" more than once`,
          {
            hookId: token.id,
            publisherModuleId: token.publisherModuleId,
            subscriberModuleId: moduleId,
          },
        )
      }
      const existingPublished = localPublishedTokens.get(token.id) ?? this.#declaredPublishedTokens.get(token.id)
      if (existingPublished !== undefined && existingPublished.publisherModuleId !== token.publisherModuleId) {
        throw new InTransactionHookError(
          'PUBLISHER_MISMATCH',
          `Hook "${token.id}" token publisherModuleId "${token.publisherModuleId}" does not match declared publisher "${existingPublished.publisherModuleId}"`,
          {
            hookId: token.id,
            publisherModuleId: token.publisherModuleId,
            subscriberModuleId: moduleId,
          },
        )
      }

      this.#assertDirectionAllowed(token, moduleId)

      if (MODULE_LAYER_MAP[token.publisherModuleId] === canonicalLayer) {
        tentativeSameLayerEdges.push({
          publisherModuleId: token.publisherModuleId,
          subscriberModuleId: moduleId,
        })
      }
      localSubscribedMap.set(token.id, token)
    }

    const cycles = findSameLayerHookCycles(tentativeSameLayerEdges)
    if (cycles.length > 0) {
      const first = cycles[0]!
      throw new InTransactionHookError(
        'HOOK_SAME_LAYER_CYCLE',
        `Same-layer L${first.layer} in-transaction hook cycle detected: ${first.cycle.join(' -> ')}`,
        {
          subscriberModuleId: moduleId,
          cycle: first.cycle,
        },
      )
    }

    // 全部校验通过后再原子写入内部声明表，避免失败留下半套状态。
    this.#declaredModules.add(moduleId)
    this.#declaredSubscribesByModule.set(moduleId, localSubscribedMap)
    for (const token of localPublishedTokens.values()) {
      this.#declaredPublishedTokens.set(token.id, token)
    }
  }

  /** 校验当前全部已声明订阅方的目标钩子均已被对应发布方在 publishesHooks 中声明。 */
  validateDeclarations(): void {
    for (const [subscriberModuleId, subscribedMap] of this.#declaredSubscribesByModule) {
      for (const token of subscribedMap.values()) {
        this.#assertPublishedHookDeclared(token, 'validate', subscriberModuleId)
      }
    }
  }

  register<Payload, Result = void>(
    token: InTransactionHookToken<Payload>,
    options: RegisterInTransactionHookOptions<NoInfer<Payload>, Result>,
  ): () => void {
    this.#assertValidToken(token)
    const { subscriberModuleId, handler } = options
    if (!isClinMeshModuleId(subscriberModuleId)) {
      throw new InTransactionHookError(
        'UNKNOWN_MODULE',
        `Unknown subscriber module id "${String(subscriberModuleId)}" for hook "${token.id}"`,
        {
          hookId: token.id,
          publisherModuleId: token.publisherModuleId,
          subscriberModuleId: String(subscriberModuleId),
        },
      )
    }

    // 1. 方向约束（允许低→高与同层，禁止高→低）
    this.#assertDirectionAllowed(token, subscriberModuleId)

    // 2. 同层无环约束（含自环与多节点环）
    const publisherLayer = MODULE_LAYER_MAP[token.publisherModuleId]
    const subscriberLayer = MODULE_LAYER_MAP[subscriberModuleId]
    if (publisherLayer === subscriberLayer) {
      const edges = this.#collectSameLayerEdges()
      edges.push({
        publisherModuleId: token.publisherModuleId,
        subscriberModuleId,
      })
      const cycles = findSameLayerHookCycles(edges)
      if (cycles.length > 0) {
        const first = cycles[0]!
        throw new InTransactionHookError(
          'HOOK_SAME_LAYER_CYCLE',
          `Same-layer L${first.layer} in-transaction hook cycle detected when registering "${token.id}": ${first.cycle.join(' -> ')}`,
          {
            hookId: token.id,
            publisherModuleId: token.publisherModuleId,
            subscriberModuleId,
            cycle: first.cycle,
          },
        )
      }
    }

    // 3. 发布声明校验
    this.#assertPublishedHookDeclared(token, 'register', subscriberModuleId)

    // 4. 订阅声明校验
    const subscribedToken = this.#declaredSubscribesByModule.get(subscriberModuleId)?.get(token.id)
    if (subscribedToken === undefined) {
      throw new InTransactionHookError(
        'HOOK_NOT_DECLARED_FOR_SUBSCRIBE',
        `Module "${subscriberModuleId}" cannot register handler for hook "${token.id}" without declaring it in subscribesHooks`,
        {
          hookId: token.id,
          publisherModuleId: token.publisherModuleId,
          subscriberModuleId,
        },
      )
    }
    if (subscribedToken.publisherModuleId !== token.publisherModuleId) {
      throw new InTransactionHookError(
        'PUBLISHER_MISMATCH',
        `Subscriber "${subscriberModuleId}" declared hook "${token.id}" with publisher "${subscribedToken.publisherModuleId}", not "${token.publisherModuleId}"`,
        {
          hookId: token.id,
          publisherModuleId: token.publisherModuleId,
          subscriberModuleId,
        },
      )
    }

    this.#nextRegistrationId += 1
    const entry: RegisteredHookEntry = {
      registrationId: this.#nextRegistrationId,
      hookId: token.id,
      publisherModuleId: token.publisherModuleId,
      subscriberModuleId,
      subscriberLayer,
      handler: handler as InTransactionHookHandler<unknown, unknown>,
      active: true,
    }

    // 写时拷贝并按确定性顺序（层级升序、模块名升序、注册序升序）固化，发布热路径零排序零拷贝。
    const existing = this.#registrationsByHookId.get(token.id) ?? []
    const next = [...existing, entry].toSorted(compareRegisteredEntries)
    this.#registrationsByHookId.set(token.id, next)

    return () => {
      entry.active = false
      const current = this.#registrationsByHookId.get(token.id)
      if (current === undefined) return
      const filtered = current.filter(item => item.registrationId !== entry.registrationId)
      if (filtered.length === 0) {
        this.#registrationsByHookId.delete(token.id)
      } else if (filtered.length !== current.length) {
        this.#registrationsByHookId.set(token.id, filtered)
      }
    }
  }

  publish<Payload>(
    token: InTransactionHookToken<Payload>,
    payload: NoInfer<Payload>,
    options?: PublishInTransactionHookOptions,
  ): number {
    this.#assertValidToken(token)
    if (!this.database.driver.inTransaction) {
      throw new InTransactionHookError(
        'OUTSIDE_TRANSACTION',
        `Cannot publish in-transaction hook "${token.id}" outside an active SQLite transaction`,
        {
          hookId: token.id,
          publisherModuleId: token.publisherModuleId,
        },
      )
    }
    if (options?.publisherModuleId !== undefined && options.publisherModuleId !== token.publisherModuleId) {
      throw new InTransactionHookError(
        'PUBLISHER_MISMATCH',
        `Module "${options.publisherModuleId}" cannot publish hook "${token.id}" owned by "${token.publisherModuleId}"`,
        {
          hookId: token.id,
          publisherModuleId: options.publisherModuleId,
        },
      )
    }
    this.#assertPublishedHookDeclared(token, 'publish')
    if (this.#activeHookIds.has(token.id)) {
      throw new InTransactionHookError(
        'HOOK_REENTRY_CYCLE',
        `Reentrant publish of active in-transaction hook "${token.id}" is forbidden`,
        {
          hookId: token.id,
          publisherModuleId: token.publisherModuleId,
        },
      )
    }

    const entries = this.#registrationsByHookId.get(token.id)
    if (entries === undefined || entries.length === 0) {
      return 0
    }

    const hookContext: InTransactionHookContext = Object.freeze({
      database: this.database,
      ...(options?.transaction === undefined ? {} : { transaction: options.transaction }),
    })

    enterInTransactionHookExecution(this.database)
    this.#activeExecutionDepth += 1
    this.#activeHookIds.add(token.id)
    try {
      let invokedCount = 0
      for (const entry of entries) {
        if (!entry.active) continue
        invokedCount += 1
        const result: unknown = entry.handler(payload, hookContext)
        if (isThenable(result)) {
          try {
            void (result as PromiseLike<unknown>).then(undefined, () => undefined)
          } catch {
            // Ignore malformed custom thenables while preserving ASYNC_HOOK_FORBIDDEN.
          }
          throw new InTransactionHookError(
            'ASYNC_HOOK_FORBIDDEN',
            `In-transaction hook "${token.id}" subscriber "${entry.subscriberModuleId}" returned a Promise/thenable; hooks must be synchronous`,
            {
              hookId: token.id,
              publisherModuleId: token.publisherModuleId,
              subscriberModuleId: entry.subscriberModuleId,
            },
          )
        }
      }
      return invokedCount
    } finally {
      this.#activeHookIds.delete(token.id)
      this.#activeExecutionDepth -= 1
      leaveInTransactionHookExecution(this.database)
    }
  }

  unregisterByModule(subscriberModuleId: ClinMeshModuleId): number {
    let removed = 0
    for (const [hookId, entries] of this.#registrationsByHookId) {
      const next: RegisteredHookEntry[] = []
      for (const entry of entries) {
        if (entry.subscriberModuleId === subscriberModuleId) {
          entry.active = false
          removed += 1
        } else {
          next.push(entry)
        }
      }
      if (next.length === 0) {
        this.#registrationsByHookId.delete(hookId)
      } else if (next.length !== entries.length) {
        this.#registrationsByHookId.set(hookId, next)
      }
    }
    return removed
  }

  /** 移除指定模块的钩子发布／订阅声明，并清理与其关联的残留监听条目。 */
  undeclareModule(moduleId: ClinMeshModuleId): boolean {
    if (!this.#declaredModules.has(moduleId)) {
      return false
    }
    for (const [hookId, entries] of this.#registrationsByHookId) {
      const next: RegisteredHookEntry[] = []
      for (const entry of entries) {
        if (entry.subscriberModuleId === moduleId || entry.publisherModuleId === moduleId) {
          entry.active = false
        } else {
          next.push(entry)
        }
      }
      if (next.length === 0) {
        this.#registrationsByHookId.delete(hookId)
      } else if (next.length !== entries.length) {
        this.#registrationsByHookId.set(hookId, next)
      }
    }
    this.#declaredModules.delete(moduleId)
    this.#declaredSubscribesByModule.delete(moduleId)
    for (const [hookId, token] of this.#declaredPublishedTokens) {
      if (token.publisherModuleId === moduleId) {
        this.#declaredPublishedTokens.delete(hookId)
      }
    }
    return true
  }

  listenerCount(tokenOrId?: InTransactionHookToken<unknown> | string): number {
    if (tokenOrId !== undefined) {
      const hookId = typeof tokenOrId === 'string' ? tokenOrId : tokenOrId.id
      return this.#registrationsByHookId.get(hookId)?.length ?? 0
    }
    let total = 0
    for (const entries of this.#registrationsByHookId.values()) {
      total += entries.length
    }
    return total
  }

  listRegistrations(): InTransactionHookRegistrationMetadata[] {
    const result: InTransactionHookRegistrationMetadata[] = []
    for (const entries of this.#registrationsByHookId.values()) {
      for (const entry of entries) {
        result.push({
          hookId: entry.hookId,
          publisherModuleId: entry.publisherModuleId,
          subscriberModuleId: entry.subscriberModuleId,
          subscriberLayer: entry.subscriberLayer,
        })
      }
    }
    return result.toSorted((left, right) => {
      const byHook = left.hookId.localeCompare(right.hookId)
      if (byHook !== 0) return byHook
      if (left.subscriberLayer !== right.subscriberLayer) {
        return left.subscriberLayer - right.subscriberLayer
      }
      return left.subscriberModuleId.localeCompare(right.subscriberModuleId)
    })
  }

  clear(): void {
    for (const entries of this.#registrationsByHookId.values()) {
      for (const entry of entries) {
        entry.active = false
      }
    }
    this.#declaredModules.clear()
    this.#declaredPublishedTokens.clear()
    this.#declaredSubscribesByModule.clear()
    this.#registrationsByHookId.clear()
  }

  #assertPublishedHookDeclared(
    token: InTransactionHookToken<unknown>,
    operation: 'validate' | 'register' | 'publish',
    subscriberModuleId?: ClinMeshModuleId,
  ): void {
    const details: InTransactionHookErrorDetails = {
      hookId: token.id,
      publisherModuleId: token.publisherModuleId,
      ...(subscriberModuleId === undefined ? {} : { subscriberModuleId }),
    }
    const declaredToken = this.#declaredPublishedTokens.get(token.id)
    if (declaredToken === undefined) {
      const message = operation === 'validate'
        ? `Module "${subscriberModuleId}" subscribes to hook "${token.id}", but publisher "${token.publisherModuleId}" has not declared it in publishesHooks`
        : operation === 'register'
          ? `Cannot register subscriber "${subscriberModuleId}" for undeclared hook "${token.id}": module "${token.publisherModuleId}" must declare it in publishesHooks`
          : `Cannot publish undeclared hook "${token.id}": module "${token.publisherModuleId}" must declare it in publishesHooks`
      throw new InTransactionHookError('HOOK_NOT_DECLARED_FOR_PUBLISH', message, details)
    }
    if (declaredToken.publisherModuleId !== token.publisherModuleId) {
      throw new InTransactionHookError(
        'PUBLISHER_MISMATCH',
        `Hook "${token.id}" publisherModuleId "${token.publisherModuleId}" conflicts with declared publisher "${declaredToken.publisherModuleId}"`,
        details,
      )
    }
  }

  #assertValidToken(token: InTransactionHookToken<unknown>): void {
    if (typeof token.id !== 'string' || token.id.trim().length === 0) {
      throw new InTransactionHookError(
        'INVALID_HOOK_TOKEN',
        'InTransactionHookToken id must be a non-empty string',
        { hookId: String(token.id) },
      )
    }
    if (!isClinMeshModuleId(token.publisherModuleId)) {
      throw new InTransactionHookError(
        'UNKNOWN_MODULE',
        `Unknown publisher module id "${String(token.publisherModuleId)}" for hook "${token.id}"`,
        {
          hookId: token.id,
          publisherModuleId: String(token.publisherModuleId),
        },
      )
    }
  }

  #assertDirectionAllowed(
    token: InTransactionHookToken<unknown>,
    subscriberModuleId: ClinMeshModuleId,
  ): void {
    const direction = validateInTransactionHookDirection(token.publisherModuleId, subscriberModuleId)
    if (!direction.ok) {
      throw new InTransactionHookError(
        'HOOK_DIRECTION_VIOLATION',
        `Forbidden higher-to-lower in-transaction hook subscription: module "${subscriberModuleId}" (L${direction.subscriberLayer}) cannot subscribe to hook "${token.id}" published by "${token.publisherModuleId}" (L${direction.publisherLayer})`,
        {
          hookId: token.id,
          publisherModuleId: token.publisherModuleId,
          subscriberModuleId,
        },
      )
    }
  }

  #collectSameLayerEdges(): InTransactionHookEdge[] {
    const edges: InTransactionHookEdge[] = []
    for (const [subscriberModuleId, subscribedMap] of this.#declaredSubscribesByModule) {
      const subLayer = MODULE_LAYER_MAP[subscriberModuleId]
      for (const token of subscribedMap.values()) {
        if (MODULE_LAYER_MAP[token.publisherModuleId] === subLayer) {
          edges.push({
            publisherModuleId: token.publisherModuleId,
            subscriberModuleId,
          })
        }
      }
    }
    return edges
  }
}
