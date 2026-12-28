import {
  changesetFieldOriginsMapSchema,
  type ChangesetFieldOriginsMap,
  clinicalNoteReportSummarySchema,
  type ClinicalNoteReportSummary,
  changesetAgentDraftEntrySchema,
  changesetReturnSourceSchema,
  changesetReturnHistorySchema,
  type ChangesetReturnSource,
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
  type ClinicalChangesetAttentionReason,
  type ClinicalChangesetClosedReason,
  type ClinicalChangesetExecutionBinding,
  type ClinicalChangesetGroupKind,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetOrderAction,
  type ClinicalChangesetReconciliationVerdict,
  type ClinicalChangesetSubjectKind,
  type ClinicalDirectiveKind,
} from '@clinmesh/contracts/clinical-proposal'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'
import { carryForwardDrafts } from '../domain/changeset-rules.ts'
import { ClinicalProposalError } from '../domain/errors.ts'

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

// 完成后仅在尾部保留一个序号标记。下一条更正替换标记，读模型只返回业务历史。
const storedReturnHistorySchema = z.array(z.union([
  changesetReturnHistorySchema.element,
  z.object({ sequenceOnly: z.literal(true), downstreamStatusSeq: z.number().int().nonnegative() }).strict(),
])).transform(entries => entries.filter((entry): entry is z.infer<typeof changesetReturnHistorySchema>[number] => !('sequenceOnly' in entry)))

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
  report_summary: z.string().nullish().transform(json => json ? clinicalNoteReportSummarySchema.parse(JSON.parse(json)) : undefined),
  field_origins: z.string().nullish().transform(json => json ? changesetFieldOriginsMapSchema.parse(JSON.parse(json)) : undefined),
  dismissed_drafts: z.string().nullish().transform((json) => {
    if (!json) return undefined
    const parsed = agentDraftArraySchema.parse(JSON.parse(json))
    return parsed.length > 0 ? parsed : undefined
  }),
  locked_field_paths_json: z.string(),
  agent_draft_json: z.string(),
  status: clinicalChangesetGroupStatusSchema,
  run_id: z.string().nullable(),
  saga_definition_version: z.string().nullable(),
  execution_binding: clinicalChangesetExecutionBindingSchema.nullable(),
  catalog_operation_id: z.string().nullable(),
  command_operation: z.string().nullable(),
  execution_idempotency_key: z.string().nullable(),
  frozen_payload_sha256: z.string().nullable(),
  approved_by_actor_id: z.string().nullable(),
  approved_by_practitioner_role_id: z.string().nullable(),
  approved_at: z.string().nullable(),
  clinical_override_json: z.string().nullable(),
  attempt_actor_id: z.string().nullable(),
  attempt_practitioner_role_id: z.string().nullable(),
  frozen_acting_context_json: z.string().nullable(),
  frozen_expected_versions_json: z.string().nullable(),
  lease_version: z.number().int(),
  reconciliation_state: z.enum(['frozen', 'confirmed-applied', 'confirmed-not-applied']).nullable(),
  superseded_by_group_id: z.string().nullable(),
  receipt_json: z.string().nullable(),
  error_json: z.string().nullable(),
  downstream_status: clinicalChangesetDownstreamStatusSchema.nullable(),
  downstream_source: clinicalChangesetDownstreamSourceSchema.nullable(),
  downstream_status_seq: z.number().int().nonnegative().nullable(),
  downstream_updated_at: z.string().nullable(),
  return_resolved_by_group_id: z.string().nullable(),
  return_resolved_at: z.string().nullable(),
  downstream_reason: z.string().nullable(),
  return_source: z.string().transform(raw => changesetReturnSourceSchema.parse(JSON.parse(raw))).nullable(),
  return_history: z.string().transform(raw => storedReturnHistorySchema.parse(JSON.parse(raw))),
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

const changesetIdRowSchema = z.object({
  changeset_id: z.string().min(1),
}).strict()

const countRowSchema = z.object({
  cnt: z.number().int(),
}).strict()

const clinicalDirectiveReceiptRowSchema = z.object({
  workspace_id: z.string().min(1),
  epoch: z.string().min(1),
  directive_id: z.string().min(1),
  changeset_id: z.string().min(1),
  group_id: z.string().min(1),
  patient_id: z.string().min(1),
  directive_kind: z.enum(['prescription-sheet', 'medication-conclusion', 'investigation-batch']),
  authored_by_actor_id: z.string().min(1),
  authored_by_practitioner_role_id: z.string().min(1),
  structured_summary_json: z.string(),
  copy_acknowledged_at: z.string().nullable(),
  copy_acknowledged_by_actor_id: z.string().nullable(),
  created_at: z.string().min(1),
}).strict()

export type ClinicalDirectiveReceiptRow = z.infer<typeof clinicalDirectiveReceiptRowSchema>

const externalMedicationGroupRowSchema = z.object({
  changeset_id: z.string().min(1),
  group_id: z.string().min(1),
  group_kind: z.enum(['prescription-sheet', 'medication-conclusion']),
  execution_binding: z.enum(['external-write-port', 'structured-directive']),
}).strict()

const DIRECTIVE_SELECT_COLUMNS = `
  workspace_id, epoch, directive_id, changeset_id, group_id, patient_id,
  directive_kind, authored_by_actor_id, authored_by_practitioner_role_id,
  structured_summary_json, copy_acknowledged_at, copy_acknowledged_by_actor_id,
  created_at
`

const GROUP_SELECT_COLUMNS = `
  workspace_id, epoch, changeset_id, group_id, group_kind, investigation_kind,
  order_action, step_no, created_seq,
  json_remove(payload_json, '$._reportSummary', '$._fieldOrigins') AS payload_json,
  json_extract(payload_json, '$._reportSummary') AS report_summary,
  json_extract(payload_json, '$._fieldOrigins') AS field_origins,
  dismissed_agent_draft_json AS dismissed_drafts, locked_field_paths_json,
  agent_draft_json, status, run_id, saga_definition_version, execution_binding,
  catalog_operation_id, command_operation, execution_idempotency_key,
  frozen_payload_sha256, approved_by_actor_id, approved_by_practitioner_role_id,
  approved_at, clinical_override_json, attempt_actor_id,
  attempt_practitioner_role_id, frozen_acting_context_json,
  frozen_expected_versions_json, lease_version, reconciliation_state,
  superseded_by_group_id, receipt_json, error_json,
  return_source_json AS return_source,
  return_history_json AS return_history,
  downstream_status, downstream_source, downstream_reason, return_resolution,
  downstream_status_seq, downstream_updated_at, return_resolved_by_group_id, return_resolved_at,
  created_at, updated_at
`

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

  findOpenDraftGroups(
    scope: ClinicalProposalScope,
    subjectKind: ClinicalChangesetSubjectKind,
    subjectId: string,
  ) {
    return z.array(z.object({
      groupKind: clinicalChangesetGroupKindSchema,
      investigationKind: clinicalChangesetInvestigationKindSchema.nullable(),
      status: clinicalChangesetGroupStatusSchema,
      payloadJson: z.string(),
    })).parse(this.#database.driver.prepare(`
      SELECT g.group_kind AS groupKind, g.investigation_kind AS investigationKind,
             g.status, g.payload_json AS payloadJson
      FROM clinical_changeset c
      JOIN clinical_changeset_group g USING (workspace_id, epoch, changeset_id)
      WHERE c.workspace_id = ? AND c.epoch = ? AND c.subject_kind = ? AND c.subject_id = ?
        AND c.status != 'closed'
        AND g.status IN ('draft', 'queued', 'executing', 'ambiguous', 'failed')
      ORDER BY g.created_seq, g.group_id
    `).all(scope.workspaceId, scope.epoch, subjectKind, subjectId))
  }

  findSessionReference(
    scope: ClinicalProposalScope,
    query: { changesetId: string } | { subjectKind: ClinicalChangesetSubjectKind; subjectId: string },
  ): { changesetId: string; patientId: string; subjectKind: ClinicalChangesetSubjectKind; subjectId: string; groupIds: string[] } | undefined {
    const row = z.object({ changeset_id: z.string().min(1), patient_id: z.string().min(1),
      subject_kind: clinicalChangesetSubjectKindSchema, subject_id: z.string().min(1) }).optional().parse(
      'changesetId' in query
        ? this.#database.driver.prepare(`SELECT changeset_id, patient_id, subject_kind, subject_id FROM clinical_changeset
            WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?`).get(scope.workspaceId, scope.epoch, query.changesetId)
        : this.#database.driver.prepare(`SELECT changeset_id, patient_id, subject_kind, subject_id FROM clinical_changeset
            WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND status != 'closed'`)
          .get(scope.workspaceId, scope.epoch, query.subjectKind, query.subjectId),
    )
    if (row === undefined) return undefined
    const groups = z.array(z.object({ group_id: z.string().min(1) })).parse(this.#database.driver.prepare(
      'SELECT group_id FROM clinical_changeset_group WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? ORDER BY group_id',
    ).all(scope.workspaceId, scope.epoch, row.changeset_id))
    return { changesetId: row.changeset_id, patientId: row.patient_id, subjectKind: row.subject_kind, subjectId: row.subject_id,
      groupIds: groups.map(group => group.group_id) }
  }

  pendingOutpatientReturns(scope: ClinicalProposalScope, caseIds: readonly string[]) {
    return z.array(z.object({
      subjectId: z.string(), patientId: z.string(), changesetId: z.string(), groupId: z.string(),
      downstreamStatusSeq: z.number().int(), investigationKind: clinicalChangesetInvestigationKindSchema.nullable(),
    })).parse(this.#database.driver.prepare(`
      SELECT c.subject_id AS subjectId, c.patient_id AS patientId, c.changeset_id AS changesetId,
        g.group_id AS groupId, g.downstream_status_seq AS downstreamStatusSeq, g.investigation_kind AS investigationKind
      FROM clinical_changeset c JOIN clinical_changeset_group g USING (workspace_id, epoch, changeset_id)
      WHERE c.workspace_id = ? AND c.epoch = ? AND c.subject_kind = 'outpatient'
        AND c.subject_id IN (SELECT value FROM json_each(?)) AND c.status IN ('open', 'attention-required')
        AND g.status = 'committed' AND g.return_resolution IS NULL AND g.downstream_status IN ('returned', 'cancelled')
        AND g.group_kind IN ('prescription-sheet', 'investigation-batch')
      ORDER BY g.downstream_updated_at DESC, c.changeset_id, g.group_id
    `).all(scope.workspaceId, scope.epoch, JSON.stringify(caseIds)))
  }

  findChangesetById(
    scope: ClinicalProposalScope,
    changesetId: string,
  ): ClinicalChangesetRow | undefined {
    return clinicalChangesetRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT
          workspace_id, epoch, changeset_id, patient_id, subject_kind, subject_id,
          rev, status, execution_run_id, execution_started_at, attention_reason,
          last_preview_rev, last_preview_json, last_preview_at,
          opened_by_actor_id, closed_reason, created_at, updated_at, closed_at
        FROM clinical_changeset
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        LIMIT 1
      `).get(scope.workspaceId, scope.epoch, changesetId),
    )
  }

  findOpenChangesetBySubject(
    scope: ClinicalProposalScope,
    subjectKind: ClinicalChangesetSubjectKind,
    subjectId: string,
  ): ClinicalChangesetRow | undefined {
    return this.findLatestChangesetBySubject(scope, subjectKind, subjectId, 'active-only')
  }

  findLatestChangesetBySubject(
    scope: ClinicalProposalScope,
    subjectKind: ClinicalChangesetSubjectKind,
    subjectId: string,
    statusFilter: 'active-only' | 'all' = 'all',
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
          AND (? = 1 OR status != 'closed')
        ORDER BY created_at DESC, changeset_id DESC
        LIMIT 1
      `).get(
        scope.workspaceId,
        scope.epoch,
        subjectKind,
        subjectId,
        statusFilter === 'all' ? 1 : 0,
      ),
    )
  }

  findExternalGroupByExecutionKey(scope: ClinicalProposalScope, idempotencyKey: string): ClinicalChangesetGroupRow | undefined {
    return clinicalChangesetGroupRowSchema.optional().parse(this.#database.driver.prepare(`SELECT ${GROUP_SELECT_COLUMNS}
      FROM clinical_changeset_group WHERE workspace_id = ? AND epoch = ? AND execution_idempotency_key = ?
        AND status = 'committed' AND execution_binding = 'external-write-port'`).get(scope.workspaceId, scope.epoch, idempotencyKey))
  }

  listExternalGroupsForTracking(scope: ClinicalProposalScope, afterKey: string, limit: number): ClinicalChangesetGroupRow[] {
    return z.array(clinicalChangesetGroupRowSchema).parse(this.#database.driver.prepare(`SELECT ${GROUP_SELECT_COLUMNS}
      FROM clinical_changeset_group WHERE workspace_id = ? AND epoch = ? AND execution_binding = 'external-write-port'
        AND status = 'committed' AND execution_idempotency_key > ? AND downstream_status IS NOT 'completed'
      ORDER BY execution_idempotency_key LIMIT ?`).all(scope.workspaceId, scope.epoch, afterKey, limit))
  }

  findCommittedInternalGroup(scope: ClinicalProposalScope, subjectKind: string, subjectId: string, resourceId: string): ClinicalChangesetGroupRow | undefined {
    const row = z.object({ changeset_id: z.string(), group_id: z.string() }).optional().parse(this.#database.driver.prepare(`
      SELECT g.changeset_id, g.group_id FROM clinical_changeset_group g
      JOIN clinical_changeset c USING (workspace_id, epoch, changeset_id)
      WHERE g.workspace_id = ? AND g.epoch = ? AND c.subject_kind = ? AND c.subject_id = ?
        AND g.status = 'committed' AND g.execution_binding = 'internal-command'
        AND (g.group_kind = 'prescription-sheet' OR (g.group_kind = 'inpatient-order' AND g.order_action = 'issue'))
        AND (? IN (json_extract(g.receipt_json, '$.data.prescription.id'), json_extract(g.receipt_json, '$.data.orderId'),
          json_extract(g.receipt_json, '$.response.data.prescription.id'), json_extract(g.receipt_json, '$.response.data.orderId'))
          OR EXISTS (SELECT 1 FROM json_each(COALESCE(json_extract(g.receipt_json, '$.data.prescriptions'), json_extract(g.receipt_json, '$.response.data.prescriptions'), '[]')) rx
            WHERE json_extract(rx.value, '$.id') = ?)
          OR EXISTS (SELECT 1 FROM json_each(COALESCE(json_extract(g.receipt_json, '$.effects'), json_extract(g.receipt_json, '$.response.effects'), '[]')) effect
            WHERE json_extract(effect.value, '$.reference') IN ('Prescription/' || ?, 'MedicationRequest/' || ?, 'ServiceRequest/' || ?)))
    `).get(scope.workspaceId, scope.epoch, subjectKind, subjectId, resourceId, resourceId, resourceId, resourceId, resourceId))
    return row === undefined ? undefined : this.findGroupById(scope, row.changeset_id, row.group_id)
  }

  advanceCompletedSequence(scope: ClinicalProposalScope, group: ClinicalChangesetGroupRow, seq: number, correction?: string): boolean {
    const snapshot = correction ?? JSON.stringify({ sequenceOnly: true, downstreamStatusSeq: seq })
    return this.#database.driver.prepare(`
      UPDATE clinical_changeset_group SET return_history_json = json_set(return_history_json,
        CASE WHEN json_extract(return_history_json, '$[#-1].sequenceOnly') THEN '$[#-1]' ELSE '$[#]' END, json(?))
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'committed' AND downstream_status = 'completed' AND downstream_status_seq < ?
        AND COALESCE(json_extract(return_history_json, '$[#-1].downstreamStatusSeq'), -1) < ?
    `).run(snapshot, scope.workspaceId, scope.epoch, group.changeset_id, group.group_id, seq, seq).changes === 1
  }

  updateDownstreamStatus(scope: ClinicalProposalScope, group: ClinicalChangesetGroupRow, input: {
    readonly status: 'accepted' | 'returned' | 'cancelled' | 'completed'
    readonly seq: number
    readonly source: 'internal-pharmacist-review' | 'internal-ward-nurse-verification' | 'internal-pharmacist-dispensing' | 'external-system'
    readonly reason: string | null
    readonly updatedAt: string
  }, resolvedHistory?: string): boolean {
    return this.#database.driver.prepare(`
      UPDATE clinical_changeset_group SET downstream_status = ?, downstream_status_seq = ?, downstream_source = ?,
        downstream_reason = ?, downstream_updated_at = ?, updated_at = ?,
        return_history_json = CASE WHEN ? IS NULL THEN return_history_json
          ELSE json_insert(return_history_json, '$[#]', json(?)) END,
        return_resolution = NULL, return_resolved_by_group_id = NULL, return_resolved_at = NULL
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ? AND status = 'committed'
        AND (downstream_status_seq IS NULL OR downstream_status_seq < ?)
    `).run(input.status, input.seq, input.source, input.reason, input.updatedAt, input.updatedAt,
      resolvedHistory ?? null, resolvedHistory ?? null,
      scope.workspaceId, scope.epoch, group.changeset_id, group.group_id, input.seq).changes === 1
  }

  resolveDownstreamReturn(scope: ClinicalProposalScope, group: ClinicalChangesetGroupRow, replacementGroupId: string | null, now: string): boolean {
    return this.#database.driver.prepare(`
      UPDATE clinical_changeset_group SET return_resolution = ?, return_resolved_by_group_id = ?, return_resolved_at = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ? AND status = 'committed'
        AND downstream_status IN ('returned', 'cancelled') AND return_resolution IS NULL
    `).run(replacementGroupId === null ? 'abandoned' : 'resubmitted', replacementGroupId, now, now,
      scope.workspaceId, scope.epoch, group.changeset_id, group.group_id).changes === 1
  }

  findPendingReturnSource(scope: ClinicalProposalScope, changesetId: string, source: ChangesetReturnSource): ClinicalChangesetGroupRow | undefined {
    const original = this.findGroupById(scope, changesetId, source.groupId)
    if (source.changesetId !== changesetId || original?.status !== 'committed' || original.return_resolution !== null
      || original.downstream_status_seq !== source.downstreamStatusSeq
      || (original.downstream_status !== 'returned' && original.downstream_status !== 'cancelled')) return undefined
    return original
  }

  requireReturnSource(scope: ClinicalProposalScope, changesetId: string, source: ChangesetReturnSource): ClinicalChangesetGroupRow {
    const original = this.findPendingReturnSource(scope, changesetId, source)
    if (!original) {
      throw new ClinicalProposalError('CHANGESET_GROUP_MISMATCH', '重签来源已失效，请刷新后重新选择退回组', 409)
    }
    return original
  }

  #finalizeCommittedGroup(scope: ClinicalProposalScope, changesetId: string, groupId: string, now: string): void {
    const replacement = this.findGroupById(scope, changesetId, groupId)!
    // 组提交已释放槽位。只移动未处理建议，避免后继组再次执行已签内容。
    const remaining = parseAgentDraftsJson(replacement.agent_draft_json)
    if (remaining.length > 0) {
      this.insertDraftGroup(scope, {
        changesetId,
        groupId: uuidv7(),
        groupKind: replacement.group_kind,
        investigationKind: replacement.investigation_kind,
        orderAction: replacement.order_action,
        stepNo: replacement.step_no,
        createdSeq: this.nextGroupCreatedSeq(scope, changesetId),
        payloadJson: '{}',
        lockedFieldPathsJson: replacement.locked_field_paths_json,
        agentDraftJson: JSON.stringify(carryForwardDrafts(remaining, parseGroupPayloadJson(replacement.payload_json), now)),
        now,
      })
      this.#database.driver.prepare(`
        UPDATE clinical_changeset_group SET agent_draft_json = '[]'
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ? AND status = 'committed'
      `).run(scope.workspaceId, scope.epoch, changesetId, groupId)
    }
    if (!replacement.return_source) return
    const original = this.findPendingReturnSource(scope, changesetId, replacement.return_source)
    if (!original) {
      if (replacement.reconciliation_state === 'confirmed-applied') return
      throw new ClinicalProposalError('CHANGESET_GROUP_MISMATCH', '重签来源已失效，请刷新后重新选择退回组', 409)
    }
    if (!this.resolveDownstreamReturn(scope, original, groupId, now)) {
      throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '重签来源状态已变化', 409)
    }
  }

  listGroupsByChangeset(
    scope: ClinicalProposalScope,
    changesetId: string,
  ): ClinicalChangesetGroupRow[] {
    return z.array(clinicalChangesetGroupRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT ${GROUP_SELECT_COLUMNS}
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
        SELECT ${GROUP_SELECT_COLUMNS}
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
        SELECT ${GROUP_SELECT_COLUMNS}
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
      readonly returnSource?: ChangesetReturnSource | null | undefined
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
        agent_draft_json, return_source_json, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)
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
      input.returnSource ? JSON.stringify(input.returnSource) : null,
      input.now,
      input.now,
    )
  }

  // 服务端维护的来源快照与字段来源归因与组同存。对外正文、编辑与执行载荷均不包含此元数据。
  updateDraftGroup(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly payloadJson: string
      readonly reportSummary?: ClinicalNoteReportSummary
      readonly fieldOrigins?: ChangesetFieldOriginsMap
      readonly lockedFieldPathsJson: string
      readonly agentDraftJson: string
      readonly updatedAt: string
    },
  ): boolean {
    const cleanPayloadExpr = `CASE
      WHEN ? IS NOT NULL THEN json_set(?, '$._reportSummary', json(?))
      WHEN json_type(payload_json, '$._reportSummary') IS NOT NULL
        THEN json_set(?, '$._reportSummary', json_extract(payload_json, '$._reportSummary'))
      ELSE json_remove(?, '$._reportSummary') END`
    const originsPayloadExpr = `CASE
      WHEN ? = 'set' THEN json_set(${cleanPayloadExpr}, '$._fieldOrigins', json(?))
      WHEN ? = 'preserve' AND json_type(payload_json, '$._fieldOrigins') IS NOT NULL
        THEN json_set(${cleanPayloadExpr}, '$._fieldOrigins', json_extract(payload_json, '$._fieldOrigins'))
      ELSE json_remove(${cleanPayloadExpr}, '$._fieldOrigins') END`
    const originsMode = input.fieldOrigins === undefined
      ? 'preserve'
      : Object.keys(input.fieldOrigins).length > 0
        ? 'set'
        : 'clear'
    const cleanArgs = [
      input.reportSummary ? 1 : null,
      input.payloadJson,
      JSON.stringify(input.reportSummary ?? null),
      input.payloadJson,
      input.payloadJson,
    ]
    const originsArgs = [
      originsMode,
      ...cleanArgs,
      JSON.stringify(input.fieldOrigins ?? null),
      originsMode,
      ...cleanArgs,
      ...cleanArgs,
    ]
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET payload_json = ${originsPayloadExpr},
        locked_field_paths_json = ?, agent_draft_json = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ? AND status = 'draft'
    `).run(
      ...originsArgs,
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

  updateGroupDraftsAndDismissed(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly expectedStatus: 'draft' | 'discarded'
      readonly nextStatus?: 'draft' | 'discarded' | undefined
      readonly agentDraftJson: string
      readonly dismissedDrafts: readonly ChangesetAgentDraftEntry[]
      readonly lockedFieldPathsJson?: string | undefined
      readonly updatedAt: string
    },
  ): boolean {
    const nextStatus = input.nextStatus ?? input.expectedStatus
    if (input.expectedStatus === 'discarded' && nextStatus !== 'discarded') {
      throw new ClinicalProposalError(
        'CHANGESET_REV_CONFLICT',
        '已弃用组状态不可回退为草稿，请新建同槽位草稿组承接恢复建议',
        409,
      )
    }
    const dismissedJson = JSON.stringify(input.dismissedDrafts)
    const statusClause = nextStatus !== input.expectedStatus ? 'status = ?, ' : ''
    const statusArgs = nextStatus !== input.expectedStatus ? [nextStatus] : []
    const lockClause = input.lockedFieldPathsJson !== undefined ? ', locked_field_paths_json = ?' : ''
    const lockArgs = input.lockedFieldPathsJson !== undefined ? [input.lockedFieldPathsJson] : []
    const unsignedGuard = input.expectedStatus === 'discarded' ? ' AND approved_by_actor_id IS NULL' : ''
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET ${statusClause}dismissed_agent_draft_json = ?, agent_draft_json = ?${lockClause}, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ? AND status = ?${unsignedGuard}
    `).run(
      ...statusArgs,
      dismissedJson,
      input.agentDraftJson,
      ...lockArgs,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.expectedStatus,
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
            OR json_remove(g.payload_json, '$._reportSummary', '$._fieldOrigins') != '{}'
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
          AND g.status IN ('draft', 'queued', 'executing', 'ambiguous', 'failed')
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
          AND g.status IN ('draft', 'queued', 'executing', 'ambiguous', 'failed')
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
        // 资料更新只标记未处理建议，不触碰冻结的执行载荷、租约或恢复时间。
        this.#database.driver.prepare(`
          UPDATE clinical_changeset_group
          SET agent_draft_json = ?, updated_at = CASE WHEN status = 'draft' THEN ? ELSE updated_at END
          WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
            AND status IN ('draft', 'queued', 'executing', 'ambiguous', 'failed')
        `).run(JSON.stringify(nextDrafts), detectedAt, scope.workspaceId, scope.epoch, row.changeset_id, row.group_id)
      }
    }
    return updatedEntries
  }

  clearMatchingPreview(scope: ClinicalProposalScope, original: ClinicalChangesetRow): void {
    // 重演期间可能已有另一窗口发布，连同检查时间一起比较原快照。
    this.#database.driver.prepare(`
      UPDATE clinical_changeset
      SET last_preview_rev = NULL, last_preview_json = NULL, last_preview_at = NULL
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND rev = ? AND last_preview_rev = rev AND last_preview_json = ?
    `).run(scope.workspaceId, scope.epoch, original.changeset_id, original.rev, original.last_preview_json)
  }

  saveLastPreview(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly expectedRev: number
      readonly previewJson: string
      readonly previewAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset
      SET last_preview_rev = ?, last_preview_json = ?, last_preview_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND rev = ? AND status != 'closed'
    `).run(
      input.expectedRev,
      input.previewJson,
      input.previewAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.expectedRev,
    )
    return result.changes === 1
  }

  hasExecutingChangesetForSubject(
    scope: ClinicalProposalScope,
    subjectKind: ClinicalChangesetSubjectKind,
    subjectId: string,
  ): boolean {
    const row = changesetIdRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT changeset_id
        FROM clinical_changeset
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
          AND status = 'executing'
        LIMIT 1
      `).get(scope.workspaceId, scope.epoch, subjectKind, subjectId),
    )
    return row !== undefined
  }

  freezeChangesetForSign(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly expectedRev: number
      readonly runId: string
      readonly startedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset
      SET status = 'executing',
          execution_run_id = ?,
          execution_started_at = ?,
          attention_reason = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND rev = ? AND status IN ('open', 'attention-required')
    `).run(
      input.runId,
      input.startedAt,
      input.startedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.expectedRev,
    )
    return result.changes === 1
  }

  freezeGroupToQueued(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly runId: string
      readonly sagaDefinitionVersion: string
      readonly executionBinding: ClinicalChangesetExecutionBinding
      readonly catalogOperationId: string
      readonly commandOperation: string
      readonly executionIdempotencyKey: string
      readonly frozenPayloadSha256: string
      readonly approvedByActorId: string
      readonly approvedByPractitionerRoleId: string
      readonly approvedAt: string
      readonly clinicalOverrideJson: string | null
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'queued',
          run_id = ?,
          saga_definition_version = ?,
          execution_binding = ?,
          catalog_operation_id = ?,
          command_operation = ?,
          execution_idempotency_key = ?,
          frozen_payload_sha256 = ?,
          approved_by_actor_id = ?,
          approved_by_practitioner_role_id = ?,
          approved_at = ?,
          clinical_override_json = ?,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'draft'
    `).run(
      input.runId,
      input.sagaDefinitionVersion,
      input.executionBinding,
      input.catalogOperationId,
      input.commandOperation,
      input.executionIdempotencyKey,
      input.frozenPayloadSha256,
      input.approvedByActorId,
      input.approvedByPractitionerRoleId,
      input.approvedAt,
      input.clinicalOverrideJson,
      input.approvedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
    )
    return result.changes === 1
  }

  markGroupExecuting(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly runId: string
      readonly attemptActorId: string
      readonly attemptPractitionerRoleId: string
      readonly frozenActingContextJson: string
      readonly frozenExpectedVersionsJson: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'executing',
          attempt_actor_id = ?,
          attempt_practitioner_role_id = ?,
          frozen_acting_context_json = ?,
          frozen_expected_versions_json = ?,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'queued' AND run_id = ?
    `).run(
      input.attemptActorId,
      input.attemptPractitionerRoleId,
      input.frozenActingContextJson,
      input.frozenExpectedVersionsJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.runId,
    )
    return result.changes === 1
  }

  /**
   * 外部写端口组开始执行：置为 `executing` 并递增 `lease_version` 作为本次尝试的栅栏令牌。
   */
  markExternalGroupExecuting(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly runId: string
      readonly attemptActorId: string
      readonly attemptPractitionerRoleId: string
      readonly frozenActingContextJson: string
      readonly frozenExpectedVersionsJson: string
      readonly updatedAt: string
    },
  ): { readonly started: boolean; readonly leaseVersion: number } {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'executing',
          attempt_actor_id = ?,
          attempt_practitioner_role_id = ?,
          frozen_acting_context_json = ?,
          frozen_expected_versions_json = ?,
          lease_version = lease_version + 1,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'queued' AND run_id = ? AND execution_binding = 'external-write-port'
    `).run(
      input.attemptActorId,
      input.attemptPractitionerRoleId,
      input.frozenActingContextJson,
      input.frozenExpectedVersionsJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.runId,
    )
    if (result.changes !== 1) {
      return { started: false, leaseVersion: 0 }
    }
    const row = this.findGroupById(scope, input.changesetId, input.groupId)
    return { started: true, leaseVersion: row?.lease_version ?? 1 }
  }

  /**
   * 外部写端口结果按 `lease_version` 条件提交；旧尝试晚到因租约不匹配返回 false 且不修改状态。
   */
  commitExternalGroupWithLease(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly leaseVersion: number
      readonly receiptJson: string
      readonly updatedAt: string
      readonly downstream?: {
        readonly status: 'accepted' | 'returned' | 'cancelled' | 'completed'
        readonly seq: number
        readonly source: 'external-system'
        readonly reason: string | null
        readonly updatedAt: string
      } | undefined
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'committed',
          receipt_json = ?,
          error_json = NULL,
          reconciliation_state = NULL,
          downstream_status = ?,
          downstream_status_seq = ?,
          downstream_source = ?,
          downstream_reason = ?,
          downstream_updated_at = ?,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'executing'
        AND execution_binding = 'external-write-port'
        AND lease_version = ?
    `).run(
      input.receiptJson,
      input.downstream?.status ?? null,
      input.downstream?.seq ?? null,
      input.downstream?.source ?? null,
      input.downstream?.reason ?? null,
      input.downstream?.updatedAt ?? null,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.leaseVersion,
    )
    if (result.changes === 1) this.#finalizeCommittedGroup(scope, input.changesetId, input.groupId, input.updatedAt)
    return result.changes === 1
  }

  /**
   * 外部写端口确认失败（明确拒绝或查回执确认未执行）：按 `lease_version` 条件置 `failed`（保留原幂等键与绑定）。
   */
  failExternalGroupWithLease(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly leaseVersion: number
      readonly errorJson: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'failed',
          error_json = ?,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'executing'
        AND execution_binding = 'external-write-port'
        AND lease_version = ?
    `).run(
      input.errorJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.leaseVersion,
    )
    return result.changes === 1
  }

  /**
   * 外部写端口结果仍不明：按 `lease_version` 条件进入 `ambiguous` 且 `reconciliation_state = 'frozen'`。
   */
  freezeExternalGroupAmbiguousWithLease(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly leaseVersion: number
      readonly errorJson: string
      readonly receiptJson?: string | undefined
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'ambiguous',
          reconciliation_state = 'frozen',
          receipt_json = ?,
          error_json = ?,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'executing'
        AND execution_binding = 'external-write-port'
        AND lease_version = ?
    `).run(
      input.receiptJson ?? null,
      input.errorJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.leaseVersion,
    )
    return result.changes === 1
  }

  /**
   * 在外部组已按租约条件转为 `failed` 或 `ambiguous` 后，将同批剩余 `queued` 组退回 `draft`，并将变更置为 `attention-required`。
   */
  revertRunQueuedGroupsAndMarkAttention(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly runId: string
      readonly attentionReason: 'group-failed' | 'outcome-ambiguous' | 'fencing-lost'
      readonly updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'draft',
          run_id = NULL,
          saga_definition_version = NULL,
          execution_binding = NULL,
          catalog_operation_id = NULL,
          command_operation = NULL,
          execution_idempotency_key = NULL,
          frozen_payload_sha256 = NULL,
          approved_by_actor_id = NULL,
          approved_by_practitioner_role_id = NULL,
          approved_at = NULL,
          clinical_override_json = NULL,
          attempt_actor_id = NULL,
          attempt_practitioner_role_id = NULL,
          frozen_acting_context_json = NULL,
          frozen_expected_versions_json = NULL,
          lease_version = 0,
          reconciliation_state = NULL,
          receipt_json = NULL,
          error_json = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND run_id = ? AND status = 'queued'
    `).run(
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.runId,
    )

    this.#database.driver.prepare(`
      UPDATE clinical_changeset
      SET status = 'attention-required',
          attention_reason = ?,
          execution_run_id = NULL,
          execution_started_at = NULL,
          rev = rev + 1,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND status = 'executing' AND execution_run_id = ?
    `).run(
      input.attentionReason,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.runId,
    )
  }

  /**
   * 提交前栅栏条件更新：仅当本组仍在 `executing` 且执行者与运行批次与冻结快照一致时转为 `committed`。
   */
  commitGroupFenced(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly runId: string
      readonly attemptActorId: string
      readonly attemptPractitionerRoleId: string
      readonly receiptJson: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'committed', receipt_json = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'executing'
        AND run_id = ?
        AND attempt_actor_id = ?
        AND attempt_practitioner_role_id = ?
    `).run(
      input.receiptJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.runId,
      input.attemptActorId,
      input.attemptPractitionerRoleId,
    )
    if (result.changes === 1) this.#finalizeCommittedGroup(scope, input.changesetId, input.groupId, input.updatedAt)
    return result.changes === 1
  }

  /**
   * 门诊多张处方 1 → N 提交裂变（与业务写入同事务，满足全部冻结触发器与唯一槽约束）：
   * 1. 带栅栏将原执行组由 `executing` 置为 `skipped`（`superseded_by_group_id = entries[0].groupId`），释放槽位与 `return_source` 唯一索引；
   * 2. 同事务插入 N 条 1:1 `committed` 处方组，各自持有 <=5 味药 `payload_json` 与单张 `prescriptionId` 回执；
   * 3. 保留原组未采纳智能体草稿（迁移至新草稿槽）并由首张裂变组结算原 `return_source`。
   */
  commitSplitPrescriptionGroupsFenced(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly sourceGroupId: string
      readonly runId: string
      readonly attemptActorId: string
      readonly attemptPractitionerRoleId: string
      readonly parentReceiptJson: string
      readonly entries: ReadonlyArray<{
        readonly groupId: string
        readonly payloadJson: string
        readonly lockedFieldPathsJson: string
        readonly executionIdempotencyKey: string
        readonly frozenPayloadSha256: string
        readonly receiptJson: string
      }>
      readonly updatedAt: string
    },
  ): boolean {
    if (input.entries.length < 2) return false
    const firstEntry = input.entries[0]!
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'skipped',
          superseded_by_group_id = ?,
          receipt_json = ?,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'executing'
        AND run_id = ?
        AND attempt_actor_id = ?
        AND attempt_practitioner_role_id = ?
    `).run(
      firstEntry.groupId,
      input.parentReceiptJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.sourceGroupId,
      input.runId,
      input.attemptActorId,
      input.attemptPractitionerRoleId,
    )
    if (result.changes !== 1) return false
    this.#materializeSplitPrescriptionGroups(scope, input.changesetId, input.sourceGroupId, input.entries, input.updatedAt)
    return true
  }

  #materializeSplitPrescriptionGroups(
    scope: ClinicalProposalScope,
    changesetId: string,
    sourceGroupId: string,
    entries: ReadonlyArray<{
      readonly groupId: string
      readonly payloadJson: string
      readonly lockedFieldPathsJson: string
      readonly executionIdempotencyKey: string
      readonly frozenPayloadSha256: string
      readonly receiptJson: string
    }>,
    now: string,
  ): void {
    const source = this.findGroupById(scope, changesetId, sourceGroupId)!
    const baseSeq = this.nextGroupCreatedSeq(scope, changesetId)
    const insertStmt = this.#database.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, investigation_kind,
        order_action, step_no, created_seq, payload_json, locked_field_paths_json,
        agent_draft_json, return_source_json, status, run_id, saga_definition_version,
        execution_binding, catalog_operation_id, command_operation, execution_idempotency_key,
        frozen_payload_sha256, approved_by_actor_id, approved_by_practitioner_role_id,
        approved_at, clinical_override_json, attempt_actor_id, attempt_practitioner_role_id,
        frozen_acting_context_json, frozen_expected_versions_json, lease_version,
        reconciliation_state, superseded_by_group_id, receipt_json, error_json,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 'committed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, NULL, ?, ?
      )
    `)
    const sourceReturnSourceJson = source.return_source ? JSON.stringify(source.return_source) : null
    for (const [index, entry] of entries.entries()) {
      insertStmt.run(
        scope.workspaceId,
        scope.epoch,
        changesetId,
        entry.groupId,
        source.group_kind,
        source.investigation_kind,
        source.order_action,
        source.step_no,
        baseSeq + index,
        entry.payloadJson,
        entry.lockedFieldPathsJson,
        index === 0 ? sourceReturnSourceJson : null,
        source.run_id,
        source.saga_definition_version,
        source.execution_binding,
        source.catalog_operation_id,
        source.command_operation,
        entry.executionIdempotencyKey,
        entry.frozenPayloadSha256,
        source.approved_by_actor_id,
        source.approved_by_practitioner_role_id,
        source.approved_at,
        source.clinical_override_json,
        source.attempt_actor_id,
        source.attempt_practitioner_role_id,
        source.frozen_acting_context_json,
        source.frozen_expected_versions_json,
        entry.receiptJson,
        now,
        now,
      )
    }

    const remaining = parseAgentDraftsJson(source.agent_draft_json)
    if (remaining.length > 0) {
      this.insertDraftGroup(scope, {
        changesetId,
        groupId: uuidv7(),
        groupKind: source.group_kind,
        investigationKind: source.investigation_kind,
        orderAction: source.order_action,
        stepNo: source.step_no,
        createdSeq: this.nextGroupCreatedSeq(scope, changesetId),
        payloadJson: '{}',
        lockedFieldPathsJson: source.locked_field_paths_json,
        agentDraftJson: JSON.stringify(carryForwardDrafts(remaining, parseGroupPayloadJson(source.payload_json), now)),
        now,
      })
      this.#database.driver.prepare(`
        UPDATE clinical_changeset_group SET agent_draft_json = '[]'
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ? AND status = 'skipped'
      `).run(scope.workspaceId, scope.epoch, changesetId, sourceGroupId)
    }

    if (source.return_source) {
      const firstGroupId = entries[0]!.groupId
      const original = this.findPendingReturnSource(scope, changesetId, source.return_source)
      if (!original) {
        throw new ClinicalProposalError('CHANGESET_GROUP_MISMATCH', '重签来源已失效，请刷新后重新选择退回组', 409)
      }
      if (!this.resolveDownstreamReturn(scope, original, firstGroupId, now)) {
        throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '重签来源状态已变化', 409)
      }
    }
  }

  failGroupAndRevertQueuedToDraft(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly failedGroupId: string
      readonly runId: string
      readonly errorJson: string
      readonly attentionReason: 'group-failed' | 'fencing-lost'
      readonly updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'failed', error_json = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND run_id = ? AND status IN ('executing', 'queued')
    `).run(
      input.errorJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.failedGroupId,
      input.runId,
    )

    // 同批尚未执行的排队组全部退回 draft，并按 CHECK 约束清空全部冻结列与租约版本
    this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'draft',
          run_id = NULL,
          saga_definition_version = NULL,
          execution_binding = NULL,
          catalog_operation_id = NULL,
          command_operation = NULL,
          execution_idempotency_key = NULL,
          frozen_payload_sha256 = NULL,
          approved_by_actor_id = NULL,
          approved_by_practitioner_role_id = NULL,
          approved_at = NULL,
          clinical_override_json = NULL,
          attempt_actor_id = NULL,
          attempt_practitioner_role_id = NULL,
          frozen_acting_context_json = NULL,
          frozen_expected_versions_json = NULL,
          lease_version = 0,
          reconciliation_state = NULL,
          receipt_json = NULL,
          error_json = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND run_id = ? AND status = 'queued'
    `).run(
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.runId,
    )

    this.#database.driver.prepare(`
      UPDATE clinical_changeset
      SET status = 'attention-required',
          attention_reason = ?,
          execution_run_id = NULL,
          execution_started_at = NULL,
          rev = rev + 1,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND status = 'executing' AND execution_run_id = ?
    `).run(
      input.attentionReason,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.runId,
    )
  }

  revertRunQueuedGroupsToDraft(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly runId: string
      readonly updatedAt: string
    },
  ): number {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'draft',
          run_id = NULL,
          saga_definition_version = NULL,
          execution_binding = NULL,
          catalog_operation_id = NULL,
          command_operation = NULL,
          execution_idempotency_key = NULL,
          frozen_payload_sha256 = NULL,
          approved_by_actor_id = NULL,
          approved_by_practitioner_role_id = NULL,
          approved_at = NULL,
          clinical_override_json = NULL,
          attempt_actor_id = NULL,
          attempt_practitioner_role_id = NULL,
          frozen_acting_context_json = NULL,
          frozen_expected_versions_json = NULL,
          lease_version = 0,
          reconciliation_state = NULL,
          receipt_json = NULL,
          error_json = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND run_id = ? AND status = 'queued'
    `).run(
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.runId,
    )
    return result.changes
  }

  completeExecutionRun(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly runId: string
      readonly nextStatus: 'open' | 'attention-required'
      readonly attentionReason: ClinicalChangesetAttentionReason | null
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset
      SET status = ?,
          execution_run_id = NULL,
          execution_started_at = NULL,
          attention_reason = ?,
          rev = rev + 1,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND status = 'executing' AND execution_run_id = ?
    `).run(
      input.nextStatus,
      input.attentionReason,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.runId,
    )
    return result.changes === 1
  }

  updateChangesetAttentionState(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly nextStatus: 'open' | 'attention-required'
      readonly attentionReason: ClinicalChangesetAttentionReason | null
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset
      SET status = ?,
          attention_reason = ?,
          rev = rev + 1,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND status IN ('open', 'attention-required')
    `).run(
      input.nextStatus,
      input.attentionReason,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
    )
    return result.changes === 1
  }

  claimFailedGroupForRetry(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly runId: string
      readonly attemptActorId: string
      readonly startedAt: string
    },
  ): { readonly changesetClaimed: boolean; readonly groupClaimed: boolean } {
    const csResult = this.#database.driver.prepare(`
      UPDATE clinical_changeset
      SET status = 'executing',
          execution_run_id = ?,
          execution_started_at = ?,
          attention_reason = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND status IN ('open', 'attention-required')
    `).run(
      input.runId,
      input.startedAt,
      input.startedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
    )
    if (csResult.changes !== 1) {
      return { changesetClaimed: false, groupClaimed: false }
    }
    const grpResult = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'executing',
          run_id = ?,
          error_json = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'failed'
        AND execution_binding = 'internal-command'
        AND attempt_actor_id = ?
    `).run(
      input.runId,
      input.startedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.attemptActorId,
    )
    return { changesetClaimed: true, groupClaimed: grpResult.changes === 1 }
  }

  reconcileFailedGroupFromReceipt(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly attemptActorId: string
      readonly receiptJson: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'committed',
          receipt_json = ?,
          error_json = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'failed'
        AND execution_binding = 'internal-command'
        AND attempt_actor_id = ?
    `).run(
      input.receiptJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.attemptActorId,
    )
    if (result.changes === 1) this.#finalizeCommittedGroup(scope, input.changesetId, input.groupId, input.updatedAt)
    return result.changes === 1
  }

  reconcileFailedSplitPrescriptionGroupsFromReceipt(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly sourceGroupId: string
      readonly attemptActorId: string
      readonly parentReceiptJson: string
      readonly entries: ReadonlyArray<{
        readonly groupId: string
        readonly payloadJson: string
        readonly lockedFieldPathsJson: string
        readonly executionIdempotencyKey: string
        readonly frozenPayloadSha256: string
        readonly receiptJson: string
      }>
      readonly updatedAt: string
    },
  ): boolean {
    if (input.entries.length < 2) return false
    const firstEntry = input.entries[0]!
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'skipped',
          superseded_by_group_id = ?,
          receipt_json = ?,
          error_json = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'failed'
        AND execution_binding = 'internal-command'
        AND attempt_actor_id = ?
    `).run(
      firstEntry.groupId,
      input.parentReceiptJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.sourceGroupId,
      input.attemptActorId,
    )
    if (result.changes !== 1) return false
    this.#materializeSplitPrescriptionGroups(scope, input.changesetId, input.sourceGroupId, input.entries, input.updatedAt)
    return true
  }

  failRetryingGroup(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly runId: string
      readonly errorJson: string
      readonly updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'failed', error_json = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND run_id = ? AND status = 'executing'
    `).run(
      input.errorJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.runId,
    )
  }

  returnFailedInternalGroupToDraft(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly attemptActorId: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'draft',
          run_id = NULL,
          saga_definition_version = NULL,
          execution_binding = NULL,
          catalog_operation_id = NULL,
          command_operation = NULL,
          execution_idempotency_key = NULL,
          frozen_payload_sha256 = NULL,
          approved_by_actor_id = NULL,
          approved_by_practitioner_role_id = NULL,
          approved_at = NULL,
          clinical_override_json = NULL,
          attempt_actor_id = NULL,
          attempt_practitioner_role_id = NULL,
          frozen_acting_context_json = NULL,
          frozen_expected_versions_json = NULL,
          lease_version = 0,
          reconciliation_state = NULL,
          receipt_json = NULL,
          error_json = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'failed'
        AND execution_binding = 'internal-command'
        AND attempt_actor_id = ?
    `).run(
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.attemptActorId,
    )
    return result.changes === 1
  }

  discardFailedGroup(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'discarded', updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'failed'
    `).run(
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
    )
    return result.changes === 1
  }

  skipFailedInternalGroupForTakeover(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly attemptActorId: string
      readonly supersededByGroupId: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'skipped',
          superseded_by_group_id = ?,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'failed'
        AND execution_binding = 'internal-command'
        AND attempt_actor_id = ?
    `).run(
      input.supersededByGroupId,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
      input.attemptActorId,
    )
    return result.changes === 1
  }

  countUnsignedInpatientOrderDrafts(
    scope: ClinicalProposalScope,
    admissionId: string,
  ): number {
    const row = countRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS cnt
        FROM clinical_changeset c
        INNER JOIN clinical_changeset_group g
          ON g.workspace_id = c.workspace_id
          AND g.epoch = c.epoch
          AND g.changeset_id = c.changeset_id
        WHERE c.workspace_id = ? AND c.epoch = ?
          AND c.subject_kind = 'inpatient' AND c.subject_id = ?
          AND c.status != 'closed'
          AND g.group_kind = 'inpatient-order'
          AND g.status = 'draft'
      `).get(scope.workspaceId, scope.epoch, admissionId),
    )
    return row?.cnt ?? 0
  }

  listAllExecutingChangesets(): ClinicalChangesetRow[] {
    return z.array(clinicalChangesetRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT
          c.workspace_id, c.epoch, c.changeset_id, c.patient_id, c.subject_kind, c.subject_id,
          c.rev, c.status, c.execution_run_id, c.execution_started_at, c.attention_reason,
          c.last_preview_rev, c.last_preview_json, c.last_preview_at,
          c.opened_by_actor_id, c.closed_reason, c.created_at, c.updated_at, c.closed_at
        FROM clinical_changeset c
        WHERE c.status = 'executing'
           OR EXISTS (
             SELECT 1
             FROM clinical_changeset_group g
             WHERE g.workspace_id = c.workspace_id
               AND g.epoch = c.epoch
               AND g.changeset_id = c.changeset_id
               AND g.status IN ('executing', 'queued')
           )
        ORDER BY coalesce(c.execution_started_at, c.updated_at) ASC, c.changeset_id ASC
      `).all(),
    )
  }

  markExecutingGroupInterruptedInternal(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly runId?: string | undefined
      readonly errorJson: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = input.runId === undefined
      ? this.#database.driver.prepare(`
          UPDATE clinical_changeset_group
          SET status = 'failed', error_json = ?, updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
            AND status = 'executing'
            AND execution_binding != 'external-write-port'
        `).run(
          input.errorJson,
          input.updatedAt,
          scope.workspaceId,
          scope.epoch,
          input.changesetId,
          input.groupId,
        )
      : this.#database.driver.prepare(`
          UPDATE clinical_changeset_group
          SET status = 'failed', error_json = ?, updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
            AND run_id = ?
            AND status = 'executing'
            AND execution_binding != 'external-write-port'
        `).run(
          input.errorJson,
          input.updatedAt,
          scope.workspaceId,
          scope.epoch,
          input.changesetId,
          input.groupId,
          input.runId,
        )
    return result.changes === 1
  }

  markExecutingGroupInterruptedExternal(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly runId?: string | undefined
      readonly errorJson: string
      readonly updatedAt: string
    },
  ): boolean {
    const result = input.runId === undefined
      ? this.#database.driver.prepare(`
          UPDATE clinical_changeset_group
          SET status = 'ambiguous',
              reconciliation_state = 'frozen',
              error_json = ?,
              updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
            AND status = 'executing'
            AND execution_binding = 'external-write-port'
        `).run(
          input.errorJson,
          input.updatedAt,
          scope.workspaceId,
          scope.epoch,
          input.changesetId,
          input.groupId,
        )
      : this.#database.driver.prepare(`
          UPDATE clinical_changeset_group
          SET status = 'ambiguous',
              reconciliation_state = 'frozen',
              error_json = ?,
              updated_at = ?
          WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
            AND run_id = ?
            AND status = 'executing'
            AND execution_binding = 'external-write-port'
        `).run(
          input.errorJson,
          input.updatedAt,
          scope.workspaceId,
          scope.epoch,
          input.changesetId,
          input.groupId,
          input.runId,
        )
    return result.changes === 1
  }

  revertQueuedGroupsToDraft(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly updatedAt: string
    },
  ): number {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'draft',
          run_id = NULL,
          saga_definition_version = NULL,
          execution_binding = NULL,
          catalog_operation_id = NULL,
          command_operation = NULL,
          execution_idempotency_key = NULL,
          frozen_payload_sha256 = NULL,
          approved_by_actor_id = NULL,
          approved_by_practitioner_role_id = NULL,
          approved_at = NULL,
          clinical_override_json = NULL,
          attempt_actor_id = NULL,
          attempt_practitioner_role_id = NULL,
          frozen_acting_context_json = NULL,
          frozen_expected_versions_json = NULL,
          lease_version = 0,
          reconciliation_state = NULL,
          receipt_json = NULL,
          error_json = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND status = 'queued'
    `).run(
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
    )
    return Number(result.changes)
  }

  claimFailedExternalGroupForRetry(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly runId: string
      readonly startedAt: string
    },
  ): {
    readonly changesetClaimed: boolean
    readonly groupClaimed: boolean
    readonly leaseVersion: number
  } {
    const csResult = this.#database.driver.prepare(`
      UPDATE clinical_changeset
      SET status = 'executing',
          execution_run_id = ?,
          execution_started_at = ?,
          attention_reason = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        AND status IN ('open', 'attention-required')
    `).run(
      input.runId,
      input.startedAt,
      input.startedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
    )
    if (csResult.changes !== 1) {
      return { changesetClaimed: false, groupClaimed: false, leaseVersion: 0 }
    }
    const grpResult = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'executing',
          run_id = ?,
          lease_version = lease_version + 1,
          reconciliation_state = NULL,
          error_json = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'failed'
        AND execution_binding = 'external-write-port'
    `).run(
      input.runId,
      input.startedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
    )
    if (grpResult.changes !== 1) {
      return { changesetClaimed: true, groupClaimed: false, leaseVersion: 0 }
    }
    const row = this.findGroupById(scope, input.changesetId, input.groupId)
    return {
      changesetClaimed: true,
      groupClaimed: true,
      leaseVersion: row?.lease_version ?? 1,
    }
  }

  applyExternalReconciliationVerdict(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly groupId: string
      readonly verdict: ClinicalChangesetReconciliationVerdict
      readonly receiptJson: string | null
      readonly errorJson: string | null
      readonly updatedAt: string
    },
  ): boolean {
    if (input.verdict === 'confirmed-applied') {
      const result = this.#database.driver.prepare(`
        UPDATE clinical_changeset_group
        SET status = 'committed',
            reconciliation_state = 'confirmed-applied',
            receipt_json = ?,
            error_json = NULL,
            updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
          AND status = 'ambiguous'
          AND execution_binding = 'external-write-port'
          AND reconciliation_state = 'frozen'
      `).run(
        input.receiptJson,
        input.updatedAt,
        scope.workspaceId,
        scope.epoch,
        input.changesetId,
        input.groupId,
      )
      if (result.changes === 1) this.#finalizeCommittedGroup(scope, input.changesetId, input.groupId, input.updatedAt)
      return result.changes === 1
    }
    const result = this.#database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'failed',
          reconciliation_state = 'confirmed-not-applied',
          error_json = ?,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        AND status = 'ambiguous'
        AND execution_binding = 'external-write-port'
        AND reconciliation_state = 'frozen'
    `).run(
      input.errorJson,
      input.updatedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
      input.groupId,
    )
    return result.changes === 1
  }

  // ── Structured Directive Receipts & External Medication Conclusion Queries ─

  insertDirectiveReceipt(
    scope: ClinicalProposalScope,
    input: {
      readonly directiveId: string
      readonly changesetId: string
      readonly groupId: string
      readonly patientId: string
      readonly directiveKind: ClinicalDirectiveKind
      readonly authoredByActorId: string
      readonly authoredByPractitionerRoleId: string
      readonly structuredSummaryJson: string
      readonly createdAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_directive_receipt (
        workspace_id, epoch, directive_id, changeset_id, group_id, patient_id,
        directive_kind, authored_by_actor_id, authored_by_practitioner_role_id,
        structured_summary_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      scope.workspaceId,
      scope.epoch,
      input.directiveId,
      input.changesetId,
      input.groupId,
      input.patientId,
      input.directiveKind,
      input.authoredByActorId,
      input.authoredByPractitionerRoleId,
      input.structuredSummaryJson,
      input.createdAt,
    )
  }

  listDirectiveReceiptsByChangeset(
    scope: ClinicalProposalScope,
    changesetId: string,
  ): ClinicalDirectiveReceiptRow[] {
    return z.array(clinicalDirectiveReceiptRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT ${DIRECTIVE_SELECT_COLUMNS}
        FROM clinical_directive_receipt
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ?
        ORDER BY created_at ASC, directive_id ASC
      `).all(scope.workspaceId, scope.epoch, changesetId),
    )
  }

  findDirectiveReceiptById(
    scope: ClinicalProposalScope,
    directiveId: string,
  ): ClinicalDirectiveReceiptRow | undefined {
    return clinicalDirectiveReceiptRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT ${DIRECTIVE_SELECT_COLUMNS}
        FROM clinical_directive_receipt
        WHERE workspace_id = ? AND epoch = ? AND directive_id = ?
        LIMIT 1
      `).get(scope.workspaceId, scope.epoch, directiveId),
    )
  }

  findDirectiveReceiptByGroup(
    scope: ClinicalProposalScope,
    changesetId: string,
    groupId: string,
  ): ClinicalDirectiveReceiptRow | undefined {
    return clinicalDirectiveReceiptRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT ${DIRECTIVE_SELECT_COLUMNS}
        FROM clinical_directive_receipt
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ?
        LIMIT 1
      `).get(scope.workspaceId, scope.epoch, changesetId, groupId),
    )
  }

  acknowledgeDirectiveReceipt(
    scope: ClinicalProposalScope,
    input: {
      readonly directiveId: string
      readonly acknowledgedByActorId: string
      readonly acknowledgedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_directive_receipt
      SET copy_acknowledged_at = ?,
          copy_acknowledged_by_actor_id = ?
      WHERE workspace_id = ? AND epoch = ? AND directive_id = ?
        AND copy_acknowledged_at IS NULL
    `).run(
      input.acknowledgedAt,
      input.acknowledgedByActorId,
      scope.workspaceId,
      scope.epoch,
      input.directiveId,
    )
    return result.changes === 1
  }

  findCommittedExternalMedicationGroupForOutpatientCase(
    scope: ClinicalProposalScope,
    caseId: string,
  ): Pick<ClinicalChangesetGroupRow, 'changeset_id' | 'group_id' | 'group_kind' | 'execution_binding'> | undefined {
    return externalMedicationGroupRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT g.changeset_id, g.group_id, g.group_kind, g.execution_binding
        FROM clinical_changeset c
        INNER JOIN clinical_changeset_group g
          ON g.workspace_id = c.workspace_id
          AND g.epoch = c.epoch
          AND g.changeset_id = c.changeset_id
        WHERE c.workspace_id = ? AND c.epoch = ?
          AND c.subject_kind = 'outpatient' AND c.subject_id = ?
          AND (c.status != 'closed' OR c.closed_reason = 'encounter-completed')
          AND g.status = 'committed'
          AND g.group_kind IN ('prescription-sheet', 'medication-conclusion')
          AND g.execution_binding IN ('external-write-port', 'structured-directive')
          AND (g.downstream_status IS NULL OR g.downstream_status NOT IN ('returned', 'cancelled'))
        ORDER BY g.updated_at DESC, g.created_seq DESC
        LIMIT 1
      `).get(scope.workspaceId, scope.epoch, caseId),
    )
  }

  discardDraftGroupsAndCloseChangeset(
    scope: ClinicalProposalScope,
    input: {
      readonly changesetId: string
      readonly closedReason: ClinicalChangesetClosedReason
      readonly closedAt: string
    },
  ): {
    readonly discardedGroupIds: string[]
    readonly discardedAgentDrafts: Array<{
      readonly groupId: string
      readonly draftId: string
      readonly proposedByActorId: string
    }>
  } {
    const groups = this.listGroupsByChangeset(scope, input.changesetId)
    const discardedGroupIds: string[] = []
    const discardedAgentDrafts: Array<{
      readonly groupId: string
      readonly draftId: string
      readonly proposedByActorId: string
    }> = []
    for (const group of groups) {
      if (group.status !== 'draft') continue
      discardedGroupIds.push(group.group_id)
      const drafts = parseAgentDraftsJson(group.agent_draft_json)
      if (drafts.length > 0) {
        for (const entry of drafts) {
          discardedAgentDrafts.push({
            groupId: group.group_id,
            draftId: entry.draftId,
            proposedByActorId: entry.proposedByActorId,
          })
        }
      }
      this.#database.driver.prepare(`
        UPDATE clinical_changeset_group
        SET status = 'discarded', agent_draft_json = '[]', updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND group_id = ? AND status = 'draft'
      `).run(
        input.closedAt,
        scope.workspaceId,
        scope.epoch,
        input.changesetId,
        group.group_id,
      )
    }
    this.#database.driver.prepare(`
      UPDATE clinical_changeset
      SET status = 'closed',
          closed_reason = ?,
          closed_at = ?,
          execution_run_id = NULL,
          execution_started_at = NULL,
          attention_reason = NULL,
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND changeset_id = ? AND status != 'closed'
    `).run(
      input.closedReason,
      input.closedAt,
      input.closedAt,
      scope.workspaceId,
      scope.epoch,
      input.changesetId,
    )
    return { discardedGroupIds, discardedAgentDrafts }
  }
}
