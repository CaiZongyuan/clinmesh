import { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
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
}
