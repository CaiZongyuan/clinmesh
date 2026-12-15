import type { Card } from '@clinmesh/contracts/patient-channel'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'
import type { PatientChannelSession } from '../../identity/ports.ts'
import type { Turn } from '../domain/previsit.ts'

export class IntakeRepository {
  constructor(private readonly database: ClinMeshDatabase) {}

  alerts(actor: ActorContext, date: string, role: string) {
    return this.database.driver.prepare(`SELECT intake.* FROM previsit_intake_session intake
      JOIN outpatient_case c ON c.workspace_id=intake.workspace_id AND c.epoch=intake.epoch AND c.patient_id=intake.patient_id
        AND c.registration_id=intake.visit_id AND c.department_id=intake.department_id
      WHERE intake.workspace_id=? AND intake.epoch=? AND c.scenario_run_id=? AND intake.status='submitted'
        AND c.status IN ('awaiting-doctor','awaiting-triage') AND intake.visit_date>=? AND json_array_length(intake.flags_json)>0
        AND EXISTS(SELECT 1 FROM json_each(intake.notified_roles_json) WHERE value=?)`)
      .all(actor.workspaceId, actor.epoch, actor.scenarioRunId, date, role)
  }

  load(session: PatientChannelSession) {
    return this.database.driver.prepare(`SELECT * FROM previsit_intake_session
      WHERE workspace_id=? AND epoch=? AND channel_session_id=?`).get(session.workspaceId, session.epoch, session.sessionId)
  }

  hasVisit(session: PatientChannelSession) {
    return !!this.database.driver.prepare(`SELECT 1 FROM previsit_intake_session
      WHERE workspace_id=? AND epoch=? AND visit_id=? AND visit_kind='registration'`).get(session.workspaceId, session.epoch, session.scopeId)
  }

  create(session: PatientChannelSession, data: { visitDate: string; departmentId: string; slot: string; packs: string[];
    roleplayMode: 'simulated-agent' | 'human-roleplay' | null; revisit: boolean; respondent: 'self' | 'family'; card: Card; now: string; unresolved: string[] }) {
    this.database.driver.prepare(`INSERT INTO previsit_intake_session
      (workspace_id,epoch,session_id,patient_id,visit_kind,visit_id,visit_date,department_id,slot_kind,packs_json,
       channel_session_id,revisit,respondent,roleplay_mode,status,rounds,static_done,turns_json,pending_card_json,flags_json,
       notified_roles_json,unresolved_json,summary,revision,updated_at)
      VALUES (?,?,?,?,'registration',?,?,?,?,?,?,?,?,?,'active',0,0,'[]',?,'[]','[]',?,'',1,?)`)
      .run(session.workspaceId, session.epoch, session.sessionId, session.patientId, session.scopeId, data.visitDate,
        data.departmentId, data.slot, JSON.stringify(data.packs), session.sessionId, Number(data.revisit), data.respondent, data.roleplayMode,
        JSON.stringify(data.card), JSON.stringify(data.unresolved), data.now)
  }

  save(session: PatientChannelSession, data: { turns: Turn[]; recipients: string[]; pending: Card | undefined;
    unresolved: string[]; summary: string; flags: string[]; now: string; revision: number }) {
    return this.database.driver.prepare(`UPDATE previsit_intake_session SET turns_json=?, rounds=?, static_done=?, notified_roles_json=?,
      pending_card_json=?, status=?, unresolved_json=?, summary=?, flags_json=?, revision=revision+1, updated_at=?
      WHERE workspace_id=? AND epoch=? AND session_id=? AND revision=? AND status='active'`)
      .run(JSON.stringify(data.turns), data.turns.length, Number(data.turns.at(-1)?.card.kind === 'history' || data.turns.at(-1)?.card.id === 'correction'), JSON.stringify(data.recipients),
        data.pending ? JSON.stringify(data.pending) : null, data.pending ? 'active' : 'submitted', JSON.stringify(data.unresolved),
        data.summary, JSON.stringify(data.flags), data.now, session.workspaceId, session.epoch, session.sessionId, data.revision).changes
  }
}
