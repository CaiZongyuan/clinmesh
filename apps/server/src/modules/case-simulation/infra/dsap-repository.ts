import { clinicalFactVerificationDecisionSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

const countTotalRowSchema = z.object({ total: z.number().int().nonnegative() }).strict()
const countCntRowSchema = z.object({ cnt: z.number().int().nonnegative() }).strict()

// ── Clinical Fact Ledger & Visible History Schemas ──────────────────────────

const clinicalFactVerificationRowSchema = z.object({
  verification_id: z.string().min(1),
  subject_kind: z.enum(['outpatient', 'inpatient']),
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

const visibleHistoryWithResourceRowSchema = z.object({
  sequence: z.number().int(),
  source_reference: z.string().min(1),
  resource_type: z.string().min(1),
  clinical_date: z.string().min(1),
  title: z.string().min(1),
  resource_json: z.string().min(1),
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

// ── Disease Pack Runtime & Exam Schemas ─────────────────────────────────────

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

// ── Clinical Prompt Card Schemas ────────────────────────────────────────────

const promptCardSnapshotRowSchema = z.object({
  based_on_fact_versions_json: z.string(),
  card_id: z.string(),
  card_json: z.string(),
  created_as_of: z.string(),
  created_at: z.string(),
  delivery_mode: z.enum(['display']),
  encounter_id: z.string(),
  knowledge_snapshot_version: z.string().nullable(),
  pack_id: z.string().nullable(),
  pack_version: z.string().nullable(),
  timing: z.string(),
}).strict()

const promptCardDismissalRowSchema = z.object({
  actor_id: z.string(),
  audit_id: z.string(),
  card_id: z.string(),
  dismissed_at: z.string(),
  note: z.string(),
  pack_id: z.string().nullable(),
  reason_code: z.enum([
    'documented-contraindication',
    'external-result-verified',
    'result-pending-follow-up',
    'patient-informed-refusal',
    'clinical-judgement',
    'emergency-care',
  ]),
}).strict()

export type ClinicalFactVerificationDbRow = z.infer<typeof clinicalFactVerificationRowSchema>
export type EligibleIngestedRecordRow = z.infer<typeof eligibleIngestedRecordRowSchema>
export type VisibleHistoryWithResourceRow = z.infer<typeof visibleHistoryWithResourceRowSchema>
export type LocalIngestionBatchRow = z.infer<typeof localIngestionBatchRowSchema>
export type LocalIngestionQuarantineRow = z.infer<typeof localIngestionQuarantineRowSchema>
export type LinkedExternalIdRow = z.infer<typeof linkedExternalIdRowSchema>
export type LocalIngestionRecordSubjectRow = z.infer<typeof localIngestionRecordSubjectRowSchema>
export type LocalIngestionRecordProjectRow = z.infer<typeof localIngestionRecordProjectRowSchema>
export type DiseasePackOverrideRow = z.infer<typeof diseasePackOverrideRowSchema>
export type DiseasePackExitStateRow = z.infer<typeof diseasePackExitStateRowSchema>
export type PersistedPackActivationRow = z.infer<typeof persistedPackActivationRowSchema>
export type PromptCardSnapshotRow = z.infer<typeof promptCardSnapshotRowSchema>
export type PromptCardDismissalRow = z.infer<typeof promptCardDismissalRowSchema>

/**
 * Infrastructure SQLite repository strictly scoped to `case-simulation`-owned
 * DSAP tables (`clinical_fact_verification`, `local_ingestion_*`,
 * `disease_pack_*`, `clinical_prompt_*`, and `synthetic_case_visible_*`).
 * Never queries kernel (`fhir_*`, `audit_log`, `scenario_run`) or L1/L2 tables.
 */
export class DsapRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  isInTransaction(): boolean {
    return this.#database.driver.inTransaction
  }

  // ── Clinical Fact Verification & Visible History ──────────────────────────

  insertClinicalFactVerification(
    context: Scope,
    input: {
      readonly verificationId: string
      readonly subjectKind: 'outpatient' | 'inpatient'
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

  listClinicalFactVerifications(context: Scope, patientId: string): ClinicalFactVerificationDbRow[] {
    return z.array(clinicalFactVerificationRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT verification_id, subject_kind, subject_id, patient_id, fact_id, item_code,
          source_reference, source_version, decision, note, actor_id, practitioner_id,
          practitioner_role_id, verified_at
        FROM clinical_fact_verification
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
        ORDER BY verified_at ASC, verification_id ASC
      `).all(context.workspaceId, context.epoch, patientId),
    )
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

  listVisibleHistoryWithResources(workspaceId: string, sourceCaseId: string): VisibleHistoryWithResourceRow[] {
    return z.array(visibleHistoryWithResourceRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT vh.sequence, vh.source_reference, vh.resource_type, vh.clinical_date, vh.title, vr.resource_json
        FROM synthetic_case_visible_history AS vh
        JOIN synthetic_case_visible_resource AS vr
          ON vr.workspace_id = vh.workspace_id
         AND vr.case_id = vh.case_id
         AND vr.source_reference = vh.source_reference
        WHERE vh.workspace_id = ? AND vh.case_id = ?
        ORDER BY vh.sequence ASC
      `).all(workspaceId, sourceCaseId),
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

  // ── Clinical Prompt Card Snapshots, Dismissals & Safety Block Audit ───────

  listPromptCardSnapshotsBySubject(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
  ): PromptCardSnapshotRow[] {
    return z.array(promptCardSnapshotRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT based_on_fact_versions_json, card_id, card_json, created_as_of, created_at,
               delivery_mode, encounter_id, knowledge_snapshot_version, pack_id, pack_version, timing
        FROM clinical_prompt_card_snapshot
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
      `).all(context.workspaceId, context.epoch, subjectKind, subjectId),
    )
  }

  listPromptCardSnapshotsBySubjectAndTiming(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    timing: string,
  ): PromptCardSnapshotRow[] {
    return z.array(promptCardSnapshotRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT based_on_fact_versions_json, card_id, card_json, created_as_of, created_at,
               delivery_mode, encounter_id, knowledge_snapshot_version, pack_id, pack_version, timing
        FROM clinical_prompt_card_snapshot
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND timing = ?
      `).all(context.workspaceId, context.epoch, subjectKind, subjectId, timing),
    )
  }

  findLatestPromptCardSnapshotByCardId(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    cardId: string,
  ): PromptCardSnapshotRow | undefined {
    return promptCardSnapshotRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT based_on_fact_versions_json, card_id, card_json, created_as_of, created_at,
               delivery_mode, encounter_id, knowledge_snapshot_version, pack_id, pack_version, timing
        FROM clinical_prompt_card_snapshot
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND card_id = ?
        ORDER BY created_at DESC LIMIT 1
      `).get(context.workspaceId, context.epoch, subjectKind, subjectId, cardId),
    )
  }

  updatePromptCardSnapshotJson(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly encounterId: string
      readonly cardId: string
      readonly cardJson: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE clinical_prompt_card_snapshot
      SET card_json = ?
      WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND encounter_id = ? AND card_id = ?
    `).run(
      input.cardJson,
      context.workspaceId,
      context.epoch,
      input.subjectKind,
      input.subjectId,
      input.encounterId,
      input.cardId,
    )
  }

  upsertPromptCardSnapshots(
    context: Scope,
    entries: ReadonlyArray<{
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly encounterId: string
      readonly cardId: string
      readonly timing: string
      readonly packId: string | null
      readonly packVersion: string | null
      readonly knowledgeSnapshotVersion: string | null
      readonly deliveryMode: 'display'
      readonly basedOnFactVersionsJson: string
      readonly cardJson: string
      readonly createdAt: string
      readonly createdAsOf: string
    }>,
  ): void {
    if (entries.length === 0) return
    const stmt = this.#database.driver.prepare(`
      INSERT INTO clinical_prompt_card_snapshot (
        workspace_id, epoch, subject_kind, subject_id, encounter_id, card_id,
        timing, pack_id, pack_version, knowledge_snapshot_version, delivery_mode,
        based_on_fact_versions_json, card_json, created_at, created_as_of
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, epoch, subject_kind, subject_id, encounter_id, card_id) DO UPDATE SET
        timing = excluded.timing,
        pack_id = excluded.pack_id,
        pack_version = excluded.pack_version,
        knowledge_snapshot_version = excluded.knowledge_snapshot_version,
        delivery_mode = excluded.delivery_mode,
        based_on_fact_versions_json = excluded.based_on_fact_versions_json,
        card_json = excluded.card_json,
        created_as_of = excluded.created_as_of
    `)
    for (const entry of entries) {
      stmt.run(
        context.workspaceId,
        context.epoch,
        entry.subjectKind,
        entry.subjectId,
        entry.encounterId,
        entry.cardId,
        entry.timing,
        entry.packId,
        entry.packVersion,
        entry.knowledgeSnapshotVersion,
        entry.deliveryMode,
        entry.basedOnFactVersionsJson,
        entry.cardJson,
        entry.createdAt,
        entry.createdAsOf,
      )
    }
  }

  countPromptSafetyBlockAudits(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    cutoffIso?: string,
  ): number {
    return countCntRowSchema.parse(
      cutoffIso !== undefined
        ? this.#database.driver.prepare(`
            SELECT COUNT(*) AS cnt FROM clinical_prompt_safety_block_audit
            WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
              AND julianday(blocked_at) <= julianday(?)
          `).get(context.workspaceId, context.epoch, subjectKind, subjectId, cutoffIso)
        : this.#database.driver.prepare(`
            SELECT COUNT(*) AS cnt FROM clinical_prompt_safety_block_audit
            WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
          `).get(context.workspaceId, context.epoch, subjectKind, subjectId),
    ).cnt
  }

  findPromptSafetyBlockAuditId(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly timing: string
      readonly blockReason: string
      readonly cardSummary: string
      readonly detailJson: string
    },
  ): string | undefined {
    return z.object({ audit_id: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT audit_id FROM clinical_prompt_safety_block_audit
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
          AND timing = ? AND block_reason = ? AND card_summary = ? AND detail_json = ?
        ORDER BY blocked_at DESC LIMIT 1
      `).get(
        context.workspaceId,
        context.epoch,
        input.subjectKind,
        input.subjectId,
        input.timing,
        input.blockReason,
        input.cardSummary,
        input.detailJson,
      ),
    )?.audit_id
  }

  insertPromptSafetyBlockAudit(
    context: Scope,
    input: {
      readonly auditId: string
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly blockedAt: string
      readonly timing: string
      readonly packId: string | null
      readonly blockReason: string
      readonly cardSummary: string
      readonly detailJson: string
      readonly actorId: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_prompt_safety_block_audit (
        workspace_id, epoch, audit_id, subject_kind, subject_id, blocked_at,
        timing, pack_id, block_reason, card_summary, detail_json, actor_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.auditId,
      input.subjectKind,
      input.subjectId,
      input.blockedAt,
      input.timing,
      input.packId,
      input.blockReason,
      input.cardSummary,
      input.detailJson,
      input.actorId,
    )
  }

  listPromptCardDismissals(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
  ): PromptCardDismissalRow[] {
    return z.array(promptCardDismissalRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT actor_id, audit_id, card_id, dismissed_at, note, pack_id, reason_code
        FROM clinical_prompt_card_dismissal
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
      `).all(context.workspaceId, context.epoch, subjectKind, subjectId),
    )
  }

  findPromptCardDismissalAuditId(
    context: Scope,
    subjectKind: 'outpatient' | 'inpatient',
    subjectId: string,
    cardId: string,
  ): string | undefined {
    return z.object({ audit_id: z.string().min(1) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT audit_id FROM clinical_prompt_card_dismissal
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND card_id = ?
      `).get(context.workspaceId, context.epoch, subjectKind, subjectId, cardId),
    )?.audit_id
  }

  insertPromptCardDismissalIfAbsent(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly cardId: string
      readonly packId: string | null
      readonly reasonCode: PromptCardDismissalRow['reason_code']
      readonly note: string
      readonly actorId: string
      readonly dismissedAt: string
      readonly auditId: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      INSERT OR IGNORE INTO clinical_prompt_card_dismissal (
        workspace_id, epoch, subject_kind, subject_id, card_id, pack_id,
        reason_code, note, actor_id, dismissed_at, audit_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.subjectKind,
      input.subjectId,
      input.cardId,
      input.packId,
      input.reasonCode,
      input.note,
      input.actorId,
      input.dismissedAt,
      input.auditId,
    )
    return result.changes === 1
  }

  updatePromptCardDismissalOptimistic(
    context: Scope,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly cardId: string
      readonly packId: string | null
      readonly reasonCode: PromptCardDismissalRow['reason_code']
      readonly note: string
      readonly actorId: string
      readonly dismissedAt: string
      readonly auditId: string
      readonly expectedAuditId: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE clinical_prompt_card_dismissal
      SET pack_id = ?,
          reason_code = ?,
          note = ?,
          actor_id = ?,
          dismissed_at = ?,
          audit_id = ?
      WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ? AND card_id = ? AND audit_id = ?
    `).run(
      input.packId,
      input.reasonCode,
      input.note,
      input.actorId,
      input.dismissedAt,
      input.auditId,
      context.workspaceId,
      context.epoch,
      input.subjectKind,
      input.subjectId,
      input.cardId,
      input.expectedAuditId,
    )
    return result.changes === 1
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
}
