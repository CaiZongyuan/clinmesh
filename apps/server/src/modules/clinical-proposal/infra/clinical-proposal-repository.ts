import {
  changesetAgentDraftEntrySchema,
  clinicalChangesetAttentionReasonSchema,
  clinicalChangesetClosedReasonSchema,
  clinicalChangesetDownstreamSourceSchema,
  clinicalChangesetDownstreamStatusSchema,
  clinicalChangesetExecutionBindingSchema,
  clinicalChangesetGroupKindSchema,
  clinicalChangesetGroupStatusSchema,
  clinicalChangesetInvestigationKindSchema,
  clinicalChangesetOrderActionSchema,
  clinicalChangesetReturnResolutionSchema,
  clinicalChangesetStatusSchema,
  clinicalChangesetSubjectKindSchema,
  type ChangesetAgentDraftEntry,
  type ClinicalChangesetGroupKind,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetOrderAction,
  type ClinicalChangesetSubjectKind,
} from '@clinmesh/contracts/clinical-proposal'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

export type ClinicalProposalScope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

const clinicalChangesetRowSchema = z.object({
  workspace_id: z.string().min(1),
  epoch: z.string().min(1),
  changeset_id: z.string().min(1),
  patient_id: z.string().min(1),
  subject_kind: clinicalChangesetSubjectKindSchema,
  subject_id: z.string().min(1),
  rev: z.number().int(),
  status: clinicalChangesetStatusSchema,
  execution_run_id: z.string().min(1).nullable(),
  execution_started_at: z.string().min(1).nullable(),
  attention_reason: clinicalChangesetAttentionReasonSchema.nullable(),
  last_preview_rev: z.number().int().nullable(),
  last_preview_json: z.string().nullable(),
  last_preview_at: z.string().min(1).nullable(),
  opened_by_actor_id: z.string().min(1),
  closed_reason: clinicalChangesetClosedReasonSchema.nullable(),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
  closed_at: z.string().min(1).nullable(),
}).strict()

export type ClinicalChangesetRow = z.infer<typeof clinicalChangesetRowSchema>

const clinicalChangesetGroupRowSchema = z.object({
  workspace_id: z.string().min(1),
  epoch: z.string().min(1),
  changeset_id: z.string().min(1),
  group_id: z.string().min(1),
  group_kind: clinicalChangesetGroupKindSchema,
  investigation_kind: clinicalChangesetInvestigationKindSchema.nullable(),
  order_action: clinicalChangesetOrderActionSchema.nullable(),
  step_no: z.number().int(),
  created_seq: z.number().int(),
  payload_json: z.string(),
  locked_field_paths_json: z.string(),
  agent_draft_json: z.string(),
  status: clinicalChangesetGroupStatusSchema,
  execution_binding: clinicalChangesetExecutionBindingSchema.nullable(),
  downstream_status: clinicalChangesetDownstreamStatusSchema.nullable(),
  downstream_source: clinicalChangesetDownstreamSourceSchema.nullable(),
  downstream_reason: z.string().nullable(),
  return_resolution: clinicalChangesetReturnResolutionSchema.nullable(),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
}).strict()

export type ClinicalChangesetGroupRow = z.infer<typeof clinicalChangesetGroupRowSchema>

const lockedFieldPathsRowSchema = z.object({
  locked_field_paths_json: z.string(),
}).strict()

const maxSeqRowSchema = z.object({
  max_seq: z.number().int(),
}).strict()

const groupIdRowSchema = z.object({
  group_id: z.string().min(1),
}).strict()

const staleGroupDraftRowSchema = z.object({
  changeset_id: z.string().min(1),
  group_id: z.string().min(1),
  agent_draft_json: z.string(),
}).strict()

const agentDraftArraySchema = z.array(changesetAgentDraftEntrySchema)
const stringArraySchema = z.array(z.string())

export function parseGroupPayloadJson(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {}
  }
  return parsed as Record<string, unknown>
}

export function parseLockedFieldPathsJson(raw: string): string[] {
  return stringArraySchema.parse(JSON.parse(raw))
}

export function parseAgentDraftsJson(raw: string): ChangesetAgentDraftEntry[] {
  return agentDraftArraySchema.parse(JSON.parse(raw))
}

/**
 * 仅访问 `clinical-proposal` 自有 3 张权威表：
 * `clinical_changeset`、`clinical_changeset_group`、`clinical_directive_receipt`。
 */
export class ClinicalProposalRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  findOpenChangesetBySubject(
    scope: ClinicalProposalScope,
    subjectKind: ClinicalChangesetSubjectKind,
    subjectId: string,
  ): ClinicalChangesetRow | undefined {
    return clinicalChangesetRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT
          workspace_id, epoch, changeset_id, patient_id, subject_kind, subject_id,
          rev, status, execution_run_id, execution_started_at, attention_reason,
          last_preview_rev, last_preview_json, last_preview_at,
          opened_by_actor_id, closed_reason, created_at, updated_at, closed_at
        FROM clinical_changeset
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
          AND status != 'closed'
        LIMIT 1
      `).get(
        scope.workspaceId,
        scope.epoch,
        subjectKind,
        subjectId,
      ),
    )
  }

  listGroupsByChangeset(
    scope: ClinicalProposalScope,
    changesetId: string,
  ): ClinicalChangesetGroupRow[] {
    return z.array(clinicalChangesetGroupRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT
          workspace_id, epoch, changeset_id, group_id, group_kind, investigation_kind,
          order_action, step_no, created_seq, payload_json, locked_field_paths_json,
          agent_draft_json, status, execution_binding, downstream_status,
          downstream_source, downstream_reason, return_resolution, created_at, updated_at
        FROM clinical_changeset_group
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        ORDER BY step_no ASC, created_seq ASC
      `).all(scope.workspaceId, scope.epoch, changesetId),
    )
  }

  findGroupById(
    scope: ClinicalProposalScope,
    changesetId: string,
    groupId: string,
  ): ClinicalChangesetGroupRow | undefined {
    return clinicalChangesetGroupRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT
          workspace_id, epoch, changeset_id, group_id, group_kind, investigation_kind,
          order_action, step_no, created_seq, payload_json, locked_field_paths_json,
          agent_draft_json, status, execution_binding, downstream_status,
          downstream_source, downstream_reason, return_resolution, created_at, updated_at
        FROM clinical_changeset_group
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        LIMIT 1
      `).get(
        scope.workspaceId,
        scope.epoch,
        changesetId,
        groupId,
      ),
    )
  }

  findOpenSlotGroup(
    scope: ClinicalProposalScope,
    changesetId: string,
    groupKind: ClinicalChangesetGroupKind,
    investigationKind: ClinicalChangesetInvestigationKind | null,
  ): ClinicalChangesetGroupRow | undefined {
    if (groupKind === 'inpatient-order') return undefined
    const slotKey = groupKind === 'prescription-sheet' || groupKind === 'medication-conclusion'
      ? 'medication'
      : groupKind
    return clinicalChangesetGroupRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT
          workspace_id, epoch, changeset_id, group_id, group_kind, investigation_kind,
          order_action, step_no, created_seq, payload_json, locked_field_paths_json,
          agent_draft_json, status, execution_binding, downstream_status,
          downstream_source, downstream_reason, return_resolution, created_at, updated_at
        FROM clinical_changeset_group
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
          AND (CASE WHEN group_kind IN ('prescription-sheet', 'medication-conclusion') THEN 'medication' ELSE group_kind END) = ?
          AND coalesce(investigation_kind, '') = ?
          AND status IN ('draft', 'queued', 'executing', 'failed', 'ambiguous')
        LIMIT 1
      `).get(
        scope.workspaceId,
        scope.epoch,
        changesetId,
        slotKey,
        investigationKind ?? '',
      ),
    )
  }

  listDiscardedSlotLockPaths(
    scope: ClinicalProposalScope,
    changesetId: string,
    groupKind: ClinicalChangesetGroupKind,
    investigationKind: ClinicalChangesetInvestigationKind | null,
  ): string[] {
    if (groupKind === 'inpatient-order') return []
    const slotKey = groupKind === 'prescription-sheet' || groupKind === 'medication-conclusion'
      ? 'medication'
      : groupKind
    const rows = z.array(lockedFieldPathsRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT locked_field_paths_json
        FROM clinical_changeset_group
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
          AND (CASE WHEN group_kind IN ('prescription-sheet', 'medication-conclusion') THEN 'medication' ELSE group_kind END) = ?
          AND coalesce(investigation_kind, '') = ?
          AND status = 'discarded'
      `).all(
        scope.workspaceId,
        scope.epoch,
        changesetId,
        slotKey,
        investigationKind ?? '',
      ),
    )
    const merged = new Set<string>()
    for (const row of rows) {
      for (const path of parseLockedFieldPathsJson(row.locked_field_paths_json)) {
        merged.add(path)
      }
    }
    return [...merged].toSorted()
  }

  nextGroupCreatedSeq(scope: ClinicalProposalScope, changesetId: string): number {
    const row = maxSeqRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT coalesce(MAX(created_seq), 0) AS max_seq
        FROM clinical_changeset_group
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
      `).get(scope.workspaceId, scope.epoch, changesetId),
    )
    return (row?.max_seq ?? 0) + 1
  }

  insertChangeset(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly patientId: string
      readonly subjectKind: ClinicalChangesetSubjectKind
      readonly subjectId: string
      readonly openedByActorId: string
      readonly now: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_changeset (
        workspace_id, epoch, changeset_id, patient_id, subject_kind, subject_id,
        rev, status, opened_by_actor_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, 'open', ?, ?, ?)
    `).run(
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.patientId,
      input.subjectKind,
      input.subjectId,
      input.openedByActorId,
      input.now,
      input.now,
    )
  }

  incrementChangesetRevOptimistic(
    scope: ClinicalProposalScope,
    changesetId: string,
    expectedRev: number,
    updatedAt: string,
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset
      SET rev = rev + 1, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND rev = ? AND status != 'closed'
    `).run(updatedAt, scope.workspaceId, scope.epoch, changesetId, expectedRev)
    return result.changes === 1
  }

  insertDraftGroup(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly groupKind: ClinicalChangesetGroupKind
      readonly investigationKind: ClinicalChangesetInvestigationKind | null
      readonly orderAction: ClinicalChangesetOrderAction | null
      readonly stepNo: number
      readonly createdSeq: number
      readonly payloadJson: string
      readonly lockedFieldPathsJson: string
      readonly agentDraftJson: string
      readonly now: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, investigation_kind,
        order_action, step_no, created_seq, payload_json, locked_field_paths_json,
        agent_draft_json, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)
    `).run(
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.groupKind,
      input.investigationKind,
      input.orderAction,
      input.stepNo,
      input.createdSeq,
      input.payloadJson,
      input.lockedFieldPathsJson,
      input.agentDraftJson,
      input.now,
      input.now,
    )
  }

  updateDraftGroup(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly payloadJson: string
      readonly lockedFieldPathsJson: string
      readonly agentDraftJson: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET payload_json = ?, locked_field_paths_json = ?, agent_draft_json = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ? AND status = 'draft'
    `).run(
      input.payloadJson,
      input.lockedFieldPathsJson,
      input.agentDraftJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
    )
    return result.changes === 1
  }

  updateDraftGroupAgentDraftsOnly(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly agentDraftJson: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET agent_draft_json = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ? AND status = 'draft'
    `).run(
      input.agentDraftJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
    )
    return result.changes === 1
  }

  discardDraftGroup(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly lockedFieldPathsJson: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'discarded', locked_field_paths_json = ?, agent_draft_json = '[]', updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ? AND status = 'draft'
    `).run(
      input.lockedFieldPathsJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
    )
    return result.changes === 1
  }

  /**
   * 检查未关闭的待签批变更是否已持有指定门诊槽位的医生内容。
   * 仅在存在医生已编辑/锁定/非草稿态的对应槽位组时返回 true，
   * 以避免未采纳的纯智能体草稿阻断首次编辑时的旧草稿导入。
   */
  ownsOutpatientLegacyDraftGroup(
    scope: ClinicalProposalScope,
    caseId: string,
    groupKind: 'clinical-note' | 'diagnosis-set' | 'prescription-sheet' | 'investigation-batch',
    investigationKind?: ClinicalChangesetInvestigationKind,
  ): boolean {
    const slotKey = groupKind === 'prescription-sheet' ? 'medication' : groupKind
    const row = groupIdRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT g.group_id
        FROM clinical_changeset c
        INNER JOIN clinical_changeset_group g
          ON g.workspace_id = c.workspace_id
          AND g.epoch = c.epoch
          AND g.changeset_id = c.changeset_id
        WHERE c.workspace_id = ? AND c.epoch = ?
          AND c.subject_kind = 'outpatient' AND c.subject_id = ?
          AND c.status != 'closed'
          AND (CASE WHEN g.group_kind IN ('prescription-sheet', 'medication-conclusion') THEN 'medication' ELSE g.group_kind END) = ?
          AND coalesce(g.investigation_kind, '') = ?
          AND g.status IN ('draft', 'queued', 'executing', 'failed', 'ambiguous')
          AND (
            g.status != 'draft'
            OR g.payload_json != '{}'
            OR g.locked_field_paths_json != '[]'
          )
        LIMIT 1
      `).get(
        scope.workspaceId,
        scope.epoch,
        caseId,
        slotKey,
        investigationKind ?? '',
      ),
    )
    return row !== undefined
  }

  markOpenAgentDraftsStaleForPatient(
    scope: ClinicalProposalScope,
    patientId: string,
    reason: string,
    detectedAt: string,
  ): number {
    const rows = z.array(staleGroupDraftRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT g.changeset_id, g.group_id, g.agent_draft_json
        FROM clinical_changeset c
        INNER JOIN clinical_changeset_group g
          ON g.workspace_id = c.workspace_id
          AND g.epoch = c.epoch
          AND g.changeset_id = c.changeset_id
        WHERE c.workspace_id = ? AND c.epoch = ?
          AND c.patient_id = ?
          AND c.status != 'closed'
          AND g.status = 'draft'
          AND g.agent_draft_json != '[]'
      `).all(scope.workspaceId, scope.epoch, patientId),
    )
    return this.#markRowsStale(scope, rows, reason, detectedAt)
  }

  markOpenAgentDraftsStaleForSubjectId(
    scope: ClinicalProposalScope,
    subjectId: string,
    reason: string,
    detectedAt: string,
  ): number {
    const rows = z.array(staleGroupDraftRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT g.changeset_id, g.group_id, g.agent_draft_json
        FROM clinical_changeset c
        INNER JOIN clinical_changeset_group g
          ON g.workspace_id = c.workspace_id
          AND g.epoch = c.epoch
          AND g.changeset_id = c.changeset_id
        WHERE c.workspace_id = ? AND c.epoch = ?
          AND c.subject_id = ?
          AND c.status != 'closed'
          AND g.status = 'draft'
          AND g.agent_draft_json != '[]'
      `).all(scope.workspaceId, scope.epoch, subjectId),
    )
    return this.#markRowsStale(scope, rows, reason, detectedAt)
  }

  #markRowsStale(
    scope: ClinicalProposalScope,
    rows: ReadonlyArray<{
      readonly changeset_id: string
      readonly group_id: string
      readonly agent_draft_json: string
    }>,
    reason: string,
    detectedAt: string,
  ): number {
    let updatedEntries = 0
    for (const row of rows) {
      const drafts = parseAgentDraftsJson(row.agent_draft_json)
      let changed = false
      const nextDrafts = drafts.map(entry => {
        if (entry.stale) return entry
        changed = true
        updatedEntries += 1
        return {
          ...entry,
          stale: true,
          staleReason: reason,
          staleDetectedAt: detectedAt,
        }
      })
      if (changed) {
        this.updateDraftGroupAgentDraftsOnly(scope, {
          changesetId: row.changeset_id,
          groupId: row.group_id,
          agentDraftJson: JSON.stringify(nextDrafts),
          updatedAt: detectedAt,
        })
      }
    }
    return updatedEntries
  }
}
