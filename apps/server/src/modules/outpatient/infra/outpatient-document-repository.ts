import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'
import {
  practitionerRoleIdRowSchema,
  signedClinicalDocumentRowSchema,
} from '../domain/outpatient-rules.ts'

const clinicalDraftRowSchema = z.object({
  content_json: z.string(),
  draft_kind: z.enum(['document', 'first-visit', 'revisit']),
  version: z.number().int().positive(),
})

const clinicalDocumentDraftRowSchema = z.object({
  content_json: z.string(),
  updated_at: z.string(),
  version: z.number().int().positive(),
})

const clinicalDocumentRevisionSourceRowSchema = practitionerRoleIdRowSchema.extend({
  bundle_id: z.string().min(1),
  case_id: z.string().min(1),
  case_status: z.string().min(1),
  document_id: z.string().min(1),
  encounter_id: z.string().min(1),
  patient_id: z.string().min(1),
}).strict()

const legacySignPreviewRowSchema = z.object({
  account_id: z.string(),
  case_id: z.string(),
  case_status: z.string(),
  consumed_at: z.string().nullable(),
  doctor_task_id: z.string().nullable(),
  encounter_id: z.string(),
  expected_versions_json: z.string(),
  expires_at: z.string(),
  medication_total_fen: z.number().int().nonnegative(),
  patient_id: z.string(),
  prescription_id: z.string().nullable(),
  token_hash: z.string(),
})

const structuredSignPreviewRowSchema = z.object({
  actor_context_hash: z.string(),
  case_id: z.string(),
  consultation_review_json: z.string().nullable(),
  consumed_at: z.string().nullable(),
  draft_version: z.number().int().positive(),
  encounter_version: z.string(),
  expires_at: z.string(),
  summary_json: z.string(),
  token_hash: z.string(),
})

/**
 * Outpatient clinical drafts, signing previews, and signed clinical documents repository.
 * Queries ONLY `'outpatient'`-owned tables:
 * `clinical_draft`, `clinical_sign_preview`, `clinical_document_draft`,
 * `clinical_document_sign_preview`, `signed_clinical_document`,
 * `outpatient_case`, `outpatient_case_responsibility`.
 */
export class OutpatientDocumentRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  // ── Structured Clinical Document Drafts ────────────────────────────────────

  findStructuredDocumentDraft(context: RepositoryContext, caseId: string) {
    return clinicalDocumentDraftRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT version, content_json, updated_at FROM clinical_document_draft
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  upsertStructuredDocumentDraft(
    context: RepositoryContext,
    input: {
      caseId: string
      version: number
      contentJson: string
      updatedBy: string
      updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_document_draft (
        workspace_id, epoch, case_id, version, content_json, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, epoch, case_id) DO UPDATE SET
        version = excluded.version,
        content_json = excluded.content_json,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.version,
      input.contentJson,
      input.updatedBy,
      input.updatedAt,
    )
  }

  // ── Structured Signing Previews ────────────────────────────────────────────

  findStructuredSignPreviewStatus(context: RepositoryContext, previewId: string) {
    return z.object({ case_id: z.string(), consumed_at: z.string().nullable() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, consumed_at FROM clinical_document_sign_preview
        WHERE workspace_id = ? AND epoch = ? AND preview_id = ?
      `).get(context.workspaceId, context.epoch, previewId),
    )
  }

  findStructuredSignPreview(context: RepositoryContext, previewId: string) {
    return structuredSignPreviewRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, draft_version, summary_json, token_hash, expires_at, consumed_at,
          encounter_version, actor_context_hash, consultation_review_json
        FROM clinical_document_sign_preview
        WHERE workspace_id = ? AND epoch = ? AND preview_id = ?
      `).get(context.workspaceId, context.epoch, previewId),
    )
  }

  consumeOpenStructuredSignPreviewsForCase(context: RepositoryContext, caseId: string, consumedAt: string): void {
    this.#database.driver.prepare(`
      UPDATE clinical_document_sign_preview SET consumed_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND consumed_at IS NULL
    `).run(consumedAt, context.workspaceId, context.epoch, caseId)
  }

  consumeStructuredSignPreview(context: RepositoryContext, previewId: string, consumedAt: string): void {
    this.#database.driver.prepare(`
      UPDATE clinical_document_sign_preview SET consumed_at = ?
      WHERE workspace_id = ? AND epoch = ? AND preview_id = ? AND consumed_at IS NULL
    `).run(consumedAt, context.workspaceId, context.epoch, previewId)
  }

  insertStructuredSignPreview(
    context: RepositoryContext,
    input: {
      previewId: string
      caseId: string
      draftVersion: number
      summaryJson: string
      tokenHash: string
      expiresAt: string
      encounterVersion: string
      actorContextHash: string
      consultationReviewJson: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_document_sign_preview (
        workspace_id, epoch, preview_id, case_id, draft_version,
        summary_json, token_hash, expires_at, encounter_version, actor_context_hash, consultation_review_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.previewId,
      input.caseId,
      input.draftVersion,
      input.summaryJson,
      input.tokenHash,
      input.expiresAt,
      input.encounterVersion,
      input.actorContextHash,
      input.consultationReviewJson,
    )
  }

  // ── Legacy Clinical Drafts & Sign Previews ─────────────────────────────────

  listLegacyClinicalDrafts(context: RepositoryContext, caseId: string) {
    return z.array(clinicalDraftRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT draft_kind, version, content_json FROM clinical_draft
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).all(context.workspaceId, context.epoch, caseId),
    )
  }

  listLegacyRevisitDrafts(context: RepositoryContext, caseId: string) {
    return z.array(z.object({
      content_json: z.string(),
      draft_kind: z.enum(['document', 'revisit']),
      version: z.number().int().positive(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT draft_kind, version, content_json FROM clinical_draft
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
          AND draft_kind IN ('revisit', 'document')
      `).all(context.workspaceId, context.epoch, caseId),
    )
  }

  findLegacyClinicalDraft(
    context: RepositoryContext,
    caseId: string,
    draftKind: 'document' | 'first-visit' | 'revisit',
  ) {
    return z.object({ version: z.number().int().positive(), content_json: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT version, content_json FROM clinical_draft
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND draft_kind = ?
      `).get(context.workspaceId, context.epoch, caseId, draftKind),
    )
  }

  upsertLegacyClinicalDraft(
    context: RepositoryContext,
    input: {
      caseId: string
      draftKind: 'document' | 'first-visit' | 'revisit'
      version: number
      contentJson: string
      updatedBy: string
      updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_draft (
        workspace_id, epoch, case_id, draft_kind, version,
        content_json, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, epoch, case_id, draft_kind) DO UPDATE SET
        version = excluded.version,
        content_json = excluded.content_json,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.draftKind,
      input.version,
      input.contentJson,
      input.updatedBy,
      input.updatedAt,
    )
  }

  insertLegacySignPreview(
    context: RepositoryContext,
    input: {
      previewId: string
      caseId: string
      expectedVersionsJson: string
      summaryJson: string
      medicationTotalFen: number
      tokenHash: string
      expiresAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_sign_preview (
        workspace_id, epoch, preview_id, case_id, expected_versions_json,
        summary_json, medication_total_fen, token_hash, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.previewId,
      input.caseId,
      input.expectedVersionsJson,
      input.summaryJson,
      input.medicationTotalFen,
      input.tokenHash,
      input.expiresAt,
    )
  }

  findLegacySignPreviewWithCase(context: RepositoryContext, previewId: string) {
    return legacySignPreviewRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT preview.case_id, preview.expected_versions_json,
          preview.medication_total_fen, preview.token_hash, preview.expires_at, preview.consumed_at,
          outpatient_case.encounter_id, outpatient_case.patient_id,
          outpatient_case.account_id, outpatient_case.doctor_task_id,
          outpatient_case.prescription_id, outpatient_case.status AS case_status
        FROM clinical_sign_preview AS preview
        JOIN outpatient_case
          ON outpatient_case.workspace_id = preview.workspace_id
         AND outpatient_case.epoch = preview.epoch
         AND outpatient_case.case_id = preview.case_id
        WHERE preview.workspace_id = ? AND preview.epoch = ? AND preview.preview_id = ?
      `).get(context.workspaceId, context.epoch, previewId),
    )
  }

  consumeLegacySignPreview(context: RepositoryContext, previewId: string, consumedAt: string): void {
    this.#database.driver.prepare(`
      UPDATE clinical_sign_preview SET consumed_at = ?
      WHERE workspace_id = ? AND epoch = ? AND preview_id = ? AND consumed_at IS NULL
    `).run(consumedAt, context.workspaceId, context.epoch, previewId)
  }

  // ── Signed Clinical Documents & Revisions ──────────────────────────────────

  findSignedDocumentRoot(context: RepositoryContext, caseId: string): { document_id: string } | undefined {
    return z.object({ document_id: z.string().min(1) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT document_id FROM signed_clinical_document
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
          AND revision_of_document_id IS NULL
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  listSignedDocumentsForCase(context: RepositoryContext, caseId: string) {
    return z.array(signedClinicalDocumentRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT document_id, composition_id, bundle_id, provenance_id,
          revision_of_document_id, signed_at, origin_snapshot_json
        FROM signed_clinical_document
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        ORDER BY julianday(signed_at), document_id
      `).all(context.workspaceId, context.epoch, caseId),
    )
  }

  findSignedDocumentResponsibilityByComposition(context: RepositoryContext, compositionId: string) {
    return practitionerRoleIdRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT responsibility.practitioner_role_id
        FROM signed_clinical_document AS document
        JOIN outpatient_case_responsibility AS responsibility
          ON responsibility.workspace_id = document.workspace_id
         AND responsibility.epoch = document.epoch
         AND responsibility.case_id = document.case_id
        WHERE document.workspace_id = ? AND document.epoch = ?
          AND document.composition_id = ?
      `).get(context.workspaceId, context.epoch, compositionId),
    )
  }

  findSignedDocumentRevisionSourceByComposition(context: RepositoryContext, compositionId: string) {
    return clinicalDocumentRevisionSourceRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT document.document_id, document.bundle_id, outpatient_case.case_id,
          outpatient_case.status AS case_status, outpatient_case.patient_id,
          outpatient_case.encounter_id, responsibility.practitioner_role_id
        FROM signed_clinical_document AS document
        JOIN outpatient_case
          ON outpatient_case.workspace_id = document.workspace_id
         AND outpatient_case.epoch = document.epoch
         AND outpatient_case.case_id = document.case_id
        JOIN outpatient_case_responsibility AS responsibility
          ON responsibility.workspace_id = outpatient_case.workspace_id
         AND responsibility.epoch = outpatient_case.epoch
         AND responsibility.case_id = outpatient_case.case_id
        WHERE document.workspace_id = ? AND document.epoch = ?
          AND document.composition_id = ?
      `).get(context.workspaceId, context.epoch, compositionId),
    )
  }

  findSignedDocumentByComposition(context: RepositoryContext, compositionId: string) {
    return z.object({ document_id: z.string().min(1) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT document_id FROM signed_clinical_document
        WHERE workspace_id = ? AND epoch = ? AND composition_id = ?
      `).get(context.workspaceId, context.epoch, compositionId),
    )
  }

  hasSignedDocumentSuccessor(context: RepositoryContext, documentId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT document_id FROM signed_clinical_document
      WHERE workspace_id = ? AND epoch = ? AND revision_of_document_id = ?
      LIMIT 1
    `).get(context.workspaceId, context.epoch, documentId) !== undefined
  }

  countDocumentRevisionChain(context: RepositoryContext, documentId: string): number {
    return z.object({ count: z.number().int().positive() }).parse(
      this.#database.driver.prepare(`
        WITH RECURSIVE document_chain (document_id, revision_of_document_id) AS (
          SELECT document_id, revision_of_document_id
          FROM signed_clinical_document
          WHERE workspace_id = ? AND epoch = ? AND document_id = ?
          UNION ALL
          SELECT parent.document_id, parent.revision_of_document_id
          FROM signed_clinical_document AS parent
          JOIN document_chain AS child
            ON child.revision_of_document_id = parent.document_id
          WHERE parent.workspace_id = ? AND parent.epoch = ?
        )
        SELECT COUNT(*) AS count FROM document_chain
      `).get(context.workspaceId, context.epoch, documentId, context.workspaceId, context.epoch),
    ).count
  }

  insertSignedClinicalDocument(
    context: RepositoryContext,
    input: {
      documentId: string
      caseId: string
      compositionId: string
      bundleId: string
      provenanceId: string
      signedBy: string
      signedAt: string
      originSnapshotJson?: string | undefined
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO signed_clinical_document (
        workspace_id, epoch, document_id, case_id, composition_id, bundle_id,
        provenance_id, signed_by, signed_at, origin_snapshot_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.documentId,
      input.caseId,
      input.compositionId,
      input.bundleId,
      input.provenanceId,
      input.signedBy,
      input.signedAt,
      input.originSnapshotJson ?? null,
    )
  }

  insertSignedClinicalDocumentRevision(
    context: RepositoryContext,
    input: {
      documentId: string
      sourceDocumentId: string
      compositionId: string
      bundleId: string
      provenanceId: string
      signedBy: string
      signedAt: string
      originSnapshotJson?: string | undefined
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO signed_clinical_document (
        workspace_id, epoch, document_id, case_id, composition_id, bundle_id,
        provenance_id, revision_of_document_id, signed_by, signed_at, origin_snapshot_json
      )
      SELECT workspace_id, epoch, ?, case_id, ?, ?, ?, document_id, ?, ?, ?
      FROM signed_clinical_document
      WHERE workspace_id = ? AND epoch = ? AND document_id = ?
    `).run(
      input.documentId,
      input.compositionId,
      input.bundleId,
      input.provenanceId,
      input.signedBy,
      input.signedAt,
      input.originSnapshotJson ?? null,
      context.workspaceId,
      context.epoch,
      input.sourceDocumentId,
    )
  }
}
