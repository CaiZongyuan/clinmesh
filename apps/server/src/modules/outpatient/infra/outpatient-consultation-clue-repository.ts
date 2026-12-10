import { consultationClueSchema, type ConsultationClue } from '@clinmesh/contracts/disease-pack-preload'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

const storedRowSchema = z.object({
  clues_json: z.string(),
  dismissed_packs_json: z.string(),
  source_revision: z.number().int().nonnegative(),
  version: z.number().int().positive(),
}).strict()

export interface ConsultationClueState {
  readonly clues: readonly ConsultationClue[]
  readonly dismissedPackIds: readonly string[]
  readonly sourceRevision: number
  readonly version: number
}

/** Owns encounter-scoped, unconfirmed consultation clues; never creates clinical facts. */
export class OutpatientConsultationClueRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  read(context: RepositoryContext, caseId: string): ConsultationClueState {
    const row = storedRowSchema.optional().parse(this.#database.driver.prepare(`
      SELECT clues_json, dismissed_packs_json, source_revision, version
      FROM outpatient_consultation_clue_state
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
    `).get(context.workspaceId, context.epoch, caseId))
    if (row === undefined) return { clues: [], dismissedPackIds: [], sourceRevision: 0, version: 0 }
    return {
      clues: z.array(consultationClueSchema).parse(JSON.parse(row.clues_json)),
      dismissedPackIds: z.array(z.string().min(1)).parse(JSON.parse(row.dismissed_packs_json)),
      sourceRevision: row.source_revision,
      version: row.version,
    }
  }

  save(context: RepositoryContext, input: ConsultationClueState & { caseId: string; encounterId: string; updatedAt: string }): void {
    this.#database.driver.prepare(`
      INSERT INTO outpatient_consultation_clue_state (
        workspace_id, epoch, encounter_id, case_id, version, source_revision,
        clues_json, dismissed_packs_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, epoch, encounter_id) DO UPDATE SET
        version = excluded.version,
        source_revision = excluded.source_revision,
        clues_json = excluded.clues_json,
        dismissed_packs_json = excluded.dismissed_packs_json,
        updated_at = excluded.updated_at
    `).run(
      context.workspaceId, context.epoch, input.encounterId, input.caseId, input.version,
      input.sourceRevision, JSON.stringify(input.clues), JSON.stringify(input.dismissedPackIds), input.updatedAt,
    )
  }
}
