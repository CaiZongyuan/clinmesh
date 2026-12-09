import {
  doctorCaseHistorySchema,
  doctorVisibleHistoryDetailSchema,
  visibleSourceClinicalSchema,
} from '@clinmesh/contracts/agent'
import type { FhirResource } from '@clinmesh/contracts/fhir'
import type { ActorContext } from '../../../kernel/index.ts'
import {
  encounterCompletionResourceSchema,
  evaluateClinicalHistoryRequirements,
  isInpatientHistoryEntry,
} from '../domain/outpatient-rules.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'

/**
 * Unified outpatient case source binding, clinical history requirement calculation,
 * and doctor-authorized patient history (visible synthetic source + local completed outpatient + inpatient).
 * Replaces `outpatient-case-source.ts`, `clinical-history-context.ts`,
 * `doctor-case-history.ts`, and `doctor-inpatient-history.ts` with zero raw cross-domain SQL.
 */
export class OutpatientCaseSourceService {
  readonly #context: OutpatientWorkflowContext

  constructor(context: OutpatientWorkflowContext) {
    this.#context = context
  }

  readClinicalHistoryContext(
    context: ActorContext,
    caseId: string,
    patient: FhirResource,
    encounter: FhirResource,
  ) {
    const row = this.#context.cases.findCaseDepartmentAndVisitDate(context, caseId)
    const departmentCode = this.#context.catalog.findOutpatientDepartmentCode(context, row.department_id) ?? null
    return evaluateClinicalHistoryRequirements({
      patient,
      encounter,
      departmentCode,
      visitDate: row.visit_date,
    })
  }

  outpatientCaseSource(context: ActorContext, caseId: string, patientId?: string) {
    return this.#context.externalContext.readOutpatientCaseSource(context, caseId, patientId)
  }

  uniquePatientCaseSource(context: ActorContext, patientId: string) {
    return this.#context.externalContext.readUniquePatientCaseSource(context, patientId)
  }

  hasActiveInpatientAdmission(context: ActorContext, patientId: string): boolean {
    return this.#context.externalContext.hasActiveInpatientAdmission(context, patientId)
  }

  doctorHistoryEntryAllowed(
    context: ActorContext,
    currentCaseId: string,
    input: { source: 'local-completed' | 'visible-source'; entryId: string },
  ): boolean {
    if (context.practitionerRoleId === undefined) return false
    const current = this.#context.cases.findCaseInScenarioRun(context, currentCaseId)
    if (current === undefined) return false
    if (!this.#context.evaluateCaseAccess(context, currentCaseId, current.patient_id).canRead) {
      return false
    }
    if (input.source === 'visible-source') {
      const sourceCaseId = this.outpatientCaseSource(context, currentCaseId, current.patient_id)?.case_id
      return sourceCaseId !== undefined
        && this.#context.externalContext.hasVisibleHistoryEntry(context.workspaceId, sourceCaseId, input.entryId)
    }
    if (isInpatientHistoryEntry(input.entryId)) {
      return this.#context.externalContext
        .listInpatientHistoryItems(context, current.patient_id)
        .some(item => item.entryId === input.entryId)
    }
    const historyCase = this.#context.cases.findCaseById(context, input.entryId)
    if (historyCase === undefined || historyCase.patient_id !== current.patient_id) return false
    if (!this.#context.evaluateCaseAccess(context, historyCase.case_id, historyCase.patient_id).canRead) {
      return false
    }
    const encounter = this.#context.fhir.readBatch(context, 'Encounter', [historyCase.encounter_id]).get(historyCase.encounter_id)
    if (encounter === undefined) return false
    const parsed = encounterCompletionResourceSchema.safeParse(encounter)
    return parsed.success && parsed.data.status === 'completed' && parsed.data.actualPeriod.end !== undefined
  }

  doctorVisibleHistory(
    context: ActorContext,
    currentCaseId: string,
    patientId: string,
    input: { page: number; pageSize: number },
  ) {
    const sourceCaseId = this.outpatientCaseSource(context, currentCaseId, patientId)?.case_id
    const history = sourceCaseId === undefined
      ? { items: [], page: input.page, pageSize: input.pageSize, total: 0 }
      : this.#context.externalContext.listVisibleHistory({
          ...input,
          caseId: sourceCaseId,
          workspaceId: context.workspaceId,
        })
    return doctorCaseHistorySchema.parse({
      ...history,
      availability: sourceCaseId === undefined ? 'no-materialization' : history.total === 0 ? 'no-data' : 'available',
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

  doctorVisibleHistoryDetail(
    context: ActorContext,
    currentCaseId: string,
    patientId: string,
    entryId: string,
  ) {
    const sourceCaseId = this.outpatientCaseSource(context, currentCaseId, patientId)?.case_id
    const detail = sourceCaseId === undefined
      ? undefined
      : this.#context.externalContext.readVisibleHistoryDetail(context.workspaceId, sourceCaseId, entryId)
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

  doctorVisibleHistoryDetails(context: ActorContext, currentCaseId: string, patientId: string) {
    const sourceCaseId = this.outpatientCaseSource(context, currentCaseId, patientId)?.case_id
    if (sourceCaseId === undefined) return []
    return this.#context.externalContext
      .listVisibleHistoryDetails(context.workspaceId, sourceCaseId)
      .map(row => doctorVisibleHistoryDetailSchema.parse({
        clinical: JSON.parse(row.resourceJson),
        clinicalDate: row.clinicalDate,
        entryId: row.sourceReference,
        missingFieldMeaning: 'not-recorded',
        resourceType: row.resourceType,
        source: 'visible-source',
        title: row.title,
      }))
  }

  inpatientHistoryItems(context: ActorContext, patientId: string) {
    return this.#context.externalContext.listInpatientHistoryItems(context, patientId)
  }

  inpatientHistoryDetail(context: ActorContext, patientId: string, entryId: string) {
    return this.#context.externalContext.readInpatientHistoryDetail(context, patientId, entryId)
  }
}
