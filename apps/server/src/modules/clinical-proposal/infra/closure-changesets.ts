import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { closureDraftSchema } from '@clinmesh/contracts/longitudinal-care'
import type { ActorContext, BusinessClock, ClinMeshDatabase } from '../../../kernel/index.ts'
import { ReviewError, type ClosureChangesets } from '../../longitudinal-care/ports.ts'
import { canonicalJsonStringify, type ChangesetAgentDraftEntry } from '@clinmesh/contracts/clinical-proposal'

export function closureChangesets(database: ClinMeshDatabase, clock: BusinessClock): ClosureChangesets & {
  attachProposal(actor: ActorContext, id: string, entry: ChangesetAgentDraftEntry): string
} {
  const db = database.driver
  function read(actor: ActorContext, id: string) {
    const row = z.object({ changesetId: z.string(), rev: z.number(), payload: z.string().nullable(),
      preview: z.string().nullable() }).optional().parse(db.prepare(`SELECT c.changeset_id AS changesetId,c.rev,
      g.payload_json AS payload,c.last_preview_json AS preview FROM clinical_changeset c
      LEFT JOIN clinical_changeset_group g ON g.workspace_id=c.workspace_id AND g.epoch=c.epoch
      AND g.changeset_id=c.changeset_id AND g.group_kind='longitudinal-action' AND g.status='draft'
      WHERE c.workspace_id=? AND c.epoch=? AND c.subject_kind='diagnostic-closure' AND c.subject_id=? AND c.status='open'`)
      .get(actor.workspaceId, actor.epoch, id))
    if (!row) return undefined
    const draft = row.payload ? closureDraftSchema.parse(JSON.parse(row.payload)) : undefined
    return { changesetId: row.changesetId, rev: row.rev, draft,
      previewed: !!draft && row.preview === JSON.stringify([actor.actorId, actor.practitionerRoleId, row.rev, draft]) }
  }
  return {
    read,
    hasPlanDraft(actor) {
      return db.prepare(`SELECT 1 FROM clinical_changeset c JOIN clinical_changeset_group g
        ON g.workspace_id=c.workspace_id AND g.epoch=c.epoch AND g.changeset_id=c.changeset_id
        WHERE c.workspace_id=? AND c.epoch=? AND c.subject_kind IN ('outpatient','patient') AND c.status!='closed'
        AND g.group_kind='longitudinal-action' AND g.status='draft' LIMIT 1`).get(actor.workspaceId, actor.epoch) !== undefined
    },
    attachReceipt(actor, changesetId, key, { auditId, requestId }) {
      const result = db.prepare(`UPDATE clinical_changeset_group SET receipt_json=? WHERE workspace_id=? AND epoch=?
        AND changeset_id=? AND execution_idempotency_key=? AND approved_by_actor_id=? AND approved_by_practitioner_role_id=?
        AND group_kind='longitudinal-action' AND status='committed' AND receipt_json IS NULL`)
        .run(JSON.stringify({ auditId, requestId }), actor.workspaceId, actor.epoch, changesetId, key, actor.actorId, actor.practitionerRoleId)
      if (result.changes !== 1) throw new ReviewError(409)
    },
    attachProposal(actor, id, entry) {
      return z.object({ group_id: z.string() }).parse(db.prepare(`UPDATE clinical_changeset_group SET agent_draft_json=?
        WHERE workspace_id=? AND epoch=? AND changeset_id=? AND group_kind='longitudinal-action' AND status='draft'
        RETURNING group_id`).get(JSON.stringify([entry]), actor.workspaceId, actor.epoch, id)).group_id
    },
    open(actor, id, patient) {
      if (read(actor, id)) return
      const now = clock.now(actor)
      db.prepare(`INSERT INTO clinical_changeset(workspace_id,epoch,changeset_id,patient_id,subject_kind,subject_id,
        status,opened_by_actor_id,created_at,updated_at) VALUES (?,?,?,?,'diagnostic-closure',?,'open',?,?,?)`)
        .run(actor.workspaceId, actor.epoch, randomUUID(), patient, id, actor.actorId, now, now)
    },
    stage(actor, id, input, key) {
      const row = read(actor, id)
      if (!row || row.changesetId !== input.changesetId || row.rev !== input.rev) throw new ReviewError(409)
      const scope = [actor.workspaceId, actor.epoch, row.changesetId]
      const now = clock.now(actor)
      const draft = input.stage === 'edit' ? { revision: input.revision, actions: input.actions } : row.draft
      if (!draft || draft.revision !== input.revision) throw new ReviewError(409)
      if (input.stage === 'preview') {
        db.prepare(`UPDATE clinical_changeset SET last_preview_json=?,last_preview_rev=rev,last_preview_at=?
          WHERE workspace_id=? AND epoch=? AND changeset_id=?`)
          .run(JSON.stringify([actor.actorId, actor.practitionerRoleId, row.rev, draft]), now, ...scope)
      } else {
        if (input.stage === 'edit') {
          if (row.draft) db.prepare(`UPDATE clinical_changeset_group SET payload_json=?,updated_at=?
            WHERE workspace_id=? AND epoch=? AND changeset_id=? AND group_kind='longitudinal-action' AND status='draft'`)
            .run(JSON.stringify(draft), now, ...scope)
          else db.prepare(`INSERT INTO clinical_changeset_group(workspace_id,epoch,changeset_id,group_id,group_kind,
            step_no,created_seq,payload_json,created_at,updated_at) VALUES (?,?,?,?,'longitudinal-action',7,?,?,?,?)`)
            .run(...scope, randomUUID(), row.rev, JSON.stringify(draft), now, now)
        } else {
          if (!row.previewed) throw new ReviewError(409)
          const result = db.prepare(`UPDATE clinical_changeset_group SET status='committed',run_id=?,saga_definition_version='1',
            execution_binding='internal-command',catalog_operation_id='longitudinal.action.apply',command_operation='longitudinal.action.apply',
            execution_idempotency_key=?,frozen_payload_sha256=?,approved_by_actor_id=?,approved_by_practitioner_role_id=?,approved_at=?,
            attempt_actor_id=?,attempt_practitioner_role_id=?,frozen_acting_context_json=?,frozen_expected_versions_json=?,updated_at=?
            WHERE workspace_id=? AND epoch=? AND changeset_id=? AND group_kind='longitudinal-action' AND status='draft'`)
            .run(randomUUID(), key, createHash('sha256').update(canonicalJsonStringify(draft)).digest('hex'), actor.actorId,
              actor.practitionerRoleId, now, actor.actorId, actor.practitionerRoleId,
              JSON.stringify({ actorId: actor.actorId, practitionerRoleId: actor.practitionerRoleId }),
              JSON.stringify({ [id]: input.revision }), now, ...scope)
          if (result.changes !== 1) throw new ReviewError(409)
        }
        db.prepare(`UPDATE clinical_changeset SET rev=rev+1,last_preview_json=NULL,last_preview_rev=NULL,last_preview_at=NULL,
          updated_at=? WHERE workspace_id=? AND epoch=? AND changeset_id=?`).run(now, ...scope)
      }
      return { ...row, draft, rev: row.rev + Number(input.stage !== 'preview'), previewed: input.stage === 'preview' }
    },
    close(actor, id, cancelled) {
      const row = read(actor, id)
      if (!row) return
      const now = clock.now(actor)
      const scope = [actor.workspaceId, actor.epoch, row.changesetId]
      db.prepare(`UPDATE clinical_changeset_group SET status='discarded',updated_at=? WHERE workspace_id=? AND epoch=?
        AND changeset_id=? AND status='draft'`).run(now, ...scope)
      db.prepare(`UPDATE clinical_changeset SET status='closed',closed_at=?,updated_at=?,closed_reason=?,rev=rev+1
        WHERE workspace_id=? AND epoch=? AND changeset_id=?`).run(now, now, cancelled ? 'encounter-cancelled' : 'encounter-completed', ...scope)
    },
    closeCarePlan(actor, planId, cancelled) {
      const row = z.object({ changesetId: z.string() }).optional().parse(db.prepare(
        `SELECT changeset_id AS changesetId FROM clinical_changeset
         WHERE workspace_id=? AND epoch=? AND subject_kind='care-plan' AND subject_id=? AND status='open'`,
      ).get(actor.workspaceId, actor.epoch, planId))
      if (!row) return
      const now = clock.now(actor)
      const scope = [actor.workspaceId, actor.epoch, row.changesetId]
      db.prepare(`UPDATE clinical_changeset_group SET status='discarded',updated_at=? WHERE workspace_id=? AND epoch=?
        AND changeset_id=? AND status='draft'`).run(now, ...scope)
      db.prepare(`UPDATE clinical_changeset SET status='closed',closed_at=?,updated_at=?,closed_reason=?,rev=rev+1
        WHERE workspace_id=? AND epoch=? AND changeset_id=?`).run(now, now, cancelled ? 'encounter-cancelled' : 'encounter-completed', ...scope)
    },
  }
}
