import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { ActorContext } from '../kernel/index.ts'
import { isInpatientHistoryEntry } from '../modules/outpatient/index.ts'
import { createOutpatientExternalContextAdapter } from './outpatient-context-adapter.ts'

export { isInpatientHistoryEntry }

export function inpatientHistoryItems(
  database: ClinMeshDatabase,
  context: ActorContext,
  patientId: string,
) {
  return createOutpatientExternalContextAdapter(database).listInpatientHistoryItems(context, patientId)
}

export function inpatientHistoryDetail(
  database: ClinMeshDatabase,
  context: ActorContext,
  patientId: string,
  entryId: string,
) {
  return createOutpatientExternalContextAdapter(database).readInpatientHistoryDetail(
    context,
    patientId,
    entryId,
  )
}
