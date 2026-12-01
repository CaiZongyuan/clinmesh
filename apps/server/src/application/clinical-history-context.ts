import type { FhirResource } from '@clinmesh/contracts/fhir'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { ActorContext } from '../kernel/index.ts'
import { HospitalCatalogRepository } from '../modules/hospital-catalog/index.ts'
import {
  OutpatientCaseRepository,
  clinicalVisitKindSystem,
  clinicalVisitTypes,
  evaluateClinicalHistoryRequirements,
} from '../modules/outpatient/index.ts'

export { clinicalVisitKindSystem, clinicalVisitTypes }

export function readClinicalHistoryContext(
  database: ClinMeshDatabase,
  context: ActorContext,
  caseId: string,
  patient: FhirResource,
  encounter: FhirResource,
) {
  const cases = new OutpatientCaseRepository(database)
  const catalog = new HospitalCatalogRepository(database)
  const visitInfo = cases.findCaseDepartmentAndVisitDate(context, caseId)
  const departmentCode = catalog.findOutpatientDepartmentCode(
    context.workspaceId,
    context.epoch,
    visitInfo.department_id,
  ) ?? null
  return evaluateClinicalHistoryRequirements({
    patient,
    encounter,
    visitDate: visitInfo.visit_date,
    departmentCode,
  })
}
