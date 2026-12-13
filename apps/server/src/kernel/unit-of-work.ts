import { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import { WorkspaceRepository } from '../infrastructure/sqlite/workspace-repository.ts'
import { VirtualBusinessClock, createBusinessClock, type BusinessClock } from './business-clock.ts'
import {
  CommandExecutor,
  type RunInTransactionOptions,
  type SilentPreviewResult,
  type SyncTransactionResult,
} from './command-executor.ts'
import { InTransactionHookRegistry } from './in-transaction-hooks.ts'
import type { ClinMeshTelemetry } from './telemetry.ts'

export {
  ClinMeshDatabase,
  applyMigrations,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  verifyMigrations,
  type DatabaseDiagnostics,
  type MigrationResult,
  type OpenDatabaseOptions,
} from '../infrastructure/sqlite/database.ts'
export {
  FHIR_LEGACY_SOURCE_MODULE,
  FHIR_RESOURCE_OWNER_MODULES,
  FhirRepository,
  FhirRepositoryError,
  isModuleAuthorizedForLegacyFhirResource,
  type FhirAccessFilter,
  type FhirChangeFeedPage,
  type FhirChangeLogEntry,
  type FhirCrossModuleWriteDetails,
  type FhirReadOptions,
  type FhirRepositoryErrorCode,
  type FhirRepositoryOptions,
  type FhirSearchPage,
  type FhirSourceModule,
  type FhirWriteOptions,
  type RepositoryContext,
} from '../infrastructure/sqlite/fhir-repository.ts'
export {
  WorkspaceContextError,
  WorkspaceRepository,
  readFromDatabaseFileReadOnly,
  type InstallWorkspaceInput,
  type ReadonlySqliteDriver,
  type ReadonlySqliteStatement,
} from '../infrastructure/sqlite/workspace-repository.ts'
export {
  OutboxRepository,
  type ClaimOptions,
  type OutboxClaim,
  type OutboxCompletion,
  type OutboxEventView,
} from '../infrastructure/sqlite/outbox-repository.ts'
export {
  CommandConflictError,
  CommandExecutor,
  CommandNotPreviewableError,
  CommandReceiptNotFoundError,
  CommandTransaction,
  ExpectedVersionConflictError,
  UnmanagedCommandTransactionError,
  commandRequestHash,
  computeAuditEntryHash,
  provenanceAgents,
  readHisCommandReceipt,
  resolveActorKind,
  type ActorContext,
  type SystemActorScope,
  type CommandBeforeCommitContext,
  type CommandBeforeCommitHook,
  type CommandEffect,
  type CommandHandlerResult,
  type CommandInvocation,
  type CommandReceiptRecoveryQuery,
  type CommandReceiptRecoveryResult,
  type CommandResponse,
  type OuterTransactionPostCommitSink,
  type RecoveredCommandReceipt,
  type RunInTransactionOptions,
  type SilentPreviewResult,
  type SyncTransactionResult,
} from './command-executor.ts'
export {
  OutboxDispatcher,
  type OutboxHandler,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
} from './outbox-dispatcher.ts'

export interface UnitOfWork {
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly workspaces: WorkspaceRepository
  readonly commands: CommandExecutor
  readonly businessClock: BusinessClock
  readonly inTransactionHooks: InTransactionHookRegistry
  readonly telemetry?: ClinMeshTelemetry | undefined
  inTransaction(): boolean
  runInTransaction<T>(
    work: () => SyncTransactionResult<T>,
    options?: RunInTransactionOptions,
  ): T
  runSilentPreview<T>(work: () => SyncTransactionResult<T>): SilentPreviewResult<T>
}

export interface CreateSqliteUnitOfWorkOptions {
  readonly database: ClinMeshDatabase
  readonly fhir?: FhirRepository
  readonly workspaces?: WorkspaceRepository
  readonly commands?: CommandExecutor
  readonly businessClock?: BusinessClock
  readonly inTransactionHooks?: InTransactionHookRegistry
  readonly telemetry?: ClinMeshTelemetry
  readonly cursorSecret?: string
  readonly now?: () => Date
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function'
  )
}

const ASYNC_TRANSACTION_ERROR_MESSAGE =
  'SqliteUnitOfWork.runInTransaction requires a synchronous callback; Promise/thenable return values are forbidden'
const ASYNC_BEFORE_COMMIT_ERROR_MESSAGE =
  'SqliteUnitOfWork.runInTransaction beforeCommit hook must be synchronous; Promise/thenable return values are forbidden'

/**
 * Shared single-SQLite Unit of Work. When invoked inside an existing
 * `BEGIN IMMEDIATE` transaction (for example inside `CommandExecutor.execute`),
 * `runInTransaction` creates a SQLite `SAVEPOINT` so inner errors roll back
 * cleanly without corrupting or aborting the outer transaction.
 */
export class SqliteUnitOfWork implements UnitOfWork {
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly workspaces: WorkspaceRepository
  readonly commands: CommandExecutor
  readonly businessClock: BusinessClock
  readonly inTransactionHooks: InTransactionHookRegistry
  readonly telemetry: ClinMeshTelemetry | undefined
  #savepointSequence = 0

  constructor(options: CreateSqliteUnitOfWorkOptions) {
    this.database = options.database
    this.telemetry = options.telemetry
    this.businessClock = options.businessClock ?? options.commands?.businessClock ?? createBusinessClock({
      mode: 'virtual',
      database: options.database,
    })
    if (
      options.commands !== undefined
      && options.inTransactionHooks !== undefined
      && options.commands.inTransactionHooks !== options.inTransactionHooks
    ) {
      throw new Error(
        'SqliteUnitOfWork received mismatched commands.inTransactionHooks and inTransactionHooks instances',
      )
    }
    this.inTransactionHooks = options.inTransactionHooks
      ?? options.commands?.inTransactionHooks
      ?? new InTransactionHookRegistry({ database: options.database })
    if (this.inTransactionHooks.database !== options.database) {
      throw new Error('SqliteUnitOfWork received an InTransactionHookRegistry bound to a different database instance')
    }
    const fhirOptions = {
      ...(options.cursorSecret === undefined ? {} : { cursorSecret: options.cursorSecret }),
      ...(options.now === undefined ? {} : { now: options.now }),
    }
    this.fhir = options.fhir ?? new FhirRepository(options.database, fhirOptions)
    this.workspaces = options.workspaces ?? new WorkspaceRepository(options.database)
    const commandOptions = {
      businessClock: this.businessClock,
      inTransactionHooks: this.inTransactionHooks,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
    }
    this.commands = options.commands ?? new CommandExecutor(options.database, this.fhir, commandOptions)
  }

  inTransaction(): boolean {
    return this.database.driver.inTransaction
  }

  runInTransaction<T>(
    work: () => SyncTransactionResult<T>,
    options?: RunInTransactionOptions,
  ): T {
    const isNested = this.database.driver.inTransaction
    if (this.telemetry === undefined) {
      return this.#runTransactionBody(work, isNested, options)
    }
    return this.telemetry.runTransactionSpan(
      { mode: isNested ? 'savepoint' : 'immediate', nested: isNested },
      () => this.#runTransactionBody(work, isNested, options),
    )
  }

  runSilentPreview<T>(work: () => SyncTransactionResult<T>): SilentPreviewResult<T> {
    return this.commands.runSilentPreview(work)
  }

  #runTransactionBody<T>(
    work: () => SyncTransactionResult<T>,
    isNested: boolean,
    options?: RunInTransactionOptions,
  ): T {
    const virtualClock = this.businessClock instanceof VirtualBusinessClock
      ? this.businessClock
      : undefined

    if (isNested) {
      this.#savepointSequence += 1
      const savepointName = `clinmesh_uow_sp_${this.#savepointSequence}`
      this.database.driver.exec(`SAVEPOINT ${savepointName}`)
      let savepointOpen = true
      let tickScopeOpen = false
      if (virtualClock !== undefined && virtualClock.hasActiveTransactionTickScope()) {
        virtualClock.beginTransactionTickScope()
        tickScopeOpen = true
      }
      let commandScopeOpen = false
      if (this.commands.hasActiveTransactionScope()) {
        this.commands.beginTransactionScope()
        commandScopeOpen = true
      }
      try {
        const result = work()
        if (isThenable(result)) {
          throw new Error(ASYNC_TRANSACTION_ERROR_MESSAGE)
        }
        if (options?.beforeCommit !== undefined && !this.commands.isInSilentScope()) {
          const hookResult: unknown = options.beforeCommit()
          if (isThenable(hookResult)) {
            throw new Error(ASYNC_BEFORE_COMMIT_ERROR_MESSAGE)
          }
        }
        this.database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
        savepointOpen = false
        if (commandScopeOpen) {
          commandScopeOpen = false
          this.commands.detachCommittedTransactionScope()
        }
        if (tickScopeOpen) {
          tickScopeOpen = false
          virtualClock!.commitTransactionTickScope()
        }
        return result
      } catch (error) {
        if (savepointOpen && this.database.driver.inTransaction) {
          savepointOpen = false
          this.database.driver.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`)
          this.database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
        }
        if (commandScopeOpen) {
          commandScopeOpen = false
          this.commands.rollbackTransactionScope()
        }
        if (tickScopeOpen) {
          tickScopeOpen = false
          virtualClock!.rollbackTransactionTickScope()
        }
        throw error
      }
    }

    this.database.driver.exec('BEGIN IMMEDIATE')
    let tickScopeOpen = false
    if (virtualClock !== undefined) {
      virtualClock.beginTransactionTickScope()
      tickScopeOpen = true
    }
    this.commands.beginTransactionScope()
    let commandScopeOpen = true
    try {
      const result = work()
      if (isThenable(result)) {
        throw new Error(ASYNC_TRANSACTION_ERROR_MESSAGE)
      }
      if (options?.beforeCommit !== undefined) {
        const hookResult: unknown = options.beforeCommit()
        if (isThenable(hookResult)) {
          throw new Error(ASYNC_BEFORE_COMMIT_ERROR_MESSAGE)
        }
      }
      this.database.driver.exec('COMMIT')
      commandScopeOpen = false
      const flushCommandPostCommit = this.commands.detachCommittedTransactionScope()
      if (tickScopeOpen) {
        tickScopeOpen = false
        virtualClock!.commitTransactionTickScope({ isolateErrors: true })
      }
      flushCommandPostCommit?.()
      return result
    } catch (error) {
      if (this.database.driver.inTransaction) {
        this.database.driver.exec('ROLLBACK')
      }
      const pendingFailedAttempt = commandScopeOpen ? this.commands.takePendingFailedAttempt() : undefined
      if (commandScopeOpen) {
        commandScopeOpen = false
        this.commands.rollbackTransactionScope()
      }
      if (tickScopeOpen) {
        tickScopeOpen = false
        virtualClock!.rollbackTransactionTickScope()
      }
      if (options?.auditFailedCommand === true && pendingFailedAttempt !== undefined) {
        this.commands.persistFailedAttempt(pendingFailedAttempt)
      }
      throw error
    }
  }
}

declare const PORT_TOKEN_TYPE: unique symbol

export interface PortToken<T> {
  readonly id: string
  readonly owner?: string
  readonly description?: string
  readonly [PORT_TOKEN_TYPE]?: T
}

export function createPortToken<T>(
  id: string,
  metadata: { owner?: string; description?: string } = {},
): PortToken<T> {
  const trimmed = id.trim()
  if (trimmed.length === 0) {
    throw new Error('PortToken id must be a non-empty string')
  }
  return Object.freeze({
    id: trimmed,
    ...(metadata.owner === undefined ? {} : { owner: metadata.owner }),
    ...(metadata.description === undefined ? {} : { description: metadata.description }),
  }) as PortToken<T>
}

export type PortRegistryErrorCode = 'PORT_ALREADY_REGISTERED' | 'PORT_NOT_REGISTERED'

export class PortRegistryError extends Error {
  readonly code: PortRegistryErrorCode
  readonly portId: string

  constructor(code: PortRegistryErrorCode, portId: string, message: string) {
    super(message)
    this.name = 'PortRegistryError'
    this.code = code
    this.portId = portId
  }
}

export interface RegisteredPortMetadata {
  readonly id: string
  readonly owner?: string
  readonly providerModuleId?: string
  readonly description?: string
}

interface StoredPortEntry {
  readonly token: PortToken<unknown>
  readonly implementation: unknown
  readonly providerModuleId?: string
}

export interface PortRegistryOptions {
  readonly transformOnRegister?: <T>(token: PortToken<T>, implementation: T) => T
}

export class PortRegistry {
  readonly #entries = new Map<string, StoredPortEntry>()
  readonly #transformOnRegister: PortRegistryOptions['transformOnRegister']

  constructor(options?: PortRegistryOptions) {
    this.#transformOnRegister = options?.transformOnRegister
  }

  register<T>(
    token: PortToken<T>,
    implementation: NoInfer<T>,
    options: { providerModuleId?: string } = {},
  ): void {
    if (this.#entries.has(token.id)) {
      throw new PortRegistryError(
        'PORT_ALREADY_REGISTERED',
        token.id,
        `Port "${token.id}" is already registered`,
      )
    }
    const storedImplementation = this.#transformOnRegister === undefined
      ? implementation
      : this.#transformOnRegister(token, implementation)
    this.#entries.set(token.id, {
      token: token as PortToken<unknown>,
      implementation: storedImplementation,
      ...(options.providerModuleId === undefined ? {} : { providerModuleId: options.providerModuleId }),
    })
  }

  resolve<T>(token: PortToken<T>): T {
    const entry = this.#entries.get(token.id)
    if (entry === undefined) {
      throw new PortRegistryError(
        'PORT_NOT_REGISTERED',
        token.id,
        `Port "${token.id}" is not registered`,
      )
    }
    return entry.implementation as T
  }

  tryResolve<T>(token: PortToken<T>): T | undefined {
    const entry = this.#entries.get(token.id)
    return entry === undefined ? undefined : (entry.implementation as T)
  }

  has(tokenOrId: PortToken<unknown> | string): boolean {
    const id = typeof tokenOrId === 'string' ? tokenOrId : tokenOrId.id
    return this.#entries.has(id)
  }

  getMetadata(tokenOrId: PortToken<unknown> | string): RegisteredPortMetadata | undefined {
    const id = typeof tokenOrId === 'string' ? tokenOrId : tokenOrId.id
    const entry = this.#entries.get(id)
    if (entry === undefined) return undefined
    return {
      id: entry.token.id,
      ...(entry.token.owner === undefined ? {} : { owner: entry.token.owner }),
      ...(entry.token.description === undefined ? {} : { description: entry.token.description }),
      ...(entry.providerModuleId === undefined ? {} : { providerModuleId: entry.providerModuleId }),
    }
  }

  unregister(tokenOrId: PortToken<unknown> | string): boolean {
    const id = typeof tokenOrId === 'string' ? tokenOrId : tokenOrId.id
    return this.#entries.delete(id)
  }

  unregisterByModule(providerModuleId: string): number {
    let removed = 0
    for (const [id, entry] of this.#entries) {
      if (entry.providerModuleId === providerModuleId) {
        this.#entries.delete(id)
        removed += 1
      }
    }
    return removed
  }

  listRegistered(): RegisteredPortMetadata[] {
    return [...this.#entries.values()]
      .map(entry => ({
        id: entry.token.id,
        ...(entry.token.owner === undefined ? {} : { owner: entry.token.owner }),
        ...(entry.token.description === undefined ? {} : { description: entry.token.description }),
        ...(entry.providerModuleId === undefined ? {} : { providerModuleId: entry.providerModuleId }),
      }))
      .toSorted((left, right) => left.id.localeCompare(right.id))
  }

  clear(): void {
    this.#entries.clear()
  }
}
