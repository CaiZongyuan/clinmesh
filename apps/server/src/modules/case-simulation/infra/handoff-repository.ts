import { coronaryHandoffSchema, coronarySelectionSchema, type CoronarySelection } from '@clinmesh/contracts/inpatient-pci-data'
import { z } from 'zod'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'

const pendingSchema = z.object({
  workspaceId: z.string(), epoch: z.string(), scenarioRunId: z.string(), caseId: z.string(), patientId: z.string(),
  payment: z.enum(['success','ambiguous','decline']), encounterId: z.string(), stage: coronaryHandoffSchema.shape.stage, mode: z.enum(['manual','automatic']),
})
export type Handoff = z.infer<typeof pendingSchema>

const actorRunRowSchema = z.object({
  caseId: z.string().min(1),
  profileId: z.string().min(1),
  runId: z.string().min(1),
  participation: coronarySelectionSchema.shape.participation,
  handoff: z.enum(['automatic', 'manual']),
  previsitMode: z.enum(['human', 'ai']),
  stage: coronaryHandoffSchema.shape.stage,
  draftId: coronarySelectionSchema.shape.draftId,
  version: coronarySelectionSchema.shape.version,
  startedAt: z.string().min(1),
  outpatientCaseId: z.string().min(1).nullable(),
  registrationId: z.string().min(1).nullable(),
  encounterId: z.string().min(1).nullable(),
  selectionHash: z.string().min(1).nullable(),
  visitDate: z.string().min(1).nullable(),
})

export interface ActorHandoffRunRow {
  readonly caseId: string
  readonly profileId: string
  readonly selection: CoronarySelection
  readonly stage: Handoff['stage']
  readonly startedAt: string
  readonly outpatientCaseId: string | null
  readonly registrationId: string | null
  readonly encounterId: string | null
  readonly selectionHash: string | null
  readonly visitDate: string | null
}

export class HandoffRepository {
  constructor(readonly db: ClinMeshDatabase) {}

  automatic(actor: ActorContext, caseId: string) {
    return this.db.driver.prepare(`
      SELECT 1 FROM coronary_handoff h JOIN synthetic_case_materialization m USING(workspace_id,epoch,case_id)
      WHERE h.workspace_id=? AND h.epoch=? AND h.scenario_run_id=? AND m.outpatient_case_id=?
        AND h.mode='automatic' AND h.stage NOT IN ('ended','finished')
    `).get(actor.workspaceId, actor.epoch, actor.scenarioRunId, caseId) !== undefined
  }

  recordAdvance(actor: Pick<ActorContext, 'workspaceId' | 'epoch'>, caseId: string, revision: number, occurredAt: string, minutes: number, service: string) {
    this.db.driver.prepare('INSERT INTO coronary_time_advance VALUES (?,?,?,?,?,?,?)')
      .run(actor.workspaceId, actor.epoch, caseId, revision, occurredAt, minutes, service)
  }

  history(actor: ActorContext, caseId: string) {
    return z.array(z.object({ occurredAt: z.iso.datetime({ offset: true }), minutes: z.number().int().positive(),
      service: z.string().min(1) })).parse(this.db.driver.prepare(`
      SELECT occurred_at AS occurredAt, minutes, service FROM coronary_time_advance
      WHERE workspace_id=? AND epoch=? AND (outpatient_case_id=? OR (
        outpatient_case_id='*' AND EXISTS (
          SELECT 1 FROM synthetic_case_materialization m
          WHERE m.workspace_id=coronary_time_advance.workspace_id AND m.epoch=coronary_time_advance.epoch
            AND m.outpatient_case_id=? AND julianday(m.created_at) <= julianday(occurred_at)
        )
      )) ORDER BY revision
    `).all(actor.workspaceId, actor.epoch, caseId, caseId)).map(({ service, ...event }) => ({
      ...event, ...(service === 'clock-calibration' && { calibration: true }),
      title: service === 'clock-calibration' ? '业务时间校准' : '时间快进：等待' + service + '回报',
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

  listByActor(actor: ActorContext, scope: 'active' | 'archived', draftId?: CoronarySelection['draftId']): ActorHandoffRunRow[] {
    const stageClause = scope === 'active'
      ? "h.stage NOT IN ('finished','ended')"
      : "h.stage = 'ended'"
    const draftClause = draftId ? "AND json_extract(p.authoring_json, '$.draftId') = ?" : ''
    const params = draftId
      ? [actor.workspaceId, actor.epoch, actor.scenarioRunId, actor.actorId, draftId]
      : [actor.workspaceId, actor.epoch, actor.scenarioRunId, actor.actorId]
    const rows = this.db.driver.prepare(`
      SELECT h.case_id AS caseId, c.profile_id AS profileId, h.run_id AS runId,
             h.participation, h.mode AS handoff, h.previsit_mode AS previsitMode,
             h.stage, json_extract(p.authoring_json, '$.draftId') AS draftId,
             json_extract(p.authoring_json, '$.packageVersion') AS version,
             COALESCE(m.created_at, c.created_at) AS startedAt,
             m.outpatient_case_id AS outpatientCaseId,
             m.registration_id AS registrationId,
             m.encounter_id AS encounterId,
             vd.selection_hash AS selectionHash,
             vd.visit_date AS visitDate
      FROM coronary_handoff h
      JOIN synthetic_case_instance c USING(workspace_id, case_id)
      JOIN synthetic_patient_profile p ON p.workspace_id = c.workspace_id AND p.profile_id = c.profile_id
      LEFT JOIN synthetic_case_materialization m
        ON m.workspace_id = h.workspace_id AND m.epoch = h.epoch AND m.case_id = h.case_id
      LEFT JOIN coronary_visit_date vd
        ON vd.workspace_id = h.workspace_id AND vd.epoch = h.epoch AND vd.case_id = h.case_id
      WHERE h.workspace_id = ? AND h.epoch = ? AND h.scenario_run_id = ? AND h.actor_id = ?
        AND ${stageClause} ${draftClause}
      ORDER BY h.rowid DESC
    `).all(...params)
    return rows.flatMap((raw) => {
      const parsed = actorRunRowSchema.safeParse(raw)
      if (!parsed.success) return []
      const row = parsed.data
      const selection: CoronarySelection = {
        draftId: row.draftId,
        version: row.version,
        runId: row.runId,
        handoff: row.handoff,
        previsitMode: row.previsitMode,
        participation: row.participation,
      }
      return [{
        caseId: row.caseId,
        profileId: row.profileId,
        selection,
        stage: row.stage,
        startedAt: row.startedAt,
        outpatientCaseId: row.outpatientCaseId,
        registrationId: row.registrationId,
        encounterId: row.encounterId,
        selectionHash: row.selectionHash,
        visitDate: row.visitDate,
      }]
    })
  }

  findRun(actor: ActorContext, selection: CoronarySelection) {
    for (const scope of ['active', 'archived'] as const) {
      const row = this.listByActor(actor, scope, selection.draftId).find(item => item.selection.runId === selection.runId)
      if (row) return row
    }
    return undefined
  }

  unfinished(actor: ActorContext) {
    return this.listByActor(actor, 'active').map(({ caseId, selection }) => ({ caseId, selection }))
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

  archivedOutpatientCaseIds(
    actor: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'> & {
      readonly actorId?: string | undefined
      readonly roleCode?: string | undefined
    },
    options?: {
      readonly isResponsibleDoctor?: ((caseId: string) => boolean) | undefined
    },
  ) {
    if (actor.roleCode === 'outpatient-doctor' && actor.actorId) {
      return z.array(z.object({ caseId: z.string(), stage: z.string() })).parse(this.db.driver.prepare(`
        SELECT m.outpatient_case_id AS caseId, h.stage
        FROM coronary_handoff h
        JOIN synthetic_case_materialization m
          ON m.workspace_id = h.workspace_id AND m.epoch = h.epoch AND m.case_id = h.case_id
        WHERE h.workspace_id = ? AND h.epoch = ? AND h.scenario_run_id = ?
          AND m.outpatient_case_id IS NOT NULL
          AND (h.stage = 'ended' OR (h.mode = 'automatic' AND h.actor_id <> ?))
      `).all(actor.workspaceId, actor.epoch, actor.scenarioRunId, actor.actorId))
        .filter(row => row.stage === 'ended' || options?.isResponsibleDoctor?.(row.caseId) !== true)
        .map(row => row.caseId)
    }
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
