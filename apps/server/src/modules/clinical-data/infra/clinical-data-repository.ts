import {
  stagedDraftEditDiffRecordSchema,
  stagedDraftFieldDiffSchema,
  type StagedDraftEditDiffRecord,
} from '@clinmesh/contracts/clinical-trajectory'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { calculateStagedDraftDiffMetrics } from '../domain/redaction.ts'

export type ClinicalExportKind = 'patient-record-snapshot' | 'collaboration-trajectory'

export interface ClinicalExportSnapshotRow {
  readonly id: string
  readonly workspaceId: string
  readonly exportKind: ClinicalExportKind
  readonly assetId: string
  readonly assetVersion: string
  readonly sourceEpoch: string
  readonly patientId?: string | undefined
  readonly encounterId?: string | undefined
  readonly runId?: string | undefined
  readonly linkedRecordAssetId?: string | undefined
  readonly linkedRecordVersion?: string | undefined
  readonly blobKey: string
  readonly contentHash: string
  readonly summary: Record<string, unknown>
  readonly createdBy: string
  readonly createdAt: string
}

const rawStagedDraftEditDiffRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  epoch: z.string(),
  session_id: z.string().nullable(),
  encounter_id: z.string().nullable(),
  patient_id: z.string().nullable(),
  target_kind: z.string(),
  actor_id: z.string(),
  initiator_id: z.string().nullable(),
  command_id: z.string().nullable(),
  field_diffs_json: z.string(),
  agent_proposed_json: z.string(),
  human_edited_json: z.string(),
  final_committed_json: z.string().nullable(),
  recorded_at: z.string(),
})

const rawClinicalExportSnapshotRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  export_kind: z.string(),
  asset_id: z.string(),
  asset_version: z.string(),
  source_epoch: z.string(),
  patient_id: z.string().nullable(),
  encounter_id: z.string().nullable(),
  run_id: z.string().nullable(),
  linked_record_asset_id: z.string().nullable(),
  linked_record_version: z.string().nullable(),
  blob_key: z.string(),
  content_hash: z.string(),
  summary_json: z.string(),
  created_by: z.string(),
  created_at: z.string(),
})

type RawStagedDraftEditDiffRow = z.infer<typeof rawStagedDraftEditDiffRowSchema>
type RawClinicalExportSnapshotRow = z.infer<typeof rawClinicalExportSnapshotRowSchema>

const recordSchema = z.record(z.string(), z.unknown())

function mapStagedDraftEditDiffRow(row: RawStagedDraftEditDiffRow): StagedDraftEditDiffRecord {
  const fieldDiffs = z.array(stagedDraftFieldDiffSchema).parse(JSON.parse(row.field_diffs_json))
  const agentProposed = recordSchema.parse(JSON.parse(row.agent_proposed_json))
  const humanEdited = recordSchema.parse(JSON.parse(row.human_edited_json))
  const finalCommitted = row.final_committed_json !== null
    ? recordSchema.parse(JSON.parse(row.final_committed_json))
    : undefined
  const metrics = calculateStagedDraftDiffMetrics(agentProposed, fieldDiffs)

  return stagedDraftEditDiffRecordSchema.parse({
    id: row.id,
    workspaceId: row.workspace_id,
    epoch: row.epoch,
    ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
    ...(row.encounter_id !== null ? { encounterId: row.encounter_id } : {}),
    ...(row.patient_id !== null ? { patientId: row.patient_id } : {}),
    targetKind: row.target_kind,
    actorId: row.actor_id,
    ...(row.initiator_id !== null ? { initiatorId: row.initiator_id } : {}),
    ...(row.command_id !== null ? { commandId: row.command_id } : {}),
    fieldDiffs,
    totalProposedFields: metrics.totalProposedFields,
    changedFieldCount: metrics.changedFieldCount,
    editDiffRatio: metrics.editDiffRatio,
    agentProposed,
    humanEdited,
    ...(finalCommitted !== undefined ? { finalCommitted } : {}),
    recordedAt: row.recorded_at,
  })
}

function mapExportSnapshotRow(row: RawClinicalExportSnapshotRow): ClinicalExportSnapshotRow {
  const exportKind: ClinicalExportKind = row.export_kind === 'patient-record-snapshot'
    ? 'patient-record-snapshot'
    : 'collaboration-trajectory'
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    exportKind,
    assetId: row.asset_id,
    assetVersion: row.asset_version,
    sourceEpoch: row.source_epoch,
    ...(row.patient_id !== null ? { patientId: row.patient_id } : {}),
    ...(row.encounter_id !== null ? { encounterId: row.encounter_id } : {}),
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    ...(row.linked_record_asset_id !== null ? { linkedRecordAssetId: row.linked_record_asset_id } : {}),
    ...(row.linked_record_version !== null ? { linkedRecordVersion: row.linked_record_version } : {}),
    blobKey: row.blob_key,
    contentHash: row.content_hash,
    summary: recordSchema.parse(JSON.parse(row.summary_json)),
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

/**
 * Owns SQLite persistence exclusively for `clinical-data` tables:
 * `staged_draft_edit_diff` and `clinical_export_snapshot`.
 */
export class ClinicalDataRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  insertStagedDraftEditDiff(record: StagedDraftEditDiffRecord): StagedDraftEditDiffRecord {
    const validated = stagedDraftEditDiffRecordSchema.parse(record)
    this.#database.driver
      .prepare(
        `INSERT INTO staged_draft_edit_diff (
          id, workspace_id, epoch, session_id, encounter_id, patient_id,
          target_kind, actor_id, initiator_id, command_id,
          field_diffs_json, agent_proposed_json, human_edited_json,
          final_committed_json, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        validated.id,
        validated.workspaceId,
        validated.epoch,
        validated.sessionId ?? null,
        validated.encounterId ?? null,
        validated.patientId ?? null,
        validated.targetKind,
        validated.actorId,
        validated.initiatorId ?? null,
        validated.commandId ?? null,
        JSON.stringify(validated.fieldDiffs),
        JSON.stringify(validated.agentProposed),
        JSON.stringify(validated.humanEdited),
        validated.finalCommitted !== undefined ? JSON.stringify(validated.finalCommitted) : null,
        validated.recordedAt,
      )
    return validated
  }

  listStagedDraftEditDiffs(filter: {
    readonly workspaceId: string
    readonly epoch: string
    readonly encounterId?: string | undefined
    readonly patientId?: string | undefined
    readonly sessionId?: string | undefined
  }): StagedDraftEditDiffRecord[] {
    const clauses: string[] = ['workspace_id = ?', 'epoch = ?']
    const params: unknown[] = [filter.workspaceId, filter.epoch]

    if (filter.encounterId !== undefined) {
      clauses.push('encounter_id = ?')
      params.push(filter.encounterId)
    }
    if (filter.patientId !== undefined) {
      clauses.push('patient_id = ?')
      params.push(filter.patientId)
    }
    if (filter.sessionId !== undefined) {
      clauses.push('session_id = ?')
      params.push(filter.sessionId)
    }

    const rows = z.array(rawStagedDraftEditDiffRowSchema).parse(
      this.#database.driver
        .prepare(
          `SELECT
            id, workspace_id, epoch, session_id, encounter_id, patient_id,
            target_kind, actor_id, initiator_id, command_id,
            field_diffs_json, agent_proposed_json, human_edited_json,
            final_committed_json, recorded_at
           FROM staged_draft_edit_diff
           WHERE ${clauses.join(' AND ')}
           ORDER BY recorded_at ASC, id ASC`,
        )
        .all(...params),
    )

    return rows.map(mapStagedDraftEditDiffRow)
  }

  insertExportSnapshot(row: ClinicalExportSnapshotRow): ClinicalExportSnapshotRow {
    this.#database.driver
      .prepare(
        `INSERT INTO clinical_export_snapshot (
          id, workspace_id, export_kind, asset_id, asset_version, source_epoch,
          patient_id, encounter_id, run_id,
          linked_record_asset_id, linked_record_version,
          blob_key, content_hash, summary_json, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.workspaceId,
        row.exportKind,
        row.assetId,
        row.assetVersion,
        row.sourceEpoch,
        row.patientId ?? null,
        row.encounterId ?? null,
        row.runId ?? null,
        row.linkedRecordAssetId ?? null,
        row.linkedRecordVersion ?? null,
        row.blobKey,
        row.contentHash,
        JSON.stringify(row.summary),
        row.createdBy,
        row.createdAt,
      )
    return row
  }

  findExportSnapshotById(
    workspaceId: string,
    exportId: string,
    exportKind?: ClinicalExportKind,
  ): ClinicalExportSnapshotRow | undefined {
    const clauses = ['workspace_id = ?', 'id = ?']
    const params: unknown[] = [workspaceId, exportId]
    if (exportKind !== undefined) {
      clauses.push('export_kind = ?')
      params.push(exportKind)
    }
    const row = rawClinicalExportSnapshotRowSchema.optional().parse(
      this.#database.driver
        .prepare(
          `SELECT
            id, workspace_id, export_kind, asset_id, asset_version, source_epoch,
            patient_id, encounter_id, run_id,
            linked_record_asset_id, linked_record_version,
            blob_key, content_hash, summary_json, created_by, created_at
           FROM clinical_export_snapshot
           WHERE ${clauses.join(' AND ')}`,
        )
        .get(...params),
    )

    return row !== undefined ? mapExportSnapshotRow(row) : undefined
  }

  findExportSnapshotByAssetVersion(
    assetId: string,
    assetVersion: string,
  ): ClinicalExportSnapshotRow | undefined {
    const row = rawClinicalExportSnapshotRowSchema.optional().parse(
      this.#database.driver
        .prepare(
          `SELECT
            id, workspace_id, export_kind, asset_id, asset_version, source_epoch,
            patient_id, encounter_id, run_id,
            linked_record_asset_id, linked_record_version,
            blob_key, content_hash, summary_json, created_by, created_at
           FROM clinical_export_snapshot
           WHERE asset_id = ? AND asset_version = ?
           LIMIT 1`,
        )
        .get(assetId, assetVersion),
    )

    return row !== undefined ? mapExportSnapshotRow(row) : undefined
  }

  listExportSnapshots(filter: {
    readonly workspaceId: string
    readonly exportKind: ClinicalExportKind
    readonly patientId?: string | undefined
    readonly encounterId?: string | undefined
    readonly runId?: string | undefined
    readonly sourceEpoch?: string | undefined
  }): ClinicalExportSnapshotRow[] {
    const clauses = ['workspace_id = ?', 'export_kind = ?']
    const params: unknown[] = [filter.workspaceId, filter.exportKind]

    if (filter.patientId !== undefined) {
      clauses.push('patient_id = ?')
      params.push(filter.patientId)
    }
    if (filter.encounterId !== undefined) {
      clauses.push('encounter_id = ?')
      params.push(filter.encounterId)
    }
    if (filter.runId !== undefined) {
      clauses.push('run_id = ?')
      params.push(filter.runId)
    }
    if (filter.sourceEpoch !== undefined) {
      clauses.push('source_epoch = ?')
      params.push(filter.sourceEpoch)
    }

    const rows = z.array(rawClinicalExportSnapshotRowSchema).parse(
      this.#database.driver
        .prepare(
          `SELECT
            id, workspace_id, export_kind, asset_id, asset_version, source_epoch,
            patient_id, encounter_id, run_id,
            linked_record_asset_id, linked_record_version,
            blob_key, content_hash, summary_json, created_by, created_at
           FROM clinical_export_snapshot
           WHERE ${clauses.join(' AND ')}
           ORDER BY created_at DESC, id DESC`,
        )
        .all(...params),
    )

    return rows.map(mapExportSnapshotRow)
  }
}
