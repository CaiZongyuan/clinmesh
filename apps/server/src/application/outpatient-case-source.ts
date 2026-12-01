import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { ActorContext, RepositoryContext } from '../kernel/index.ts'
import { createOutpatientExternalContextAdapter } from './outpatient-context-adapter.ts'

export function outpatientCaseSource(
  database: ClinMeshDatabase,
  context: ActorContext,
  caseId: string,
  patientId?: string,
) {
  return createOutpatientExternalContextAdapter(database).readOutpatientCaseSource(
    context,
    caseId,
    patientId,
  )
}

export function hasActiveInpatientAdmission(
  database: ClinMeshDatabase,
  context: RepositoryContext,
  patientId: string,
) {
  return createOutpatientExternalContextAdapter(database).hasActiveInpatientAdmission(
    context,
    patientId,
  )
}

export function uniquePatientCaseSource(
  database: ClinMeshDatabase,
  context: RepositoryContext,
  patientId: string,
) {
  return createOutpatientExternalContextAdapter(database).readUniquePatientCaseSource(
    context,
    patientId,
  )
}
