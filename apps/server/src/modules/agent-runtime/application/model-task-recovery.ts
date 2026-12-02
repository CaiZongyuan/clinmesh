import { z } from 'zod'
import {
  ChatCompletionRequestControlError,
  ChatCompletionsError,
  StructuredOutputValidationError,
  type JsonChatCompletionInput,
  type JsonChatCompletionsProvider,
} from '../../../infrastructure/ai/openai-chat-completions.ts'
import { LaboratoryServicePublicationRepository } from '../../../infrastructure/sqlite/laboratory-service-publication-repository.ts'
import {
  OutboxRepository,
  WorkspaceRepository,
  canonicalJsonHash,
  type ClinMeshDatabase,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
} from '../../../kernel/index.ts'
import { PatientPersonaRepository, SyntheticCaseRepository } from '../../case-simulation/index.ts'
import { ModelTaskRepository } from '../infra/model-task-repository.ts'
import {
  ModelTaskOutcomeUnknownError,
  ModelUsageControlError,
  modelTaskOutcomeUnknown,
  modelUsageControlFailure,
  type ModelTaskWaitingReadPort,
} from '../ports.ts'

export { ModelTaskOutcomeUnknownError, modelTaskOutcomeUnknown }

const resultSchema = z.object({ content: z.string(), model: z.string() }).strict()

/** Only the fixed safe domain code is persisted; no message, path, model field or full cause is stored. */
function invalidOutputCode(error: unknown): string | undefined {
  const seen = new Set<unknown>()
  while (error instanceof Error && !seen.has(error)) {
    if (
      error instanceof ChatCompletionsError
      && error.code === 'AI_RESPONSE_INVALID'
      && error.cause instanceof StructuredOutputValidationError
    ) {
      return error.cause.code
    }
    seen.add(error)
    error = error.cause
  }
  return undefined
}

function createDefaultWaitingReader(database: ClinMeshDatabase): ModelTaskWaitingReadPort {
  const workspaces = new WorkspaceRepository(database)
  const outbox = new OutboxRepository(database)
  const syntheticCases = new SyntheticCaseRepository(database)
  const personas = new PatientPersonaRepository(database, syntheticCases)
  const publications = new LaboratoryServicePublicationRepository(database)
  return {
    getActiveEpoch(workspaceId: string): string | undefined {
      const state = workspaces.getWorkspaceState(workspaceId)
      return state?.activeEpoch ?? undefined
    },
    listActivePersonaJobIds(workspaceId: string): readonly string[] {
      return personas.listActiveJobIds(workspaceId)
    },
    listActivePublicationJobIds(workspaceId: string, epoch: string): readonly string[] {
      return publications.listActiveJobIds(workspaceId, epoch)
    },
    listFailedOrClaimedOutboxEventIds(workspaceId: string, epoch: string): readonly string[] {
      return outbox.listFailedOrClaimedEventIds(workspaceId, epoch)
    },
  }
}

export function modelControlWaitingCount(
  database: ClinMeshDatabase,
  workspaceId: string,
  reader?: ModelTaskWaitingReadPort,
): number {
  const waitingReader = reader ?? createDefaultWaitingReader(database)
  const activeEpoch = waitingReader.getActiveEpoch(workspaceId)
  if (activeEpoch === undefined) return 0

  const taskRepo = new ModelTaskRepository(database)
  const uniquePendingKeys = new Set<string>()

  const blockedTaskIds = taskRepo.listBlockedTaskIds(workspaceId, activeEpoch)
  if (blockedTaskIds.length > 0) {
    const activeJobIds = new Set<string>([
      ...waitingReader.listActivePersonaJobIds(workspaceId),
      ...waitingReader.listActivePublicationJobIds(workspaceId, activeEpoch),
    ])
    for (const taskId of blockedTaskIds) {
      if (activeJobIds.has(taskId)) uniquePendingKeys.add(taskId)
    }
  }

  const waitingEventIds = taskRepo.listWaitingEventIds(workspaceId, activeEpoch)
  if (waitingEventIds.length > 0) {
    const pendingOutboxIds = new Set<string>(waitingReader.listFailedOrClaimedOutboxEventIds(workspaceId, activeEpoch))
    for (const eventId of waitingEventIds) {
      if (pendingOutboxIds.has(eventId)) uniquePendingKeys.add(eventId)
    }
  }

  for (const attemptId of taskRepo.listActiveReplyWaitIds(workspaceId, activeEpoch, new Date().toISOString())) {
    uniquePendingKeys.add(attemptId)
  }

  return uniquePendingKeys.size
}

/** Owns only private execution results; authorization and publishing stay with each business service. */
export class ModelTaskRecovery {
  // Scheduling hints only: a restart permits one safe recheck of the durable refusal.
  readonly #blockedPolicy = new Map<string, string | null>()
  readonly #repo: ModelTaskRepository
  readonly #outbox: OutboxRepository
  readonly #control: {
    canDispatch(workspaceId: string): boolean
    automaticRetries(workspaceId: string): boolean
    recoveryState(workspaceId: string): string
  }

  constructor(
    database: ClinMeshDatabase,
    control: {
      canDispatch(workspaceId: string): boolean
      automaticRetries(workspaceId: string): boolean
      recoveryState(workspaceId: string): string
    },
  ) {
    this.#repo = new ModelTaskRepository(database)
    this.#outbox = new OutboxRepository(database)
    this.#control = control
    this.#repo.markDispatchingUnknown()
  }

  provider(provider: JsonChatCompletionsProvider): JsonChatCompletionsProvider {
    return {
      ...(provider.supportsRequestControl === undefined ? {} : { supportsRequestControl: provider.supportsRequestControl }),
      ...(provider.supportsUsageAccounting === undefined ? {} : { supportsUsageAccounting: provider.supportsUsageAccounting }),
      ...(provider.resolveModel === undefined ? {} : { resolveModel: (model, signal) => provider.resolveModel!(model, signal) }),
      completeJson: async (input) => {
        try {
          return await this.#complete(provider, input)
        } catch (error) {
          if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('SQLITE_')) {
            throw new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', 'workspace')
          }
          throw error
        }
      },
    }
  }

  claimable(workspaceId: string, taskId: string): boolean {
    const blocked = this.#repo.hasBlockedStep(workspaceId, taskId)
    // Fresh work must reach the normal refusal path so waiting state and rejection remain visible.
    return !blocked || this.ready(workspaceId, taskId)
  }

  ready(workspaceId: string, taskId: string): boolean {
    if (!this.#ready(workspaceId, `task:${taskId}`)) return false
    const retryDisabled = this.#repo.hasRetryDisabledBlockedStep(workspaceId, taskId)
    return !retryDisabled || this.#control.automaticRetries(workspaceId)
  }

  #ready(workspaceId: string, task: string): boolean {
    try {
      const blocked = this.#blockedPolicy.get(JSON.stringify([workspaceId, task]))
      // Runtime configuration is immutable here; only a replacement recovery owner can recheck it.
      if (blocked === null || !this.#control.canDispatch(workspaceId)) return false
      return blocked === undefined || blocked !== this.#control.recoveryState(workspaceId)
    } catch {
      return false
    }
  }

  #block(workspaceId: string, task: string, failure: ModelUsageControlError, untilRestart = false): void {
    if (failure.recoveryState === undefined && !untilRestart) return
    const key = JSON.stringify([workspaceId, task])
    this.#blockedPolicy.delete(key)
    // Expired/superseded work can disappear outside this service; evicting a hint only permits a safe recheck.
    if (this.#blockedPolicy.size >= 4096) this.#blockedPolicy.delete(this.#blockedPolicy.keys().next().value!)
    this.#blockedPolicy.set(key, untilRestart ? null : failure.recoveryState!)
  }

  async #complete(provider: JsonChatCompletionsProvider, input: JsonChatCompletionInput) {
    const context = input.usageContext
    if (context === undefined) return provider.completeJson(input)
    const stepKey = canonicalJsonHash({
      stage: context.stage,
      schema: input.schemaName,
      model: input.model,
      jsonSchema: input.jsonSchema,
      systemPrompt: input.systemPrompt,
      userPayload: input.userPayload,
    })
    this.#repo.ensureStepPending(context.workspaceId, context.epoch, context.taskId, stepKey)
    const read = () => this.#repo.getStep(context.workspaceId, context.epoch, context.taskId, stepKey)
    const previous = read()
    if (previous.status === 'succeeded') return resultSchema.parse(JSON.parse(previous.result_json!))
    if (previous.status === 'unknown' || previous.status === 'dispatching') throw new ModelTaskOutcomeUnknownError()
    let outstanding = false
    let checkpointPending = false
    let attemptedKind = previous.blocked_kind ?? input.usageKind ?? 'initial'
    const request = {
      ...input,
      usageKind: attemptedKind,
      onBeforeUsageRequest: (metadata: { kind: 'initial' | 'format-repair' | 'rate-limit-retry' }) => {
        attemptedKind = metadata.kind
        input.onBeforeUsageRequest?.(metadata)
      },
      onBeforeRequest: () => {
        const row = read()
        if (row.request_count > 0 && !this.#control.automaticRetries(context.workspaceId)) {
          throw new ModelUsageControlError('MODEL_RETRY_DISABLED', 'workspace')
        }
        const structuredLimit = input.maxAttempts ?? 3
        if (
          row.request_count >= structuredLimit
          || (attemptedKind === 'rate-limit-retry' && row.rate_limit_count >= 1)
          || (attemptedKind === 'format-repair' && row.repair_count >= structuredLimit - 1)
        ) {
          // 预算拒绝按持久安全分类回放，业务服务只识别自身白名单标记。
          throw new ChatCompletionsError(
            'AI_RESPONSE_INVALID',
            'The original structured response attempt budget was exhausted',
            row.invalid_code === null ? undefined : { validationIssues: [{ code: row.invalid_code, path: '' }] },
          )
        }
        input.onBeforeRequest?.()
        this.#repo.markStepDispatching(
          context.workspaceId,
          context.epoch,
          context.taskId,
          stepKey,
          attemptedKind === 'format-repair' ? 1 : 0,
          attemptedKind === 'rate-limit-retry' ? 1 : 0,
        )
        outstanding = true
      },
      onRequestComplete: () => {
        input.onRequestComplete?.()
        outstanding = false
        // Keep the durable dispatch marker until a result or proven refusal is saved.
        // A crash between a completed response and checkpoint persistence must remain unknown.
      },
    }
    try {
      if (provider.supportsRequestControl !== true) request.onBeforeRequest()
      const result = await provider.completeJson(request)
      if (provider.supportsRequestControl !== true) request.onRequestComplete()
      const checkpoint = resultSchema.parse(result)
      checkpointPending = true
      this.#repo.markStepSucceeded(context.workspaceId, context.epoch, context.taskId, stepKey, JSON.stringify(checkpoint))
      this.#blockedPolicy.delete(JSON.stringify([context.workspaceId, `task:${context.taskId}`]))
      return result
    } catch (error) {
      if (
        provider.supportsRequestControl !== true
        && error instanceof ChatCompletionsError
        && error.code !== 'AI_TIMEOUT'
        && (error.code !== 'AI_REQUEST_FAILED' || error.httpStatus !== undefined)
      ) {
        outstanding = false
      }
      // A refusal before the next dispatch does not make an earlier incomplete request safe to repeat.
      const blocked = modelUsageControlFailure(error)
      if (error instanceof ChatCompletionRequestControlError && error.requestKind !== undefined) {
        attemptedKind = error.requestKind
      }
      if (outstanding || checkpointPending) {
        try {
          this.#repo.markStepUnknown(context.workspaceId, context.epoch, context.taskId, stepKey)
        } catch {
          // The durable dispatch marker remains conservative if storage is unavailable.
        }
        throw new ModelTaskOutcomeUnknownError(error)
      }
      this.#repo.markStepRetryOrBlocked(context.workspaceId, context.epoch, context.taskId, stepKey, {
        status: blocked === undefined ? 'pending' : 'blocked',
        blockedKind: attemptedKind,
        blockedCode: blocked?.code ?? null,
        invalidCode: invalidOutputCode(error) ?? null,
      })
      if (blocked !== undefined) this.#block(context.workspaceId, `task:${context.taskId}`, blocked)
      throw error
    }
  }

  defer(event: OutboxHandlerInput, error: unknown, waitUntil?: 'runtime-restart'): OutboxHandlerResult | undefined {
    if (modelTaskOutcomeUnknown(error)) return { status: 'ambiguous' }
    const failure = modelUsageControlFailure(error)
    if (failure === undefined) return undefined
    this.#repo.upsertTaskWait(event.workspaceId, event.epoch, event.eventId, failure.code)
    this.#block(event.workspaceId, `event:${event.eventId}`, failure, waitUntil === 'runtime-restart')
    return { status: 'model-blocked' }
  }

  wake(): void {
    const end = this.#repo.maxTaskWaitPosition()
    let position = 0
    while (position < end) {
      const rows = this.#repo.listTaskWaitPage(position, end, 100)
      if (rows.length === 0) break
      for (const row of rows) {
        position = row.position
        if (
          !this.#ready(row.workspace_id, `event:${row.event_id}`)
          || (row.reason === 'MODEL_RETRY_DISABLED' && !this.#control.automaticRetries(row.workspace_id))
        ) {
          continue
        }
        const status = this.#outbox.rescheduleFailedEvent(
          row.workspace_id,
          row.epoch,
          row.event_id,
          new Date().toISOString(),
        )
        // A policy update can arrive while the refusal's outbox lease is still completing.
        if (status === 'still-claimed') continue
        this.#repo.deleteTaskWait(row.workspace_id, row.epoch, row.event_id)
        this.#blockedPolicy.delete(JSON.stringify([row.workspace_id, `event:${row.event_id}`]))
      }
    }
  }
}
