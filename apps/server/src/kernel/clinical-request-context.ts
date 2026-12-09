import { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { SqlPredicate, SubjectSqlColumnRefs } from './fhir-access.ts'
import type { RepositoryContext } from './unit-of-work.ts'

export type ClinicalRequestContextScope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

const clinicalRequestContextRowSchema = z.object({
  admission_id: z.string().min(1).nullable(),
  case_id: z.string().min(1),
  encounter_id: z.string().min(1),
  outpatient_case_id: z.string().min(1).nullable(),
  patient_id: z.string().min(1),
}).strict()

export type ClinicalRequestContextRecord = z.infer<typeof clinicalRequestContextRowSchema>

/**
 * Kernel-owned SQLite repository for `clinical_request_context`, providing shared
 * subject/encounter anchor lookups and registration for diagnostics, billing, and CDS.
 */
export class ClinicalRequestContextRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  insertOutpatientRequestContext(
    context: ClinicalRequestContextScope,
    input: { readonly caseId: string; readonly patientId: string; readonly encounterId: string },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_request_context (
        workspace_id, epoch, case_id, outpatient_case_id, patient_id, encounter_id
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(context.workspaceId, context.epoch, input.caseId, input.caseId, input.patientId, input.encounterId)
  }

  insertInpatientRequestContext(
    context: ClinicalRequestContextScope,
    input: { readonly admissionId: string; readonly patientId: string },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO clinical_request_context (
        workspace_id, epoch, case_id, admission_id, patient_id, encounter_id
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(context.workspaceId, context.epoch, input.admissionId, input.admissionId, input.patientId, input.admissionId)
  }

  findByCaseId(
    context: ClinicalRequestContextScope,
    caseId: string,
  ): ClinicalRequestContextRecord | undefined {
    return clinicalRequestContextRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, outpatient_case_id, admission_id, patient_id, encounter_id
        FROM clinical_request_context
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  findByEncounterId(
    context: ClinicalRequestContextScope,
    encounterId: string,
  ): ClinicalRequestContextRecord | undefined {
    return clinicalRequestContextRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, outpatient_case_id, admission_id, patient_id, encounter_id
        FROM clinical_request_context
        WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?
      `).get(context.workspaceId, context.epoch, encounterId),
    )
  }

  listCaseIdsByPatientId(
    context: ClinicalRequestContextScope,
    patientId: string,
  ): string[] {
    return z.array(z.object({ case_id: z.string().min(1) }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT DISTINCT case_id
        FROM clinical_request_context
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
      `).all(context.workspaceId, context.epoch, patientId),
    ).map(row => row.case_id)
  }

  listSubjectsByPatientId(
    context: ClinicalRequestContextScope,
    patientId: string,
  ): Array<{ readonly subjectKind: 'outpatient' | 'inpatient'; readonly subjectId: string; readonly encounterId: string }> {
    const rows = z.array(clinicalRequestContextRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT case_id, outpatient_case_id, admission_id, patient_id, encounter_id
        FROM clinical_request_context
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
      `).all(context.workspaceId, context.epoch, patientId),
    )
    return rows.map(row => ({
      subjectKind: row.outpatient_case_id !== null ? 'outpatient' : 'inpatient',
      subjectId: row.outpatient_case_id ?? row.admission_id!,
      encounterId: row.encounter_id,
    }))
  }
}

/**
 * 在内核侧经 `clinical_request_context` 将就诊编号下推桥接到主体级访问谓词，
 * 供住院证列表等需要按 `encounter_id` 关联门诊病例照护团队的查询直接下推到 SQL。
 */
export function buildEncounterToOutpatientSubjectSqlPredicate(
  refs: {
    readonly workspaceIdExpr: string
    readonly epochExpr: string
    readonly encounterIdExpr: string
  },
  buildSubjectPredicate: (subjectRefs: SubjectSqlColumnRefs) => SqlPredicate,
): SqlPredicate {
  const inner = buildSubjectPredicate({
    workspaceIdExpr: 'crc.workspace_id',
    epochExpr: 'crc.epoch',
    subjectIdExpr: 'crc.outpatient_case_id',
    patientIdExpr: 'crc.patient_id',
  })
  if (inner.sql.trim() === '1 = 0') {
    return { sql: '1 = 0', params: [] }
  }
  return {
    sql: `EXISTS (
      SELECT 1
      FROM clinical_request_context AS crc
      WHERE crc.workspace_id = ${refs.workspaceIdExpr}
        AND crc.epoch = ${refs.epochExpr}
        AND crc.encounter_id = ${refs.encounterIdExpr}
        AND crc.outpatient_case_id IS NOT NULL
        AND (${inner.sql})
    )`,
    params: inner.params,
  }
}

/**
 * 在内核侧经 `clinical_request_context` 将患者编号下推桥接到主体级任务贡献谓词。
 */
export function buildPatientToSubjectTaskSqlPredicate(
  refs: {
    readonly workspaceIdExpr: string
    readonly epochExpr: string
    readonly patientIdExpr: string
  },
  subjectKind: 'outpatient' | 'inpatient',
  buildSubjectPredicate: (subjectRefs: SubjectSqlColumnRefs) => SqlPredicate,
): SqlPredicate {
  const column = subjectKind === 'outpatient' ? 'crc.outpatient_case_id' : 'crc.admission_id'
  const inner = buildSubjectPredicate({
    workspaceIdExpr: 'crc.workspace_id',
    epochExpr: 'crc.epoch',
    subjectIdExpr: column,
    patientIdExpr: 'crc.patient_id',
  })
  if (inner.sql.trim() === '1 = 0') {
    return { sql: '1 = 0', params: [] }
  }
  return {
    sql: `EXISTS (
      SELECT 1
      FROM clinical_request_context AS crc
      WHERE crc.workspace_id = ${refs.workspaceIdExpr}
        AND crc.epoch = ${refs.epochExpr}
        AND crc.patient_id = ${refs.patientIdExpr}
        AND ${column} IS NOT NULL
        AND (${inner.sql})
    )`,
    params: inner.params,
  }
}
