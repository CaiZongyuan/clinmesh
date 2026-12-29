import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { CareTeamSubjectKind } from '@clinmesh/contracts/care-team'
import { clinicalQualityReceiptSchema, type ClinicalQualityReceipt } from '@clinmesh/contracts/clinical-quality'
import { systemRoleCodeSchema, type ActorKind } from '@clinmesh/contracts/his'
import { getHisOperation, isHisOperationPreviewable, listHisOperations } from '@clinmesh/contracts/his-operations'
import type { OperationOwnerModule } from '@clinmesh/contracts/runtime-assembly'
import { isSupportedResourceType } from '../fhir/capabilities.ts'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import {
  type FhirRepository,
  FhirRepositoryError,
  type RepositoryContext,
} from '../infrastructure/sqlite/fhir-repository.ts'
import { WorkspaceRepository } from '../infrastructure/sqlite/workspace-repository.ts'
import { VirtualBusinessClock, createBusinessClock, type BusinessClock } from './business-clock.ts'
import {
  InTransactionHookError,
  InTransactionHookRegistry,
  assertNotReenteringFromInTransactionHook,
  type InTransactionHookToken,
  type InTransactionHookTransactionView,
} from './in-transaction-hooks.ts'
import type { ClinMeshTelemetry, CommandSpanOutcome } from './telemetry.ts'

export type SyncTransactionResult<T> = T extends PromiseLike<unknown> ? never : T

export interface SystemActorScope {
  readonly patientId?: string | undefined
  readonly subjectKind?: CareTeamSubjectKind | undefined
  readonly subjectId?: string | undefined
  readonly requestId?: string | undefined
}

export interface ActorContext extends RepositoryContext {
  actorId: string
  actorKind?: ActorKind | undefined
  agentGrantId?: string
  agentGrantPurpose?: 'assist' | 'evaluation' | undefined
  autoProposalId?: string | undefined
  delegatedSessionId?: string | null | undefined
  delegatingActorId?: string | null | undefined
  locationId?: string
  organizationId?: string
  practitionerId?: string
  practitionerRoleId?: string
  roleCode: string
  scenarioRunId: string
  systemScope?: SystemActorScope | undefined
}

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function'
  )
}

const ASYNC_COMMAND_TRANSACTION_ERROR_MESSAGE =
  'CommandExecutor.runInTransaction requires a synchronous callback; Promise/thenable return values are forbidden'
const ASYNC_SILENT_PREVIEW_ERROR_MESSAGE =
  'CommandExecutor.runSilentPreview requires a synchronous callback; Promise/thenable return values are forbidden'
const ASYNC_BEFORE_COMMIT_ERROR_MESSAGE =
  'beforeCommit hook must be synchronous; Promise/thenable return values are forbidden'

export function resolveActorKind(context: Pick<ActorContext, 'actorKind'>): ActorKind {
  return context.actorKind ?? 'human'
}

const actorIdentifierSystem = 'https://caizongyuan.github.io/clinmesh/identifier/actor'
const agentGrantExtensionUrl = 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/agent-grant-id'
const practitionerIdentifierSystem = 'https://caizongyuan.github.io/clinmesh/identifier/practitioner'
const practitionerRoleSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/practitioner-role'
const systemRoleSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/system-role'

function authenticatedActorAgent(context: ActorContext) {
  return {
    type: { text: 'Authenticated actor' },
    who: {
      identifier: {
        system: actorIdentifierSystem,
        value: context.actorId,
      },
    },
    ...(context.agentGrantId === undefined
      ? {}
      : {
          extension: [{
            url: agentGrantExtensionUrl,
            valueString: context.agentGrantId,
          }],
        }),
  }
}

function actingPractitionerRole(context: ActorContext) {
  return {
    ...(context.practitionerRoleId === undefined
      ? {}
      : {
          coding: [{
            code: context.practitionerRoleId,
            display: context.roleCode,
            system: practitionerRoleSystem,
          }],
        }),
    text: context.roleCode,
  }
}

function nonPractitionerActorRole(context: ActorContext) {
  if (resolveActorKind(context) === 'system' || systemRoleCodeSchema.safeParse(context.roleCode).success) {
    return {
      coding: [{
        code: context.roleCode,
        display: context.roleCode,
        system: systemRoleSystem,
      }],
      text: context.roleCode,
    }
  }
  return { text: context.roleCode }
}

export function provenanceAgents(
  context: ActorContext,
  responsibility: string,
  options?: { readonly draftingAgentActorIds?: readonly string[] | undefined },
) {
  const baseAgents = context.practitionerId === undefined
    ? [{
        ...authenticatedActorAgent(context),
        role: [nonPractitionerActorRole(context), { text: responsibility }],
        ...(context.organizationId === undefined
          ? {}
          : { onBehalfOf: { reference: `Organization/${context.organizationId}` } }),
      }]
    : [
        authenticatedActorAgent(context),
        {
          type: { text: 'Acting practitioner' },
          role: [actingPractitionerRole(context), { text: responsibility }],
          who: { reference: `Practitioner/${context.practitionerId}` },
          ...(context.organizationId === undefined
            ? {}
            : { onBehalfOf: { reference: `Organization/${context.organizationId}` } }),
        },
      ]
  const uniqueDraftingAgents = [...new Set(
    (options?.draftingAgentActorIds ?? [])
      .map(id => id.trim())
      .filter(id => id.length > 0 && id !== context.actorId),
  )]
  if (uniqueDraftingAgents.length === 0) return baseAgents
  return [
    ...baseAgents,
    ...uniqueDraftingAgents.map(agentActorId => ({
      type: { text: 'Drafting agent' },
      role: [{ text: 'Drafting agent' }],
      who: {
        identifier: {
          system: actorIdentifierSystem,
          value: agentActorId,
        },
      },
    })),
  ]
}

export interface CommandEffect {
  kind: 'created' | 'updated'
  reference: string
  versionId: string
}

export interface CommandHandlerResult<Data> {
  /** 本次放行的非红线临床质控警示与越权理由；写入回执、AuditEvent 与 Action Trace 引用。 */
  clinicalQuality?: ClinicalQualityReceipt | undefined
  data: Data
  effects: CommandEffect[]
  warnings?: string[]
}

export interface CommandResponse<Data> extends CommandHandlerResult<Data> {
  auditId: string
  requestId: string
  warnings: string[]
}

export interface CommandBeforeCommitContext<Data = unknown> {
  readonly operation: string
  readonly response: CommandResponse<Data>
  readonly transaction: CommandTransaction
}

export type CommandBeforeCommitHook<Data = unknown> = (
  context: CommandBeforeCommitContext<Data>,
) => SyncTransactionResult<void>

export interface OuterTransactionPostCommitSink {
  deferListenerNotification(context: ActorContext, effects: CommandEffect[]): void
  deferOnCommit(callback: () => void): void
  markOutboxEnqueued(): void
}

export interface RunInTransactionOptions {
  readonly beforeCommit?: () => SyncTransactionResult<void>
  readonly auditFailedCommand?: boolean
}

export interface PendingFailedCommandAttempt {
  readonly context: ActorContext
  readonly operation: string
  readonly requestHash: string
  readonly timestamp: string
}

export interface SilentPreviewResult<T> {
  readonly collectedOnCommitCallbacks: readonly (() => void)[]
  readonly result: T
}

export interface CommandReceiptRecoveryQuery {
  readonly actorId: string
  readonly epoch: string
  readonly idempotencyKey: string
  readonly operation: string
  readonly workspaceId: string
}

export interface RecoveredCommandReceipt {
  readonly actorId: string
  readonly agentGrantId?: string
  readonly auditId?: string
  readonly createdAt: string
  readonly delegatedSessionId?: string
  readonly delegatingActorId?: string
  readonly epoch: string
  readonly idempotencyKey: string
  readonly operation: string
  readonly practitionerRoleId?: string
  readonly requestHash: string
  readonly requestId?: string
  readonly response: unknown
  readonly status: 'completed'
  readonly traceId?: string
  readonly updatedAt: string
  readonly workspaceId: string
}

export type CommandReceiptRecoveryResult =
  | { readonly found: true; readonly receipt: RecoveredCommandReceipt }
  | { readonly found: false }

export interface CommandInvocation<Input, Data> {
  authorize?: () => void
  /** 可选提交前钩子：在业务写入与回执／审计写入之后、事务提交之前于同一 SQLite 事务内执行；抛错整事务回滚。 */
  beforeCommit?: CommandBeforeCommitHook<Data>
  /** 可选重放前钩子：在命中既有已提交幂等回执且即将重放返回前于同一事务内校验当前授权与状态；抛错则阻止重放。 */
  beforeReplay?: () => void
  context: ActorContext
  contextRequirement?: 'active' | 'current' | 'known'
  dataSchema: z.ZodType<Data>
  expectedVersions: Record<string, string>
  idempotencyScope?: 'epoch' | 'workspace'
  idempotencyKey: string
  input: Input
  /** 仅用于重放升级前以旧请求哈希写入的已提交回执（新写入始终记录当前 `commandRequestHash`）。 */
  legacyRequestHashes?: readonly string[]
  /** 仅用于将升级前持久回执的 `data` 归一化为当前 `dataSchema`（不修改原库回执记录）。 */
  normalizeReplayData?: (rawData: unknown) => unknown
  mapExpectedVersionConflict?: (error: ExpectedVersionConflictError) => Error
  operation: string
  /** 调用方自行管理外层 SQLite 事务时传入的后置动作暂存句柄；经 `SqliteUnitOfWork`/`CommandExecutor.runInTransaction` 时自动管理。 */
  outerTransaction?: OuterTransactionPostCommitSink
  replay?: 'reject' | 'return'
  /** 静默预演模式：仅允许操作目录中 `previewable: true` 的操作，零回执／审计／轨迹／Outbox 写入，无条件回滚。 */
  silent?: boolean
  /** 非操作目录内部命令可显式声明 FHIR 写入归属模块；目录操作默认自动绑定其 `ownerModule`。 */
  sourceModule?: OperationOwnerModule
  storedResponse?: (response: CommandResponse<Data>) => unknown
}

const OPERATION_OWNER_MODULE_MAP: ReadonlyMap<string, OperationOwnerModule> = new Map(
  listHisOperations().map(operation => [operation.id, operation.ownerModule] as const),
)

interface EnqueueInput {
  dedupKey: string
  kind: string
  payload: unknown
}

export type SystemOperationAuthorizer = (input: {
  readonly actor: ActorContext
  readonly operation: string
}) => void

export interface CommandExecutorOptions {
  authorizeSystemOperation?: SystemOperationAuthorizer
  businessClock?: BusinessClock
  inTransactionHooks?: InTransactionHookRegistry
  now?: () => Date
  onOutboxWakeup?: () => void
  telemetry?: ClinMeshTelemetry
}

interface ReceiptRow {
  request_hash: string
  response_json: string | null
  status: string
}

export class CommandReceiptNotFoundError extends Error {
  readonly code = 'COMMAND_RECEIPT_NOT_FOUND'
  readonly status = 404
}

export class CommandNotPreviewableError extends Error {
  readonly code = 'OPERATION_NOT_PREVIEWABLE'
  readonly operation: string
  readonly status = 422

  constructor(operation: string) {
    super(`Operation "${operation}" is not marked previewable and cannot run in silent preview mode`)
    this.name = 'CommandNotPreviewableError'
    this.operation = operation
  }
}

export class UnmanagedCommandTransactionError extends Error {
  readonly code = 'UNMANAGED_COMMAND_TRANSACTION'

  constructor(operation: string) {
    super(
      `CommandExecutor.execute("${operation}") inside an active SQLite transaction requires SqliteUnitOfWork.runInTransaction, CommandExecutor.runInTransaction, CommandExecutor.runSilentPreview, or an explicit outerTransaction handle`,
    )
    this.name = 'UnmanagedCommandTransactionError'
  }
}

function isMissingAgentGrantColumnError(error: unknown): boolean {
  return error instanceof Error
    && (
      error.message.includes('no column named agent_grant_id')
      || error.message.includes('no such column: agent_grant_id')
    )
}

function isMissingDelegationColumnError(error: unknown): boolean {
  return error instanceof Error
    && (
      error.message.includes('no column named delegating_actor_id')
      || error.message.includes('no such column: delegating_actor_id')
      || error.message.includes('no column named delegated_session_id')
      || error.message.includes('no such column: delegated_session_id')
    )
}

const receiptLookupRowSchema = z.object({
  agent_grant_id: z.string().min(1).nullable(),
  delegated_session_id: z.string().min(1).nullable(),
  delegating_actor_id: z.string().min(1).nullable(),
  response_json: z.string().nullable(),
  status: z.enum(['completed', 'executing']),
})

const recoveryReceiptRowSchema = z.object({
  actor_id: z.string().min(1),
  agent_grant_id: z.string().min(1).nullable(),
  audit_id: z.string().min(1).nullable(),
  created_at: z.string().min(1),
  delegated_session_id: z.string().min(1).nullable(),
  delegating_actor_id: z.string().min(1).nullable(),
  epoch: z.string().min(1),
  idempotency_key: z.string().min(1),
  operation: z.string().min(1),
  practitioner_role_id: z.string().min(1).nullable(),
  request_hash: z.string().min(1),
  request_id: z.string().min(1).nullable(),
  response_json: z.string().nullable(),
  status: z.enum(['ambiguous', 'completed', 'executing', 'failed']),
  trace_id: z.string().min(1).nullable(),
  updated_at: z.string().min(1),
  workspace_id: z.string().min(1),
})

const storedCommandResponseSchema = z.object({
  auditId: z.string().min(1),
  clinicalQuality: clinicalQualityReceiptSchema.optional(),
  data: z.unknown(),
  effects: z.array(z.object({
    kind: z.enum(['created', 'updated']),
    reference: z.string().min(1),
    versionId: z.string().min(1),
  })),
  requestId: z.string().min(1),
  warnings: z.array(z.string()),
})

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalize(entry)]),
  )
}

export function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}

export function computeAuditEntryHash(entry: {
  readonly actorId: string
  readonly agentGrantId?: string | null | undefined
  readonly auditId: string
  readonly delegatedSessionId?: string | null | undefined
  readonly delegatingActorId?: string | null | undefined
  readonly operation: string
  readonly practitionerId?: string | null | undefined
  readonly practitionerRoleId?: string | null | undefined
  readonly previousHash: string
  readonly requestHash: string
  readonly roleCode: string
  readonly sequence: number
  readonly timestamp: string
}): string {
  const agentGrantId = normalizeOptionalString(entry.agentGrantId)
  const delegatingActorId = normalizeOptionalString(entry.delegatingActorId)
  const delegatedSessionId = normalizeOptionalString(entry.delegatedSessionId)
  const practitionerId = normalizeOptionalString(entry.practitionerId)
  const practitionerRoleId = normalizeOptionalString(entry.practitionerRoleId)
  // 审计哈希链仅在委托两列非空时纳入计算，保证无委托信息的新旧记录与历史链逐字节兼容。
  return hashJson({
    actorId: entry.actorId,
    ...(agentGrantId === undefined ? {} : { agentGrantId }),
    auditId: entry.auditId,
    ...(delegatedSessionId === undefined ? {} : { delegatedSessionId }),
    ...(delegatingActorId === undefined ? {} : { delegatingActorId }),
    operation: entry.operation,
    ...(practitionerId === undefined ? {} : { practitionerId }),
    ...(practitionerRoleId === undefined ? {} : { practitionerRoleId }),
    previousHash: entry.previousHash,
    requestHash: entry.requestHash,
    roleCode: entry.roleCode,
    sequence: entry.sequence,
    timestamp: entry.timestamp,
  })
}

export function commandRequestHash(invocation: Pick<CommandInvocation<unknown, unknown>, 'context' | 'expectedVersions' | 'input' | 'operation'>): string {
  const { context } = invocation
  return hashJson({
    actingContext: {
      locationId: context.locationId,
      organizationId: context.organizationId,
      practitionerId: context.practitionerId,
      practitionerRoleId: context.practitionerRoleId,
      roleCode: context.roleCode,
    },
    expectedVersions: invocation.expectedVersions,
    input: invocation.input,
    operation: invocation.operation,
  })
}

export class CommandConflictError extends Error {
  readonly code = 'IDEMPOTENCY_KEY_REUSED'
}

export class ExpectedVersionConflictError extends Error {
  readonly code = 'EXPECTED_VERSION_CONFLICT'
  readonly currentVersion: string | undefined
  readonly expectedVersion: string
  readonly reference: string | undefined

  constructor(
    message: string,
    details: {
      currentVersion?: string
      expectedVersion: string
      reference?: string
    },
  ) {
    super(message)
    this.name = 'ExpectedVersionConflictError'
    this.currentVersion = details.currentVersion
    this.expectedVersion = details.expectedVersion
    this.reference = details.reference
  }
}

export class CommandTransaction implements InTransactionHookTransactionView {
  readonly fhir: FhirRepository
  readonly #context: ActorContext
  readonly #database: ClinMeshDatabase
  readonly #inTransactionHooks: InTransactionHookRegistry | undefined
  readonly #now: () => Date
  readonly #onCommit: ((callback: () => void) => void) | undefined
  readonly #onEnqueue: (() => void) | undefined
  readonly #silent: boolean

  constructor(
    database: ClinMeshDatabase,
    fhir: FhirRepository,
    context: ActorContext,
    now: () => Date,
    onCommit?: (callback: () => void) => void,
    inTransactionHooks?: InTransactionHookRegistry,
    options?: {
      readonly onEnqueue?: () => void
      readonly silent?: boolean
    },
  ) {
    this.#database = database
    this.fhir = fhir
    this.#context = context
    this.#now = now
    this.#onCommit = onCommit
    this.#inTransactionHooks = inTransactionHooks
    this.#onEnqueue = options?.onEnqueue
    this.#silent = options?.silent === true
  }

  onCommit(callback: () => void): void {
    if (this.#onCommit === undefined) {
      throw new Error('CommandTransaction.onCommit requires a CommandExecutor-managed transaction')
    }
    this.#onCommit(callback)
  }

  publishHook<Payload>(token: InTransactionHookToken<Payload>, payload: NoInfer<Payload>): void {
    if (this.#inTransactionHooks === undefined) {
      throw new InTransactionHookError(
        'OUTSIDE_TRANSACTION',
        `CommandTransaction.publishHook("${token.id}") requires a CommandExecutor-managed transaction`,
        {
          hookId: token.id,
          publisherModuleId: token.publisherModuleId,
        },
      )
    }
    this.#inTransactionHooks.publish(token, payload, { transaction: this })
  }

  enqueue(input: EnqueueInput): void {
    if (this.#silent) return
    const now = this.#now().toISOString()
    const payload = JSON.stringify(canonicalize(input.payload))
    this.#database.driver.prepare(`
      INSERT INTO outbox_event (
        workspace_id, epoch, event_id, scenario_run_id, kind, dedup_key,
        payload_json, payload_hash, status, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
    `).run(
      this.#context.workspaceId,
      this.#context.epoch,
      uuidv7(),
      this.#context.scenarioRunId,
      input.kind,
      input.dedupKey,
      payload,
      hashJson(input.payload),
      now,
      now,
      now,
    )
    this.#onEnqueue?.()
  }
}

interface PendingListenerNotification {
  readonly context: ActorContext
  readonly effects: CommandEffect[]
}

const previewReadVersionSchema = z.object({ version: z.number().int().nonnegative() })

interface CommandTransactionScopeFrame {
  fhirProjections?: Map<string, { sequence: number; rows: Record<string, unknown>[] }>
  previewReads?: { readonly version: number; readonly values: Map<object, Map<string, unknown>> }
  pendingFailedAttempt?: PendingFailedCommandAttempt
  readonly callbacks: Array<() => void>
  readonly listenerNotifications: PendingListenerNotification[]
  outboxEnqueued: boolean
  readonly silent: boolean
  readonly silentCollectedCallbacks: Array<() => void>
}

interface ScopedBeforeCommitBinding {
  readonly hook: CommandBeforeCommitHook<unknown>
  readonly operation?: string | undefined
  consumed: boolean
}

export class CommandExecutor {
  readonly #listeners = new Set<(context: ActorContext, effects: CommandEffect[]) => void>()

  subscribe(listener: (context: ActorContext, effects: CommandEffect[]) => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }
  readonly inTransactionHooks: InTransactionHookRegistry
  readonly #authorizeSystemOperation: SystemOperationAuthorizer | undefined
  readonly #businessClock: BusinessClock
  readonly #database: ClinMeshDatabase
  readonly #fhir: FhirRepository
  readonly #now: () => Date
  readonly #onOutboxWakeup: (() => void) | undefined
  readonly #scopeStack: CommandTransactionScopeFrame[] = []
  readonly #scopedBeforeCommit = new AsyncLocalStorage<ScopedBeforeCommitBinding>()
  readonly #telemetry: ClinMeshTelemetry | undefined
  readonly #workspaces: WorkspaceRepository
  #savepointSequence = 0

  constructor(
    database: ClinMeshDatabase,
    fhir: FhirRepository,
    options: CommandExecutorOptions = {},
  ) {
    this.#authorizeSystemOperation = options.authorizeSystemOperation
    this.#businessClock = options.businessClock ?? createBusinessClock({ mode: 'virtual', database })
    if (
      options.inTransactionHooks !== undefined
      && options.inTransactionHooks.database !== database
    ) {
      throw new Error('CommandExecutor received an InTransactionHookRegistry bound to a different database instance')
    }
    this.inTransactionHooks = options.inTransactionHooks ?? new InTransactionHookRegistry({ database })
    this.#database = database
    this.#fhir = fhir
    this.#now = options.now ?? (() => new Date())
    this.#onOutboxWakeup = options.onOutboxWakeup
    this.#telemetry = options.telemetry
    this.#workspaces = new WorkspaceRepository(database)
  }

  get businessClock(): BusinessClock {
    return this.#businessClock
  }

  /** 内核内部：判断当前是否处于由 CommandExecutor 或 SqliteUnitOfWork 托管的事务作用域内。 */
  hasActiveTransactionScope(): boolean {
    return this.#scopeStack.length > 0
  }

  /** 内核内部：判断当前活跃事务作用域是否为静默预演模式。 */
  isInSilentScope(): boolean {
    return this.#scopeStack[this.#scopeStack.length - 1]?.silent === true
  }

  /** 仅在托管静默预演内复用可克隆的只读快照；任意本连接写入或保存点回滚使旧快照失效。 */
  memoizePreviewRead<T>(owner: object, key: string, read: () => T): T {
    const frame = this.#scopeStack[0]
    if (frame?.silent !== true || !this.isInSilentScope() || !this.#database.driver.inTransaction) return read()
    const { version } = previewReadVersionSchema.parse(
      this.#database.driver.prepare('SELECT total_changes() AS version').get(),
    )
    if (frame.previewReads?.version !== version) {
      frame.previewReads = { version, values: new Map() }
    }
    const snapshot = frame.previewReads
    let values = snapshot.values.get(owner)
    if (values === undefined) {
      values = new Map()
      snapshot.values.set(owner, values)
    }
    if (values.has(key)) return structuredClone(values.get(key)) as T
    const result = read()
    if (frame.previewReads === snapshot) values.set(key, structuredClone(result))
    return result
  }

  memoizePreviewFhirHistory(context: RepositoryContext, patientId: string, resourceType: string,
    read: () => Record<string, unknown>[]): Record<string, unknown>[] {
    const frame = this.#scopeStack[0]
    if (!frame?.silent || !this.#database.driver.inTransaction) return read()
    const projections = frame.fhirProjections ??= new Map()
    const key = JSON.stringify([context.workspaceId, context.epoch, patientId, resourceType])
    const sequence = this.#fhir.writeSequence(resourceType)
    const cached = projections.get(key)
    if (cached?.sequence === sequence) return structuredClone(cached.rows)
    const rows = read()
    projections.set(key, { sequence, rows: structuredClone(rows) })
    return rows
  }

  /** 内核内部：为外层事务或嵌套保存点压入后置回调与事件暂存帧。 */
  beginTransactionScope(options: { readonly silent?: boolean } = {}): void {
    const parent = this.#scopeStack[this.#scopeStack.length - 1]
    if (parent?.silent === true && options.silent === false) {
      throw new Error('Cannot open a non-silent transaction scope inside a silent preview transaction')
    }
    this.#scopeStack.push({
      callbacks: [],
      listenerNotifications: [],
      outboxEnqueued: false,
      silent: options.silent === true || parent?.silent === true,
      silentCollectedCallbacks: [],
    })
  }

  /**
   * 内核内部：在 SQLite `COMMIT` 或 `RELEASE SAVEPOINT` 成功后立即弹栈；
   * 嵌套帧合并至父帧暂存，最外层非静默帧返回延后刷出闭包以便与虚拟时钟帧先弹出再顺序刷出。
   */
  detachCommittedTransactionScope(): (() => void) | undefined {
    const frame = this.#scopeStack.pop()
    if (frame === undefined) return undefined
    const parent = this.#scopeStack[this.#scopeStack.length - 1]
    if (frame.silent) {
      if (parent !== undefined && parent.silent) {
        parent.silentCollectedCallbacks.push(...frame.silentCollectedCallbacks)
      }
      return undefined
    }
    if (parent !== undefined) {
      parent.callbacks.push(...frame.callbacks)
      parent.listenerNotifications.push(...frame.listenerNotifications)
      if (frame.outboxEnqueued) {
        parent.outboxEnqueued = true
      }
      return undefined
    }
    return () => {
      this.#flushPostCommit(frame)
    }
  }

  /** 内核内部：在事务或保存点回滚后弹栈并丢弃本帧暂存回调、监听通知与 Outbox 唤醒。 */
  rollbackTransactionScope(): readonly (() => void)[] {
    const root = this.#scopeStack[0]
    if (root !== undefined) {
      delete root.previewReads
      delete root.fhirProjections
    }
    const frame = this.#scopeStack.pop()
    if (frame === undefined) return []
    const parent = this.#scopeStack[this.#scopeStack.length - 1]
    if (!frame.silent && frame.pendingFailedAttempt !== undefined && parent !== undefined && !parent.silent) {
      parent.pendingFailedAttempt = frame.pendingFailedAttempt
    }
    return frame.silent ? frame.silentCollectedCallbacks : []
  }

  /** 内核内部：取出当前顶层事务帧暂存的嵌套失败尝试，供最外层回滚后按需统一登记失败审计。 */
  takePendingFailedAttempt(): PendingFailedCommandAttempt | undefined {
    const frame = this.#scopeStack[this.#scopeStack.length - 1]
    if (frame === undefined) return undefined
    const attempt = frame.pendingFailedAttempt
    delete frame.pendingFailedAttempt
    return attempt
  }

  /** 内核内部：在外层事务已彻底回滚后，经统一失败审计机制持久化单条失败尝试与操作轨迹。 */
  persistFailedAttempt(attempt: PendingFailedCommandAttempt): void {
    this.#recordFailedAttempt(attempt.context, attempt.operation, attempt.requestHash, attempt.timestamp)
  }

  #attachPendingFailedAttempt(attempt: PendingFailedCommandAttempt): void {
    const frame = this.#scopeStack[this.#scopeStack.length - 1]
    if (frame !== undefined && !frame.silent) {
      frame.pendingFailedAttempt = attempt
    }
  }

  #flushPostCommit(frame: CommandTransactionScopeFrame): void {
    for (const callback of frame.callbacks) {
      // Best-effort post-commit hooks cannot turn a committed Command into a failure.
      try {
        callback()
      } catch {
        // Isolate post-commit hook failures so commit completion and remaining hooks succeed.
      }
    }
    const listenerSnapshot = Array.from(this.#listeners)
    for (const notification of frame.listenerNotifications) {
      for (const listener of listenerSnapshot) {
        if (!this.#listeners.has(listener)) continue
        // Best-effort notifications cannot turn a committed Command into a failure.
        try {
          listener(notification.context, notification.effects)
        } catch {
          // Queries recover missed notifications.
        }
      }
    }
    if (frame.outboxEnqueued && this.#onOutboxWakeup !== undefined) {
      try {
        this.#onOutboxWakeup()
      } catch {
        // Best-effort outbox wakeup cannot turn a committed Command into a failure.
      }
    }
  }

  #nextSavepointName(): string {
    this.#savepointSequence += 1
    return `clinmesh_cmd_sp_${this.#savepointSequence}`
  }

  /**
   * 在受命令执行器托管的同步写事务（或嵌套保存点）内执行一组操作，支持可选 `beforeCommit` 钩子；
   * 内部全部嵌套 `execute` 共享外层原子提交／回滚边界，后置回调与事件仅在最外层提交后触发。
   */
  runInTransaction<T>(
    work: () => SyncTransactionResult<T>,
    options: RunInTransactionOptions = {},
  ): T {
    assertNotReenteringFromInTransactionHook(
      this.#database,
      'command.run-in-transaction',
      this.inTransactionHooks.isExecuting,
    )
    const virtualClock = this.#businessClock instanceof VirtualBusinessClock
      ? this.#businessClock
      : undefined
    const isNested = this.#database.driver.inTransaction

    if (isNested) {
      if (!this.hasActiveTransactionScope()) {
        throw new UnmanagedCommandTransactionError('command.run-in-transaction')
      }
      const savepointName = this.#nextSavepointName()
      this.#database.driver.exec(`SAVEPOINT ${savepointName}`)
      let savepointOpen = true
      let tickScopeOpen = false
      if (virtualClock !== undefined && virtualClock.hasActiveTransactionTickScope()) {
        virtualClock.beginTransactionTickScope()
        tickScopeOpen = true
      }
      this.beginTransactionScope()
      let scopeOpen = true
      try {
        const result = work()
        if (isThenable(result)) {
          throw new Error(ASYNC_COMMAND_TRANSACTION_ERROR_MESSAGE)
        }
        if (options.beforeCommit !== undefined && !this.isInSilentScope()) {
          const hookResult: unknown = options.beforeCommit()
          if (isThenable(hookResult)) {
            throw new Error(ASYNC_BEFORE_COMMIT_ERROR_MESSAGE)
          }
        }
        this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
        savepointOpen = false
        scopeOpen = false
        this.detachCommittedTransactionScope()
        if (tickScopeOpen) {
          tickScopeOpen = false
          virtualClock!.commitTransactionTickScope()
        }
        return result
      } catch (error) {
        if (savepointOpen && this.#database.driver.inTransaction) {
          savepointOpen = false
          this.#database.driver.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`)
          this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
        }
        if (scopeOpen) {
          scopeOpen = false
          this.rollbackTransactionScope()
        }
        if (tickScopeOpen) {
          tickScopeOpen = false
          virtualClock!.rollbackTransactionTickScope()
        }
        throw error
      }
    }

    this.#database.driver.exec('BEGIN IMMEDIATE')
    let tickScopeOpen = false
    if (virtualClock !== undefined) {
      virtualClock.beginTransactionTickScope()
      tickScopeOpen = true
    }
    this.beginTransactionScope()
    let scopeOpen = true
    try {
      const result = work()
      if (isThenable(result)) {
        throw new Error(ASYNC_COMMAND_TRANSACTION_ERROR_MESSAGE)
      }
      if (options.beforeCommit !== undefined) {
        const hookResult: unknown = options.beforeCommit()
        if (isThenable(hookResult)) {
          throw new Error(ASYNC_BEFORE_COMMIT_ERROR_MESSAGE)
        }
      }
      this.#database.driver.exec('COMMIT')
      scopeOpen = false
      const flushPostCommit = this.detachCommittedTransactionScope()
      if (tickScopeOpen) {
        tickScopeOpen = false
        virtualClock!.commitTransactionTickScope({ isolateErrors: true })
      }
      flushPostCommit?.()
      return result
    } catch (error) {
      if (this.#database.driver.inTransaction) {
        this.#database.driver.exec('ROLLBACK')
      }
      const pendingFailedAttempt = scopeOpen ? this.takePendingFailedAttempt() : undefined
      if (scopeOpen) {
        scopeOpen = false
        this.rollbackTransactionScope()
      }
      if (tickScopeOpen) {
        tickScopeOpen = false
        virtualClock!.rollbackTransactionTickScope()
      }
      if (options.auditFailedCommand === true && pendingFailedAttempt !== undefined) {
        this.persistFailedAttempt(pendingFailedAttempt)
      }
      throw error
    }
  }

  /**
   * 静默预演事务入口（签批前预演使用）：在单一写事务中顺序执行带 `previewable: true` 的命令，
   * 不写回执、审计、操作轨迹与 Outbox，提交后回调只收集不执行，监听器与 Outbox 唤醒保持静默，结束时无条件回滚。
   */
  runSilentPreview<T>(work: () => SyncTransactionResult<T>): SilentPreviewResult<T> {
    assertNotReenteringFromInTransactionHook(
      this.#database,
      'command.silent-preview',
      this.inTransactionHooks.isExecuting,
    )
    const virtualClock = this.#businessClock instanceof VirtualBusinessClock
      ? this.#businessClock
      : undefined
    const alreadyInTransaction = this.#database.driver.inTransaction
    if (alreadyInTransaction && !this.isInSilentScope()) {
      throw new Error('CommandExecutor.runSilentPreview cannot run inside an active non-silent SQLite transaction')
    }

    const savepointName = alreadyInTransaction ? this.#nextSavepointName() : undefined
    let savepointOpen = false
    if (savepointName !== undefined) {
      this.#database.driver.exec(`SAVEPOINT ${savepointName}`)
      savepointOpen = true
    } else {
      this.#database.driver.exec('BEGIN IMMEDIATE')
    }
    let tickScopeOpen = false
    if (virtualClock !== undefined && (!alreadyInTransaction || virtualClock.hasActiveTransactionTickScope())) {
      virtualClock.beginTransactionTickScope()
      tickScopeOpen = true
    }
    this.beginTransactionScope({ silent: true })
    let scopeOpen = true
    try {
      const result = work()
      if (isThenable(result)) {
        throw new Error(ASYNC_SILENT_PREVIEW_ERROR_MESSAGE)
      }
      if (savepointName !== undefined) {
        savepointOpen = false
        this.#database.driver.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`)
        this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
      } else {
        this.#database.driver.exec('ROLLBACK')
      }
      if (tickScopeOpen) {
        tickScopeOpen = false
        virtualClock!.rollbackTransactionTickScope()
      }
      scopeOpen = false
      const collectedOnCommitCallbacks = this.rollbackTransactionScope()
      return { collectedOnCommitCallbacks, result }
    } catch (error) {
      if (savepointName !== undefined) {
        if (savepointOpen && this.#database.driver.inTransaction) {
          savepointOpen = false
          this.#database.driver.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`)
          this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
        }
      } else if (this.#database.driver.inTransaction) {
        this.#database.driver.exec('ROLLBACK')
      }
      if (tickScopeOpen) {
        tickScopeOpen = false
        virtualClock!.rollbackTransactionTickScope()
      }
      if (scopeOpen) {
        scopeOpen = false
        this.rollbackTransactionScope()
      }
      throw error
    }
  }

  /** 单条命令静默预演便捷入口：校验可预演性、无条件回滚并返回响应及仅收集未执行的提交后回调。 */
  executeSilent<Input, Data>(
    invocation: Omit<CommandInvocation<Input, Data>, 'silent'>,
    handler: (transaction: CommandTransaction) => CommandHandlerResult<Data>,
  ): {
    readonly collectedOnCommitCallbacks: readonly (() => void)[]
    readonly response: CommandResponse<Data>
  } {
    let collectedOnCommitCallbacks: readonly (() => void)[] = []
    const response = this.#executeCommand(
      { ...invocation, silent: true },
      handler,
      undefined,
      (callbacks) => { collectedOnCommitCallbacks = callbacks },
    )
    return { collectedOnCommitCallbacks, response }
  }

  /**
   * 为异步或同步分发链中的目标命令绑定一次性同事务提交前钩子（用于免审批提议同事务状态标记）；
   * 仅对匹配操作（或首个实际提交的命令）触发一次，幂等重放不触发，钩子抛错时目标命令整事务回滚。
   */
  runWithBeforeCommit<T>(
    hook: CommandBeforeCommitHook<unknown>,
    work: () => T,
    options: { readonly operation?: string } = {},
  ): T {
    const binding: ScopedBeforeCommitBinding = {
      consumed: false,
      hook,
      ...(options.operation === undefined ? {} : { operation: options.operation }),
    }
    return this.#scopedBeforeCommit.run(binding, work)
  }

  lookupCommandReceiptForScope(
    scope: { readonly workspaceId: string; readonly epoch: string },
    actorId: string | undefined,
    candidatePairs: ReadonlyArray<readonly [string, string]>,
  ): {
    readonly actorId: string
    readonly operation: string
    readonly idempotencyKey: string
    readonly responseJson: string | null
    readonly effects: ReadonlyArray<{ readonly kind: string; readonly reference: string }>
  } | undefined {
    const receiptRowSchema = z.object({
      actor_id: z.string(),
      operation: z.string(),
      idempotency_key: z.string(),
      response_json: z.string().nullable(),
    }).strict()
    const effectRowSchema = z.object({
      kind: z.string(),
      reference: z.string(),
    }).strict()
    let matchedRow: z.infer<typeof receiptRowSchema> | undefined
    for (const [opName, key] of candidatePairs) {
      const sql = actorId
        ? `SELECT actor_id, operation, idempotency_key, response_json
           FROM command_receipt
           WHERE workspace_id = ? AND epoch = ? AND actor_id = ? AND operation = ? AND idempotency_key = ?
           LIMIT 1`
        : `SELECT actor_id, operation, idempotency_key, response_json
           FROM command_receipt
           WHERE workspace_id = ? AND epoch = ? AND operation = ? AND idempotency_key = ?
           LIMIT 1`
      const args = actorId
        ? [scope.workspaceId, scope.epoch, actorId, opName, key]
        : [scope.workspaceId, scope.epoch, opName, key]
      const row = receiptRowSchema.optional().parse(
        this.#database.driver.prepare(sql).get(...args),
      )
      if (row !== undefined) {
        matchedRow = row
        break
      }
    }
    if (matchedRow === undefined) return undefined
    const effects = z.array(effectRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT kind, reference
        FROM command_effect
        WHERE workspace_id = ? AND epoch = ? AND actor_id = ? AND operation = ? AND idempotency_key = ?
      `).all(
        scope.workspaceId,
        scope.epoch,
        matchedRow.actor_id,
        matchedRow.operation,
        matchedRow.idempotency_key,
      ),
    )
    return {
      actorId: matchedRow.actor_id,
      operation: matchedRow.operation,
      idempotencyKey: matchedRow.idempotency_key,
      responseJson: matchedRow.response_json,
      effects,
    }
  }

  auditRead(context: ActorContext, operation: string, input: unknown, outcome: 'failed' | 'success'): void {
    assertNotReenteringFromInTransactionHook(this.#database, operation, this.inTransactionHooks.isExecuting)
    if (this.isInSilentScope()) return
    if (this.#database.driver.inTransaction) {
      const savepointName = this.#nextSavepointName()
      this.#database.driver.exec(`SAVEPOINT ${savepointName}`)
      try {
        this.#appendAudit(context, operation, hashJson(input), uuidv7(), this.#now().toISOString(), outcome, [], 'R')
        this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
      } catch (error) {
        if (this.#database.driver.inTransaction) {
          this.#database.driver.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`)
          this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
        }
        throw error
      }
      return
    }
    this.#database.runReadAuditTransaction(() => {
      this.#appendAudit(context, operation, hashJson(input), uuidv7(), this.#now().toISOString(), outcome, [], 'R')
    })
  }

  recordAuditEvent(
    context: ActorContext,
    operation: string,
    input: unknown,
    outcome: 'failed' | 'success',
    options: {
      readonly action?: 'E' | 'R'
      readonly entityReference?: string
      readonly entityRole?: string
      readonly details?: ReadonlyArray<{ readonly type: string; readonly value: string }>
    } = {},
  ): string {
    assertNotReenteringFromInTransactionHook(this.#database, operation, this.inTransactionHooks.isExecuting)
    const auditId = uuidv7()
    if (this.isInSilentScope()) return auditId
    const extraEntities = options.entityReference === undefined
      ? []
      : [{
          role: { text: options.entityRole ?? 'event' },
          what: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/command-effect-reference',
              value: options.entityReference,
            },
          },
          ...(options.details === undefined || options.details.length === 0
            ? {}
            : {
                detail: options.details.map(item => ({
                  type: { text: item.type },
                  valueString: item.value,
                })),
              }),
        }]
    const append = () => {
      this.#appendAudit(
        context,
        operation,
        hashJson(input),
        auditId,
        this.#now().toISOString(),
        outcome,
        [],
        options.action ?? 'E',
        undefined,
        extraEntities,
      )
    }
    if (this.#database.driver.inTransaction) {
      const savepointName = this.#nextSavepointName()
      this.#database.driver.exec(`SAVEPOINT ${savepointName}`)
      try {
        append()
        this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
      } catch (error) {
        if (this.#database.driver.inTransaction) {
          this.#database.driver.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`)
          this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
        }
        throw error
      }
      return auditId
    }
    if (options.action === 'R') {
      this.#database.runReadAuditTransaction(append)
    } else {
      this.#database.driver.transaction(append).immediate()
    }
    return auditId
  }

  /**
   * Appends a tamper-evident audit entry inside an already-active SQLite
   * transaction (used by kernel `OutboxRepository.complete()` so outbox
   * acknowledgment and missing-consumer audit commit or roll back atomically).
   */
  recordAuditEventInCurrentTransaction(
    context: ActorContext,
    operation: string,
    input: unknown,
    outcome: 'failed' | 'success',
    options: {
      readonly action?: 'E' | 'R'
      readonly entityReference?: string
      readonly entityRole?: string
      readonly details?: ReadonlyArray<{ readonly type: string; readonly value: string }>
    } = {},
  ): string {
    assertNotReenteringFromInTransactionHook(this.#database, operation, this.inTransactionHooks.isExecuting)
    if (!this.#database.driver.inTransaction) {
      throw new Error('recordAuditEventInCurrentTransaction requires an active SQLite transaction')
    }
    const auditId = uuidv7()
    if (this.isInSilentScope()) return auditId
    const extraEntities = options.entityReference === undefined
      ? []
      : [{
          role: { text: options.entityRole ?? 'event' },
          what: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/command-effect-reference',
              value: options.entityReference,
            },
          },
          ...(options.details === undefined || options.details.length === 0
            ? {}
            : {
                detail: options.details.map(item => ({
                  type: { text: item.type },
                  valueString: item.value,
                })),
              }),
        }]
    this.#appendAudit(
      context,
      operation,
      hashJson(input),
      auditId,
      this.#now().toISOString(),
      outcome,
      [],
      options.action ?? 'E',
      undefined,
      extraEntities,
    )
    return auditId
  }

  /**
   * 仅当同幂等键已存在持久回执时校验请求哈希并重放响应，用于契约升级后旧版客户端丢失响应的重试恢复；
   * 若无既有回执则立即提交只读检查并返回 `null`，由调用方继续执行当前版本入参校验。
   */
  replayIfExists<Input, Data>(
    invocation: Pick<
      CommandInvocation<Input, Data>,
      'context' | 'dataSchema' | 'expectedVersions' | 'idempotencyKey' | 'idempotencyScope' | 'input' | 'legacyRequestHashes' | 'normalizeReplayData' | 'operation' | 'replay'
    >,
  ): CommandResponse<Data> | null {
    assertNotReenteringFromInTransactionHook(this.#database, invocation.operation, this.inTransactionHooks.isExecuting)
    const { context } = invocation
    if (context.actorKind === 'system' || systemRoleCodeSchema.safeParse(context.roleCode).success) {
      this.#authorizeSystemOperation?.({
        actor: context,
        operation: invocation.operation,
      })
    }
    if (this.isInSilentScope()) {
      return null
    }
    const requestHash = commandRequestHash(invocation)
    const receiptKey = [
      context.workspaceId,
      context.epoch,
      context.actorId,
      invocation.operation,
      invocation.idempotencyKey,
    ] as const
    const now = this.#now().toISOString()
    const isNested = this.#database.driver.inTransaction

    const readExisting = (): CommandResponse<Data> | null => {
      const existing = invocation.idempotencyScope === 'workspace'
        ? this.#database.driver.prepare(`
            SELECT request_hash, response_json, status
            FROM command_receipt
            WHERE workspace_id = ? AND actor_id = ?
              AND operation = ? AND idempotency_key = ?
            ORDER BY updated_at DESC
            LIMIT 1
          `).get(
            context.workspaceId,
            context.actorId,
            invocation.operation,
            invocation.idempotencyKey,
          ) as ReceiptRow | undefined
        : this.#database.driver.prepare(`
            SELECT request_hash, response_json, status
            FROM command_receipt
            WHERE workspace_id = ? AND epoch = ? AND actor_id = ?
              AND operation = ? AND idempotency_key = ?
          `).get(...receiptKey) as ReceiptRow | undefined
      if (existing === undefined) {
        return null
      }
      if (
        existing.request_hash !== requestHash
        && !(invocation.legacyRequestHashes?.includes(existing.request_hash) ?? false)
      ) {
        throw new CommandConflictError('The idempotency key was already used with a different payload')
      }
      if (existing.status !== 'completed' || existing.response_json === null) {
        throw new CommandConflictError('The idempotent command has not reached a replayable result')
      }
      if (invocation.replay === 'reject') {
        throw new CommandConflictError('The one-time command result cannot be replayed')
      }
      return this.#parseStoredResponse(
        existing.response_json,
        invocation.dataSchema,
        invocation.normalizeReplayData,
      )
    }

    if (isNested) {
      return readExisting()
    }

    this.#database.driver.exec('BEGIN IMMEDIATE')
    try {
      const response = readExisting()
      this.#database.driver.exec('COMMIT')
      return response
    } catch (error) {
      if (this.#database.driver.inTransaction) this.#database.driver.exec('ROLLBACK')
      this.#recordFailedAttempt(context, invocation.operation, requestHash, now)
      throw error
    }
  }

  #parseStoredResponse<Data>(
    rawResponseJson: string,
    dataSchema: z.ZodType<Data>,
    normalizeReplayData?: (rawData: unknown) => unknown,
  ): CommandResponse<Data> {
    const envelope = storedCommandResponseSchema.parse(JSON.parse(rawResponseJson) as unknown)
    const normalizedData = normalizeReplayData === undefined
      ? envelope.data
      : normalizeReplayData(envelope.data)
    return {
      ...envelope,
      data: dataSchema.parse(normalizedData),
    }
  }

  execute<Input, Data>(
    invocation: CommandInvocation<Input, Data>,
    handler: (transaction: CommandTransaction) => CommandHandlerResult<Data>,
  ): CommandResponse<Data> {
    if (this.#telemetry === undefined) {
      return this.#executeCommand(invocation, handler)
    }
    const { context } = invocation
    return this.#telemetry.runCommandSpan(
      {
        operation: invocation.operation,
        actorKind: resolveActorKind(context),
        roleCode: context.roleCode,
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        idempotencyScope: invocation.idempotencyScope ?? 'epoch',
      },
      recordOutcome => this.#executeCommand(invocation, handler, recordOutcome),
    )
  }

  #insertExecutingReceipt(
    context: ActorContext,
    operation: string,
    idempotencyKey: string,
    requestHash: string,
    now: string,
  ): void {
    const delegatingActorId = normalizeOptionalString(context.delegatingActorId)
    const delegatedSessionId = normalizeOptionalString(context.delegatedSessionId)
    try {
      this.#database.driver.prepare(`
        INSERT INTO command_receipt (
          workspace_id, epoch, actor_id, practitioner_role_id, agent_grant_id,
          delegating_actor_id, delegated_session_id, operation, idempotency_key,
          request_hash, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'executing', ?, ?)
      `).run(
        context.workspaceId,
        context.epoch,
        context.actorId,
        context.practitionerRoleId ?? null,
        context.agentGrantId ?? null,
        delegatingActorId ?? null,
        delegatedSessionId ?? null,
        operation,
        idempotencyKey,
        requestHash,
        now,
        now,
      )
    } catch (error) {
      if (isMissingDelegationColumnError(error)) {
        if (delegatingActorId !== undefined || delegatedSessionId !== undefined) {
          throw new Error(
            'command_receipt.delegating_actor_id and delegated_session_id columns are required when executing in a delegated session',
            { cause: error },
          )
        }
        try {
          this.#database.driver.prepare(`
            INSERT INTO command_receipt (
              workspace_id, epoch, actor_id, practitioner_role_id, agent_grant_id, operation, idempotency_key,
              request_hash, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'executing', ?, ?)
          `).run(
            context.workspaceId,
            context.epoch,
            context.actorId,
            context.practitionerRoleId ?? null,
            context.agentGrantId ?? null,
            operation,
            idempotencyKey,
            requestHash,
            now,
            now,
          )
          return
        } catch (nestedError) {
          if (!isMissingAgentGrantColumnError(nestedError)) throw nestedError
          if (context.agentGrantId !== undefined) {
            throw new Error('command_receipt.agent_grant_id column is required when executing with an Agent Grant', {
              cause: nestedError,
            })
          }
          this.#insertLegacyReceiptWithoutAgentOrDelegation(context, operation, idempotencyKey, requestHash, now)
          return
        }
      }
      if (!isMissingAgentGrantColumnError(error)) throw error
      if (context.agentGrantId !== undefined) {
        throw new Error('command_receipt.agent_grant_id column is required when executing with an Agent Grant', {
          cause: error,
        })
      }
      if (delegatingActorId !== undefined || delegatedSessionId !== undefined) {
        throw new Error(
          'command_receipt.delegating_actor_id and delegated_session_id columns are required when executing in a delegated session',
          { cause: error },
        )
      }
      this.#insertLegacyReceiptWithoutAgentOrDelegation(context, operation, idempotencyKey, requestHash, now)
    }
  }

  #insertLegacyReceiptWithoutAgentOrDelegation(
    context: ActorContext,
    operation: string,
    idempotencyKey: string,
    requestHash: string,
    now: string,
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO command_receipt (
        workspace_id, epoch, actor_id, practitioner_role_id, operation, idempotency_key,
        request_hash, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'executing', ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      context.actorId,
      context.practitionerRoleId ?? null,
      operation,
      idempotencyKey,
      requestHash,
      now,
      now,
    )
  }

  #runBeforeCommitHooks<Data>(
    invocation: Pick<CommandInvocation<unknown, Data>, 'beforeCommit' | 'operation'>,
    response: CommandResponse<Data>,
    transaction: CommandTransaction,
  ): void {
    if (invocation.beforeCommit !== undefined) {
      const hookResult: unknown = invocation.beforeCommit({
        operation: invocation.operation,
        response,
        transaction,
      })
      if (isThenable(hookResult)) {
        throw new Error(ASYNC_BEFORE_COMMIT_ERROR_MESSAGE)
      }
    }
    const scoped = this.#scopedBeforeCommit.getStore()
    if (
      scoped !== undefined
      && !scoped.consumed
      && (scoped.operation === undefined || scoped.operation === invocation.operation)
    ) {
      scoped.consumed = true
      const scopedResult: unknown = scoped.hook({
        operation: invocation.operation,
        response,
        transaction,
      })
      if (isThenable(scopedResult)) {
        throw new Error(ASYNC_BEFORE_COMMIT_ERROR_MESSAGE)
      }
    }
  }

  #executeCommand<Input, Data>(
    invocation: CommandInvocation<Input, Data>,
    handler: (transaction: CommandTransaction) => CommandHandlerResult<Data>,
    recordOutcome?: (outcome: CommandSpanOutcome) => void,
    onSilentCallbacksCollected?: (callbacks: readonly (() => void)[]) => void,
  ): CommandResponse<Data> {
    assertNotReenteringFromInTransactionHook(this.#database, invocation.operation, this.inTransactionHooks.isExecuting)
    const inSilentScope = this.isInSilentScope()
    if (inSilentScope && invocation.silent === false) {
      throw new Error(`Cannot execute non-silent command "${invocation.operation}" inside a silent preview transaction`)
    }
    const isSilent = invocation.silent === true || inSilentScope
    if (isSilent && !isHisOperationPreviewable(invocation.operation)) {
      throw new CommandNotPreviewableError(invocation.operation)
    }

    const { context } = invocation
    if (context.actorKind === 'system' || systemRoleCodeSchema.safeParse(context.roleCode).success) {
      this.#authorizeSystemOperation?.({
        actor: context,
        operation: invocation.operation,
      })
    }

    const alreadyInTransaction = this.#database.driver.inTransaction
    const hasManagedScope = this.hasActiveTransactionScope()
    const outerSink = alreadyInTransaction && !hasManagedScope && !isSilent
      ? invocation.outerTransaction
      : undefined
    if (alreadyInTransaction && !isSilent && !hasManagedScope && outerSink === undefined) {
      throw new UnmanagedCommandTransactionError(invocation.operation)
    }

    const requestHash = commandRequestHash(invocation)
    const receiptKey = [
      context.workspaceId,
      context.epoch,
      context.actorId,
      invocation.operation,
      invocation.idempotencyKey,
    ] as const
    const now = this.#now().toISOString()

    const virtualClock = this.#businessClock instanceof VirtualBusinessClock
      ? this.#businessClock
      : undefined
    const savepointName = alreadyInTransaction ? this.#nextSavepointName() : undefined
    let savepointOpen = false
    let tickScopeOpen = false
    let scopeOpen = false

    if (savepointName !== undefined) {
      this.#database.driver.exec(`SAVEPOINT ${savepointName}`)
      savepointOpen = true
    } else {
      this.#database.driver.exec('BEGIN IMMEDIATE')
    }
    if (virtualClock !== undefined && (!alreadyInTransaction || virtualClock.hasActiveTransactionTickScope())) {
      virtualClock.beginTransactionTickScope()
      tickScopeOpen = true
    }
    this.beginTransactionScope({ silent: isSilent })
    scopeOpen = true

    let settledResponse: CommandResponse<Data> | undefined
    let settledOutcome:
      | {
          readonly auditId: string
          readonly effectCount: number
          readonly outcome: 'committed' | 'replayed'
          readonly replay: boolean
          readonly requestId: string
          readonly warningCount: number
        }
      | undefined
    let silentCollectedToReport: ReadonlyArray<() => void> | undefined
    let transactionFinalized = false

    try {
      if (!isSilent) {
        const existing = invocation.idempotencyScope === 'workspace'
          ? this.#database.driver.prepare(`
              SELECT request_hash, response_json, status
              FROM command_receipt
              WHERE workspace_id = ? AND actor_id = ?
                AND operation = ? AND idempotency_key = ?
              ORDER BY updated_at DESC
              LIMIT 1
            `).get(
              context.workspaceId,
              context.actorId,
              invocation.operation,
              invocation.idempotencyKey,
            ) as ReceiptRow | undefined
          : this.#database.driver.prepare(`
              SELECT request_hash, response_json, status
              FROM command_receipt
              WHERE workspace_id = ? AND epoch = ? AND actor_id = ?
                AND operation = ? AND idempotency_key = ?
            `).get(...receiptKey) as ReceiptRow | undefined
        if (existing !== undefined) {
          if (
            existing.request_hash !== requestHash
            && !(invocation.legacyRequestHashes?.includes(existing.request_hash) ?? false)
          ) {
            throw new CommandConflictError('The idempotency key was already used with a different payload')
          }
          if (existing.status !== 'completed' || existing.response_json === null) {
            throw new CommandConflictError('The idempotent command has not reached a replayable result')
          }
          if (invocation.replay === 'reject') {
            throw new CommandConflictError('The one-time command result cannot be replayed')
          }
          invocation.beforeReplay?.()
          const response = this.#parseStoredResponse(
            existing.response_json,
            invocation.dataSchema,
            invocation.normalizeReplayData,
          )
          if (savepointName !== undefined) {
            this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
            savepointOpen = false
            transactionFinalized = true
            scopeOpen = false
            this.detachCommittedTransactionScope()
            if (tickScopeOpen) {
              tickScopeOpen = false
              virtualClock!.commitTransactionTickScope()
            }
          } else {
            this.#database.driver.exec('COMMIT')
            transactionFinalized = true
            scopeOpen = false
            const flushPostCommit = this.detachCommittedTransactionScope()
            if (tickScopeOpen) {
              tickScopeOpen = false
              virtualClock!.commitTransactionTickScope({ isolateErrors: true })
            }
            flushPostCommit?.()
          }
          settledResponse = response
          settledOutcome = {
            outcome: 'replayed',
            replay: true,
            requestId: response.requestId,
            auditId: response.auditId,
            effectCount: response.effects.length,
            warningCount: response.warnings.length,
          }
        }
      }

      if (settledResponse === undefined) {
        if (invocation.contextRequirement === 'current') {
          this.#workspaces.assertCurrent(context, context.scenarioRunId)
        } else if (invocation.contextRequirement === 'known') {
          this.#workspaces.assertKnown(context, context.scenarioRunId)
        } else {
          this.#workspaces.assertActive(context, context.scenarioRunId)
        }

        invocation.authorize?.()
        this.#checkExpectedVersions(context, invocation.expectedVersions)

        if (!isSilent) {
          this.#insertExecutingReceipt(context, invocation.operation, invocation.idempotencyKey, requestHash, now)
        }

        const activeFrame = this.#scopeStack[this.#scopeStack.length - 1]!
        const operationOwnerModule = invocation.sourceModule ?? OPERATION_OWNER_MODULE_MAP.get(invocation.operation)
        const transactionFhir = operationOwnerModule === undefined
          ? this.#fhir
          : this.#fhir.forModule(operationOwnerModule)
        const commandTx = new CommandTransaction(
          this.#database,
          transactionFhir,
          context,
          this.#now,
          (callback) => {
            if (isSilent) {
              activeFrame.silentCollectedCallbacks.push(callback)
            } else {
              activeFrame.callbacks.push(callback)
            }
          },
          this.inTransactionHooks,
          {
            onEnqueue: () => {
              if (!isSilent) {
                activeFrame.outboxEnqueued = true
              }
            },
            silent: isSilent,
          },
        )
        const result = handler(commandTx)
        const auditId = uuidv7()
        const requestId = uuidv7()
        const response: CommandResponse<Data> = {
          ...result,
          auditId,
          requestId,
          warnings: result.warnings ?? [],
        }

        if (isSilent) {
          // 静默预演模式：不写回执、审计、操作轨迹与 Outbox，不触发监听与回调。
          // 若处于外层 runSilentPreview 内，释放保存点以便后续预演步骤观测本步写入（外层结束时无条件回滚）；
          // 若为独立静默调用，立即回滚本事务／保存点确保持久库零变更。
          if (inSilentScope && savepointName !== undefined) {
            this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
            savepointOpen = false
            transactionFinalized = true
            silentCollectedToReport = [...activeFrame.silentCollectedCallbacks]
            scopeOpen = false
            this.detachCommittedTransactionScope()
            if (tickScopeOpen) {
              tickScopeOpen = false
              virtualClock!.commitTransactionTickScope()
            }
          } else {
            if (savepointName !== undefined) {
              savepointOpen = false
              this.#database.driver.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`)
              this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
            } else {
              this.#database.driver.exec('ROLLBACK')
            }
            transactionFinalized = true
            if (tickScopeOpen) {
              tickScopeOpen = false
              virtualClock!.rollbackTransactionTickScope()
            }
            scopeOpen = false
            silentCollectedToReport = this.rollbackTransactionScope()
          }
          settledResponse = response
        } else {
          this.#appendAudit(
            context,
            invocation.operation,
            requestHash,
            auditId,
            now,
            'success',
            result.effects,
            'E',
            result.clinicalQuality,
          )
          const traceId = this.#appendTrace(
            context,
            invocation.operation,
            result.effects,
            now,
            'success',
            requestId,
          )
          const insertEffect = this.#database.driver.prepare(`
            INSERT INTO command_effect (
              workspace_id, epoch, actor_id, operation, idempotency_key,
              effect_index, kind, reference, version_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          result.effects.forEach((effect, index) => {
            insertEffect.run(...receiptKey, index, effect.kind, effect.reference, effect.versionId)
          })
          this.#database.driver.prepare(`
            UPDATE command_receipt
            SET status = 'completed', response_json = ?, request_id = ?, audit_id = ?,
              trace_id = ?, updated_at = ?
            WHERE workspace_id = ? AND epoch = ? AND actor_id = ?
              AND operation = ? AND idempotency_key = ?
          `).run(
            JSON.stringify(invocation.storedResponse?.(response) ?? response),
            requestId,
            auditId,
            traceId,
            now,
            ...receiptKey,
          )

          // 业务写入与回执／审计写入完成后、事务提交之前运行提交前钩子；抛错时整事务回滚。
          this.#runBeforeCommitHooks(invocation, response, commandTx)

          activeFrame.listenerNotifications.push({ context, effects: result.effects })

          if (savepointName !== undefined) {
            this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
            savepointOpen = false
            transactionFinalized = true
            if (outerSink !== undefined) {
              // 调用方自行托管外层 SQLite 事务：将暂存后置动作全部交由 outerSink，在本保存点释放时不触发。
              const popped = this.#scopeStack.pop()
              scopeOpen = false
              if (popped !== undefined) {
                for (const callback of popped.callbacks) {
                  outerSink.deferOnCommit(callback)
                }
                for (const notification of popped.listenerNotifications) {
                  outerSink.deferListenerNotification(notification.context, notification.effects)
                }
                if (popped.outboxEnqueued) {
                  outerSink.markOutboxEnqueued()
                }
              }
            } else {
              scopeOpen = false
              this.detachCommittedTransactionScope()
            }
            if (tickScopeOpen) {
              tickScopeOpen = false
              virtualClock!.commitTransactionTickScope()
            }
          } else {
            this.#database.driver.exec('COMMIT')
            transactionFinalized = true
            scopeOpen = false
            const flushPostCommit = this.detachCommittedTransactionScope()
            if (tickScopeOpen) {
              tickScopeOpen = false
              virtualClock!.commitTransactionTickScope({ isolateErrors: true })
            }
            flushPostCommit?.()
          }

          settledResponse = response
          settledOutcome = {
            outcome: 'committed',
            replay: false,
            requestId,
            auditId,
            effectCount: result.effects.length,
            warningCount: response.warnings.length,
          }
        }
      }
    } catch (error) {
      if (savepointName !== undefined) {
        if (savepointOpen && this.#database.driver.inTransaction) {
          savepointOpen = false
          this.#database.driver.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`)
          this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
        }
      } else if (this.#database.driver.inTransaction) {
        this.#database.driver.exec('ROLLBACK')
      }
      if (scopeOpen) {
        scopeOpen = false
        this.rollbackTransactionScope()
      }
      if (tickScopeOpen) {
        tickScopeOpen = false
        virtualClock!.rollbackTransactionTickScope()
      }
      // 静默模式或嵌套保存点失败不单独写入失败尝试；最外层未提交的非静默命令失败时写失败审计与操作轨迹，
      // 嵌套保存点则暂存失败尝试，由显式声明 auditFailedCommand 的外层托管事务在回滚后统一落盘。
      if (!isSilent && !transactionFinalized) {
        if (savepointName === undefined) {
          this.#recordFailedAttempt(context, invocation.operation, requestHash, now)
        } else {
          this.#attachPendingFailedAttempt({
            context,
            operation: invocation.operation,
            requestHash,
            timestamp: now,
          })
        }
      }
      if (
        error instanceof ExpectedVersionConflictError
        && invocation.mapExpectedVersionConflict !== undefined
      ) {
        throw invocation.mapExpectedVersionConflict(error)
      }
      throw error
    }

    if (silentCollectedToReport !== undefined) {
      onSilentCallbacksCollected?.(silentCollectedToReport)
    }
    if (settledOutcome !== undefined) {
      recordOutcome?.(settledOutcome)
    }
    return settledResponse!
  }

  latestPatientFeedRevision(context: ActorContext, reference: string) {
    return z.object({ sourceVersion: z.number().int().positive(), fingerprint: z.string(), patientId: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT CAST(effect.version_id AS INTEGER) AS sourceVersion,
          json_extract(receipt.response_json, '$.data.fingerprint') AS fingerprint,
          json_extract(receipt.response_json, '$.data.patientId') AS patientId
        FROM command_effect effect JOIN command_receipt receipt USING (workspace_id, epoch, actor_id, operation, idempotency_key)
        WHERE effect.workspace_id=? AND effect.epoch=? AND effect.actor_id=? AND effect.operation='inbound.patient-encounter.ingest'
          AND effect.reference=? AND receipt.status='completed'
        ORDER BY CAST(effect.version_id AS INTEGER) DESC LIMIT 1
      `).get(context.workspaceId, context.epoch, context.actorId, reference),
    )
  }

  readReceipt(
    context: ActorContext,
    operationId: string,
    idempotencyKey: string,
    idempotencyScope: 'epoch' | 'workspace' = 'epoch',
  ) {
    const epochCondition = idempotencyScope === 'workspace' ? '' : 'AND epoch = ?'
    const queryArgs = [
      context.workspaceId,
      ...(idempotencyScope === 'workspace' ? [] : [context.epoch]),
      context.actorId,
      context.practitionerRoleId ?? null,
      operationId,
      idempotencyKey,
    ] as const
    let rawRow: unknown
    try {
      rawRow = this.#database.driver.prepare(`
        SELECT agent_grant_id, delegating_actor_id, delegated_session_id, response_json, status
        FROM command_receipt
        WHERE workspace_id = ? ${epochCondition} AND actor_id = ?
          AND practitioner_role_id IS ? AND operation = ? AND idempotency_key = ?
      `).get(...queryArgs)
    } catch (error) {
      if (isMissingDelegationColumnError(error)) {
        try {
          rawRow = this.#database.driver.prepare(`
            SELECT agent_grant_id, NULL AS delegating_actor_id, NULL AS delegated_session_id, response_json, status
            FROM command_receipt
            WHERE workspace_id = ? ${epochCondition} AND actor_id = ?
              AND practitioner_role_id IS ? AND operation = ? AND idempotency_key = ?
          `).get(...queryArgs)
        } catch (nestedError) {
          if (!isMissingAgentGrantColumnError(nestedError)) throw nestedError
          rawRow = this.#database.driver.prepare(`
            SELECT NULL AS agent_grant_id, NULL AS delegating_actor_id, NULL AS delegated_session_id, response_json, status
            FROM command_receipt
            WHERE workspace_id = ? ${epochCondition} AND actor_id = ?
              AND practitioner_role_id IS ? AND operation = ? AND idempotency_key = ?
          `).get(...queryArgs)
        }
      } else if (isMissingAgentGrantColumnError(error)) {
        rawRow = this.#database.driver.prepare(`
          SELECT NULL AS agent_grant_id, NULL AS delegating_actor_id, NULL AS delegated_session_id, response_json, status
          FROM command_receipt
          WHERE workspace_id = ? ${epochCondition} AND actor_id = ?
            AND practitioner_role_id IS ? AND operation = ? AND idempotency_key = ?
        `).get(...queryArgs)
      } else {
        throw error
      }
    }
    const row = receiptLookupRowSchema.optional().parse(rawRow)
    if (row === undefined) {
      throw new CommandReceiptNotFoundError('The Command receipt was not found')
    }
    return {
      ...(row.agent_grant_id === null ? {} : { agentGrantId: row.agent_grant_id }),
      ...(row.delegated_session_id === null ? {} : { delegatedSessionId: row.delegated_session_id }),
      ...(row.delegating_actor_id === null ? {} : { delegatingActorId: row.delegating_actor_id }),
      idempotencyKey,
      operationId,
      ...(row.response_json === null ? {} : { response: JSON.parse(row.response_json) as unknown }),
      status: row.status,
    }
  }

  /**
   * 不抛错的回执恢复查询：按 `(workspaceId, epoch, actorId, operation, idempotencyKey)` 查询，
   * 不绑定当前执业岗位；缺失或未完成时不抛 404，仅返回 `{ found: false }` 或 `{ found: true, receipt }`。
   */
  lookupRecoveryReceipt(query: CommandReceiptRecoveryQuery): CommandReceiptRecoveryResult {
    const queryArgs = [
      query.workspaceId,
      query.epoch,
      query.actorId,
      query.operation,
      query.idempotencyKey,
    ] as const
    let rawRow: unknown
    try {
      rawRow = this.#database.driver.prepare(`
        SELECT workspace_id, epoch, actor_id, practitioner_role_id, agent_grant_id,
          delegating_actor_id, delegated_session_id, operation, idempotency_key,
          request_hash, status, response_json, request_id, audit_id, trace_id,
          created_at, updated_at
        FROM command_receipt
        WHERE workspace_id = ? AND epoch = ? AND actor_id = ?
          AND operation = ? AND idempotency_key = ?
      `).get(...queryArgs)
    } catch (error) {
      if (isMissingDelegationColumnError(error)) {
        try {
          rawRow = this.#database.driver.prepare(`
            SELECT workspace_id, epoch, actor_id, practitioner_role_id, agent_grant_id,
              NULL AS delegating_actor_id, NULL AS delegated_session_id, operation, idempotency_key,
              request_hash, status, response_json, request_id, audit_id, trace_id,
              created_at, updated_at
            FROM command_receipt
            WHERE workspace_id = ? AND epoch = ? AND actor_id = ?
              AND operation = ? AND idempotency_key = ?
          `).get(...queryArgs)
        } catch (nestedError) {
          if (!isMissingAgentGrantColumnError(nestedError)) throw nestedError
          rawRow = this.#database.driver.prepare(`
            SELECT workspace_id, epoch, actor_id, practitioner_role_id, NULL AS agent_grant_id,
              NULL AS delegating_actor_id, NULL AS delegated_session_id, operation, idempotency_key,
              request_hash, status, response_json, request_id, audit_id, trace_id,
              created_at, updated_at
            FROM command_receipt
            WHERE workspace_id = ? AND epoch = ? AND actor_id = ?
              AND operation = ? AND idempotency_key = ?
          `).get(...queryArgs)
        }
      } else if (isMissingAgentGrantColumnError(error)) {
        rawRow = this.#database.driver.prepare(`
          SELECT workspace_id, epoch, actor_id, practitioner_role_id, NULL AS agent_grant_id,
            NULL AS delegating_actor_id, NULL AS delegated_session_id, operation, idempotency_key,
            request_hash, status, response_json, request_id, audit_id, trace_id,
            created_at, updated_at
          FROM command_receipt
          WHERE workspace_id = ? AND epoch = ? AND actor_id = ?
            AND operation = ? AND idempotency_key = ?
        `).get(...queryArgs)
      } else {
        throw error
      }
    }
    const row = recoveryReceiptRowSchema.optional().parse(rawRow)
    if (row === undefined || row.status !== 'completed' || row.response_json === null) {
      return { found: false }
    }
    return {
      found: true,
      receipt: {
        actorId: row.actor_id,
        ...(row.agent_grant_id === null ? {} : { agentGrantId: row.agent_grant_id }),
        ...(row.audit_id === null ? {} : { auditId: row.audit_id }),
        createdAt: row.created_at,
        ...(row.delegated_session_id === null ? {} : { delegatedSessionId: row.delegated_session_id }),
        ...(row.delegating_actor_id === null ? {} : { delegatingActorId: row.delegating_actor_id }),
        epoch: row.epoch,
        idempotencyKey: row.idempotency_key,
        operation: row.operation,
        ...(row.practitioner_role_id === null ? {} : { practitionerRoleId: row.practitioner_role_id }),
        requestHash: row.request_hash,
        ...(row.request_id === null ? {} : { requestId: row.request_id }),
        response: JSON.parse(row.response_json) as unknown,
        status: 'completed',
        ...(row.trace_id === null ? {} : { traceId: row.trace_id }),
        updatedAt: row.updated_at,
        workspaceId: row.workspace_id,
      },
    }
  }

  #checkExpectedVersions(context: RepositoryContext, expectedVersions: Record<string, string>): void {
    for (const [reference, expectedVersion] of Object.entries(expectedVersions)) {
      const match = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9.-]{1,64})$/.exec(reference)
      if (match === null) {
        throw new ExpectedVersionConflictError(
          `Expected version reference is invalid: ${reference}`,
          { expectedVersion },
        )
      }
      const [, resourceType = '', resourceId = ''] = match
      try {
        const resource = this.#fhir.read(context, resourceType, resourceId)
        if (resource.meta?.versionId !== expectedVersion) {
          throw new ExpectedVersionConflictError(
            `Expected ${reference} version ${expectedVersion}`,
            {
              ...(resource.meta?.versionId === undefined
                ? {}
                : { currentVersion: resource.meta.versionId }),
              expectedVersion,
              reference,
            },
          )
        }
      } catch (error) {
        if (error instanceof ExpectedVersionConflictError) throw error
        if (error instanceof FhirRepositoryError) {
          throw new ExpectedVersionConflictError(
            `Expected resource is unavailable: ${reference}`,
            { expectedVersion, reference },
          )
        }
        throw error
      }
    }
  }

  #appendAudit(
    context: ActorContext,
    operation: string,
    requestHash: string,
    auditId: string,
    timestamp: string,
    outcome: 'failed' | 'success',
    effects: CommandEffect[],
    action: 'E' | 'R' = 'E',
    clinicalQuality?: ClinicalQualityReceipt,
    extraEntities: readonly Record<string, unknown>[] = [],
  ): void {
    const head = this.#database.driver.prepare(`
      SELECT sequence, hash FROM audit_head WHERE workspace_id = ? AND epoch = ?
    `).get(context.workspaceId, context.epoch) as { hash: string; sequence: number }
    const sequence = head.sequence + 1
    const delegatingActorId = normalizeOptionalString(context.delegatingActorId)
    const delegatedSessionId = normalizeOptionalString(context.delegatedSessionId)
    const currentHash = computeAuditEntryHash({
      actorId: context.actorId,
      agentGrantId: context.agentGrantId,
      auditId,
      delegatedSessionId,
      delegatingActorId,
      operation,
      practitionerId: context.practitionerId,
      practitionerRoleId: context.practitionerRoleId,
      previousHash: head.hash,
      requestHash,
      roleCode: context.roleCode,
      sequence,
      timestamp,
    })
    const insertLegacyAuditWithoutAgentOrDelegation = () => {
      this.#database.driver.prepare(`
        INSERT INTO audit_log (
          workspace_id, epoch, audit_id, sequence, previous_hash, current_hash,
          real_timestamp, actor_id, practitioner_id, practitioner_role_id,
          role_code, scenario_run_id, operation, outcome, request_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        context.workspaceId,
        context.epoch,
        auditId,
        sequence,
        head.hash,
        currentHash,
        timestamp,
        context.actorId,
        context.practitionerId ?? null,
        context.practitionerRoleId ?? null,
        context.roleCode,
        context.scenarioRunId,
        operation,
        outcome,
        requestHash,
      )
    }
    try {
      this.#database.driver.prepare(`
        INSERT INTO audit_log (
          workspace_id, epoch, audit_id, sequence, previous_hash, current_hash,
          real_timestamp, actor_id, practitioner_id, practitioner_role_id,
          role_code, scenario_run_id, operation, outcome, request_hash, agent_grant_id,
          delegating_actor_id, delegated_session_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        context.workspaceId,
        context.epoch,
        auditId,
        sequence,
        head.hash,
        currentHash,
        timestamp,
        context.actorId,
        context.practitionerId ?? null,
        context.practitionerRoleId ?? null,
        context.roleCode,
        context.scenarioRunId,
        operation,
        outcome,
        requestHash,
        context.agentGrantId ?? null,
        delegatingActorId ?? null,
        delegatedSessionId ?? null,
      )
    } catch (error) {
      if (isMissingDelegationColumnError(error)) {
        if (delegatingActorId !== undefined || delegatedSessionId !== undefined) {
          throw new Error(
            'audit_log.delegating_actor_id and delegated_session_id columns are required when auditing in a delegated session',
            { cause: error },
          )
        }
        try {
          this.#database.driver.prepare(`
            INSERT INTO audit_log (
              workspace_id, epoch, audit_id, sequence, previous_hash, current_hash,
              real_timestamp, actor_id, practitioner_id, practitioner_role_id,
              role_code, scenario_run_id, operation, outcome, request_hash, agent_grant_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            context.workspaceId,
            context.epoch,
            auditId,
            sequence,
            head.hash,
            currentHash,
            timestamp,
            context.actorId,
            context.practitionerId ?? null,
            context.practitionerRoleId ?? null,
            context.roleCode,
            context.scenarioRunId,
            operation,
            outcome,
            requestHash,
            context.agentGrantId ?? null,
          )
        } catch (nestedError) {
          if (!isMissingAgentGrantColumnError(nestedError)) throw nestedError
          if (context.agentGrantId !== undefined) {
            throw new Error('audit_log.agent_grant_id column is required when auditing with an Agent Grant', {
              cause: nestedError,
            })
          }
          insertLegacyAuditWithoutAgentOrDelegation()
        }
      } else if (isMissingAgentGrantColumnError(error)) {
        if (context.agentGrantId !== undefined) {
          throw new Error('audit_log.agent_grant_id column is required when auditing with an Agent Grant', {
            cause: error,
          })
        }
        if (delegatingActorId !== undefined || delegatedSessionId !== undefined) {
          throw new Error(
            'audit_log.delegating_actor_id and delegated_session_id columns are required when auditing in a delegated session',
            { cause: error },
          )
        }
        insertLegacyAuditWithoutAgentOrDelegation()
      } else {
        throw error
      }
    }
    const update = this.#database.driver.prepare(`
      UPDATE audit_head SET sequence = ?, hash = ?
      WHERE workspace_id = ? AND epoch = ? AND sequence = ? AND hash = ?
    `).run(sequence, currentHash, context.workspaceId, context.epoch, head.sequence, head.hash)
    if (update.changes !== 1) throw new CommandConflictError('The audit chain advanced concurrently')
    this.#fhir.createProjection(context, {
      resourceType: 'AuditEvent',
      id: auditId,
      code: {
        coding: [{
          system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/audit-operation',
          code: operation,
        }],
        text: operation,
      },
      action,
      severity: outcome === 'success' ? 'notice' : 'error',
      recorded: timestamp,
      outcome: {
        code: {
          system: 'http://terminology.hl7.org/CodeSystem/audit-event-outcome',
          code: outcome === 'success' ? '0' : '8',
          display: outcome === 'success' ? 'Success' : 'Serious failure',
        },
      },
      agent: context.practitionerId === undefined
        ? [{
            ...authenticatedActorAgent(context),
            role: [nonPractitionerActorRole(context)],
            requestor: true,
          }]
        : [{
            ...authenticatedActorAgent(context),
            requestor: true,
          }, {
            type: { text: 'Acting practitioner' },
            role: [actingPractitionerRole(context)],
            who: {
              identifier: {
                system: practitionerIdentifierSystem,
                value: context.practitionerId,
              },
            },
            requestor: false,
          }],
      source: {
        observer: {
          identifier: {
            system: 'https://caizongyuan.github.io/clinmesh/identifier/organization',
            value: context.organizationId ?? 'organization-clinmesh',
          },
        },
      },
      entity: [
        ...effects.map(effect => ({
          ...(clinicalQuality !== undefined && effect.reference === `ClinicalQualityOverride/${clinicalQuality.overrideId}`
            ? { detail: clinicalQualityAuditDetails(clinicalQuality) }
            : {}),
          role: { text: effect.kind },
          what: isSupportedResourceType(effect.reference.split('/', 1)[0] ?? '')
            ? { reference: effect.reference }
            : {
                identifier: {
                  system: 'https://caizongyuan.github.io/clinmesh/identifier/command-effect-reference',
                  value: effect.reference,
                },
              },
        })),
        ...extraEntities,
      ],
    }, { sourceModule: 'kernel' })
  }

  #appendTrace(
    context: ActorContext,
    operation: string,
    effects: CommandEffect[],
    timestamp: string,
    outcome: 'failed' | 'success',
    requestId?: string,
  ): string {
    const virtualTimestamp = this.#businessClock.tryNow({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
    }) ?? timestamp
    const row = this.#database.driver.prepare(`
      SELECT COALESCE(MAX(sequence), 0) AS sequence
      FROM action_trace
      WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
    `).get(context.workspaceId, context.epoch, context.scenarioRunId) as { sequence: number }
    const traceId = uuidv7()
    this.#database.driver.prepare(`
      INSERT INTO action_trace (
        workspace_id, epoch, scenario_run_id, trace_id, sequence,
        actor_id, operation, outcome, effect_json, virtual_timestamp, request_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      context.scenarioRunId,
      traceId,
      row.sequence + 1,
      context.actorId,
      operation,
      outcome,
      JSON.stringify(effects),
      virtualTimestamp,
      requestId ?? null,
    )
    return traceId
  }

  /**
   * Redacts retained `command_receipt` payloads for expired model-usage detail records
   * so receipt replay cannot return a second copy of compacted detail.
   */
  redactExpiredModelUsageReceipts(workspaceId: string, expiredAttemptIds: readonly string[]): void {
    if (expiredAttemptIds.length === 0) return
    const chunkSize = 500
    for (let offset = 0; offset < expiredAttemptIds.length; offset += chunkSize) {
      const chunk = expiredAttemptIds.slice(offset, offset + chunkSize)
      const placeholders = chunk.map(() => '?').join(', ')
      this.#database.driver.prepare(`
        UPDATE command_receipt
        SET response_json = json_set(
          response_json,
          '$.data',
          json_object('attemptId', json_extract(response_json, '$.data.id'), 'detailExpired', json('true'))
        )
        WHERE workspace_id = ?
          AND operation IN ('model-usage.reconcile', 'model-usage.reprice')
          AND json_extract(response_json, '$.data.id') IN (${placeholders})
      `).run(workspaceId, ...chunk)
    }
  }

  #recordFailedAttempt(
    context: ActorContext,
    operation: string,
    requestHash: string,
    timestamp: string,
  ): void {
    this.#database.driver.exec('BEGIN IMMEDIATE')
    try {
      this.#workspaces.assertKnown(context, context.scenarioRunId)
      this.#appendAudit(context, operation, requestHash, uuidv7(), timestamp, 'failed', [])
      this.#appendTrace(context, operation, [], timestamp, 'failed')
      this.#database.driver.exec('COMMIT')
    } catch (auditError) {
      if (this.#database.driver.inTransaction) this.#database.driver.exec('ROLLBACK')
      throw new Error('The command failed and its audit attempt could not be persisted', {
        cause: auditError,
      })
    }
  }
}

function clinicalQualityAuditDetails(receipt: ClinicalQualityReceipt) {
  return [
    { type: { text: 'clinical-quality-gate' }, valueString: receipt.gate },
    { type: { text: 'clinical-override-reason' }, valueString: receipt.override.reasonCode },
    { type: { text: 'clinical-override-note' }, valueString: receipt.override.note },
    ...receipt.alerts.map(alert => ({ type: { text: 'clinical-quality-alert' }, valueString: `${alert.code}: ${alert.message}` })),
  ]
}

export function readHisCommandReceipt(
  commands: CommandExecutor,
  context: ActorContext,
  operationId: string,
  idempotencyKey: string,
) {
  if (operationId === 'same-visit-report.view') {
    const receipt = commands.readReceipt(context, 'same-visit-report.view', idempotencyKey, 'epoch')
    return { ...receipt, operationId }
  }
  const operation = getHisOperation(
    operationId === 'synthetic-case.authored-pack.prepare'
      ? 'admin.authored-case-pack.prepare'
      : operationId,
  )
  try {
    const receipt = commands.readReceipt(context, operation.commandOperation ?? operation.id, idempotencyKey,
      [
        'admin.disease-packs.install',
        'admin.disease-packs.dev-reload',
        'admin.disease-packs.enable',
        'admin.disease-packs.disable',
        'doctor.patient.disease-pack-binding.confirm',
        'doctor.patient.disease-pack-binding.exit',
      ].includes(operation.id) ? 'workspace' : 'epoch')
    return { ...receipt, operationId }
  } catch (error) {
    if (!(error instanceof CommandReceiptNotFoundError)) throw error
    const accepted = operationId === 'encounter.consultation.ask'
      ? commands.readReceipt(context, 'consultation.doctor-turn.append', `${idempotencyKey}:doctor-turn`)
      : operationId === 'encounter.consultation.reply.retry'
        ? commands.readReceipt(context, 'consultation.reply.accept', idempotencyKey)
        : undefined
    if (accepted === undefined) throw error
    return { ...accepted, idempotencyKey, operationId, status: 'executing' as const }
  }
}
