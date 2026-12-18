import { outpatientAdviceRunSchema, type OutpatientAdviceRun, outpatientAdviceRevisionSchema, type OutpatientAdvice } from '@clinmesh/contracts/clinical-prompt-cards'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

const countCntRowSchema = z.object({ cnt: z.number() }).strict()

const promptCardSnapshotRowSchema = z.object({
  based_on_fact_versions_json: z.string(),
  card_id: z.string(),
  card_json: z.string(),
  created_as_of: z.string(),
  created_at: z.string(),
  delivery_mode: z.enum(['display']),
  encounter_id: z.string(),
  knowledge_snapshot_version: z.string().nullable(),
  pack_id: z.string().nullable(),
  pack_version: z.string().nullable(),
  timing: z.string(),
}).strict()

const promptCardDismissalRowSchema = z.object({
  actor_id: z.string(),
  audit_id: z.string(),
  card_id: z.string(),
  dismissed_at: z.string(),
  note: z.string(),
  pack_id: z.string().nullable(),
  reason_code: z.enum([
    'documented-contraindication',
    'external-result-verified',
    'result-pending-follow-up',
    'patient-informed-refusal',
    'clinical-judgement',
    'emergency-care',
  ]),
}).strict()

export type PromptCardSnapshotRow = z.infer<typeof promptCardSnapshotRowSchema>
export type PromptCardDismissalRow = z.infer<typeof promptCardDismissalRowSchema>

/**
 * Persistence repository for CDS-owned clinical prompt card tables:
 * - `clinical_prompt_card_snapshot`
 * - `clinical_prompt_card_dismissal`
 * - `clinical_prompt_safety_block_audit`
 */
export class ClinicalPromptCardRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  listAdviceRuns(context: Scope, caseId: string): OutpatientAdviceRun[] {
    return this.#database.driver.prepare(`
      SELECT run_json FROM outpatient_advice_run
      WHERE workspace_id=? AND epoch=? AND case_id=? ORDER BY seq DESC
    `).pluck().all(context.workspaceId, context.epoch, caseId)
      .map(json => outpatientAdviceRunSchema.parse(JSON.parse(z.string().parse(json))))
  }

  latestAdviceRun(context: Scope, caseId: string) {
    const row = this.#database.driver.prepare(`
      SELECT seq, input_hash, run_json FROM outpatient_advice_run
      WHERE workspace_id=? AND epoch=? AND case_id=? ORDER BY seq DESC LIMIT 1
    `).get(context.workspaceId, context.epoch, caseId)
    if (!row) return undefined
    const { seq, input_hash, run_json } = z.strictObject({
      seq: z.int(), input_hash: z.string(), run_json: z.string(),
    }).parse(row)
    return { seq, digest: input_hash, run: outpatientAdviceRunSchema.parse(JSON.parse(run_json)) }
  }

  startAdviceRun(context: Scope, caseId: string, digest: string, run: OutpatientAdviceRun) {
    const result = this.#database.driver.prepare(`
      INSERT INTO outpatient_advice_run(workspace_id, epoch, case_id, input_hash, run_json)
      VALUES(?,?,?,?,?)
    `).run(context.workspaceId, context.epoch, caseId, digest, JSON.stringify(run))
    return Number(result.lastInsertRowid)
  }

  finishAdviceRun(seq: number, run: OutpatientAdviceRun) {
    this.#database.driver.prepare('UPDATE outpatient_advice_run SET run_json=? WHERE seq=?')
      .run(JSON.stringify(run), seq)
    return run
  }

  listAdviceRevisions(context: Scope, caseId: string, encounterId: string, patientId: string, limit = 30) {
    const key = [context.workspaceId, context.epoch, caseId, encounterId, patientId]
    const rows = this.#database.driver.prepare(`
      SELECT revision, content_hash, recorded_at, snapshot_json FROM outpatient_advice_revision
      WHERE workspace_id=? AND epoch=? AND case_id=? AND encounter_id=? AND patient_id=?
      ORDER BY revision DESC LIMIT ?
    `).all(...key, limit)
    let latestContentHash: string | null = null
    const revisions = rows.map((row, index) => {
      const { revision, content_hash, recorded_at, snapshot_json } = z.strictObject({
        revision: z.int().positive(), content_hash: z.string(), recorded_at: z.string(), snapshot_json: z.string(),
      }).parse(row)
      if (index === 0) latestContentHash = content_hash
      const value = outpatientAdviceRevisionSchema.parse({ ...JSON.parse(snapshot_json), revision, recordedAt: recorded_at })
      if (value.encounterId !== encounterId || value.patientId !== patientId) throw new Error('Invalid advice scope')
      return value
    })
    return { latestContentHash, revisions }
  }

  recordAdvice(context: Scope, caseId: string, at: string, digest: string, snapshot: OutpatientAdvice) {
    const key = [context.workspaceId, context.epoch, caseId, snapshot.encounterId, snapshot.patientId]
    // Append only on a transition. Returning to earlier evidence is a new revision.
    this.#database.driver.prepare(`
      WITH last AS (
        SELECT revision, content_hash FROM outpatient_advice_revision
        WHERE workspace_id=? AND epoch=? AND case_id=? AND encounter_id=? AND patient_id=?
        ORDER BY revision DESC LIMIT 1
      )
      INSERT INTO outpatient_advice_revision
        (workspace_id, epoch, case_id, encounter_id, patient_id, revision, content_hash, recorded_at, snapshot_json)
      SELECT ?,?,?,?, ?, COALESCE((SELECT revision FROM last),0)+1, ?,?,?
      WHERE NOT EXISTS(SELECT 1 FROM last WHERE content_hash=?)
    `).run(...key, ...key, digest, at, JSON.stringify(snapshot), digest)
    const rows = this.#database.driver.prepare(`
      SELECT revision, recorded_at, snapshot_json FROM outpatient_advice_revision
      WHERE workspace_id=? AND epoch=? AND case_id=? AND encounter_id=? AND patient_id=?
      ORDER BY revision DESC LIMIT 30
    `).all(...key)
    return rows.map(row => {
      const { revision, recorded_at, snapshot_json } = z.strictObject({
        revision: z.int().positive(), recorded_at: z.string(), snapshot_json: z.string(),
      }).parse(row)
      const value = outpatientAdviceRevisionSchema.parse({ ...JSON.parse(snapshot_json), revision, recordedAt: recorded_at })
      if (value.encounterId !== snapshot.encounterId || value.patientId !== snapshot.patientId) throw new Error('Invalid advice scope')
      return value
    })
  }

  listPromptCardSnapshotsBySubject(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
  ): PromptCardSnapshotRow[] {
    return z.array(promptCardSnapshotRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT based_on_fact_versions_json, card_id, card_json, created_as_of, created_at,
               delivery_mode, encounter_id, knowledge_snapshot_version, pack_id, pack_version, timing
        FROM clinical_prompt_card_snapshot
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
      `).all(context.workspaceId, context.epoch, subjectKind, subjectId),
    )
  }

  listPromptCardSnapshotsBySubjectAndTiming(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    timing: string,
  ): PromptCardSnapshotRow[] {
    return z.array(promptCardSnapshotRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT based_on_fact_versions_json, card_id, card_json, created_as_of, created_at,
               delivery_mode, encounter_id, knowledge_snapshot_version, pack_id, pack_version, timing
        FROM clinical_prompt_card_snapshot
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND timing = ?
      `).all(context.workspaceId, context.epoch, subjectKind, subjectId, timing),
    )
  }

  findLatestPromptCardSnapshotByCardId(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    cardId: string,
  ): PromptCardSnapshotRow | undefined {
    return promptCardSnapshotRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT based_on_fact_versions_json, card_id, card_json, created_as_of, created_at,
               delivery_mode, encounter_id, knowledge_snapshot_version, pack_id, pack_version, timing
        FROM clinical_prompt_card_snapshot
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND card_id = ?
        ORDER BY created_at DESC LIMIT 1
      `).get(context.workspaceId, context.epoch, subjectKind, subjectId, cardId),
    )
  }

  updatePromptCardSnapshotJson(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly encounterId: string
      readonly cardId: string
      readonly cardJson: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE clinical_prompt_card_snapshot
      SET card_json = ?
      WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND encounter_id = ? AND card_id = ?
    `).run(
      input.cardJson,
      context.workspaceId,
      context.epoch,
      input.subjectKind,
      input.subjectId,
      input.encounterId,
      input.cardId,
    )
  }

  upsertPromptCardSnapshots(
    context: Scope,
    entries: ReadonlyArray<{
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly encounterId: string
      readonly cardId: string
      readonly timing: string
      readonly packId: string | null
      readonly packVersion: string | null
      readonly knowledgeSnapshotVersion: string | null
      readonly deliveryMode: 'display'
      readonly basedOnFactVersionsJson: string
      readonly cardJson: string
      readonly createdAt: string
      readonly createdAsOf: string
    }>,
  ): void {
    if (entries.length === 0) return
    const stmt = this.#database.driver.prepare(`
      INSERT INTO clinical_prompt_card_snapshot (
        workspace_id, epoch, subject_kind, subject_id, encounter_id, card_id,
        timing, pack_id, pack_version, knowledge_snapshot_version, delivery_mode,
        based_on_fact_versions_json, card_json, created_at, created_as_of
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, epoch, subject_kind, subject_id, encounter_id, card_id) DO UPDATE SET
        timing = excluded.timing,
        pack_id = excluded.pack_id,
        pack_version = excluded.pack_version,
        knowledge_snapshot_version = excluded.knowledge_snapshot_version,
        delivery_mode = excluded.delivery_mode,
        based_on_fact_versions_json = excluded.based_on_fact_versions_json,
        card_json = excluded.card_json,
        created_as_of = excluded.created_as_of
    `)
    for (const entry of entries) {
      stmt.run(
        context.workspaceId,
        context.epoch,
        entry.subjectKind,
        entry.subjectId,
        entry.encounterId,
        entry.cardId,
        entry.timing,
        entry.packId,
        entry.packVersion,
        entry.knowledgeSnapshotVersion,
        entry.deliveryMode,
        entry.basedOnFactVersionsJson,
        entry.cardJson,
        entry.createdAt,
        entry.createdAsOf,
      )
    }
  }

  countPromptSafetyBlockAudits(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    cutoffIso?: string,
  ): number {
    return countCntRowSchema.parse(
      cutoffIso !== undefined
        ? this.#database.driver.prepare(`
            SELECT COUNT(*) AS cnt FROM clinical_prompt_safety_block_audit
            WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
              AND julianday(blocked_at) <= julianday(?)
          `).get(context.workspaceId, context.epoch, subjectKind, subjectId, cutoffIso)
        : this.#database.driver.prepare(`
            SELECT COUNT(*) AS cnt FROM clinical_prompt_safety_block_audit
            WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
          `).get(context.workspaceId, context.epoch, subjectKind, subjectId),
    ).cnt
  }

  findPromptSafetyBlockAuditId(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly timing: string
      readonly blockReason: string
      readonly cardSummary: string
      readonly detailJson: string
    },
  ): string | undefined {
    return z.object({ audit_id: z.string() }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT audit_id FROM clinical_prompt_safety_block_audit
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
          AND timing = ? AND block_reason = ? AND card_summary = ? AND detail_json = ?
        ORDER BY blocked_at DESC LIMIT 1
      `).get(
        context.workspaceId,
        context.epoch,
        input.subjectKind,
        input.subjectId,
        input.timing,
        input.blockReason,
        input.cardSummary,
        input.detailJson,
      ),
    )?.audit_id
  }

  insertPromptSafetyBlockAudit(
    context: Scope,
    input: {
      readonly auditId: string
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly blockedAt: string
      readonly timing: string
      readonly packId: string | null
      readonly blockReason: string
      readonly cardSummary: string
      readonly detailJson: string
      readonly actorId: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_prompt_safety_block_audit (
        workspace_id, epoch, audit_id, subject_kind, subject_id, blocked_at,
        timing, pack_id, block_reason, card_summary, detail_json, actor_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.auditId,
      input.subjectKind,
      input.subjectId,
      input.blockedAt,
      input.timing,
      input.packId,
      input.blockReason,
      input.cardSummary,
      input.detailJson,
      input.actorId,
    )
  }

  listPromptCardDismissals(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
  ): PromptCardDismissalRow[] {
    return z.array(promptCardDismissalRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT actor_id, audit_id, card_id, dismissed_at, note, pack_id, reason_code
        FROM clinical_prompt_card_dismissal
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
      `).all(context.workspaceId, context.epoch, subjectKind, subjectId),
    )
  }

  findPromptCardDismissalAuditId(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    cardId: string,
  ): string | undefined {
    return z.object({ audit_id: z.string().min(1) }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT audit_id FROM clinical_prompt_card_dismissal
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND card_id = ?
      `).get(context.workspaceId, context.epoch, subjectKind, subjectId, cardId),
    )?.audit_id
  }

  insertPromptCardDismissalIfAbsent(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly cardId: string
      readonly packId: string | null
      readonly reasonCode: PromptCardDismissalRow['reason_code']
      readonly note: string
      readonly actorId: string
      readonly dismissedAt: string
      readonly auditId: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      INSERT OR IGNORE INTO clinical_prompt_card_dismissal (
        workspace_id, epoch, subject_kind, subject_id, card_id, pack_id,
        reason_code, note, actor_id, dismissed_at, audit_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.subjectKind,
      input.subjectId,
      input.cardId,
      input.packId,
      input.reasonCode,
      input.note,
      input.actorId,
      input.dismissedAt,
      input.auditId,
    )
    return result.changes === 1
  }

  updatePromptCardDismissalOptimistic(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly cardId: string
      readonly packId: string | null
      readonly reasonCode: PromptCardDismissalRow['reason_code']
      readonly note: string
      readonly actorId: string
      readonly dismissedAt: string
      readonly auditId: string
      readonly expectedAuditId: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_prompt_card_dismissal
      SET pack_id = ?,
          reason_code = ?,
          note = ?,
          actor_id = ?,
          dismissed_at = ?,
          audit_id = ?
      WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND card_id = ? AND audit_id = ?
    `).run(
      input.packId,
      input.reasonCode,
      input.note,
      input.actorId,
      input.dismissedAt,
      input.auditId,
      context.workspaceId,
      context.epoch,
      input.subjectKind,
      input.subjectId,
      input.cardId,
      input.expectedAuditId,
    )
    return result.changes === 1
  }
}
