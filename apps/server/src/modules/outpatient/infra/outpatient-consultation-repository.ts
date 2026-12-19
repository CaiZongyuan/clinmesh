import { consultationReplyAttemptSchema, consultationReplyErrorCodeSchema } from '@clinmesh/contracts/his'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'
import { consultationTurnRowSchema } from '../domain/outpatient-rules.ts'

const attemptRowSchema = z.object({
  attempt_id: z.string().min(1),
  doctor_turn_id: z.string().min(1),
  encounter_id: z.string().min(1),
  status: consultationReplyAttemptSchema.shape.status,
  started_at: z.iso.datetime(),
  deadline_at: z.iso.datetime(),
  error_code: consultationReplyErrorCodeSchema.nullable(),
}).strict()

const executingAttemptScopeRowSchema = z.object({
  workspace_id: z.string().min(1),
  epoch: z.string().min(1),
  attempt_id: z.string().min(1),
  error_code: consultationReplyErrorCodeSchema.nullable(),
}).strict()

export type ConsultationReplyAttemptRow = z.infer<typeof attemptRowSchema>

/**
 * Outpatient consultation, turn history, and reply attempt/intent repository.
 * Queries ONLY `'outpatient'`-owned tables:
 * `consultation`, `consultation_turn`, `consultation_reply_attempt`, `consultation_reply_intent`.
 */
export class OutpatientConsultationRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  // ── Consultation & Turns ───────────────────────────────────────────────────

  switchMode(context: RepositoryContext, caseId: string, version: number, mode: 'human-roleplay' | 'simulated-agent' | 'face-to-face') {
    return this.#database.driver.prepare(`UPDATE consultation SET mode=?,version=version+1
      WHERE workspace_id=? AND epoch=? AND case_id=? AND version=?`)
      .run(mode, context.workspaceId, context.epoch, caseId, version).changes === 1
  }

  findConsultationState(context: RepositoryContext, caseId: string) {
    return z.object({ version: z.number().int().positive(), mode: z.enum(['human-roleplay', 'simulated-agent', 'face-to-face']) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT version, mode FROM consultation
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  hasConsultation(context: RepositoryContext, caseId: string): boolean {
    return this.findConsultationState(context, caseId) !== undefined
  }

  insertConsultation(context: RepositoryContext, caseId: string, faceToFace = false): void {
    // 0180 之前的支付切换源库没有 mode 列，新库默认值同为 simulated-agent。
    this.#database.driver.prepare(faceToFace ? `
      INSERT INTO consultation (workspace_id, epoch, case_id, version, mode)
      VALUES (?, ?, ?, 1, 'face-to-face')
    ` : `
      INSERT INTO consultation (workspace_id, epoch, case_id, version)
      VALUES (?, ?, ?, 1)
    `).run(context.workspaceId, context.epoch, caseId)
  }

  updateConsultationVersionOptimistic(
    context: RepositoryContext,
    caseId: string,
    expectedVersion: number,
    nextVersion: number,
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE consultation SET version = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND version = ?
    `).run(nextVersion, context.workspaceId, context.epoch, caseId, expectedVersion)
    return result.changes === 1
  }

  hasAnyConsultationTurn(context: RepositoryContext, caseId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS present FROM consultation_turn
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      LIMIT 1
    `).get(context.workspaceId, context.epoch, caseId) !== undefined
  }

  listConsultationTurns(context: RepositoryContext, caseId: string) {
    return z.array(consultationTurnRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT turn_id, case_id, sequence, speaker, kind, source, message_text,
          assistant_grant_id, actor_id, practitioner_id, persona_revision, report_reference, recorded_at
        FROM consultation_turn
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        ORDER BY sequence
      `).all(context.workspaceId, context.epoch, caseId),
    )
  }

  readNextTurnSequence(context: RepositoryContext, caseId: string): number {
    return z.object({ count: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(`
        SELECT COALESCE(MAX(sequence), 0) AS count
        FROM consultation_turn
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    ).count + 1
  }

  findTurnById(context: RepositoryContext, caseId: string, turnId: string) {
    return consultationTurnRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT turn_id, case_id, sequence, speaker, kind, source, message_text,
          assistant_grant_id, actor_id, practitioner_id, persona_revision, report_reference, recorded_at
        FROM consultation_turn
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND turn_id = ?
      `).get(context.workspaceId, context.epoch, caseId, turnId),
    )
  }

  findNextTextTurnAfterSequence(context: RepositoryContext, caseId: string, sequence: number) {
    return consultationTurnRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT turn_id, case_id, sequence, speaker, kind, source, message_text,
          assistant_grant_id, actor_id, practitioner_id, persona_revision, report_reference, recorded_at
        FROM consultation_turn
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
          AND sequence > ? AND kind = 'text'
        ORDER BY sequence LIMIT 1
      `).get(context.workspaceId, context.epoch, caseId, sequence),
    )
  }

  findLastTextTurn(context: RepositoryContext, caseId: string) {
    return consultationTurnRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT turn_id, case_id, sequence, speaker, kind, source, message_text,
          assistant_grant_id, actor_id, practitioner_id, persona_revision, report_reference, recorded_at
        FROM consultation_turn
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND kind = 'text'
        ORDER BY sequence DESC LIMIT 1
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  findReportCardTurn(context: RepositoryContext, caseId: string, reportReference: string): { turn_id: string } | undefined {
    return z.object({ turn_id: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT turn_id FROM consultation_turn
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
          AND kind = 'report-card' AND report_reference = ?
      `).get(context.workspaceId, context.epoch, caseId, reportReference),
    )
  }

  insertConsultationTurn(
    context: RepositoryContext,
    input: {
      turnId: string
      caseId: string
      sequence: number
      speaker: 'doctor' | 'patient'
      kind: 'text' | 'report-card'
      source: string
      messageText: string
      actorId: string | null
      practitionerId: string | null
      personaRevision: number | null
      assistantGrantId?: string | undefined
      reportReference: string | null
      recordedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO consultation_turn (
        workspace_id, epoch, turn_id, case_id, sequence, speaker, kind, source,
        message_text, assistant_grant_id, actor_id, practitioner_id, persona_revision, report_reference, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.turnId,
      input.caseId,
      input.sequence,
      input.speaker,
      input.kind,
      input.source,
      input.messageText,
      input.assistantGrantId ?? null,
      input.actorId,
      input.practitionerId,
      input.personaRevision,
      input.reportReference,
      input.recordedAt,
    )
  }

  // ── Reply Attempts & Intents ───────────────────────────────────────────────

  markAnsweredExecutingReplyAttemptsSucceeded(): void {
    this.#database.driver.prepare(`
      UPDATE consultation_reply_attempt AS a
      SET status = 'succeeded', error_code = NULL
      WHERE status = 'executing' AND EXISTS (
        SELECT 1 FROM consultation_turn doctor
        WHERE doctor.workspace_id = a.workspace_id
          AND doctor.epoch = a.epoch
          AND doctor.turn_id = a.doctor_turn_id
          AND (
            SELECT CASE WHEN reply.speaker = 'patient' AND reply.source = 'patient-agent' THEN 1 ELSE 0 END
            FROM consultation_turn reply
            WHERE reply.workspace_id = doctor.workspace_id
              AND reply.epoch = doctor.epoch
              AND reply.case_id = doctor.case_id
              AND reply.sequence > doctor.sequence
              AND reply.kind = 'text'
            ORDER BY reply.sequence LIMIT 1
          ) = 1
      )
    `).run()
  }

  listExecutingReplyAttempts() {
    return z.array(executingAttemptScopeRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT workspace_id, epoch, attempt_id, error_code
        FROM consultation_reply_attempt
        WHERE status = 'executing'
      `).all(),
    )
  }

  markReplyAttemptUnknown(context: RepositoryContext, attemptId: string): void {
    this.#database.driver.prepare(`
      UPDATE consultation_reply_attempt
      SET status = 'unknown', error_code = 'CONSULTATION_REPLY_UNKNOWN'
      WHERE workspace_id = ? AND epoch = ? AND attempt_id = ? AND status = 'executing'
    `).run(context.workspaceId, context.epoch, attemptId)
  }

  findReplyAttemptByIntent(
    context: RepositoryContext,
    actorId: string,
    operation: 'ask' | 'retry',
    idempotencyKey: string,
  ): ConsultationReplyAttemptRow | undefined {
    return attemptRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT a.attempt_id, a.doctor_turn_id, a.encounter_id, a.status, a.started_at, a.deadline_at, a.error_code
        FROM consultation_reply_intent i
        JOIN consultation_reply_attempt a
          ON a.workspace_id = i.workspace_id
         AND a.epoch = i.epoch
         AND a.attempt_id = i.attempt_id
        WHERE i.workspace_id = ? AND i.epoch = ? AND i.actor_id = ?
          AND i.operation = ? AND i.idempotency_key = ?
      `).get(context.workspaceId, context.epoch, actorId, operation, idempotencyKey),
    )
  }

  findExecutingReplyAttemptForTurn(
    context: RepositoryContext,
    doctorTurnId: string,
  ): ConsultationReplyAttemptRow | undefined {
    return attemptRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT attempt_id, doctor_turn_id, encounter_id, status, started_at, deadline_at, error_code
        FROM consultation_reply_attempt
        WHERE workspace_id = ? AND epoch = ? AND doctor_turn_id = ? AND status = 'executing'
      `).get(context.workspaceId, context.epoch, doctorTurnId),
    )
  }

  findLatestReplyAttemptForTurn(
    context: RepositoryContext,
    doctorTurnId: string,
  ): ConsultationReplyAttemptRow | undefined {
    return attemptRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT attempt_id, doctor_turn_id, encounter_id, status, started_at, deadline_at, error_code
        FROM consultation_reply_attempt
        WHERE workspace_id = ? AND epoch = ? AND doctor_turn_id = ?
        ORDER BY started_at DESC, rowid DESC LIMIT 1
      `).get(context.workspaceId, context.epoch, doctorTurnId),
    )
  }

  insertReplyAttempt(context: RepositoryContext, attempt: ConsultationReplyAttemptRow): void {
    this.#database.driver.prepare(`
      INSERT INTO consultation_reply_attempt
        (workspace_id, epoch, attempt_id, encounter_id, doctor_turn_id, status, started_at, deadline_at, error_code)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      attempt.attempt_id,
      attempt.encounter_id,
      attempt.doctor_turn_id,
      attempt.status,
      attempt.started_at,
      attempt.deadline_at,
      attempt.error_code,
    )
  }

  insertReplyIntent(
    context: RepositoryContext,
    input: {
      actorId: string
      operation: 'ask' | 'retry'
      idempotencyKey: string
      attemptId: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO consultation_reply_intent
        (workspace_id, epoch, actor_id, operation, idempotency_key, attempt_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.actorId,
      input.operation,
      input.idempotencyKey,
      input.attemptId,
    )
  }

  finishReplyAttempt(
    context: RepositoryContext,
    attemptId: string,
    status: 'succeeded' | 'failed' | 'unknown' | 'blocked',
    errorCode: z.infer<typeof consultationReplyErrorCodeSchema> | null,
  ): void {
    this.#database.driver.prepare(`
      UPDATE consultation_reply_attempt
      SET status = ?, error_code = ?
      WHERE workspace_id = ? AND epoch = ? AND attempt_id = ? AND status = 'executing'
    `).run(status === 'blocked' ? 'executing' : status, errorCode, context.workspaceId, context.epoch, attemptId)
  }
}
