import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const bindingRowSchema = z.object({ model_id: z.string().min(1).max(1024) })

export class ModelBindingRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  findModelId(workspaceId: string, taskId: string): string | undefined {
    const row = bindingRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT model_id FROM ai_model_binding WHERE workspace_id = ? AND task_id = ?',
      ).get(workspaceId, taskId),
    )
    return row?.model_id
  }

  insertIfAbsent(workspaceId: string, taskId: string, modelId: string): void {
    this.#database.driver.prepare(
      'INSERT OR IGNORE INTO ai_model_binding (workspace_id, task_id, model_id) VALUES (?, ?, ?)',
    ).run(workspaceId, taskId, modelId)
  }
}
