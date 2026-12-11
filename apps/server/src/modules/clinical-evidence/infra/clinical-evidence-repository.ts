import type { ClinicalReportedFact } from '@clinmesh/contracts/clinical-reported-fact'
import { clinicalFactSubjectKindSchema, clinicalFactVerificationDecisionSchema, type ClinicalFactSubjectKind } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  DEFAULT_EXTERNAL_REPORT_LIST_LIMIT,
  MAX_EXTERNAL_REPORT_LIST_LIMIT,
  clinicalFindingLinkDecisionSchema,
  clinicalFindingLinkStatusSchema,
  externalReportIngestionChannelSchema,
  externalReportReceiptStatusSchema,
} from '@clinmesh/contracts/external-reports'
import { isAfterCutoff, isAtOrBeforeCutoff, parseIsoTimestampMs } from '@clinmesh/core/as-of-cutoff'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'
import { parseClinicalReportedFactRow } from './clinical-reported-fact-repository.ts'

type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

const countTotalRowSchema = z.object({ total: z.number().int().nonnegative() }).strict()

// ── Clinical Fact Verification Schemas ──────────────────────────────────────

const clinicalFactVerificationRowSchema = z.object({
  verification_id: z.string().min(1),
  subject_kind: clinicalFactSubjectKindSchema,
  subject_id: z.string().min(1),
  patient_id: z.string().min(1),
  fact_id: z.string().min(1),
  item_code: z.string().min(1),
  source_reference: z.string().min(1),
  source_version: z.string().min(1),
  decision: clinicalFactVerificationDecisionSchema,
  note: z.string().nullable(),
  actor_id: z.string().min(1),
  practitioner_id: z.string().nullable(),
  practitioner_role_id: z.string().nullable(),
  verified_at: z.string().min(1),
}).strict()

const eligibleIngestedRecordRowSchema = z.object({
  ingestion_record_id: z.string(),
  source_system_id: z.string(),
  fhir_observation_json: z.string(),
  provenance_json: z.string(),
  ingested_at: z.string(),
  completed_at: z.string().nullable(),
  resolution_status: z.enum(['auto-matched', 'pending-review', 'confirmed-merged', 'rejected-distinct']),
  resolved_at: z.string().nullable(),
  quarantine_created_at: z.string(),
}).strict()

// ── Local Source Ingestion Schemas ──────────────────────────────────────────

const localIngestionBatchRowSchema = z.object({
  batch_id: z.string(),
  source_system_id: z.string(),
  hospital_id: z.string(),
  expected_count: z.number().int(),
  received_count: z.number().int(),
  status: z.enum(['incomplete', 'complete']),
  created_at: z.string(),
  completed_at: z.string().nullable(),
}).strict()

const localIngestionQuarantineRowSchema = z.object({
  candidate_id: z.string(),
  batch_id: z.string(),
  source_system_id: z.string(),
  external_patient_id: z.string(),
  target_patient_id: z.string().nullable(),
  confidence_score: z.number(),
  threshold: z.number(),
  decision: z.enum(['matched', 'distinct-patient', 'quarantined']),
  resolution_status: z.enum(['auto-matched', 'pending-review', 'confirmed-merged', 'rejected-distinct']),
  mismatch_reasons_json: z.string(),
  patient_payload_json: z.string(),
  resolved_by_actor_id: z.string().nullable(),
  resolved_by_practitioner_id: z.string().nullable(),
  resolved_at: z.string().nullable(),
  note: z.string().nullable(),
  created_at: z.string(),
}).strict()

const linkedExternalIdRowSchema = z.object({
  source_system_id: z.string(),
  external_patient_id: z.string(),
  target_patient_id: z.string(),
}).strict()

const localIngestionRecordSubjectRowSchema = z.object({
  ingestion_record_id: z.string(),
  fhir_observation_json: z.string(),
}).strict()

const localIngestionRecordProjectRowSchema = z.object({
  ingestion_record_id: z.string(),
  patient_id: z.string().min(1),
  source_system_id: z.string(),
  fhir_observation_json: z.string(),
  provenance_json: z.string(),
}).strict()

// ── Disease Pack Runtime & Activation Schemas ───────────────────────────────

const diseasePackOverrideRowSchema = z.object({
  note: z.string().nullable(),
  override_mode: z.enum(['enabled', 'disabled']),
  pack_id: z.string(),
  updated_at: z.string(),
  version: z.number().int().positive(),
}).strict()

const diseasePackExitStateRowSchema = z.object({
  audit_id: z.string(),
  exit_criterion_id: z.string(),
  exit_reason_zh: z.string(),
  exit_summary_delivered: z.number().int(),
  exited_at: z.string(),
  matched_fact_ids_json: z.string(),
  pack_id: z.string(),
  status: z.enum(['exited', 're-enabled']),
}).strict()

const stageAuditLatestSchema = z.object({
  to_stage_id: z.string(),
}).strict()

const persistedPackActivationRowSchema = z.object({
  pack_dir: z.string().nullable(),
  pack_id: z.string().min(1),
  pack_version: z.string().min(1),
  source_fingerprint: z.string().min(1),
}).strict()

// ── External Report Receipt & Clinical Finding Link Schemas ─────────────────

const externalReportReceiptRowSchema = z.object({
  receipt_id: z.string().min(1),
  patient_id: z.string().min(1),
  ingestion_channel: externalReportIngestionChannelSchema,
  source_system: z.string().min(1),
  filler_report_no: z.string().min(1),
  source_revision: z.string().min(1),
  report_status: externalReportReceiptStatusSchema,
  diagnostic_report_id: z.string().min(1),
  diagnostic_report_version: z.number().int().positive(),
  service_request_id: z.string().nullable(),
  supersedes_receipt_id: z.string().nullable(),
  content_sha256: z.string().min(1),
  source_issued_at: z.string().nullable(),
  received_at: z.string().min(1),
}).strict()

const clinicalFindingLinkRowSchema = z.object({
  link_id: z.string().min(1),
  patient_id: z.string().min(1),
  body_site_concept_code: z.string().min(1),
  earlier_observation_id: z.string().min(1),
  later_observation_id: z.string().min(1),
  earlier_source_ref: z.string().min(1),
  later_source_ref: z.string().min(1),
  decision: clinicalFindingLinkDecisionSchema,
  status: clinicalFindingLinkStatusSchema,
  supersedes_link_id: z.string().nullable(),
  note: z.string().nullable(),
  actor_id: z.string().min(1),
  practitioner_id: z.string().min(1),
  practitioner_role_id: z.string().min(1),
  decided_at: z.string().min(1),
  revoked_at: z.string().nullable(),
  revoked_by_actor_id: z.string().nullable(),
  revoked_by_practitioner_role_id: z.string().nullable(),
  updated_at: z.string().min(1),
}).strict()

export type ClinicalFactVerificationDbRow = z.infer<typeof clinicalFactVerificationRowSchema>
export type EligibleIngestedRecordRow = z.infer<typeof eligibleIngestedRecordRowSchema>
export type LocalIngestionBatchRow = z.infer<typeof localIngestionBatchRowSchema>
export type LocalIngestionQuarantineRow = z.infer<typeof localIngestionQuarantineRowSchema>
export type LinkedExternalIdRow = z.infer<typeof linkedExternalIdRowSchema>
export type LocalIngestionRecordSubjectRow = z.infer<typeof localIngestionRecordSubjectRowSchema>
export type LocalIngestionRecordProjectRow = z.infer<typeof localIngestionRecordProjectRowSchema>
export type DiseasePackOverrideRow = z.infer<typeof diseasePackOverrideRowSchema>
export type DiseasePackExitStateRow = z.infer<typeof diseasePackExitStateRowSchema>
export type PersistedPackActivationRow = z.infer<typeof persistedPackActivationRowSchema>
export type ExternalReportReceiptDbRow = z.infer<typeof externalReportReceiptRowSchema>
export type ClinicalFindingLinkDbRow = z.infer<typeof clinicalFindingLinkRowSchema>

/**
 * Infrastructure SQLite repository strictly scoped to the 11 `clinical-evidence`-owned tables:
 * `clinical_fact_verification`, `clinical_reported_fact`, `clinical_finding_link`, `external_report_receipt`,
 * `local_ingestion_batch`, `local_ingestion_quarantine`, `local_ingestion_record`,
 * `disease_pack_activation_override`, `disease_pack_exit_state`,
 * `disease_pack_registry_activation`, and `disease_pack_stage_audit`.
 */
export class ClinicalEvidenceRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  isInTransaction(): boolean {
    return this.#database.driver.inTransaction
  }

  // ── Clinical Fact Verification ────────────────────────────────────────────

  insertClinicalFactVerification(
    context: Scope,
    input: {
      readonly verificationId: string
      readonly subjectKind: ClinicalFactSubjectKind
      readonly subjectId: string
      readonly patientId: string
      readonly factId: string
      readonly itemCode: string
      readonly sourceReference: string
      readonly sourceVersion: string
      readonly decision: ClinicalFactVerificationDbRow['decision']
      readonly note: string | null
      readonly actorId: string
      readonly practitionerId: string | null
      readonly practitionerRoleId: string | null
      readonly verifiedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_fact_verification (
        workspace_id, epoch, verification_id, subject_kind, subject_id, patient_id,
        fact_id, item_code, source_reference, source_version, decision, note,
        actor_id, practitioner_id, practitioner_role_id, verified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.verificationId,
      input.subjectKind,
      input.subjectId,
      input.patientId,
      input.factId,
      input.itemCode,
      input.sourceReference,
      input.sourceVersion,
      input.decision,
      input.note,
      input.actorId,
      input.practitionerId,
      input.practitionerRoleId,
      input.verifiedAt,
    )
  }

  listPatientFactEvidence(context: Scope, patientId: string): {
    reportedFacts: ClinicalReportedFact[]
    verifications: ClinicalFactVerificationDbRow[]
  } {
    const rows = z.array(z.object({
      record_kind: z.enum(['reported', 'verification']),
      recorded_at: z.string(),
      record_id: z.string(),
      content_json: z.string(),
    }).strict()).parse(this.#database.driver.prepare(`
      SELECT 'reported' AS record_kind, registered_at AS recorded_at, reported_fact_id AS record_id,
        json_object(
          'reported_fact_id', reported_fact_id, 'patient_id', patient_id,
          'subject_kind', subject_kind, 'subject_id', subject_id,
          'source_system_id', source_system_id, 'category', category,
          'item_code', item_code, 'item_system', item_system, 'item_display', item_display,
          'presence', presence, 'value_json', value_json, 'institution_scope', institution_scope,
          'source_reference', source_reference, 'source_version', source_version,
          'source_item_key', source_item_key, 'supersedes_reported_fact_id', supersedes_reported_fact_id,
          'effective_at', effective_at, 'registered_by_actor_id', registered_by_actor_id,
          'registered_at', registered_at
        ) AS content_json
      FROM clinical_reported_fact
      WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
      UNION ALL
      SELECT 'verification', verified_at, verification_id,
        json_object(
          'verification_id', verification_id, 'subject_kind', subject_kind, 'subject_id', subject_id,
          'patient_id', patient_id, 'fact_id', fact_id, 'item_code', item_code,
          'source_reference', source_reference, 'source_version', source_version,
          'decision', decision, 'note', note, 'actor_id', actor_id,
          'practitioner_id', practitioner_id, 'practitioner_role_id', practitioner_role_id,
          'verified_at', verified_at
        )
      FROM clinical_fact_verification
      WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
      ORDER BY recorded_at, record_id
    `).all(context.workspaceId, context.epoch, patientId, context.workspaceId, context.epoch, patientId))
    const reportedFacts: ClinicalReportedFact[] = []
    const verifications: ClinicalFactVerificationDbRow[] = []
    for (const row of rows) {
      const content: unknown = JSON.parse(row.content_json)
      if (row.record_kind === 'reported') reportedFacts.push(parseClinicalReportedFactRow(content))
      else verifications.push(clinicalFactVerificationRowSchema.parse(content))
    }
    return { reportedFacts, verifications }
  }

  listIngestedObservationJsonsByPatient(context: Scope, patientId: string): string[] {
    return z.array(z.object({ fhir_observation_json: z.string() }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT fhir_observation_json
        FROM local_ingestion_record
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
      `).all(context.workspaceId, context.epoch, patientId),
    ).map(row => row.fhir_observation_json)
  }

  listEligibleIngestedObservationRows(context: Scope, patientId: string): EligibleIngestedRecordRow[] {
    return z.array(eligibleIngestedRecordRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT r.ingestion_record_id, r.source_system_id, r.fhir_observation_json,
               r.provenance_json, r.ingested_at, b.completed_at,
               q.resolution_status, q.resolved_at, q.created_at AS quarantine_created_at
        FROM local_ingestion_record AS r
        JOIN local_ingestion_batch AS b
          ON b.workspace_id = r.workspace_id
         AND b.epoch = r.epoch
         AND b.batch_id = r.batch_id
        JOIN local_ingestion_quarantine AS q
          ON q.workspace_id = r.workspace_id
         AND q.epoch = r.epoch
         AND q.candidate_id = r.candidate_id
        WHERE r.workspace_id = ?
          AND r.epoch = ?
          AND r.patient_id = ?
          AND b.status = 'complete'
          AND q.resolution_status IN ('auto-matched', 'confirmed-merged')
        ORDER BY r.rowid ASC
      `).all(context.workspaceId, context.epoch, patientId),
    )
  }

  // ── Local Source Ingestion ────────────────────────────────────────────────

  findLocalIngestionBatch(context: Scope, batchId: string): LocalIngestionBatchRow | undefined {
    return localIngestionBatchRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT batch_id, source_system_id, hospital_id, expected_count, received_count, status, created_at, completed_at
        FROM local_ingestion_batch
        WHERE workspace_id = ? AND epoch = ? AND batch_id = ?
      `).get(context.workspaceId, context.epoch, batchId),
    )
  }

  insertLocalIngestionBatch(
    context: Scope,
    input: {
      readonly batchId: string
      readonly sourceSystemId: string
      readonly hospitalId: string
      readonly expectedCount: number
      readonly createdAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO local_ingestion_batch (
        workspace_id, epoch, batch_id, source_system_id, hospital_id,
        expected_count, received_count, status, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 'incomplete', ?, NULL)
    `).run(
      context.workspaceId,
      context.epoch,
      input.batchId,
      input.sourceSystemId,
      input.hospitalId,
      input.expectedCount,
      input.createdAt,
    )
  }

  updateLocalIngestionBatchProgress(
    context: Scope,
    input: {
      readonly batchId: string
      readonly receivedCount: number
      readonly status: 'incomplete' | 'complete'
      readonly completedAt: string | null
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE local_ingestion_batch
      SET received_count = ?, status = ?, completed_at = ?
      WHERE workspace_id = ? AND epoch = ? AND batch_id = ?
    `).run(
      input.receivedCount,
      input.status,
      input.completedAt,
      context.workspaceId,
      context.epoch,
      input.batchId,
    )
  }

  findLocalIngestionQuarantineByExternalKey(
    context: Scope,
    batchId: string,
    sourceSystemId: string,
    externalPatientId: string,
  ): LocalIngestionQuarantineRow | undefined {
    return localIngestionQuarantineRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT candidate_id, batch_id, source_system_id, external_patient_id, target_patient_id,
               confidence_score, threshold, decision, resolution_status, mismatch_reasons_json,
               patient_payload_json, resolved_by_actor_id, resolved_by_practitioner_id,
               resolved_at, note, created_at
        FROM local_ingestion_quarantine
        WHERE workspace_id = ? AND epoch = ? AND batch_id = ? AND source_system_id = ? AND external_patient_id = ?
      `).get(context.workspaceId, context.epoch, batchId, sourceSystemId, externalPatientId),
    )
  }

  findLocalIngestionQuarantineById(context: Scope, candidateId: string): LocalIngestionQuarantineRow | undefined {
    return localIngestionQuarantineRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT candidate_id, batch_id, source_system_id, external_patient_id, target_patient_id,
               confidence_score, threshold, decision, resolution_status, mismatch_reasons_json,
               patient_payload_json, resolved_by_actor_id, resolved_by_practitioner_id,
               resolved_at, note, created_at
        FROM local_ingestion_quarantine
        WHERE workspace_id = ? AND epoch = ? AND candidate_id = ?
      `).get(context.workspaceId, context.epoch, candidateId),
    )
  }

  insertLocalIngestionQuarantine(
    context: Scope,
    input: {
      readonly candidateId: string
      readonly batchId: string
      readonly sourceSystemId: string
      readonly externalPatientId: string
      readonly targetPatientId: string | null
      readonly confidenceScore: number
      readonly threshold: number
      readonly decision: LocalIngestionQuarantineRow['decision']
      readonly resolutionStatus: LocalIngestionQuarantineRow['resolution_status']
      readonly mismatchReasonsJson: string
      readonly patientPayloadJson: string
      readonly resolvedByActorId: string | null
      readonly resolvedByPractitionerId: string | null
      readonly resolvedAt: string | null
      readonly note: string | null
      readonly createdAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO local_ingestion_quarantine (
        workspace_id, epoch, candidate_id, batch_id, source_system_id,
        external_patient_id, target_patient_id, confidence_score, threshold,
        decision, resolution_status, mismatch_reasons_json, patient_payload_json,
        resolved_by_actor_id, resolved_by_practitioner_id, resolved_at, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.candidateId,
      input.batchId,
      input.sourceSystemId,
      input.externalPatientId,
      input.targetPatientId,
      input.confidenceScore,
      input.threshold,
      input.decision,
      input.resolutionStatus,
      input.mismatchReasonsJson,
      input.patientPayloadJson,
      input.resolvedByActorId,
      input.resolvedByPractitionerId,
      input.resolvedAt,
      input.note,
      input.createdAt,
    )
  }

  listLocalIngestionQuarantines(
    context: Scope,
    filter: {
      readonly resolutionStatus?: string | undefined
      readonly sourceSystemId?: string | undefined
      readonly batchId?: string | undefined
    },
  ): LocalIngestionQuarantineRow[] {
    const clauses = ['workspace_id = ?', 'epoch = ?']
    const params: unknown[] = [context.workspaceId, context.epoch]
    if (filter.resolutionStatus !== undefined) {
      clauses.push('resolution_status = ?')
      params.push(filter.resolutionStatus)
    }
    if (filter.sourceSystemId !== undefined) {
      clauses.push('source_system_id = ?')
      params.push(filter.sourceSystemId)
    }
    if (filter.batchId !== undefined) {
      clauses.push('batch_id = ?')
      params.push(filter.batchId)
    }
    return z.array(localIngestionQuarantineRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT candidate_id, batch_id, source_system_id, external_patient_id, target_patient_id,
               confidence_score, threshold, decision, resolution_status, mismatch_reasons_json,
               patient_payload_json, resolved_by_actor_id, resolved_by_practitioner_id,
               resolved_at, note, created_at
        FROM local_ingestion_quarantine
        WHERE ${clauses.join(' AND ')}
        ORDER BY julianday(created_at) DESC, candidate_id ASC
      `).all(...params),
    )
  }

  countPendingLocalIngestionQuarantines(context: Scope): number {
    return countTotalRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS total
        FROM local_ingestion_quarantine
        WHERE workspace_id = ? AND epoch = ? AND resolution_status = 'pending-review'
      `).get(context.workspaceId, context.epoch),
    ).total
  }

  confirmLocalIngestionQuarantineMerge(
    context: Scope,
    input: {
      readonly candidateId: string
      readonly targetPatientId: string
      readonly resolvedByActorId: string
      readonly resolvedByPractitionerId: string | null
      readonly resolvedAt: string
      readonly note: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE local_ingestion_quarantine
      SET target_patient_id = ?,
          resolution_status = 'confirmed-merged',
          resolved_by_actor_id = ?,
          resolved_by_practitioner_id = ?,
          resolved_at = ?,
          note = ?
      WHERE workspace_id = ? AND epoch = ? AND candidate_id = ?
    `).run(
      input.targetPatientId,
      input.resolvedByActorId,
      input.resolvedByPractitionerId,
      input.resolvedAt,
      input.note,
      context.workspaceId,
      context.epoch,
      input.candidateId,
    )
  }

  rejectLocalIngestionQuarantineDistinct(
    context: Scope,
    input: {
      readonly candidateId: string
      readonly resolvedByActorId: string
      readonly resolvedByPractitionerId: string | null
      readonly resolvedAt: string
      readonly note: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE local_ingestion_quarantine
      SET target_patient_id = NULL,
          resolution_status = 'rejected-distinct',
          resolved_by_actor_id = ?,
          resolved_by_practitioner_id = ?,
          resolved_at = ?,
          note = ?
      WHERE workspace_id = ? AND epoch = ? AND candidate_id = ?
    `).run(
      input.resolvedByActorId,
      input.resolvedByPractitionerId,
      input.resolvedAt,
      input.note,
      context.workspaceId,
      context.epoch,
      input.candidateId,
    )
  }

  listLinkedExternalPatientIds(context: Scope): LinkedExternalIdRow[] {
    return z.array(linkedExternalIdRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT DISTINCT source_system_id, external_patient_id, target_patient_id
        FROM local_ingestion_quarantine
        WHERE workspace_id = ? AND epoch = ?
          AND resolution_status IN ('auto-matched', 'confirmed-merged')
          AND target_patient_id IS NOT NULL
      `).all(context.workspaceId, context.epoch),
    )
  }

  /**
   * 按 `(workspace_id, epoch, source_system_id, external_patient_id)` 返回全部去重后的已关联本地患者 ID，
   * 供调用方检测跨记录冲突/歧义（绝不静默 `LIMIT 1` 取首项）。
   */
  listLinkedPatientIdsByExternalId(
    context: Scope,
    sourceSystemIds: readonly string[],
    externalPatientId: string,
  ): string[] {
    const uniqueSystems = [...new Set(sourceSystemIds.filter(id => id.length > 0))]
    const targets = new Set<string>()
    for (const sourceSystemId of uniqueSystems) {
      const rows = z.array(z.object({ target_patient_id: z.string().min(1) }).strict()).parse(
        this.#database.driver.prepare(`
          SELECT DISTINCT target_patient_id
          FROM local_ingestion_quarantine
          WHERE workspace_id = ? AND epoch = ?
            AND source_system_id = ?
            AND external_patient_id = ?
            AND resolution_status IN ('auto-matched', 'confirmed-merged')
            AND target_patient_id IS NOT NULL
        `).all(context.workspaceId, context.epoch, sourceSystemId, externalPatientId),
      )
      for (const row of rows) {
        targets.add(row.target_patient_id)
      }
    }
    return [...targets]
  }

  /**
   * 按 `(workspace_id, epoch, source_system_id, external_patient_id)` 走索引点查已关联本地患者，
   * 避免在写事务中全表扫描 `local_ingestion_quarantine`。
   */
  findLinkedPatientByExternalId(
    context: Scope,
    sourceSystemIds: readonly string[],
    externalPatientId: string,
  ): LinkedExternalIdRow | undefined {
    const uniqueSystems = [...new Set(sourceSystemIds.filter(id => id.length > 0))]
    for (const sourceSystemId of uniqueSystems) {
      const row = linkedExternalIdRowSchema.optional().parse(
        this.#database.driver.prepare(`
          SELECT source_system_id, external_patient_id, target_patient_id
          FROM local_ingestion_quarantine
          WHERE workspace_id = ? AND epoch = ?
            AND source_system_id = ?
            AND external_patient_id = ?
            AND resolution_status IN ('auto-matched', 'confirmed-merged')
            AND target_patient_id IS NOT NULL
          LIMIT 1
        `).get(context.workspaceId, context.epoch, sourceSystemId, externalPatientId),
      )
      if (row !== undefined) return row
    }
    return undefined
  }

  hasLocalIngestionRecord(context: Scope, ingestionRecordId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS found FROM local_ingestion_record
      WHERE workspace_id = ? AND epoch = ? AND ingestion_record_id = ?
    `).get(context.workspaceId, context.epoch, ingestionRecordId) !== undefined
  }

  insertLocalIngestionRecord(
    context: Scope,
    input: {
      readonly ingestionRecordId: string
      readonly batchId: string
      readonly candidateId: string
      readonly sourceSystemId: string
      readonly patientId: string | null
      readonly fhirObservationJson: string
      readonly provenanceJson: string
      readonly ingestedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO local_ingestion_record (
        workspace_id, epoch, ingestion_record_id, batch_id, candidate_id,
        source_system_id, patient_id, fhir_observation_json, provenance_json, ingested_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.ingestionRecordId,
      input.batchId,
      input.candidateId,
      input.sourceSystemId,
      input.patientId,
      input.fhirObservationJson,
      input.provenanceJson,
      input.ingestedAt,
    )
  }

  countLocalIngestionRecordsByBatch(context: Scope, batchId: string): number {
    return countTotalRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS total
        FROM local_ingestion_record
        WHERE workspace_id = ? AND epoch = ? AND batch_id = ?
      `).get(context.workspaceId, context.epoch, batchId),
    ).total
  }

  listLocalIngestionRecordsByCandidate(context: Scope, candidateId: string): LocalIngestionRecordSubjectRow[] {
    return z.array(localIngestionRecordSubjectRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT ingestion_record_id, fhir_observation_json
        FROM local_ingestion_record
        WHERE workspace_id = ? AND epoch = ? AND candidate_id = ?
      `).all(context.workspaceId, context.epoch, candidateId),
    )
  }

  updateLocalIngestionRecordPatientAndObservation(
    context: Scope,
    ingestionRecordId: string,
    patientId: string,
    fhirObservationJson: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE local_ingestion_record
      SET patient_id = ?, fhir_observation_json = ?
      WHERE workspace_id = ? AND epoch = ? AND ingestion_record_id = ?
    `).run(patientId, fhirObservationJson, context.workspaceId, context.epoch, ingestionRecordId)
  }

  clearLocalIngestionRecordPatientByCandidate(context: Scope, candidateId: string): void {
    this.#database.driver.prepare(`
      UPDATE local_ingestion_record
      SET patient_id = NULL
      WHERE workspace_id = ? AND epoch = ? AND candidate_id = ?
    `).run(context.workspaceId, context.epoch, candidateId)
  }

  listCompleteBatchIdsForCandidate(context: Scope, candidateId: string): string[] {
    return z.array(z.object({ batch_id: z.string().min(1) }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT DISTINCT r.batch_id
        FROM local_ingestion_record AS r
        JOIN local_ingestion_batch AS b
          ON b.workspace_id = r.workspace_id
         AND b.epoch = r.epoch
         AND b.batch_id = r.batch_id
        WHERE r.workspace_id = ? AND r.epoch = ? AND r.candidate_id = ? AND b.status = 'complete'
        ORDER BY r.batch_id ASC
      `).all(context.workspaceId, context.epoch, candidateId),
    ).map(row => row.batch_id)
  }

  countReleasedRecordsForCandidate(context: Scope, candidateId: string): number {
    return countTotalRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS total
        FROM local_ingestion_record AS r
        JOIN local_ingestion_batch AS b
          ON b.workspace_id = r.workspace_id
         AND b.epoch = r.epoch
         AND b.batch_id = r.batch_id
        WHERE r.workspace_id = ? AND r.epoch = ? AND r.candidate_id = ? AND b.status = 'complete'
      `).get(context.workspaceId, context.epoch, candidateId),
    ).total
  }

  listProjectableIngestionRecords(
    context: Scope,
    batchId: string,
    candidateId?: string,
  ): LocalIngestionRecordProjectRow[] {
    const candidateFilter = candidateId === undefined ? '' : ' AND r.candidate_id = ?'
    const params: unknown[] = [context.workspaceId, context.epoch, batchId]
    if (candidateId !== undefined) {
      params.push(candidateId)
    }
    return z.array(localIngestionRecordProjectRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT r.ingestion_record_id, r.source_system_id, r.patient_id, r.fhir_observation_json, r.provenance_json
        FROM local_ingestion_record AS r
        JOIN local_ingestion_quarantine AS q
          ON q.workspace_id = r.workspace_id
         AND q.epoch = r.epoch
         AND q.candidate_id = r.candidate_id
        WHERE r.workspace_id = ?
          AND r.epoch = ?
          AND r.batch_id = ?
          AND r.patient_id IS NOT NULL
          AND q.resolution_status IN ('auto-matched', 'confirmed-merged')${candidateFilter}
        ORDER BY r.rowid ASC
      `).all(...params),
    )
  }

  updateLocalIngestionRecordObservationJson(
    context: Scope,
    ingestionRecordId: string,
    fhirObservationJson: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE local_ingestion_record
      SET fhir_observation_json = ?
      WHERE workspace_id = ? AND epoch = ? AND ingestion_record_id = ?
    `).run(fhirObservationJson, context.workspaceId, context.epoch, ingestionRecordId)
  }

  // ── Disease Pack Runtime State ────────────────────────────────────────────

  hasEnabledPackOverride(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
  ): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS found FROM disease_pack_activation_override
      WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND override_mode = 'enabled'
      LIMIT 1
    `).get(context.workspaceId, context.epoch, subjectKind, subjectId) !== undefined
  }

  findPackOverride(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    packId: string,
  ): DiseasePackOverrideRow | undefined {
    return diseasePackOverrideRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT pack_id, override_mode, note, updated_at, version
        FROM disease_pack_activation_override
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND pack_id = ?
      `).get(context.workspaceId, context.epoch, subjectKind, subjectId, packId),
    )
  }

  deletePackOverride(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    packId: string,
  ): void {
    this.#database.driver.prepare(`
      DELETE FROM disease_pack_activation_override
      WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND pack_id = ?
    `).run(context.workspaceId, context.epoch, subjectKind, subjectId, packId)
  }

  insertPackOverride(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly packId: string
      readonly overrideMode: 'enabled' | 'disabled'
      readonly note: string | null
      readonly updatedByActorId: string
      readonly updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO disease_pack_activation_override (
        workspace_id, epoch, subject_kind, subject_id, pack_id,
        override_mode, note, updated_by_actor_id, updated_at, version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      context.workspaceId,
      context.epoch,
      input.subjectKind,
      input.subjectId,
      input.packId,
      input.overrideMode,
      input.note,
      input.updatedByActorId,
      input.updatedAt,
    )
  }

  updatePackOverride(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly packId: string
      readonly overrideMode: 'enabled' | 'disabled'
      readonly note: string | null
      readonly updatedByActorId: string
      readonly updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE disease_pack_activation_override
      SET override_mode = ?, note = ?, updated_by_actor_id = ?, updated_at = ?, version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND pack_id = ?
    `).run(
      input.overrideMode,
      input.note,
      input.updatedByActorId,
      input.updatedAt,
      context.workspaceId,
      context.epoch,
      input.subjectKind,
      input.subjectId,
      input.packId,
    )
  }

  findPackExitState(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    packId: string,
  ): DiseasePackExitStateRow | undefined {
    return diseasePackExitStateRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT pack_id, status, exit_criterion_id, exit_reason_zh, matched_fact_ids_json,
               audit_id, exit_summary_delivered, exited_at
        FROM disease_pack_exit_state
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND pack_id = ?
      `).get(context.workspaceId, context.epoch, subjectKind, subjectId, packId),
    )
  }

  deletePackExitState(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    packId: string,
  ): void {
    this.#database.driver.prepare(`
      DELETE FROM disease_pack_exit_state
      WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND pack_id = ?
    `).run(context.workspaceId, context.epoch, subjectKind, subjectId, packId)
  }

  markPackExitReEnabled(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly packId: string
      readonly reEnabledAt: string
      readonly reEnabledByActorId: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE disease_pack_exit_state
      SET status = 're-enabled', re_enabled_at = ?, re_enabled_by_actor_id = ?
      WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND pack_id = ? AND status = 'exited'
    `).run(
      input.reEnabledAt,
      input.reEnabledByActorId,
      context.workspaceId,
      context.epoch,
      input.subjectKind,
      input.subjectId,
      input.packId,
    )
  }

  markPackExitSummaryDelivered(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    packId: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE disease_pack_exit_state
      SET exit_summary_delivered = 1
      WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND pack_id = ? AND status = 'exited'
    `).run(context.workspaceId, context.epoch, subjectKind, subjectId, packId)
  }

  upsertPackExitStateExited(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly packId: string
      readonly exitCriterionId: string
      readonly exitReasonZh: string
      readonly matchedFactIdsJson: string
      readonly auditId: string
      readonly exitedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT OR REPLACE INTO disease_pack_exit_state (
        workspace_id, epoch, subject_kind, subject_id, pack_id,
        status, exit_criterion_id, exit_reason_zh, matched_fact_ids_json,
        audit_id, exit_summary_delivered, exited_at, re_enabled_at, re_enabled_by_actor_id
      ) VALUES (?, ?, ?, ?, ?, 'exited', ?, ?, ?, ?, 0, ?, NULL, NULL)
    `).run(
      context.workspaceId,
      context.epoch,
      input.subjectKind,
      input.subjectId,
      input.packId,
      input.exitCriterionId,
      input.exitReasonZh,
      input.matchedFactIdsJson,
      input.auditId,
      input.exitedAt,
    )
  }

  findLatestPackStageAuditToStageId(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    packId: string,
  ): string | undefined {
    return stageAuditLatestSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT to_stage_id FROM disease_pack_stage_audit
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND pack_id = ?
        ORDER BY julianday(recorded_at) DESC, rowid DESC LIMIT 1
      `).get(context.workspaceId, context.epoch, subjectKind, subjectId, packId),
    )?.to_stage_id
  }

  insertPackStageAudit(
    context: Scope,
    input: {
      readonly auditId: string
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly packId: string
      readonly fromStageId: string | null
      readonly toStageId: string
      readonly recordedByActorId: string
      readonly recordedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO disease_pack_stage_audit (
        workspace_id, epoch, audit_id, subject_kind, subject_id, pack_id,
        from_stage_id, to_stage_id, recorded_by_actor_id, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.auditId,
      input.subjectKind,
      input.subjectId,
      input.packId,
      input.fromStageId,
      input.toStageId,
      input.recordedByActorId,
      input.recordedAt,
    )
  }

  // ── Disease Pack Registry Activation ──────────────────────────────────────

  hasDiseasePackRegistryActivationTable(): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS found FROM sqlite_master
      WHERE type = 'table' AND name = 'disease_pack_registry_activation'
    `).get() !== undefined
  }

  listDiseasePackRegistryActivationsByScope(scope: Scope): PersistedPackActivationRow[] {
    return z.array(persistedPackActivationRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT pack_id, pack_version, source_fingerprint, pack_dir
        FROM disease_pack_registry_activation
        WHERE workspace_id = ? AND epoch = ?
        ORDER BY pack_id ASC
      `).all(scope.workspaceId, scope.epoch),
    )
  }

  upsertDiseasePackRegistryActivation(
    context: Scope,
    input: {
      readonly packId: string
      readonly packVersion: string
      readonly sourceFingerprint: string
      readonly packDir: string | null
      readonly activatedByActorId: string
      readonly activatedAt: string
      readonly note: string | null
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO disease_pack_registry_activation (
        workspace_id, epoch, pack_id, pack_version, source_fingerprint, pack_dir,
        activated_by_actor_id, activated_at, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, epoch, pack_id) DO UPDATE SET
        pack_version = excluded.pack_version,
        source_fingerprint = excluded.source_fingerprint,
        pack_dir = excluded.pack_dir,
        activated_by_actor_id = excluded.activated_by_actor_id,
        activated_at = excluded.activated_at,
        note = excluded.note
    `).run(
      context.workspaceId,
      context.epoch,
      input.packId,
      input.packVersion,
      input.sourceFingerprint,
      input.packDir,
      input.activatedByActorId,
      input.activatedAt,
      input.note,
    )
  }

  // ── External Report Receipt ───────────────────────────────────────────────

  findExternalReportReceiptByIdempotencyKey(
    context: Scope,
    key: {
      readonly ingestionChannel: ExternalReportReceiptDbRow['ingestion_channel']
      readonly sourceSystem: string
      readonly fillerReportNo: string
      readonly sourceRevision: string
    },
  ): ExternalReportReceiptDbRow | undefined {
    return externalReportReceiptRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT receipt_id, patient_id, ingestion_channel, source_system, filler_report_no,
               source_revision, report_status, diagnostic_report_id, diagnostic_report_version,
               service_request_id, supersedes_receipt_id, content_sha256, source_issued_at, received_at
        FROM external_report_receipt
        WHERE workspace_id = ? AND epoch = ?
          AND ingestion_channel = ?
          AND source_system = ?
          AND filler_report_no = ?
          AND source_revision = ?
      `).get(
        context.workspaceId,
        context.epoch,
        key.ingestionChannel,
        key.sourceSystem,
        key.fillerReportNo,
        key.sourceRevision,
      ),
    )
  }

  listExternalReportReceiptsByReportKey(
    context: Scope,
    key: {
      readonly ingestionChannel: ExternalReportReceiptDbRow['ingestion_channel']
      readonly sourceSystem: string
      readonly fillerReportNo: string
    },
  ): ExternalReportReceiptDbRow[] {
    return z.array(externalReportReceiptRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT receipt_id, patient_id, ingestion_channel, source_system, filler_report_no,
               source_revision, report_status, diagnostic_report_id, diagnostic_report_version,
               service_request_id, supersedes_receipt_id, content_sha256, source_issued_at, received_at
        FROM external_report_receipt
        WHERE workspace_id = ? AND epoch = ?
          AND ingestion_channel = ?
          AND source_system = ?
          AND filler_report_no = ?
        ORDER BY diagnostic_report_version ASC, receipt_id ASC
      `).all(
        context.workspaceId,
        context.epoch,
        key.ingestionChannel,
        key.sourceSystem,
        key.fillerReportNo,
      ),
    )
  }

  listExternalReportReceiptsByPatient(
    context: Scope,
    patientId: string,
  ): ExternalReportReceiptDbRow[] {
    return z.array(externalReportReceiptRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT receipt_id, patient_id, ingestion_channel, source_system, filler_report_no,
               source_revision, report_status, diagnostic_report_id, diagnostic_report_version,
               service_request_id, supersedes_receipt_id, content_sha256, source_issued_at, received_at
        FROM external_report_receipt
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
        ORDER BY diagnostic_report_id ASC, diagnostic_report_version ASC, receipt_id ASC
      `).all(context.workspaceId, context.epoch, patientId),
    )
  }

  insertExternalReportReceipt(
    context: Scope,
    input: {
      readonly receiptId: string
      readonly patientId: string
      readonly ingestionChannel: ExternalReportReceiptDbRow['ingestion_channel']
      readonly sourceSystem: string
      readonly fillerReportNo: string
      readonly sourceRevision: string
      readonly reportStatus: ExternalReportReceiptDbRow['report_status']
      readonly diagnosticReportId: string
      readonly diagnosticReportVersion: number
      readonly serviceRequestId: string | null
      readonly supersedesReceiptId: string | null
      readonly contentSha256: string
      readonly sourceIssuedAt: string | null
      readonly receivedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO external_report_receipt (
        workspace_id, epoch, receipt_id, patient_id, ingestion_channel,
        source_system, filler_report_no, source_revision, report_status,
        diagnostic_report_id, diagnostic_report_version, service_request_id,
        supersedes_receipt_id, content_sha256, source_issued_at, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.receiptId,
      input.patientId,
      input.ingestionChannel,
      input.sourceSystem,
      input.fillerReportNo,
      input.sourceRevision,
      input.reportStatus,
      input.diagnosticReportId,
      input.diagnosticReportVersion,
      input.serviceRequestId,
      input.supersedesReceiptId,
      input.contentSha256,
      input.sourceIssuedAt,
      input.receivedAt,
    )
  }

  #buildExternalReportReceiptFilterClauses(
    context: Scope,
    filter: {
      readonly patientId?: string | undefined
      readonly serviceRequestId?: string | undefined
      readonly ingestionChannel?: ExternalReportReceiptDbRow['ingestion_channel'] | undefined
      readonly sourceSystem?: string | undefined
      readonly fillerReportNo?: string | undefined
      readonly orphanOnly?: boolean | undefined
      readonly includeSuperseded?: boolean | undefined
    },
  ): { readonly clauses: string[]; readonly params: unknown[] } {
    const clauses = ['r.workspace_id = ?', 'r.epoch = ?']
    const params: unknown[] = [context.workspaceId, context.epoch]
    if (filter.patientId !== undefined) {
      clauses.push('r.patient_id = ?')
      params.push(filter.patientId)
    }
    if (filter.serviceRequestId !== undefined) {
      clauses.push('r.service_request_id = ?')
      params.push(filter.serviceRequestId)
    }
    if (filter.ingestionChannel !== undefined) {
      clauses.push('r.ingestion_channel = ?')
      params.push(filter.ingestionChannel)
    }
    if (filter.sourceSystem !== undefined) {
      clauses.push('r.source_system = ?')
      params.push(filter.sourceSystem)
    }
    if (filter.fillerReportNo !== undefined) {
      clauses.push('r.filler_report_no = ?')
      params.push(filter.fillerReportNo)
    }
    if (filter.orphanOnly === true) {
      clauses.push("r.service_request_id IS NULL AND r.ingestion_channel = 'diagnostic-report-feed'")
    }
    if (filter.includeSuperseded !== true) {
      clauses.push(`NOT EXISTS (
        SELECT 1 FROM external_report_receipt AS child
        WHERE child.workspace_id = r.workspace_id
          AND child.epoch = r.epoch
          AND child.supersedes_receipt_id = r.receipt_id
      )`)
    }
    return { clauses, params }
  }

  listExternalReportReceipts(
    context: Scope,
    filter: {
      readonly patientId?: string | undefined
      readonly serviceRequestId?: string | undefined
      readonly ingestionChannel?: ExternalReportReceiptDbRow['ingestion_channel'] | undefined
      readonly sourceSystem?: string | undefined
      readonly fillerReportNo?: string | undefined
      readonly orphanOnly?: boolean | undefined
      readonly includeSuperseded?: boolean | undefined
      readonly limit?: number | undefined
      readonly offset?: number | undefined
    },
  ): ExternalReportReceiptDbRow[] {
    const { clauses, params } = this.#buildExternalReportReceiptFilterClauses(context, filter)
    const limit = Math.min(
      Math.max(1, Math.trunc(filter.limit ?? DEFAULT_EXTERNAL_REPORT_LIST_LIMIT)),
      MAX_EXTERNAL_REPORT_LIST_LIMIT,
    )
    const offset = Math.max(0, Math.trunc(filter.offset ?? 0))
    return z.array(externalReportReceiptRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT r.receipt_id, r.patient_id, r.ingestion_channel, r.source_system, r.filler_report_no,
               r.source_revision, r.report_status, r.diagnostic_report_id, r.diagnostic_report_version,
               r.service_request_id, r.supersedes_receipt_id, r.content_sha256, r.source_issued_at, r.received_at
        FROM external_report_receipt AS r
        WHERE ${clauses.join(' AND ')}
        ORDER BY r.received_at ASC, r.diagnostic_report_version ASC, r.receipt_id ASC
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset),
    )
  }

  countExternalReportReceipts(
    context: Scope,
    filter: {
      readonly patientId?: string | undefined
      readonly serviceRequestId?: string | undefined
      readonly ingestionChannel?: ExternalReportReceiptDbRow['ingestion_channel'] | undefined
      readonly sourceSystem?: string | undefined
      readonly fillerReportNo?: string | undefined
      readonly orphanOnly?: boolean | undefined
      readonly includeSuperseded?: boolean | undefined
    },
  ): number {
    const { clauses, params } = this.#buildExternalReportReceiptFilterClauses(context, filter)
    return countTotalRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS total
        FROM external_report_receipt AS r
        WHERE ${clauses.join(' AND ')}
      `).get(...params),
    ).total
  }

  countActiveOrphanExternalReportReceipts(context: Scope, patientId?: string): number {
    const clauses = [
      'r.workspace_id = ?',
      'r.epoch = ?',
      'r.service_request_id IS NULL',
      "r.ingestion_channel = 'diagnostic-report-feed'",
      `NOT EXISTS (
        SELECT 1 FROM external_report_receipt AS child
        WHERE child.workspace_id = r.workspace_id
          AND child.epoch = r.epoch
          AND child.supersedes_receipt_id = r.receipt_id
      )`,
    ]
    const params: unknown[] = [context.workspaceId, context.epoch]
    if (patientId !== undefined) {
      clauses.push('r.patient_id = ?')
      params.push(patientId)
    }
    return countTotalRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS total
        FROM external_report_receipt AS r
        WHERE ${clauses.join(' AND ')}
      `).get(...params),
    ).total
  }

  // ── Cross-Period Clinical Finding Link ────────────────────────────────────

  findClinicalFindingLinkById(
    context: Scope,
    linkId: string,
  ): ClinicalFindingLinkDbRow | undefined {
    return clinicalFindingLinkRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT link_id, patient_id, body_site_concept_code,
               earlier_observation_id, later_observation_id,
               earlier_source_ref, later_source_ref,
               decision, status, supersedes_link_id, note,
               actor_id, practitioner_id, practitioner_role_id, decided_at,
               revoked_at, revoked_by_actor_id, revoked_by_practitioner_role_id, updated_at
        FROM clinical_finding_link
        WHERE workspace_id = ? AND epoch = ? AND link_id = ?
      `).get(context.workspaceId, context.epoch, linkId),
    )
  }

  findActiveClinicalFindingLinkByPair(
    context: Scope,
    observationA: string,
    observationB: string,
  ): ClinicalFindingLinkDbRow | undefined {
    const low = observationA < observationB ? observationA : observationB
    const high = observationA < observationB ? observationB : observationA
    return clinicalFindingLinkRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT link_id, patient_id, body_site_concept_code,
               earlier_observation_id, later_observation_id,
               earlier_source_ref, later_source_ref,
               decision, status, supersedes_link_id, note,
               actor_id, practitioner_id, practitioner_role_id, decided_at,
               revoked_at, revoked_by_actor_id, revoked_by_practitioner_role_id, updated_at
        FROM clinical_finding_link
        WHERE workspace_id = ? AND epoch = ?
          AND status = 'active'
          AND min(earlier_observation_id, later_observation_id) = ?
          AND max(earlier_observation_id, later_observation_id) = ?
      `).get(context.workspaceId, context.epoch, low, high),
    )
  }

  insertClinicalFindingLink(
    context: Scope,
    input: {
      readonly linkId: string
      readonly patientId: string
      readonly bodySiteConceptCode: string
      readonly earlierObservationId: string
      readonly laterObservationId: string
      readonly earlierSourceRef: string
      readonly laterSourceRef: string
      readonly decision: ClinicalFindingLinkDbRow['decision']
      readonly status: ClinicalFindingLinkDbRow['status']
      readonly supersedesLinkId: string | null
      readonly note: string | null
      readonly actorId: string
      readonly practitionerId: string
      readonly practitionerRoleId: string
      readonly decidedAt: string
      readonly updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_finding_link (
        workspace_id, epoch, link_id, patient_id, body_site_concept_code,
        earlier_observation_id, later_observation_id,
        earlier_source_ref, later_source_ref,
        decision, status, supersedes_link_id, note,
        actor_id, practitioner_id, practitioner_role_id, decided_at,
        revoked_at, revoked_by_actor_id, revoked_by_practitioner_role_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.linkId,
      input.patientId,
      input.bodySiteConceptCode,
      input.earlierObservationId,
      input.laterObservationId,
      input.earlierSourceRef,
      input.laterSourceRef,
      input.decision,
      input.status,
      input.supersedesLinkId,
      input.note,
      input.actorId,
      input.practitionerId,
      input.practitionerRoleId,
      input.decidedAt,
      input.updatedAt,
    )
  }

  markClinicalFindingLinkSuperseded(
    context: Scope,
    input: {
      readonly linkId: string
      readonly updatedAt: string
    },
  ): number {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_finding_link
      SET status = 'superseded', updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND link_id = ? AND status = 'active'
    `).run(input.updatedAt, context.workspaceId, context.epoch, input.linkId)
    return result.changes
  }

  revokeClinicalFindingLink(
    context: Scope,
    input: {
      readonly linkId: string
      readonly revokedAt: string
      readonly revokedByActorId: string
      readonly revokedByPractitionerRoleId: string
      readonly note: string | null
      readonly updatedAt: string
    },
  ): number {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_finding_link
      SET status = 'revoked',
          revoked_at = ?,
          revoked_by_actor_id = ?,
          revoked_by_practitioner_role_id = ?,
          note = COALESCE(?, note),
          updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND link_id = ? AND status = 'active'
    `).run(
      input.revokedAt,
      input.revokedByActorId,
      input.revokedByPractitionerRoleId,
      input.note,
      input.updatedAt,
      context.workspaceId,
      context.epoch,
      input.linkId,
    )
    return result.changes
  }

  #buildClinicalFindingLinkFilterClauses(
    context: Scope,
    patientId: string,
    filter: {
      readonly status?: ClinicalFindingLinkDbRow['status'] | undefined
      readonly bodySiteConceptCode?: string | undefined
      readonly observationId?: string | undefined
    },
  ): { readonly clauses: string[]; readonly params: unknown[] } {
    const clauses = ['workspace_id = ?', 'epoch = ?', 'patient_id = ?']
    const params: unknown[] = [context.workspaceId, context.epoch, patientId]
    if (filter.status !== undefined) {
      clauses.push('status = ?')
      params.push(filter.status)
    }
    if (filter.bodySiteConceptCode !== undefined) {
      clauses.push('body_site_concept_code = ?')
      params.push(filter.bodySiteConceptCode)
    }
    if (filter.observationId !== undefined) {
      clauses.push('(earlier_observation_id = ? OR later_observation_id = ?)')
      params.push(filter.observationId, filter.observationId)
    }
    return { clauses, params }
  }

  listClinicalFindingLinks(
    context: Scope,
    patientId: string,
    filter: {
      readonly status?: ClinicalFindingLinkDbRow['status'] | undefined
      readonly bodySiteConceptCode?: string | undefined
      readonly observationId?: string | undefined
      readonly limit?: number | undefined
      readonly offset?: number | undefined
    } = {},
  ): ClinicalFindingLinkDbRow[] {
    const { clauses, params } = this.#buildClinicalFindingLinkFilterClauses(context, patientId, filter)
    const limit = Math.min(
      Math.max(1, Math.trunc(filter.limit ?? DEFAULT_EXTERNAL_REPORT_LIST_LIMIT)),
      MAX_EXTERNAL_REPORT_LIST_LIMIT,
    )
    const offset = Math.max(0, Math.trunc(filter.offset ?? 0))
    return z.array(clinicalFindingLinkRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT link_id, patient_id, body_site_concept_code,
               earlier_observation_id, later_observation_id,
               earlier_source_ref, later_source_ref,
               decision, status, supersedes_link_id, note,
               actor_id, practitioner_id, practitioner_role_id, decided_at,
               revoked_at, revoked_by_actor_id, revoked_by_practitioner_role_id, updated_at
        FROM clinical_finding_link
        WHERE ${clauses.join(' AND ')}
        ORDER BY decided_at ASC, link_id ASC
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset),
    )
  }

  countClinicalFindingLinks(
    context: Scope,
    patientId: string,
    filter: {
      readonly status?: ClinicalFindingLinkDbRow['status'] | undefined
      readonly bodySiteConceptCode?: string | undefined
      readonly observationId?: string | undefined
    } = {},
  ): number {
    const { clauses, params } = this.#buildClinicalFindingLinkFilterClauses(context, patientId, filter)
    return countTotalRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS total
        FROM clinical_finding_link
        WHERE ${clauses.join(' AND ')}
      `).get(...params),
    ).total
  }

  listEffectiveClinicalFindingLinks(
    context: Scope,
    patientId: string,
    asOf: string,
  ): ClinicalFindingLinkDbRow[] {
    const rows = z.array(clinicalFindingLinkRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT link_id, patient_id, body_site_concept_code,
               earlier_observation_id, later_observation_id,
               earlier_source_ref, later_source_ref,
               decision, status, supersedes_link_id, note,
               actor_id, practitioner_id, practitioner_role_id, decided_at,
               revoked_at, revoked_by_actor_id, revoked_by_practitioner_role_id, updated_at
        FROM clinical_finding_link
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
      `).all(context.workspaceId, context.epoch, patientId),
    )
    return rows.filter(row => isAtOrBeforeCutoff(row.decided_at, asOf) && (
      row.status === 'active'
      || row.status === 'revoked' && isAfterCutoff(row.revoked_at, asOf)
      || row.status === 'superseded' && isAfterCutoff(row.updated_at, asOf)
    )).sort((a, b) => (parseIsoTimestampMs(a.decided_at)! - parseIsoTimestampMs(b.decided_at)!)
      || (a.link_id < b.link_id ? -1 : a.link_id > b.link_id ? 1 : 0))
  }

  countActiveClinicalFindingLinks(context: Scope, patientId: string): number {
    return countTotalRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS total
        FROM clinical_finding_link
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ? AND status = 'active'
      `).get(context.workspaceId, context.epoch, patientId),
    ).total
  }
}
