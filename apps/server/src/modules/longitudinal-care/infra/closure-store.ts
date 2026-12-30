import type { ClosureQuery } from '../ports.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { closureHeaderSchema } from '@clinmesh/contracts/longitudinal-care'
import type { ActorContext, ClinMeshDatabase, FhirRepository } from '../../../kernel/index.ts'
import type { AccessJudgmentPort } from '../../identity/ports.ts'

export function closureStore(database: ClinMeshDatabase, fhir: FhirRepository, access: AccessJudgmentPort) {
  const db = database.driver
  return {
    findPatientId(scope: { workspaceId: string; epoch: string }, closureId: string): string | undefined {
      const row = db.prepare('SELECT patient_id FROM diagnostic_closure WHERE workspace_id=? AND epoch=? AND closure_id=? LIMIT 1')
        .get(scope.workspaceId, scope.epoch, closureId) as { patient_id?: string } | undefined
      return typeof row?.patient_id === 'string' && row.patient_id.length > 0 ? row.patient_id : undefined
    },
    wasHandedOff(actor: ActorContext, encounterId: string) {
      return db.prepare("SELECT 1 FROM diagnostic_closure WHERE workspace_id=? AND epoch=? AND origin_encounter_id=? AND kind='in-flight-encounter' LIMIT 1")
        .get(actor.workspaceId, actor.epoch, encounterId) !== undefined
    },
    hasOpenWork(actor: ActorContext) {
      return db.prepare(`SELECT 1 FROM diagnostic_closure WHERE workspace_id=? AND epoch=?
        AND status NOT IN ('closed','cancelled') UNION ALL SELECT 1 FROM care_plan WHERE workspace_id=? AND epoch=?
        AND status IN ('draft','active','on-hold') UNION ALL SELECT 1 FROM care_work_item WHERE workspace_id=? AND epoch=?
        AND status NOT IN ('auto-completed','resolved','cancelled-opt-out','superseded-by-revision','cancelled')
        LIMIT 1`).get(actor.workspaceId, actor.epoch, actor.workspaceId, actor.epoch, actor.workspaceId, actor.epoch) !== undefined
    },
    open(actor: ActorContext, input: {
      id: string; patientId: string; encounterId: string | null; organizationId: string; owner: string; completedAt: string; ids: string[]
      kind?: z.infer<typeof closureHeaderSchema>['kind']
      deadline: string | null
    }) {
      const { id, patientId, encounterId, organizationId, owner, completedAt, ids } = input
      const scope = [actor.workspaceId, actor.epoch, id]
      db.prepare(`INSERT INTO diagnostic_closure(workspace_id,epoch,closure_id,task_id,patient_id,
        origin_encounter_id,organization_id,owner_role_id,kind,status,created_at,updated_at,due_at,escalation_deadline_at)
        VALUES (?,?,?,?,?,?,?,?,?,'awaiting-report',?,?,?,?)`)
        .run(...scope, id, patientId, encounterId, organizationId, owner,
          input.kind ?? (encounterId === null ? 'external-order-tracking' : 'in-flight-encounter'), completedAt, completedAt, input.deadline, input.deadline)
      const insert = db.prepare(`INSERT INTO diagnostic_closure_report_link
        (workspace_id,epoch,closure_id,link_id,service_request_id,status) VALUES (?,?,?,?,?,'waiting')`)
      for (const request of ids) {
        z.object({ subject: z.object({ reference: z.literal(`Patient/${patientId}`) }),
          encounter: encounterId === null ? z.never().optional() : z.object({ reference: z.literal(`Encounter/${encounterId}`) }),
        }).parse(fhir.read(actor, 'ServiceRequest', request))
        insert.run(...scope, randomUUID(), request)
      }
    },
    signedTerminalClosure(actor: ActorContext, closureId: string, patientId: string) {
      // Closing the subject ends backup assignments, so the signer may no longer have list access.
      return db.prepare(`SELECT 1 FROM diagnostic_closure c
        WHERE c.workspace_id=? AND c.epoch=? AND c.closure_id=? AND c.patient_id=?
        AND c.status IN ('closed','cancelled') AND EXISTS (
          SELECT 1 FROM json_each(c.release_events_json) e
          WHERE json_extract(e.value,'$.actorId')=? AND json_extract(e.value,'$.signedBy')=?
        )`).get(actor.workspaceId, actor.epoch, closureId, patientId, actor.actorId, actor.practitionerRoleId ?? null) !== undefined
    },
    list(actor: ActorContext, { patientId, closureId }: ClosureQuery) {
      const predicate = access.buildSubjectAccessPredicate(actor, {
        workspaceIdExpr: 'c.workspace_id', epochExpr: 'c.epoch', patientIdExpr: 'c.patient_id', subjectIdExpr: 'c.closure_id',
      }, { subjectKind: 'diagnostic-closure', mode: 'read' })
      return z.array(closureHeaderSchema).parse(db.prepare(`SELECT closure_id AS closureId,task_id AS taskId,
        patient_id AS patientId,origin_encounter_id AS originEncounterId,organization_id AS organizationId,
        owner_role_id AS ownerRoleId,kind,due_at AS dueAt,escalation_deadline_at AS escalationDeadlineAt,status,contact,revision,resolved_by_role_id AS resolvedByRoleId,
        resolved_at AS resolvedAt,resolution,resolution_note AS resolutionNote FROM diagnostic_closure c
        WHERE c.workspace_id=? AND c.epoch=? AND (? IS NULL OR c.patient_id=?) AND (? IS NULL OR c.closure_id=?)
        AND (${predicate.sql}) ORDER BY created_at,closure_id`).all(actor.workspaceId, actor.epoch,
        patientId ?? null, patientId ?? null, closureId ?? null, closureId ?? null, ...predicate.params))
    },
  }
}
