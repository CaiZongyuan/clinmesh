import type { JsonChatCompletionsProvider } from '../../../infrastructure/ai/openai-chat-completions.ts'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { ModelBindingRepository } from '../infra/model-binding-repository.ts'

/** Keeps a task's route stable across retries, settings changes and restarts. */
export class GenerationModelBinding {
  readonly #repo: ModelBindingRepository
  readonly #provider: JsonChatCompletionsProvider | undefined

  constructor(database: ClinMeshDatabase, provider: JsonChatCompletionsProvider | undefined) {
    this.#repo = new ModelBindingRepository(database)
    this.#provider = provider
  }

  async bind(workspaceId: string, taskId: string, model: string, signal?: AbortSignal): Promise<string> {
    if (this.#provider?.resolveModel === undefined) return model
    const existing = this.#repo.findModelId(workspaceId, taskId)
    if (existing !== undefined) return existing
    const resolved = await this.#provider.resolveModel(model, signal)
    if (signal?.aborted) throw new Error('Model selection was cancelled')
    this.#repo.insertIfAbsent(workspaceId, taskId, resolved)
    // Concurrent callers use the first committed selection.
    return this.#repo.findModelId(workspaceId, taskId)!
  }
}
