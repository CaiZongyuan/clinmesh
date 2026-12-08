import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { clinicalQualityReceiptSchema, type ClinicalQualityReceipt } from '@clinmesh/contracts/clinical-quality'
import { systemRoleCodeSchema, type ActorKind } from '@clinmesh/contracts/his'
import { getHisOperation, listHisOperations } from '@clinmesh/contracts/his-operations'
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

export interface ActorContext extends RepositoryContext {
  actorId: string
  actorKind?: ActorKind | undefined
  agentGrantId?: string
  locationId?: string
  organizationId?: string
  practitionerId?: string
  practitionerRoleId?: string
  roleCode: string
  scenarioRunId: string
}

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

export function provenanceAgents(context: ActorContext, responsibility: string) {
  if (context.practitionerId === undefined) {
    return [{
      ...authenticatedActorAgent(context),
      role: [nonPractitionerActorRole(context), { text: responsibility }],
      ...(context.organizationId === undefined
        ? {}
        : { onBehalfOf: { reference: `Organization/${context.organizationId}` } }),
    }]
  }
  return [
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

export interface CommandInvocation<Input, Data> {
  authorize?: () => void
  context: ActorContext
  contextRequirement?: 'active' | 'current' | 'known'
  dataSchema: z.ZodType<Data>
  expectedVersions: Record<string, string>
  idempotencyScope?: 'epoch' | 'workspace'
  idempotencyKey: string
  input: Input
  /** 仅用于重放升级前以旧请求哈希写入的已提交回执（新写入始终记录当前 `commandRequestHash`）。 */
  legacyRequestHashes?: readonly string[]
  mapExpectedVersionConflict?: (error: ExpectedVersionConflictError) => Error
  operation: string
  replay?: 'reject' | 'return'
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

function isMissingAgentGrantColumnError(error: unknown): boolean {
  return error instanceof Error
    && (
      error.message.includes('no column named agent_grant_id')
      || error.message.includes('no such column: agent_grant_id')
    )
}

const receiptLookupRowSchema = z.object({
  agent_grant_id: z.string().min(1).nullable(),
  response_json: z.string().nullable(),
  status: z.enum(['completed', 'executing']),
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

function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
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

  constructor(
    database: ClinMeshDatabase,
    fhir: FhirRepository,
    context: ActorContext,
    now: () => Date,
    onCommit?: (callback: () => void) => void,
    inTransactionHooks?: InTransactionHookRegistry,
  ) {
    this.#database = database
    this.fhir = fhir
    this.#context = context
    this.#now = now
    this.#onCommit = onCommit
    this.#inTransactionHooks = inTransactionHooks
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
  }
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
  readonly #telemetry: ClinMeshTelemetry | undefined
  readonly #workspaces: WorkspaceRepository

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
    this.#telemetry = options.telemetry
    this.#workspaces = new WorkspaceRepository(database)
  }

  get businessClock(): BusinessClock {
    return this.#businessClock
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
    this.#database.driver.transaction(() => {
      this.#appendAudit(context, operation, hashJson(input), uuidv7(), this.#now().toISOString(), outcome, [], 'R')
    }).immediate()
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
    this.#database.driver.transaction(() => {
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
    }).immediate()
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
      'context' | 'dataSchema' | 'expectedVersions' | 'idempotencyKey' | 'idempotencyScope' | 'input' | 'legacyRequestHashes' | 'operation' | 'replay'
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
    const requestHash = commandRequestHash(invocation)
    const receiptKey = [
      context.workspaceId,
      context.epoch,
      context.actorId,
      invocation.operation,
      invocation.idempotencyKey,
    ] as const
    const now = this.#now().toISOString()

    this.#database.driver.exec('BEGIN IMMEDIATE')
    try {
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
        this.#database.driver.exec('COMMIT')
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
      const response = storedCommandResponseSchema.extend({
        data: invocation.dataSchema,
      }).parse(JSON.parse(existing.response_json))
      this.#database.driver.exec('COMMIT')
      return response
    } catch (error) {
      if (this.#database.driver.inTransaction) this.#database.driver.exec('ROLLBACK')
      this.#recordFailedAttempt(context, invocation.operation, requestHash, now)
      throw error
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

  #executeCommand<Input, Data>(
    invocation: CommandInvocation<Input, Data>,
    handler: (transaction: CommandTransaction) => CommandHandlerResult<Data>,
    recordOutcome?: (outcome: CommandSpanOutcome) => void,
  ): CommandResponse<Data> {
    assertNotReenteringFromInTransactionHook(this.#database, invocation.operation, this.inTransactionHooks.isExecuting)
    const { context } = invocation
    if (context.actorKind === 'system' || systemRoleCodeSchema.safeParse(context.roleCode).success) {
      this.#authorizeSystemOperation?.({
        actor: context,
        operation: invocation.operation,
      })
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
    let tickScopeOpen = false
    this.#database.driver.exec('BEGIN IMMEDIATE')
    if (virtualClock !== undefined) {
      virtualClock.beginTransactionTickScope()
      tickScopeOpen = true
    }
    try {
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
        const response = storedCommandResponseSchema.extend({
          data: invocation.dataSchema,
        }).parse(JSON.parse(existing.response_json))
        this.#database.driver.exec('COMMIT')
        if (tickScopeOpen) {
          tickScopeOpen = false
          virtualClock!.commitTransactionTickScope({ isolateErrors: true })
        }
        recordOutcome?.({
          outcome: 'replayed',
          replay: true,
          requestId: response.requestId,
          auditId: response.auditId,
          effectCount: response.effects.length,
          warningCount: response.warnings.length,
        })
        return response
      }

      if (invocation.contextRequirement === 'current') {
        this.#workspaces.assertCurrent(context, context.scenarioRunId)
      } else if (invocation.contextRequirement === 'known') {
        this.#workspaces.assertKnown(context, context.scenarioRunId)
      } else {
        this.#workspaces.assertActive(context, context.scenarioRunId)
      }

      invocation.authorize?.()
      this.#checkExpectedVersions(context, invocation.expectedVersions)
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
          invocation.operation,
          invocation.idempotencyKey,
          requestHash,
          now,
          now,
        )
      } catch (error) {
        if (!isMissingAgentGrantColumnError(error)) throw error
        if (context.agentGrantId !== undefined) {
          throw new Error('command_receipt.agent_grant_id column is required when executing with an Agent Grant', {
            cause: error,
          })
        }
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
          invocation.operation,
          invocation.idempotencyKey,
          requestHash,
          now,
          now,
        )
      }

      const onCommitCallbacks: Array<() => void> = []
      const operationOwnerModule = invocation.sourceModule ?? OPERATION_OWNER_MODULE_MAP.get(invocation.operation)
      const transactionFhir = operationOwnerModule === undefined
        ? this.#fhir
        : this.#fhir.forModule(operationOwnerModule)
      const result = handler(
        new CommandTransaction(
          this.#database,
          transactionFhir,
          context,
          this.#now,
          callback => {
            onCommitCallbacks.push(callback)
          },
          this.inTransactionHooks,
        ),
      )
      const auditId = uuidv7()
      const requestId = uuidv7()
      const response: CommandResponse<Data> = {
        ...result,
        auditId,
        requestId,
        warnings: result.warnings ?? [],
      }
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
      this.#database.driver.exec('COMMIT')
      if (tickScopeOpen) {
        tickScopeOpen = false
        virtualClock!.commitTransactionTickScope({ isolateErrors: true })
      }
      for (const callback of onCommitCallbacks) {
        // Best-effort post-commit hooks cannot turn a committed Command into a failure.
        try {
          callback()
        } catch {
          // Isolate post-commit hook failures so commit completion and remaining hooks succeed.
        }
      }
      for (const listener of this.#listeners) {
        // Best-effort notifications cannot turn a committed Command into a failure.
        try { listener(context, result.effects) } catch { /* Queries recover missed notifications. */ }
      }
      recordOutcome?.({
        outcome: 'committed',
        replay: false,
        requestId,
        auditId,
        effectCount: result.effects.length,
        warningCount: response.warnings.length,
      })
      return response
    } catch (error) {
      if (this.#database.driver.inTransaction) this.#database.driver.exec('ROLLBACK')
      if (tickScopeOpen) {
        tickScopeOpen = false
        virtualClock!.rollbackTransactionTickScope()
      }
      this.#recordFailedAttempt(context, invocation.operation, requestHash, now)
      if (
        error instanceof ExpectedVersionConflictError
        && invocation.mapExpectedVersionConflict !== undefined
      ) {
        throw invocation.mapExpectedVersionConflict(error)
      }
      throw error
    }
  }

  readReceipt(
    context: ActorContext,
    operationId: string,
    idempotencyKey: string,
  ) {
    let rawRow: unknown
    try {
      rawRow = this.#database.driver.prepare(`
        SELECT agent_grant_id, response_json, status
        FROM command_receipt
        WHERE workspace_id = ? AND epoch = ? AND actor_id = ?
          AND practitioner_role_id IS ? AND operation = ? AND idempotency_key = ?
      `).get(
        context.workspaceId,
        context.epoch,
        context.actorId,
        context.practitionerRoleId ?? null,
        operationId,
        idempotencyKey,
      )
    } catch (error) {
      if (!isMissingAgentGrantColumnError(error)) throw error
      rawRow = this.#database.driver.prepare(`
        SELECT NULL AS agent_grant_id, response_json, status
        FROM command_receipt
        WHERE workspace_id = ? AND epoch = ? AND actor_id = ?
          AND practitioner_role_id IS ? AND operation = ? AND idempotency_key = ?
      `).get(
        context.workspaceId,
        context.epoch,
        context.actorId,
        context.practitionerRoleId ?? null,
        operationId,
        idempotencyKey,
      )
    }
    const row = receiptLookupRowSchema.optional().parse(rawRow)
    if (row === undefined) {
      throw new CommandReceiptNotFoundError('The Command receipt was not found')
    }
    return {
      ...(row.agent_grant_id === null ? {} : { agentGrantId: row.agent_grant_id }),
      idempotencyKey,
      operationId,
      ...(row.response_json === null ? {} : { response: JSON.parse(row.response_json) as unknown }),
      status: row.status,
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
    const currentHash = hashJson({
      actorId: context.actorId,
      ...(context.agentGrantId === undefined ? {} : { agentGrantId: context.agentGrantId }),
      auditId,
      operation,
      practitionerId: context.practitionerId,
      practitionerRoleId: context.practitionerRoleId,
      previousHash: head.hash,
      requestHash,
      roleCode: context.roleCode,
      sequence,
      timestamp,
    })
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
    } catch (error) {
      if (!isMissingAgentGrantColumnError(error)) throw error
      if (context.agentGrantId !== undefined) {
        throw new Error('audit_log.agent_grant_id column is required when auditing with an Agent Grant', {
          cause: error,
        })
      }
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
  const operation = getHisOperation(
    operationId === 'synthetic-case.authored-pack.prepare'
      ? 'admin.authored-case-pack.prepare'
      : operationId,
  )
  try {
    const receipt = commands.readReceipt(context, operation.commandOperation ?? operation.id, idempotencyKey)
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
