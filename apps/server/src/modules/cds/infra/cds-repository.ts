import { clinicalFactSubjectKindSchema, type ClinicalFactSubjectKind } from '@clinmesh/contracts/clinical-fact-ledger'
import type {
  ClinicalOverrideReason,
  ClinicalQualityAlert,
  ClinicalQualityGate,
} from '@clinmesh/contracts/clinical-quality'
import {
  bedsideQuestionnaireSnapshotSchema,
  clinicalRiskAssessmentValuesSchema,
  type BedsideQuestionnaireValueInput,
  type ClinicalRiskAssessmentValues,
} from '@clinmesh/contracts/clinical-scores'
import { isAtOrBeforeCutoff } from '@clinmesh/core/as-of-cutoff'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

const riskAssessmentRowSchema = z.object({
  assessment_json: z.string().min(1),
  observation_id: z.string().min(1),
  observation_version: z.string().min(1),
  provenance_id: z.string().min(1),
  recorded_at: z.string().min(1),
  recorded_by: z.string().min(1),
  revision: z.number().int().positive(),
})

const bedsideAnswersRowSchema = z.object({
  answers_json: z.string().min(1),
  recorded_at: z.string().min(1),
  recorded_by_actor_id: z.string().min(1),
  revision: z.number().int().positive(),
}).strict()

const qualityOverrideRowSchema = z.object({
  actor_id: z.string().min(1),
  alerts_json: z.string().min(1),
  gate: z.string().min(1),
  note: z.string().min(1),
  operation: z.string().min(1),
  override_id: z.string().min(1),
  patient_id: z.string().min(1),
  practitioner_role_id: z.string().nullable(),
  reason_code: z.string().min(1),
  recorded_at: z.string().min(1),
  subject_reference: z.string().min(1),
})

export interface StoredRiskAssessmentRow {
  readonly observationId: string
  readonly observationVersion: string
  readonly provenanceId: string
  readonly recordedAt: string
  readonly recordedBy: string
  readonly revision: number
  readonly values: ClinicalRiskAssessmentValues
}

export interface StoredBedsideAnswersRow {
  readonly answers: readonly BedsideQuestionnaireValueInput[]
  readonly recordedAt: string
  readonly recordedByActorId: string
  readonly revision: number
  readonly changedCodes?: readonly string[]
  readonly riskObservationId?: string | null
  readonly riskWritten?: boolean
}

export interface InsertBedsideAnswersRow {
  readonly answers: readonly BedsideQuestionnaireValueInput[]
  readonly patientId: string
  readonly recordedAt: string
  readonly recordedByActorId: string
  readonly revision: number
  readonly subjectId: string
  readonly subjectKind: ClinicalFactSubjectKind
  readonly changedCodes?: readonly string[]
  readonly riskObservationId?: string | null
  readonly riskWritten?: boolean
}

export interface InsertRiskAssessmentRow {
  readonly caseId: string
  readonly observationId: string
  readonly observationVersion: string
  readonly provenanceId: string
  readonly recordedAt: string
  readonly recordedBy: string
  readonly revision: number
  readonly values: ClinicalRiskAssessmentValues
}

export interface InsertQualityOverrideRow {
  readonly actorId: string
  readonly alerts: readonly ClinicalQualityAlert[]
  readonly gate: ClinicalQualityGate
  readonly note: string
  readonly operation: string
  readonly overrideId: string
  readonly patientId: string
  readonly practitionerRoleId: string | null
  readonly reasonCode: ClinicalOverrideReason
  readonly recordedAt: string
  readonly subjectReference: string
}

export interface StoredQualityOverrideRow {
  readonly actorId: string
  readonly alertsJson: string
  readonly gate: string
  readonly note: string
  readonly operation: string
  readonly overrideId: string
  readonly patientId: string
  readonly practitionerRoleId: string | null
  readonly reasonCode: string
  readonly recordedAt: string
  readonly subjectReference: string
}

/**
 * Infrastructure repository owning direct SQL access exclusively for CDS tables:
 * `clinical_risk_assessment`, `bedside_questionnaire_answers`, `clinical_quality_override`,
 * and `inpatient_guideline_advice`.
 */
export class CdsRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  findLatestRiskAssessment(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
    cutoffIso?: string,
  ): StoredRiskAssessmentRow | undefined {
    const row = cutoffIso !== undefined
      ? z.array(riskAssessmentRowSchema).parse(
          this.#database.driver.prepare(`
            SELECT revision, assessment_json, observation_id, observation_version, provenance_id, recorded_at, recorded_by
            FROM clinical_risk_assessment
            WHERE workspace_id = ? AND epoch = ? AND case_id = ?
            ORDER BY revision DESC
          `).all(context.workspaceId, context.epoch, caseId),
        ).find(item => isAtOrBeforeCutoff(item.recorded_at, cutoffIso))
      : riskAssessmentRowSchema.optional().parse(
          this.#database.driver.prepare(`
            SELECT revision, assessment_json, observation_id, observation_version, provenance_id, recorded_at, recorded_by
            FROM clinical_risk_assessment
            WHERE workspace_id = ? AND epoch = ? AND case_id = ?
            ORDER BY revision DESC
            LIMIT 1
          `).get(context.workspaceId, context.epoch, caseId),
        )
    if (row === undefined) return undefined
    return {
      observationId: row.observation_id,
      observationVersion: row.observation_version,
      provenanceId: row.provenance_id,
      recordedAt: row.recorded_at,
      recordedBy: row.recorded_by,
      revision: row.revision,
      values: clinicalRiskAssessmentValuesSchema.parse(JSON.parse(row.assessment_json)),
    }
  }

  readBedsideHistory(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    subjectId: string,
    cutoffIso?: string,
  ): { risks: StoredRiskAssessmentRow[]; questionnaires: StoredBedsideAnswersRow[] } {
    const rows = z.array(z.object({
      kind: z.enum(['risk', 'questionnaire']),
      payload: z.string(),
      revision: z.number().int().positive(),
      recorded_at: z.string(),
      recorded_by: z.string(),
      observation_id: z.string().nullable(),
      observation_version: z.string().nullable(),
      provenance_id: z.string().nullable(),
    }).strict()).parse(this.#database.driver.prepare(`
      SELECT 'risk' AS kind, assessment_json AS payload, revision, recorded_at, recorded_by,
        observation_id, observation_version, provenance_id
      FROM clinical_risk_assessment WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      UNION ALL
      SELECT 'questionnaire', answers_json, revision, recorded_at, recorded_by_actor_id, NULL, NULL, NULL
      FROM bedside_questionnaire_answers WHERE workspace_id = ? AND epoch = ? AND subject_id = ?
        AND subject_kind IN ('outpatient', 'inpatient')
      ORDER BY revision ASC
    `).all(context.workspaceId, context.epoch, subjectId, context.workspaceId, context.epoch, subjectId))
    const risks: StoredRiskAssessmentRow[] = []
    const questionnaires: StoredBedsideAnswersRow[] = []
    for (const row of rows) {
      if (cutoffIso !== undefined && !isAtOrBeforeCutoff(row.recorded_at, cutoffIso)) continue
      if (row.kind === 'risk') {
        risks.push({
          observationId: z.string().min(1).parse(row.observation_id),
          observationVersion: z.string().min(1).parse(row.observation_version),
          provenanceId: z.string().min(1).parse(row.provenance_id),
          recordedAt: row.recorded_at, recordedBy: row.recorded_by, revision: row.revision,
          values: clinicalRiskAssessmentValuesSchema.parse(JSON.parse(row.payload)),
        })
      } else questionnaires.push({ ...bedsideQuestionnaireSnapshotSchema.parse(JSON.parse(row.payload)), recordedAt: row.recorded_at, recordedByActorId: row.recorded_by, revision: row.revision })
    }
    return { risks, questionnaires }
  }

  insertRiskAssessment(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: InsertRiskAssessmentRow,
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_risk_assessment (
        workspace_id, epoch, case_id, revision, assessment_json,
        observation_id, observation_version, provenance_id, recorded_at, recorded_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.revision,
      JSON.stringify(input.values),
      input.observationId,
      input.observationVersion,
      input.provenanceId,
      input.recordedAt,
      input.recordedBy,
    )
  }

  findLatestBedsideAnswers(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    subjectKind: ClinicalFactSubjectKind,
    subjectId: string,
    cutoffIso?: string,
  ): StoredBedsideAnswersRow | undefined {
    const row = cutoffIso === undefined
      ? bedsideAnswersRowSchema.optional().parse(this.#database.driver.prepare(`
          SELECT answers_json, recorded_at, recorded_by_actor_id, revision
          FROM bedside_questionnaire_answers
          WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
          ORDER BY revision DESC LIMIT 1
        `).get(context.workspaceId, context.epoch, subjectKind, subjectId))
      : z.array(bedsideAnswersRowSchema).parse(this.#database.driver.prepare(`
          SELECT answers_json, recorded_at, recorded_by_actor_id, revision
          FROM bedside_questionnaire_answers
          WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
          ORDER BY revision DESC
        `).all(context.workspaceId, context.epoch, subjectKind, subjectId))
        .find(item => isAtOrBeforeCutoff(item.recorded_at, cutoffIso))
    if (row === undefined) return undefined
    return {
      ...bedsideQuestionnaireSnapshotSchema.parse(JSON.parse(row.answers_json)),
      recordedAt: row.recorded_at,
      recordedByActorId: row.recorded_by_actor_id,
      revision: row.revision,
    }
  }

  insertBedsideAnswers(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: InsertBedsideAnswersRow,
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO bedside_questionnaire_answers (
        workspace_id, epoch, subject_kind, subject_id, patient_id, revision,
        answers_json, recorded_by_actor_id, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.subjectKind,
      input.subjectId,
      input.patientId,
      input.revision,
      JSON.stringify(input.changedCodes === undefined ? input.answers : {
        answers: input.answers, changedCodes: input.changedCodes, riskObservationId: input.riskObservationId ?? null, riskWritten: input.riskWritten ?? false,
      }),
      input.recordedByActorId,
      input.recordedAt,
    )
  }

  insertQualityOverride(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: InsertQualityOverrideRow,
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_quality_override (
        workspace_id, epoch, override_id, gate, operation, subject_reference, patient_id, alerts_json,
        reason_code, note, actor_id, practitioner_role_id, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.overrideId,
      input.gate,
      input.operation,
      input.subjectReference,
      input.patientId,
      JSON.stringify(input.alerts),
      input.reasonCode,
      input.note,
      input.actorId,
      input.practitionerRoleId,
      input.recordedAt,
    )
  }

  listQualityOverrides(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    subjectReference: string,
    gate?: ClinicalQualityGate,
  ): StoredQualityOverrideRow[] {
    const rows = qualityOverrideRowSchema.array().parse(
      gate === undefined
        ? this.#database.driver.prepare(`
            SELECT override_id, gate, operation, subject_reference, patient_id, alerts_json,
              reason_code, note, actor_id, practitioner_role_id, recorded_at
            FROM clinical_quality_override
            WHERE workspace_id = ? AND epoch = ? AND subject_reference = ?
            ORDER BY recorded_at ASC, override_id ASC
          `).all(context.workspaceId, context.epoch, subjectReference)
        : this.#database.driver.prepare(`
            SELECT override_id, gate, operation, subject_reference, patient_id, alerts_json,
              reason_code, note, actor_id, practitioner_role_id, recorded_at
            FROM clinical_quality_override
            WHERE workspace_id = ? AND epoch = ? AND subject_reference = ? AND gate = ?
            ORDER BY recorded_at ASC, override_id ASC
          `).all(context.workspaceId, context.epoch, subjectReference, gate),
    )
    return rows.map(row => ({
      actorId: row.actor_id,
      alertsJson: row.alerts_json,
      gate: row.gate,
      note: row.note,
      operation: row.operation,
      overrideId: row.override_id,
      patientId: row.patient_id,
      practitionerRoleId: row.practitioner_role_id,
      reasonCode: row.reason_code,
      recordedAt: row.recorded_at,
      subjectReference: row.subject_reference,
    }))
  }

  countInpatientGuidelineAdvice(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): number {
    const row = z.object({ count: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count
        FROM inpatient_guideline_advice
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
      `).get(context.workspaceId, context.epoch, admissionId),
    )
    return row.count
  }

  listPromptPackVersions(context: RepositoryContext, kind: 'outpatient' | 'inpatient', id: string, packId: string) {
    return this.#database.driver.prepare(`
      SELECT DISTINCT pack_version, created_as_of FROM clinical_prompt_card_snapshot WHERE workspace_id=? AND epoch=?
        AND subject_kind=? AND subject_id=? AND pack_id=? AND pack_version IS NOT NULL ORDER BY pack_version
    `).all(context.workspaceId, context.epoch, kind, id, packId).map(raw => {
      const row = z.object({ pack_version: z.string().min(1), created_as_of: z.iso.datetime({ offset: true }) }).parse(raw)
      return { version: row.pack_version, asOf: row.created_as_of }
    })
  }

  listClinicalRiskAssessmentsByCaseIds(
    context: RepositoryContext,
    caseIds: readonly string[],
  ): Array<{
    assessment_json: string
    case_id: string
    observation_id: string
    observation_version: string
    recorded_at: string
    revision: number
  }> {
    const unique = [...new Set(caseIds)]
    if (unique.length === 0) return []
    const placeholders = unique.map(() => '?').join(', ')
    return z.array(z.object({
      assessment_json: z.string().min(1),
      case_id: z.string().min(1),
      observation_id: z.string().min(1),
      observation_version: z.string().min(1),
      recorded_at: z.string().min(1),
      revision: z.number().int().positive(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT case_id, revision, assessment_json, observation_id, observation_version, recorded_at
        FROM clinical_risk_assessment
        WHERE workspace_id = ? AND epoch = ? AND case_id IN (${placeholders})
        ORDER BY case_id ASC, revision ASC
      `).all(context.workspaceId, context.epoch, ...unique),
    )
  }

  listPatientBedsideQuestionnaireAnswers(
    context: RepositoryContext,
    patientId: string,
  ): Array<{
    answers_json: string
    recorded_at: string
    revision: number
    subject_id: string
    subject_kind: ClinicalFactSubjectKind
  }> {
    return z.array(z.object({
      answers_json: z.string().min(1),
      recorded_at: z.string().min(1),
      revision: z.number().int().positive(),
      subject_id: z.string().min(1),
      subject_kind: clinicalFactSubjectKindSchema,
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT subject_kind, subject_id, revision, answers_json, recorded_at
        FROM bedside_questionnaire_answers
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
        ORDER BY subject_kind ASC, subject_id ASC, revision ASC
      `).all(context.workspaceId, context.epoch, patientId),
    )
  }
}
