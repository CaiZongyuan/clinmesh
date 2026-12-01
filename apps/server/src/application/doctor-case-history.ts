import {
  doctorCaseHistorySchema,
  doctorVisibleHistoryDetailSchema,
  visibleSourceClinicalSchema,
} from '@clinmesh/contracts/agent'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import type { ActorContext } from '../kernel/index.ts'
import {
  OutpatientCaseRepository,
  WorkflowError,
  encounterCompletionResourceSchema,
  isInpatientHistoryEntry,
} from '../modules/outpatient/index.ts'
import { createOutpatientExternalContextAdapter } from './outpatient-context-adapter.ts'

export function doctorHistoryEntryAllowed(
  database: ClinMeshDatabase,
  context: ActorContext,
  currentCaseId: string,
  input: { source: 'local-completed' | 'visible-source'; entryId: string },
): boolean {
  if (context.practitionerRoleId === undefined) return false
  const cases = new OutpatientCaseRepository(database)
  const external = createOutpatientExternalContextAdapter(database)
  const current = cases.findResponsibleCasePatient(
    context,
    currentCaseId,
    context.practitionerRoleId,
  )
  if (current === undefined) return false
  if (input.source === 'visible-source') {
    const source = external.readOutpatientCaseSource(context, currentCaseId, current.patient_id)
    return source !== undefined && external.hasVisibleHistoryEntry(
      context.workspaceId,
      source.case_id,
      input.entryId,
    )
  }
  if (isInpatientHistoryEntry(input.entryId)) {
    return external.listInpatientHistoryItems(context, current.patient_id)
      .some(item => item.entryId === input.entryId)
  }
  const historyCase = cases.findResponsibleCaseByIdAndPatient(
    context,
    input.entryId,
    current.patient_id,
    context.practitionerRoleId,
  )
  if (historyCase === undefined) return false
  const encounter = new FhirRepository(database).readBatch(context, 'Encounter', [historyCase.encounter_id]).get(historyCase.encounter_id)
  if (encounter === undefined) return false
  const parsed = encounterCompletionResourceSchema.safeParse(encounter)
  return parsed.success && parsed.data.status === 'completed' && parsed.data.actualPeriod?.end !== undefined
}

export function doctorVisibleHistory(
  database: ClinMeshDatabase,
  context: ActorContext,
  currentCaseId: string,
  patientId: string,
  input: { page: number; pageSize: number },
) {
  const external = createOutpatientExternalContextAdapter(database)
  const caseId = external.readOutpatientCaseSource(context, currentCaseId, patientId)?.case_id
  const history = caseId === undefined
    ? { items: [], page: input.page, pageSize: input.pageSize, total: 0 }
    : external.listVisibleHistory({ ...input, caseId, workspaceId: context.workspaceId })
  return doctorCaseHistorySchema.parse({
    ...history,
    availability: caseId === undefined ? 'no-materialization' : history.total === 0 ? 'no-data' : 'available',
    coverage: 'materialized-visible-history',
    items: history.items.map(item => ({
      clinicalDate: item.clinicalDate,
      entryId: item.sourceReference,
      resourceType: item.resourceType,
      source: 'visible-source',
      title: item.title,
    })),
    source: 'visible-source',
  })
}

export function doctorVisibleHistoryDetail(
  database: ClinMeshDatabase,
  context: ActorContext,
  currentCaseId: string,
  patientId: string,
  entryId: string,
) {
  const external = createOutpatientExternalContextAdapter(database)
  const caseId = external.readOutpatientCaseSource(context, currentCaseId, patientId)?.case_id
  const detail = caseId === undefined
    ? undefined
    : external.readVisibleHistoryDetail(context.workspaceId, caseId, entryId)
  if (detail === undefined) {
    throw new WorkflowError('WORKFLOW_CONFLICT', 'The authorized history entry was not found')
  }
  return doctorVisibleHistoryDetailSchema.parse({
    clinical: visibleSourceClinicalSchema.parse(detail.resource),
    clinicalDate: detail.clinicalDate,
    entryId,
    missingFieldMeaning: 'not-recorded',
    resourceType: detail.resourceType,
    source: 'visible-source',
    title: detail.title,
  })
}

export function doctorVisibleHistoryDetails(
  database: ClinMeshDatabase,
  context: ActorContext,
  currentCaseId: string,
  patientId: string,
) {
  const external = createOutpatientExternalContextAdapter(database)
  const caseId = external.readOutpatientCaseSource(context, currentCaseId, patientId)?.case_id
  if (caseId === undefined) return []
  return external.listVisibleHistoryDetails(context.workspaceId, caseId).map(row => (
    doctorVisibleHistoryDetailSchema.parse({
      clinical: JSON.parse(row.resourceJson),
      clinicalDate: row.clinicalDate,
      entryId: row.sourceReference,
      missingFieldMeaning: 'not-recorded',
      resourceType: row.resourceType,
      source: 'visible-source',
      title: row.title,
    })
  ))
}
