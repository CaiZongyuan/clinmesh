import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { RepositoryContext } from '../infrastructure/sqlite/fhir-repository.ts'
import { InpatientAdmissionRepository } from '../modules/inpatient/index.ts'
import { WorkflowError } from './workflow-error.ts'

/** 只守真实写点，允许门诊case及所有只读入口；旧receipt在Command授权前已返回。 */
export function assertInpatientRecordWritable(
  database: ClinMeshDatabase,
  context: RepositoryContext,
  admissionId: string,
): void {
  const status = new InpatientAdmissionRepository(database).findAdmissionRecordStatus(context, admissionId)
  if (status === 'archived') {
    throw new WorkflowError('INPATIENT_RECORD_ARCHIVED', '病案已归档，只读可查')
  }
}
