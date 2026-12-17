import { coronaryHandoffSchema, coronarySelectionSchema, type CoronarySelection } from '@clinmesh/contracts/inpatient-pci-data'
import { z } from 'zod'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'

const pendingSchema = z.object({
  workspaceId: z.string(), epoch: z.string(), scenarioRunId: z.string(), caseId: z.string(), patientId: z.string(),
  payment: z.enum(['success','ambiguous','decline']), encounterId: z.string(), stage: coronaryHandoffSchema.shape.stage, mode: z.enum(['manual','automatic']),
})
export type Handoff = z.infer<typeof pendingSchema>

export class HandoffRepository {
  constructor(readonly db: ClinMeshDatabase) {}

  automatic(actor: ActorContext, caseId: string) {
    return this.db.driver.prepare(`
      SELECT 1 FROM coronary_handoff h JOIN synthetic_case_materialization m USING(workspace_id,epoch,case_id)
      WHERE h.workspace_id=? AND h.epoch=? AND h.scenario_run_id=? AND m.outpatient_case_id=?
        AND h.mode='automatic' AND h.stage NOT IN ('ended','finished')
    `).get(actor.workspaceId, actor.epoch, actor.scenarioRunId, caseId) !== undefined
  }

  recordAdvance(actor: ActorContext, caseId: string, revision: number, occurredAt: string, minutes: number, service: string) {
    this.db.driver.prepare('INSERT INTO coronary_time_advance VALUES (?,?,?,?,?,?,?)')
      .run(actor.workspaceId, actor.epoch, caseId, revision, occurredAt, minutes, service)
  }

  history(actor: ActorContext, caseId: string) {
    return z.array(z.object({ occurredAt: z.iso.datetime({ offset: true }), minutes: z.number().int().positive(),
      service: z.string().min(1) })).parse(this.db.driver.prepare(`
      SELECT occurred_at AS occurredAt, minutes, service FROM coronary_time_advance
      WHERE workspace_id=? AND epoch=? AND outpatient_case_id=? ORDER BY revision
    `).all(actor.workspaceId, actor.epoch, caseId)).map(({ service, ...event }) => ({
      ...event, title: '时间快进：等待' + service + '回报',
    }))
  }

  read(actor: ActorContext, caseId: string) {
    const row = this.db.driver.prepare(`
      SELECT stage, outpatient_case_id AS outpatientCaseId, registration_id AS registrationId, encounter_id AS encounterId
      FROM coronary_handoff LEFT JOIN synthetic_case_materialization USING(workspace_id,epoch,case_id)
      WHERE workspace_id=? AND epoch=? AND scenario_run_id=? AND case_id=? AND actor_id=?
    `).get(actor.workspaceId, actor.epoch, actor.scenarioRunId, caseId, actor.actorId)
    return row === undefined ? undefined : coronaryHandoffSchema.parse(row)
  }

  unfinished(actor: ActorContext) {
    const rows = this.db.driver.prepare(`
      SELECT h.case_id AS caseId, h.run_id AS runId, h.participation, h.mode AS handoff,
             h.previsit_mode AS previsitMode, json_extract(p.authoring_json, '$.draftId') AS draftId,
             json_extract(p.authoring_json, '$.packageVersion') AS version
      FROM coronary_handoff h JOIN synthetic_case_instance c USING(workspace_id,case_id)
      JOIN synthetic_patient_profile p ON p.workspace_id=c.workspace_id AND p.profile_id=c.profile_id
      WHERE h.workspace_id=? AND h.epoch=? AND h.scenario_run_id=? AND h.actor_id=?
        AND h.stage NOT IN ('finished','ended') ORDER BY h.rowid DESC
    `).all(actor.workspaceId, actor.epoch, actor.scenarioRunId, actor.actorId)
    return rows.flatMap(row => {
      const { caseId, ...choice } = z.object({
        caseId: z.string(),
      }).passthrough().parse(row)
      const parsed = coronarySelectionSchema.safeParse(choice)
      return parsed.success ? [{ caseId, selection: parsed.data }] : []
    })
  }

  ownsHumanRegistration(actor: ActorContext, registrationId: string): boolean {
    const row = this.db.driver.prepare(`
      SELECT 1
      FROM coronary_handoff h
      JOIN synthetic_case_materialization m
        ON m.workspace_id = h.workspace_id AND m.epoch = h.epoch AND m.case_id = h.case_id
      WHERE h.workspace_id=? AND h.epoch=? AND h.scenario_run_id=? AND h.actor_id=?
        AND m.registration_id=?
        AND h.stage NOT IN ('finished','ended')
        AND (h.previsit_mode = 'human' OR h.participation = 'human')
    `).get(actor.workspaceId, actor.epoch, actor.scenarioRunId, actor.actorId, registrationId)
    return row !== undefined
  }

  insert(actor: ActorContext, caseId: string, selection: CoronarySelection) {
    const { workspaceId, epoch, scenarioRunId } = actor
    const previsitMode = selection.previsitMode ?? selection.participation
    const inserted = this.db.driver.prepare(`
      INSERT INTO coronary_handoff(workspace_id,epoch,scenario_run_id,case_id,actor_id,run_id,participation,mode,payment,previsit_mode,stage)
      VALUES(?,?,?,?,?,?,?,?,'success',?,'registration') ON CONFLICT DO NOTHING
    `).run(workspaceId, epoch, scenarioRunId, caseId, actor.actorId, selection.runId, selection.participation, selection.handoff!, previsitMode)
    return inserted.changes
  }

  listSupersededCandidateCases(actor: ActorContext, keepCaseId: string) {
    return z.array(z.object({ caseId: z.string(), outpatientCaseId: z.string().nullable() })).parse(
      this.db.driver.prepare(`
        SELECT h.case_id AS caseId, m.outpatient_case_id AS outpatientCaseId
        FROM coronary_handoff h
        LEFT JOIN synthetic_case_materialization m
          ON m.workspace_id = h.workspace_id AND m.epoch = h.epoch AND m.case_id = h.case_id
        WHERE h.workspace_id=? AND h.epoch=? AND h.scenario_run_id=? AND h.actor_id=?
          AND h.case_id!=? AND h.stage NOT IN ('ended','finished')
      `).all(actor.workspaceId, actor.epoch, actor.scenarioRunId, actor.actorId, keepCaseId),
    )
  }

  archivedOutpatientCaseIds(actor: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>) {
    return z.array(z.object({ caseId: z.string() })).parse(this.db.driver.prepare(`
      SELECT outpatient_case_id AS caseId FROM coronary_handoff
      JOIN synthetic_case_materialization USING(workspace_id,epoch,case_id)
      WHERE workspace_id=? AND epoch=? AND scenario_run_id=? AND stage='ended'
        AND outpatient_case_id IS NOT NULL
    `).all(actor.workspaceId, actor.epoch, actor.scenarioRunId)).map(row => row.caseId)
  }

  setStage(actor: ActorContext, caseId: string, stage: Handoff['stage']) {
    return this.db.driver.prepare(`UPDATE coronary_handoff SET stage=? WHERE workspace_id=? AND epoch=?
      AND case_id=? AND actor_id=? AND scenario_run_id=? AND stage NOT IN ('ended','finished')`)
      .run(stage, actor.workspaceId, actor.epoch, caseId, actor.actorId, actor.scenarioRunId).changes
  }

  terminalVisits(actor: ActorContext) {
    return z.array(z.object({ caseId: z.string() })).parse(this.db.driver.prepare(`
      SELECT outpatient_case_id AS caseId FROM coronary_handoff
      JOIN synthetic_case_materialization USING(workspace_id,epoch,case_id)
      WHERE workspace_id=? AND epoch=? AND scenario_run_id=? AND stage IN ('ended','finished')
    `).all(actor.workspaceId, actor.epoch, actor.scenarioRunId)).map(row => row.caseId)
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
