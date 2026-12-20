import { z } from 'zod'
import { ambientDraftSourceSchema, type AmbientSourceLocator } from '@clinmesh/contracts/clinical-proposal'
import { clinicalReportedFactReferenceSchema, type ClinicalReportedFactReference } from '@clinmesh/contracts/clinical-reported-fact'
import { ambientSessionSchema, ambientViewSchema, type AmbientInput, type AmbientSession, type VoiceSegment } from '@clinmesh/contracts/voice'
import type { ActorContext, UnitOfWork } from '../../../kernel/index.ts'

const flag = z.union([z.literal(1), z.literal(0)]).transform(Boolean)
const storedSession = ambientSessionSchema.extend({ examActive: flag })
const storedSegments = z.array(z.looseObject({
  timing: z.enum(['unknown', 'known']), start_ms: z.int().nullable(), end_ms: z.int().nullable(),
  exam_lane: flag, finalized: flag, recorded_at: z.iso.datetime({ offset: true }).nullable(),
}))

export class AmbientRepository {
  constructor(private readonly sql: UnitOfWork['database']['driver']) {}

  resolve(actor: ActorContext, caseId: string, locator: AmbientSourceLocator) {
    const row = this.sql.prepare(`SELECT transcript text, exam_lane examLane FROM ambient_scribe_segment
      JOIN ambient_scribe_session USING(workspace_id,epoch,session_id)
      WHERE workspace_id=? AND epoch=? AND case_id=? AND session_id=? AND seq=? AND stream_id=?
        AND finalized=1 AND timing='known' AND start_ms=? AND end_ms=? AND end_ms>start_ms`)
      .get(actor.workspaceId, actor.epoch, caseId, locator.sessionId, locator.seq, locator.streamId, locator.startMs, locator.endMs)
    if (!row) return undefined
    const { sessionId, seq, streamId, startMs, endMs } = locator
    return ambientDraftSourceSchema.parse({ sessionId, seq, streamId, startMs, endMs, finalized: true,
      ...z.object({ text: z.string(), examLane: flag }).parse(row) })
  }

  registerOnce(actor: ActorContext, locator: AmbientSourceLocator, register: () => ClinicalReportedFactReference) {
    const key = [actor.workspaceId, actor.epoch, locator.sessionId, locator.seq, locator.streamId]
    const where = 'workspace_id=? AND epoch=? AND session_id=? AND seq=? AND stream_id=?'
    const row = this.sql.prepare(`SELECT facts_json FROM ambient_scribe_segment WHERE ${where}`).get(...key)
    const stored = z.object({ facts_json: z.string() }).parse(row)
    const [existing] = z.array(clinicalReportedFactReferenceSchema).max(1).parse(JSON.parse(stored.facts_json))
    if (existing) return existing
    const reference = register()
    this.sql.prepare(`UPDATE ambient_scribe_segment SET facts_json=? WHERE ${where}`).run(JSON.stringify([reference]), ...key)
    return reference
  }

  latest(actor: ActorContext, caseId: string) {
    const row = this.sql.prepare(`SELECT session_id sessionId, case_id caseId, business_date businessDate,
      status, pause_count pauseCount, declined_at declinedAt, exam_active examActive, revision
      FROM ambient_scribe_session WHERE workspace_id=? AND epoch=? AND case_id=?
      ORDER BY status='declined' DESC, status!='ended' DESC, rowid DESC LIMIT 1`).get(actor.workspaceId, actor.epoch, caseId)
    return row ? storedSession.parse(row) : null
  }

  read(actor: ActorContext, caseId: string) {
    const rows = this.sql.prepare(`SELECT s.session_id sessionId, seq, stream_id streamId, segment_id id,
      transcript text, speaker_hint speaker, finalized, timing, start_ms, end_ms, exam_lane, recorded_at
      FROM ambient_scribe_segment JOIN ambient_scribe_session s USING(workspace_id,epoch,session_id)
      WHERE s.workspace_id=? AND s.epoch=? AND case_id=? ORDER BY s.rowid,seq`).all(actor.workspaceId, actor.epoch, caseId)
    return ambientViewSchema.parse({ session: this.latest(actor, caseId), segments: storedSegments.parse(rows).map(({ timing, start_ms, end_ms, exam_lane, recorded_at, ...row }) => ({
      ...row, examLane: exam_lane, ...(recorded_at && { recordedAt: recorded_at }),
      timing: timing === 'known' ? { status: timing, startMs: start_ms, endMs: end_ms } : { status: timing },
    })) })
  }

  saveSegment(scope: string[], streamId: string, { id, text, finalized, timing }: VoiceSegment, exam: boolean, recordedAt: string) {
    const known = timing.status === 'known'
    this.sql.prepare(`INSERT INTO ambient_scribe_segment
      (workspace_id,epoch,session_id,seq,stream_id,segment_id,transcript,finalized,timing,start_ms,end_ms,exam_lane,recorded_at)
      SELECT ?,?,?,coalesce(max(seq)+1,0),?,?,?,?,?,?,?,?,? FROM ambient_scribe_segment
      WHERE workspace_id=? AND epoch=? AND session_id=?
      ON CONFLICT(workspace_id,epoch,session_id,stream_id,segment_id) DO UPDATE SET
        transcript=excluded.transcript,finalized=excluded.finalized,timing=excluded.timing,
        start_ms=excluded.start_ms,end_ms=excluded.end_ms,exam_lane=excluded.exam_lane,recorded_at=excluded.recorded_at WHERE finalized=0`)
      .run(...scope, streamId, id, text, Number(finalized), timing.status, known ? timing.startMs : null,
        known ? timing.endMs : null, Number(exam), recordedAt, ...scope)
  }

  saveManualSegment(
    scope: string[],
    segmentId: string,
    speaker: 'doctor' | 'patient' | 'other',
    text: string,
    exam: boolean,
    recordedAt: string,
  ) {
    this.sql.prepare(`INSERT INTO ambient_scribe_segment
      (workspace_id,epoch,session_id,seq,stream_id,segment_id,transcript,speaker_hint,finalized,timing,start_ms,end_ms,exam_lane,recorded_at)
      SELECT ?,?,?,coalesce(max(seq)+1,0),'manual',?,?,?,1,'known',coalesce(max(end_ms),0),coalesce(max(end_ms),0)+1,?,? FROM ambient_scribe_segment
      WHERE workspace_id=? AND epoch=? AND session_id=?`)
      .run(...scope, segmentId, text, speaker, Number(exam), recordedAt, ...scope)
  }

  markSpeaker({ workspaceId, epoch }: ActorContext, input: Extract<AmbientInput, { seq: number }>) {
    const { caseId } = input
    return this.sql.prepare(`UPDATE ambient_scribe_segment SET speaker_hint=?
            WHERE workspace_id=? AND epoch=? AND session_id=? AND seq=? AND session_id IN
            (SELECT session_id FROM ambient_scribe_session WHERE workspace_id=? AND epoch=? AND case_id=?)`)
            .run(input.speaker, workspaceId, epoch, input.sessionId, input.seq, workspaceId, epoch, caseId).changes
  }

  save({ workspaceId, epoch }: ActorContext, session: AmbientSession, at: string) {
    const { caseId, sessionId } = session
    this.sql.prepare(`INSERT INTO ambient_scribe_session VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(workspace_id,epoch,session_id) DO UPDATE SET status=excluded.status,pause_count=excluded.pause_count,
      declined_at=excluded.declined_at,exam_active=excluded.exam_active,revision=excluded.revision,updated_at=excluded.updated_at`)
      .run(workspaceId, epoch, sessionId, caseId, session.businessDate, session.status, session.pauseCount,
        session.declinedAt, Number(session.examActive), session.revision, at)
  }
}
