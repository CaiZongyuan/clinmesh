import { coronaryHandoffSchema, type CoronarySelection } from '@clinmesh/contracts/inpatient-pci-data'
import { z } from 'zod'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'

const pendingSchema = z.object({
  workspaceId: z.string(), epoch: z.string(), scenarioRunId: z.string(), caseId: z.string(), patientId: z.string(),
  payment: z.enum(['success','ambiguous','decline']), encounterId: z.string(), stage: coronaryHandoffSchema.shape.stage, mode: z.enum(['manual','automatic']),
})
export type Handoff = z.infer<typeof pendingSchema>

export class HandoffRepository {
  constructor(readonly db: ClinMeshDatabase) {}

  read(actor: ActorContext, caseId: string) {
    const row = this.db.driver.prepare(`
      SELECT stage, outpatient_case_id AS outpatientCaseId, registration_id AS registrationId, encounter_id AS encounterId
      FROM coronary_handoff LEFT JOIN synthetic_case_materialization USING(workspace_id,epoch,case_id)
      WHERE workspace_id=? AND epoch=? AND scenario_run_id=? AND case_id=? AND actor_id=?
    `).get(actor.workspaceId, actor.epoch, actor.scenarioRunId, caseId, actor.actorId)
    return row === undefined ? undefined : coronaryHandoffSchema.parse(row)
  }

  insert(actor: ActorContext, caseId: string, selection: CoronarySelection) {
    const { workspaceId, epoch, scenarioRunId } = actor
    const inserted = this.db.driver.prepare(`
      INSERT INTO coronary_handoff(workspace_id,epoch,scenario_run_id,case_id,actor_id,run_id,participation,mode,payment,stage)
      VALUES(?,?,?,?,?,?,?,?,?,'registration') ON CONFLICT DO NOTHING
    `).run(workspaceId, epoch, scenarioRunId, caseId, actor.actorId, selection.runId, selection.participation, selection.handoff!, selection.payment ?? 'success')
    return inserted.changes
  }

  setStage(actor: ActorContext, caseId: string, stage: Handoff['stage']) {
    return this.db.driver.prepare(`UPDATE coronary_handoff SET stage=? WHERE workspace_id=? AND epoch=?
      AND case_id=? AND actor_id=? AND scenario_run_id=? AND stage NOT IN ('ended','finished')`)
      .run(stage, actor.workspaceId, actor.epoch, caseId, actor.actorId, actor.scenarioRunId).changes
  }

  pending() {
    const rows = this.db.driver.prepare(`
      SELECT workspace_id AS workspaceId, epoch, scenario_run_id AS scenarioRunId, outpatient_case_id AS caseId,
             patient_id AS patientId, encounter_id AS encounterId, stage, mode, payment
      FROM coronary_handoff JOIN synthetic_case_materialization USING(workspace_id,epoch,case_id)
      WHERE stage NOT IN ('finished','ended')
    `).all()
    return rows.map(value => pendingSchema.parse(value))
  }

  update(run: Handoff, stage: Handoff['stage']) {
    this.db.driver.prepare(`
          UPDATE coronary_handoff SET stage=? WHERE workspace_id=? AND epoch=? AND stage=? AND case_id=(
            SELECT case_id FROM synthetic_case_materialization WHERE workspace_id=? AND epoch=? AND outpatient_case_id=?
          )
        `).run(stage, run.workspaceId, run.epoch, run.stage, run.workspaceId, run.epoch, run.caseId)
  }
}
