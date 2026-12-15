import { z } from 'zod'
import {
  previsitAttachmentRefSchema,
  previsitClinicalDraftSchema,
  previsitContentSchema,
  previsitFollowUpItemSchema,
  previsitRespondentSchema,
  previsitStatusSchema,
  type PrevisitAttachmentRef,
  type PrevisitClinicalDraft,
  type PrevisitContent,
  type PrevisitFollowUpItem,
  type PrevisitRespondent,
} from '@clinmesh/contracts/patient-channel'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'
import type { PatientChannelSession } from '../../identity/ports.ts'

export const previsitIntakeRowSchema = z.strictObject({
  workspace_id: z.string(),
  epoch: z.string(),
  session_id: z.uuid(),
  patient_id: z.string(),
  registration_id: z.string(),
  case_id: z.string().nullable(),
  department_id: z.string(),
  visit_date: z.iso.date(),
  status: previsitStatusSchema,
  respondent: previsitRespondentSchema,
  content_json: z.string(),
  summary: z.string(),
  opening_prompt: z.string(),
  red_flags_json: z.string(),
  pending_follow_ups_json: z.string(),
  clinical_draft_json: z.string(),
  attachments_json: z.string(),
  revision: z.int().positive(),
  submitted_at: z.string().nullable(),
  bound_at: z.string().nullable(),
  updated_at: z.string(),
})

export type PrevisitIntakeRow = z.infer<typeof previsitIntakeRowSchema>

export function parsePrevisitContentJson(raw: string): PrevisitContent | Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw)
  const strict = previsitContentSchema.safeParse(parsed)
  if (strict.success) return strict.data
  return z.record(z.string(), z.unknown()).parse(parsed)
}

export function parsePrevisitRedFlagsJson(raw: string): string[] {
  return z.array(z.string()).parse(JSON.parse(raw))
}

export function parsePrevisitFollowUpsJson(raw: string): PrevisitFollowUpItem[] {
  return z.array(previsitFollowUpItemSchema).parse(JSON.parse(raw))
}

export function parsePrevisitClinicalDraftJson(raw: string): PrevisitClinicalDraft {
  return previsitClinicalDraftSchema.parse(JSON.parse(raw))
}

export function parsePrevisitAttachmentsJson(raw: string): PrevisitAttachmentRef[] {
  return z.array(previsitAttachmentRefSchema).parse(JSON.parse(raw))
}

const PREVISIT_COLUMNS = `
  workspace_id, epoch, session_id, patient_id, registration_id, case_id,
  department_id, visit_date, status, respondent, content_json, summary,
  opening_prompt, red_flags_json, pending_follow_ups_json, clinical_draft_json,
  attachments_json, revision, submitted_at, bound_at, updated_at
`

/**
 * Previsit intake repository.
 * Queries ONLY `'outpatient'`-owned table `previsit_intake_session`.
 */
export class PrevisitRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  findBySessionId(context: RepositoryContext, sessionId: string): PrevisitIntakeRow | undefined {
    return previsitIntakeRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT ${PREVISIT_COLUMNS}
        FROM previsit_intake_session
        WHERE workspace_id = ? AND epoch = ? AND session_id = ?
      `).get(context.workspaceId, context.epoch, sessionId),
    )
  }

  listLatestByRegistrationIds(
    context: RepositoryContext,
    registrationIds: readonly string[],
  ): Map<string, PrevisitIntakeRow> {
    const result = new Map<string, PrevisitIntakeRow>()
    if (registrationIds.length === 0) return result
    const uniqueIds = [...new Set(registrationIds)]
    const placeholders = uniqueIds.map(() => '?').join(', ')
    const rows = z.array(previsitIntakeRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT ${PREVISIT_COLUMNS}
        FROM previsit_intake_session
        WHERE workspace_id = ? AND epoch = ? AND registration_id IN (${placeholders})
          AND status <> 'expired'
        ORDER BY updated_at DESC, rowid DESC
      `).all(context.workspaceId, context.epoch, ...uniqueIds),
    )
    for (const row of rows) {
      if (!result.has(row.registration_id)) {
        result.set(row.registration_id, row)
      }
    }
    return result
  }

  upsertPlaceholder(
    session: PatientChannelSession,
    input: {
      readonly expectedRevision: number
      readonly respondent: PrevisitRespondent
      readonly content: PrevisitContent
      readonly summary: string
      readonly openingPrompt: string
      readonly redFlags: readonly string[]
      readonly pendingFollowUps: readonly PrevisitFollowUpItem[]
      readonly clinicalDraft: PrevisitClinicalDraft
      readonly status: 'active' | 'submitted'
      readonly now: string
    },
  ): PrevisitIntakeRow | undefined {
    const submittedAt = input.status === 'submitted' ? input.now : null
    if (input.expectedRevision === 0) {
      const existing = this.findBySessionId(session, session.sessionId)
      if (existing !== undefined) return undefined
      this.#database.driver.prepare(`
        INSERT INTO previsit_intake_session (
          workspace_id, epoch, session_id, patient_id, registration_id, case_id,
          department_id, visit_date, status, respondent, content_json, summary,
          opening_prompt, red_flags_json, pending_follow_ups_json, clinical_draft_json,
          attachments_json, revision, submitted_at, bound_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, NULL, ?)
      `).run(
        session.workspaceId,
        session.epoch,
        session.sessionId,
        session.patientId,
        session.scopeId,
        session.departmentId,
        session.visitDate,
        input.status,
        input.respondent,
        JSON.stringify(input.content),
        input.summary,
        input.openingPrompt,
        JSON.stringify(input.redFlags),
        JSON.stringify(input.pendingFollowUps),
        JSON.stringify(input.clinicalDraft),
        submittedAt,
        input.now,
      )
      return this.findBySessionId(session, session.sessionId)
    }

    const updated = this.#database.driver.prepare(`
      UPDATE previsit_intake_session
      SET respondent = ?, content_json = ?, summary = ?, opening_prompt = ?,
        red_flags_json = ?, pending_follow_ups_json = ?, clinical_draft_json = ?,
        status = ?, submitted_at = COALESCE(?, submitted_at),
        revision = revision + 1, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND session_id = ?
        AND patient_id = ? AND registration_id = ?
        AND revision = ? AND status IN ('active', 'submitted')
    `).run(
      input.respondent,
      JSON.stringify(input.content),
      input.summary,
      input.openingPrompt,
      JSON.stringify(input.redFlags),
      JSON.stringify(input.pendingFollowUps),
      JSON.stringify(input.clinicalDraft),
      input.status,
      submittedAt,
      input.now,
      session.workspaceId,
      session.epoch,
      session.sessionId,
      session.patientId,
      session.scopeId,
      input.expectedRevision,
    )
    if (updated.changes !== 1) return undefined
    return this.findBySessionId(session, session.sessionId)
  }

  bindByRegistration(
    context: RepositoryContext,
    input: {
      readonly registrationId: string
      readonly patientId: string
      readonly caseId: string
      readonly now: string
    },
  ): number {
    return this.#database.driver.prepare(`
      UPDATE previsit_intake_session
      SET status = 'bound', case_id = ?, bound_at = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND registration_id = ?
        AND patient_id = ? AND status IN ('active', 'submitted')
    `).run(
      input.caseId,
      input.now,
      input.now,
      context.workspaceId,
      context.epoch,
      input.registrationId,
      input.patientId,
    ).changes
  }

  listBoundByCaseId(
    context: RepositoryContext,
    caseId: string,
    patientId: string,
  ): PrevisitIntakeRow[] {
    return z.array(previsitIntakeRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT ${PREVISIT_COLUMNS}
        FROM previsit_intake_session
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
          AND patient_id = ? AND status = 'bound'
        ORDER BY COALESCE(submitted_at, updated_at) DESC, rowid DESC
      `).all(context.workspaceId, context.epoch, caseId, patientId),
    )
  }

  appendAttachment(
    session: PatientChannelSession,
    attachment: PrevisitAttachmentRef,
    now: string,
    maxAttachments: number,
  ): PrevisitIntakeRow | 'limit-exceeded' | undefined {
    const existing = this.findBySessionId(session, session.sessionId)
    if (existing === undefined) {
      this.#database.driver.prepare(`
        INSERT INTO previsit_intake_session (
          workspace_id, epoch, session_id, patient_id, registration_id, case_id,
          department_id, visit_date, status, respondent, content_json, summary,
          opening_prompt, red_flags_json, pending_follow_ups_json, clinical_draft_json,
          attachments_json, revision, submitted_at, bound_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'active', 'self', ?, '', '', '[]', '[]', '{}', ?, 1, NULL, NULL, ?)
      `).run(
        session.workspaceId,
        session.epoch,
        session.sessionId,
        session.patientId,
        session.scopeId,
        session.departmentId,
        session.visitDate,
        JSON.stringify({ kind: 'visual-v1' }),
        JSON.stringify([attachment]),
        now,
      )
      return this.findBySessionId(session, session.sessionId)
    }

    if (
      existing.patient_id !== session.patientId
      || existing.registration_id !== session.scopeId
      || (existing.status !== 'active' && existing.status !== 'submitted')
    ) {
      return undefined
    }

    const current = parsePrevisitAttachmentsJson(existing.attachments_json)
    if (current.length >= maxAttachments) {
      return 'limit-exceeded'
    }
    const next = [...current, attachment]
    const updated = this.#database.driver.prepare(`
      UPDATE previsit_intake_session
      SET attachments_json = ?, revision = revision + 1, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND session_id = ?
        AND patient_id = ? AND registration_id = ?
        AND revision = ? AND status IN ('active', 'submitted')
    `).run(
      JSON.stringify(next),
      now,
      session.workspaceId,
      session.epoch,
      session.sessionId,
      session.patientId,
      session.scopeId,
      existing.revision,
    )
    if (updated.changes !== 1) return undefined
    return this.findBySessionId(session, session.sessionId)
  }

  removeAttachment(
    session: PatientChannelSession,
    attachmentId: string,
    now: string,
  ): { readonly row: PrevisitIntakeRow; readonly removed: PrevisitAttachmentRef } | undefined {
    const existing = this.findBySessionId(session, session.sessionId)
    if (
      existing === undefined
      || existing.patient_id !== session.patientId
      || existing.registration_id !== session.scopeId
      || (existing.status !== 'active' && existing.status !== 'submitted')
    ) {
      return undefined
    }
    const current = parsePrevisitAttachmentsJson(existing.attachments_json)
    const removed = current.find(item => item.attachmentId === attachmentId)
    if (removed === undefined) return undefined
    const next = current.filter(item => item.attachmentId !== attachmentId)
    const updated = this.#database.driver.prepare(`
      UPDATE previsit_intake_session
      SET attachments_json = ?, revision = revision + 1, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND session_id = ?
        AND patient_id = ? AND registration_id = ?
        AND revision = ? AND status IN ('active', 'submitted')
    `).run(
      JSON.stringify(next),
      now,
      session.workspaceId,
      session.epoch,
      session.sessionId,
      session.patientId,
      session.scopeId,
      existing.revision,
    )
    if (updated.changes !== 1) return undefined
    const refreshed = this.findBySessionId(session, session.sessionId)
    if (refreshed === undefined) return undefined
    return { row: refreshed, removed }
  }
}
