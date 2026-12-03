import { modelUsageRetentionSchema, type ModelUsageRetentionUpdate } from '@clinmesh/contracts/model-usage'
import type { ActorContext, ClinMeshDatabase, CommandExecutor } from '../../../kernel/index.ts'
import { ModelUsageRetentionRepository } from '../infra/model-usage-retention-repository.ts'
import { ModelUsagePolicyError } from '../ports.ts'

/** Retention settings and detail lifecycle never change budget counters. */
export class ModelUsageRetention {
  readonly #repo: ModelUsageRetentionRepository
  readonly #commands: CommandExecutor

  constructor(database: ClinMeshDatabase, commands: CommandExecutor) {
    this.#repo = new ModelUsageRetentionRepository(database)
    this.#commands = commands
  }

  read(workspaceId: string) {
    return this.#repo.readPolicy(workspaceId)
  }

  update(context: ActorContext, input: ModelUsageRetentionUpdate, key: string) {
    if (context.roleCode !== 'administrator') throw new ModelUsagePolicyError('ROLE_NOT_ALLOWED', 403)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      idempotencyScope: 'workspace',
      dataSchema: modelUsageRetentionSchema,
      expectedVersions: {},
      idempotencyKey: key,
      input,
      operation: 'model-usage.retention.update',
    }, () => {
      if (this.read(context.workspaceId).version !== input.expectedVersion) {
        throw new ModelUsagePolicyError('EXPECTED_VERSION_CONFLICT', 409)
      }
      this.#repo.updateDays(context.workspaceId, input.days)
      this.compact(context.workspaceId)
      return { data: this.read(context.workspaceId), effects: [] }
    }).data
  }

  compact(workspaceId: string): void {
    const nowIso = new Date().toISOString()
    this.#repo.compactWorkspace(workspaceId, nowIso, (expiredIds) => {
      // A Command receipt must not provide a second copy of expired request details.
      this.#commands.redactExpiredModelUsageReceipts(workspaceId, expiredIds)
    })
  }

  compactAll(): void {
    for (const workspaceId of this.#repo.listDistinctAttemptWorkspaceIds()) {
      this.compact(workspaceId)
    }
  }
}
