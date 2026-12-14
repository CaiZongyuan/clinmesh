import { z } from 'zod'
import {
  careOutreachAttemptSchema,
  careOutreachQaPayloadSchema,
  type CareOutreachAttempt,
  type CareOutreachChannel,
  type CareOutreachKind,
  type CareOutreachStatus,
  type CareOutreachTriggerSource,
} from '@clinmesh/contracts/care-work-item'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const rawOutreachAttemptRowSchema = z.object({
  attempt_id: z.string(),
  patient_id: z.string(),
  work_item_id: z.string().nullable(),
  closure_id: z.string().nullable(),
  outreach_kind: z.string(),
  channel: z.string(),
  trigger_source: z.string(),
  status: z.string(),
  generated_at: z.string(),
  sent_at: z.string().nullable(),
  delivered_at: z.string().nullable(),
  read_at: z.string().nullable(),
  replied_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
  delivery_basis: z.string().nullable(),
  delivery_receipt_ref: z.string().nullable(),
  delivered_by_role_id: z.string().nullable(),
  recorded_by_role_id: z.string().nullable(),
  recorded_by_actor_id: z.string(),
  patient_channel_session_id: z.string().nullable(),
  call_connected: z.number().int().nullable(),
  call_summary: z.string().nullable(),
  qa_payload_json: z.string().nullable(),
  cancellation_reason: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
})

function parseOutreachAttemptRow(raw: unknown): CareOutreachAttempt {
  const row = rawOutreachAttemptRowSchema.parse(raw)
  return careOutreachAttemptSchema.parse({
    attemptId: row.attempt_id,
    patientId: row.patient_id,
    workItemId: row.work_item_id,
    closureId: row.closure_id,
    outreachKind: row.outreach_kind,
    channel: row.channel,
    triggerSource: row.trigger_source,
    status: row.status,
    generatedAt: row.generated_at,
    sentAt: row.sent_at,
    deliveredAt: row.delivered_at,
    readAt: row.read_at,
    repliedAt: row.replied_at,
    cancelledAt: row.cancelled_at,
    deliveryBasis: row.delivery_basis,
    deliveryReceiptRef: row.delivery_receipt_ref,
    deliveredByRoleId: row.delivered_by_role_id,
    recordedByRoleId: row.recorded_by_role_id,
    recordedByActorId: row.recorded_by_actor_id,
    patientChannelSessionId: row.patient_channel_session_id,
    callConnected: row.call_connected === null ? null : row.call_connected === 1,
    callSummary: row.call_summary,
    qaPayload: row.qa_payload_json ? careOutreachQaPayloadSchema.parse(JSON.parse(row.qa_payload_json)) : null,
    cancellationReason: row.cancellation_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

const OUTREACH_COLUMNS = `
  attempt_id, patient_id, work_item_id, closure_id,
  outreach_kind, channel, trigger_source, status,
  generated_at, sent_at, delivered_at, read_at, replied_at, cancelled_at,
  delivery_basis, delivery_receipt_ref, delivered_by_role_id,
  recorded_by_role_id, recorded_by_actor_id, patient_channel_session_id,
  call_connected, call_summary, qa_payload_json, cancellation_reason,
  created_at, updated_at
`

export interface InsertOutreachAttemptInput {
  readonly attemptId: string
  readonly patientId: string
  readonly workItemId: string | null
  readonly closureId: string | null
  readonly outreachKind: CareOutreachKind
  readonly channel: CareOutreachChannel
  readonly triggerSource: CareOutreachTriggerSource
  readonly status: CareOutreachStatus
  readonly generatedAt: string
  readonly sentAt: string | null
  readonly deliveredAt: string | null
  readonly readAt: string | null
  readonly repliedAt: string | null
  readonly cancelledAt: string | null
  readonly deliveryBasis: string | null
  readonly deliveryReceiptRef: string | null
  readonly deliveredByRoleId: string | null
  readonly recordedByRoleId: string | null
  readonly recordedByActorId: string
  readonly patientChannelSessionId: string | null
  readonly callConnected: boolean | null
  readonly callSummary: string | null
  readonly qaPayloadJson: string | null
  readonly cancellationReason: string | null
  readonly now: string
}

export function outreachStore(database: ClinMeshDatabase) {
  const db = database.driver

  return {
    get(scope: { workspaceId: string; epoch: string }, attemptId: string): CareOutreachAttempt | undefined {
      const row = db.prepare(
        `SELECT ${OUTREACH_COLUMNS} FROM care_outreach_attempt WHERE workspace_id = ? AND epoch = ? AND attempt_id = ?`,
      ).get(scope.workspaceId, scope.epoch, attemptId)
      return row ? parseOutreachAttemptRow(row) : undefined
    },

    findWorkItemIdByAttemptId(scope: { workspaceId: string; epoch: string }, attemptId: string): string | undefined {
      const row = db.prepare(
        'SELECT work_item_id FROM care_outreach_attempt WHERE workspace_id = ? AND epoch = ? AND attempt_id = ?',
      ).get(scope.workspaceId, scope.epoch, attemptId)
      if (!row) return undefined
      return z.object({ work_item_id: z.string().nullable() }).parse(row).work_item_id ?? undefined
    },

    listByWorkItem(scope: { workspaceId: string; epoch: string }, workItemId: string): CareOutreachAttempt[] {
      const rows = db.prepare(
        `SELECT ${OUTREACH_COLUMNS} FROM care_outreach_attempt
         WHERE workspace_id = ? AND epoch = ? AND work_item_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      ).all(scope.workspaceId, scope.epoch, workItemId)
      return rows.map(parseOutreachAttemptRow)
    },

    insert(scope: { workspaceId: string; epoch: string }, input: InsertOutreachAttemptInput): CareOutreachAttempt {
      db.prepare(`
        INSERT INTO care_outreach_attempt (
          workspace_id, epoch, attempt_id, patient_id, work_item_id, closure_id,
          outreach_kind, channel, trigger_source, status,
          generated_at, sent_at, delivered_at, read_at, replied_at, cancelled_at,
          delivery_basis, delivery_receipt_ref, delivered_by_role_id,
          recorded_by_role_id, recorded_by_actor_id, patient_channel_session_id,
          call_connected, call_summary, qa_payload_json, cancellation_reason,
          created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?
        )
      `).run(
        scope.workspaceId,
        scope.epoch,
        input.attemptId,
        input.patientId,
        input.workItemId,
        input.closureId,
        input.outreachKind,
        input.channel,
        input.triggerSource,
        input.status,
        input.generatedAt,
        input.sentAt,
        input.deliveredAt,
        input.readAt,
        input.repliedAt,
        input.cancelledAt,
        input.deliveryBasis,
        input.deliveryReceiptRef,
        input.deliveredByRoleId,
        input.recordedByRoleId,
        input.recordedByActorId,
        input.patientChannelSessionId,
        input.callConnected === null ? null : Number(input.callConnected),
        input.callSummary,
        input.qaPayloadJson,
        input.cancellationReason,
        input.now,
        input.now,
      )
      return this.get(scope, input.attemptId)!
    },

    listUnreadDeliveredIds(scope: { workspaceId: string; epoch: string }, workItemId: string): string[] {
      const pendingRows = db.prepare(`
        SELECT attempt_id FROM care_outreach_attempt
        WHERE workspace_id = ? AND epoch = ? AND work_item_id = ?
          AND status = 'delivered' AND read_at IS NULL
        ORDER BY created_at ASC, attempt_id ASC
      `).all(scope.workspaceId, scope.epoch, workItemId) as Array<{ attempt_id: string }>
      return pendingRows.map(row => row.attempt_id)
    },

    markDeliveredRead(scope: { workspaceId: string; epoch: string }, workItemId: string, now: string): string[] {
      const attemptIds = this.listUnreadDeliveredIds(scope, workItemId)
      if (attemptIds.length === 0) return []
      db.prepare(`
        UPDATE care_outreach_attempt
        SET status = 'read', read_at = ?, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND work_item_id = ?
          AND status = 'delivered' AND read_at IS NULL
      `).run(now, now, scope.workspaceId, scope.epoch, workItemId)
      return attemptIds
    },

    cancelPendingForWorkItems(
      scope: { workspaceId: string; epoch: string },
      workItemIds: readonly string[],
      reason: string,
      now: string,
    ): string[] {
      if (workItemIds.length === 0) return []
      const placeholders = workItemIds.map(() => '?').join(', ')
      const pendingRows = db.prepare(`
        SELECT attempt_id FROM care_outreach_attempt
        WHERE workspace_id = ? AND epoch = ? AND work_item_id IN (${placeholders})
          AND status IN ('generated', 'queued', 'sent')
        ORDER BY created_at ASC, attempt_id ASC
      `).all(scope.workspaceId, scope.epoch, ...workItemIds) as Array<{ attempt_id: string }>
      if (pendingRows.length === 0) return []
      db.prepare(`
        UPDATE care_outreach_attempt
        SET status = 'cancelled', cancelled_at = ?, cancellation_reason = ?, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND work_item_id IN (${placeholders})
          AND status IN ('generated', 'queued', 'sent')
      `).run(now, reason, now, scope.workspaceId, scope.epoch, ...workItemIds)
      return pendingRows.map(row => row.attempt_id)
    },
  }
}

export type OutreachStore = ReturnType<typeof outreachStore>
