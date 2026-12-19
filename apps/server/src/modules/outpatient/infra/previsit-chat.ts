import { z } from 'zod'
import {
  modelCallDetailSchema, modelCallSummarySchema, previsitChatRowSchema, previsitChatTurnSchema,
  type ModelCallDetail, type PrevisitChatDetail, type PrevisitChatRow,
} from '@clinmesh/contracts/agent-sessions'
import type { ActorContext, ClinMeshDatabase, FhirRepository } from '../../../kernel/index.ts'
import type { PatientChannelSession } from '../../identity/ports.ts'
import type { PrevisitIntakeRow } from './previsit-repository.ts'

type Entry = { turn: PrevisitChatDetail['turns'][number]; calls: ModelCallDetail[] }
type Trial = {
  workspaceId: string
  epoch: string
  expiresAt: string
  row: PrevisitChatRow
  entries: Entry[]
}

const rowSchema = previsitChatRowSchema.omit({ title: true }).extend({
  patientId: z.string(), summary: z.string(), search: z.string(),
})
const entrySchema = z.object({ turn_json: z.string(), summaries_json: z.string() })
const summarySchema = modelCallSummarySchema.strip()

export function redactPrevisitText(value: string) {
  return value.replace(/(?:Bearer\s+|sk-)[\w.\-+/=]+|[\w.+-]+@[\w.-]+\.[a-z]+|\d{17}[\dX]|1[3-9]\d{9}/gi, '[已隐藏]')
}

export class PrevisitChat {
  readonly #trials = new Map<string, Trial>()
  constructor(
    private readonly db: ClinMeshDatabase,
    private readonly fhir: FhirRepository,
    private readonly trials: ReadonlyMap<string, PrevisitIntakeRow>,
  ) {}

  latestFacts(session: PatientChannelSession) {
    if (session.trial) return this.#trials.get(session.sessionId)?.entries.at(-1)?.turn.trace?.patientState
    const row = z.object({ turn_json: z.string() }).optional().parse(this.db.driver.prepare(`
      SELECT turn_json FROM previsit_chat_turn
      WHERE workspace_id = ? AND epoch = ? AND session_id = ? AND patient_id = ?
      ORDER BY id DESC LIMIT 1
    `).get(session.workspaceId, session.epoch, session.sessionId, session.patientId))
    return row && previsitChatTurnSchema.parse(JSON.parse(row.turn_json)).trace?.patientState
  }

  forget(sessionId: string) {
    this.#trials.delete(sessionId)
  }

  append(session: PatientChannelSession, entry: Entry) {
    previsitChatTurnSchema.parse(entry.turn)
    const { workspaceId, epoch, sessionId, expiresAt } = session
    const updatedAt = new Date().toISOString()
    if (session.trial) {
      const trial = this.#trials.get(sessionId) ?? {
        workspaceId, epoch, expiresAt, entries: [] as Entry[],
        row: { sessionId, updatedAt, status: 'active', title: `试诊 ${session.trial.slotNumber} · ${session.trial.departmentNameZh}` },
      }
      trial.row.updatedAt = updatedAt
      trial.entries.push(entry)
      this.#trials.set(sessionId, trial)
      return
    }
    this.db.driver.prepare(`
      INSERT INTO previsit_chat_turn
        (workspace_id, epoch, session_id, patient_id, expires_at, created_at, turn_json, summaries_json, calls_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(workspaceId, epoch, sessionId, session.patientId, expiresAt, updatedAt,
      JSON.stringify(entry.turn), JSON.stringify(summarySchema.array().parse(entry.calls)), JSON.stringify(entry.calls))
  }

  #rows(actor: ActorContext, id?: string, searchText = false) {
    const dept = actor.organizationId?.startsWith('department-') ? actor.organizationId : null
    const rows = rowSchema.array().parse(this.db.driver.prepare(`
      WITH turns AS (
        SELECT session_id, patient_id, max(created_at) AS latest, max(expires_at) AS expiry,
          ${searchText ? `group_concat(json_extract(turn_json,'$.patient') || ' ' || json_extract(turn_json,'$.assistant')
            || ' ' || json_extract(turn_json,'$.options'), ' ')` : "''"} AS transcript
        FROM previsit_chat_turn
        WHERE workspace_id = ? AND epoch = ? AND (? IS NULL OR session_id = ?)
        GROUP BY session_id, patient_id
      ), intake AS (
        SELECT * FROM previsit_intake_session
        WHERE workspace_id = ? AND epoch = ? AND (? IS NULL OR session_id = ?)
      )
      SELECT coalesce(i.session_id,t.session_id) AS sessionId, coalesce(i.patient_id,t.patient_id) AS patientId,
        coalesce(i.summary,'') AS summary, coalesce(t.transcript,'') AS search,
        CASE WHEN coalesce(i.status,'active') = 'active' AND t.expiry <= ? THEN 'expired'
          ELSE coalesce(i.status,'active') END AS status,
        max(coalesce(i.updated_at,''),coalesce(t.latest,'')) AS updatedAt
      FROM intake i FULL JOIN turns t ON i.session_id = t.session_id AND i.patient_id = t.patient_id
      WHERE ? = 'administrator' OR (? = 'outpatient-doctor' AND i.status = 'bound'
        AND (? IS NULL OR i.department_id = ?) AND EXISTS (
        SELECT 1 FROM outpatient_case_responsibility r WHERE r.workspace_id = i.workspace_id
          AND r.epoch = i.epoch AND r.case_id = i.case_id AND r.practitioner_role_id = ?))
    `).all(actor.workspaceId, actor.epoch, id ?? null, id ?? null,
      actor.workspaceId, actor.epoch, id ?? null, id ?? null, new Date().toISOString(),
      actor.roleCode, actor.roleCode, dept, dept, actor.practitionerRoleId ?? null))
    const results = rows.map(({ patientId, summary, search, ...row }) => {
      const name = this.fhir.tryRead(actor, 'Patient', patientId)?.name
      const title = Array.isArray(name) && typeof name[0]?.text === 'string' ? name[0].text : patientId
      return { row: { ...row, title }, summary: redactPrevisitText(summary), search }
    })
    if (actor.roleCode === 'administrator') {
      for (const [key, trial] of this.#trials) {
        if ((id && id !== key) || trial.workspaceId !== actor.workspaceId || trial.epoch !== actor.epoch
          || Date.parse(trial.expiresAt) <= Date.now()) continue
        const current = this.trials.get(key)
        results.push({
          row: { ...trial.row, status: current?.status ?? 'active',
            updatedAt: [trial.row.updatedAt, current?.updated_at ?? ''].sort()[1]! },
          summary: redactPrevisitText(current?.summary ?? ''),
          search: trial.entries.map(({ turn }) => [turn.patient, turn.assistant, ...turn.options].join(' ')).join(' '),
        })
      }
    }
    return results
  }

  list(actor: ActorContext, query: string) {
    return this.#rows(actor, undefined, Boolean(query.trim())).filter(({ row, summary, search }) =>
      [row.title, summary, search].some(value => value.toLowerCase().includes(query.trim().toLowerCase())))
      .map(({ row }) => row).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  read(actor: ActorContext, id: string, callId?: string) {
    const found = this.#rows(actor, id)[0]
    if (!found) return undefined
    const trial = this.#trials.get(id)
    const entries = trial?.entries ?? entrySchema.array().parse(this.db.driver.prepare(`
      SELECT turn_json, summaries_json FROM previsit_chat_turn
      WHERE workspace_id = ? AND epoch = ? AND session_id = ? ORDER BY id
    `).all(actor.workspaceId, actor.epoch, id)).map(row => ({
      turn: previsitChatTurnSchema.parse(JSON.parse(row.turn_json)),
      calls: modelCallSummarySchema.array().parse(JSON.parse(row.summaries_json)),
    }))
    const calls = entries.flatMap(entry => entry.calls)
      .map((call, index) => ({ ...summarySchema.parse(call), seq: index + 1 }))
    if (callId) {
      const summary = calls.find(call => call.id === callId)
      if (!summary) return undefined
      const detail = trial
        ? trial.entries.flatMap(entry => entry.calls).find(call => call.id === callId)
        : modelCallDetailSchema.parse(JSON.parse(z.object({ value: z.string() }).parse(
            this.db.driver.prepare(`
              SELECT c.value FROM previsit_chat_turn t, json_each(t.calls_json) c
              WHERE t.workspace_id = ? AND t.epoch = ? AND t.session_id = ?
                AND json_extract(c.value, '$.id') = ?
            `).get(actor.workspaceId, actor.epoch, id, callId),
          ).value))
      return detail && { modelCall: { ...detail, seq: summary.seq } }
    }
    return { ...found.row, summary: found.summary, turns: entries.map(entry => entry.turn), calls }
  }
}
