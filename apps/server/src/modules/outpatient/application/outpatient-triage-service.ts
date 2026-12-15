import { triageResponseSchema } from '@clinmesh/contracts/his'
import { v7 as uuidv7 } from 'uuid'
import {
  provenanceAgents,
  type ActorContext,
  type CommandResponse,
} from '../../../kernel/index.ts'
import { buildVitalObservationComponents } from '../../cds/ports.ts'
import {
  patientSummary,
  triageRecordContentSchema,
} from '../domain/outpatient-rules.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import {
  OUTPATIENT_TRIAGE_RECORDED_EVENT,
  type OutpatientTriageRecordedPayload,
} from '../ports.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'
import type { PrevisitService } from './previsit-service.ts'

/**
 * Outpatient triage queue & vital signs recording use-cases.
 */
export class OutpatientTriageService {
  readonly #context: OutpatientWorkflowContext
  readonly #previsit: PrevisitService | undefined

  constructor(context: OutpatientWorkflowContext, previsit?: PrevisitService) {
    this.#context = context
    this.#previsit = previsit
  }

  triageQueue(
    context: ActorContext,
    pageSize: number,
    status: 'completed' | 'exception' | 'pending' = 'pending',
    page = 1,
  ) {
    this.#context.assertRole(context, ['triage-nurse'])
    if (status === 'exception') return { items: [], page, pageSize, total: 0 }
    const { total, rows } = this.#context.cases.listTriageQueuePage(context, status, page, pageSize)
    const patients = this.#context.fhir.readBatch(context, 'Patient', rows.map(row => row.patient_id))
    const locations = this.#context.fhir.readBatch(context, 'Location', rows.map(row => row.location_id))
    const encounterVersions = this.#context.fhir.readVersionIdsBatch(context, 'Encounter', rows.map(row => row.encounter_id))
    const taskVersions = this.#context.fhir.readVersionIdsBatch(context, 'Task', rows.map(row => row.initial_task_id))
    const departments = this.#context.catalog.listOutpatientItemsByKindAndIds(
      context,
      'department',
      rows.map(row => row.department_id),
    )
    const visitTypes = this.#context.catalog.listOutpatientItemsByKindAndIds(
      context,
      'visit-type',
      rows.map(row => row.visit_type_id),
    )
    const previsitBadges = this.#previsit?.queueBadgesByRegistrationIds(
      context,
      rows.map(row => row.registration_id),
    )
    return {
      items: rows.flatMap(row => {
        const patientResource = patients.get(row.patient_id)
        const location = locations.get(row.location_id)
        const encounterVersion = encounterVersions.get(row.encounter_id)
        const taskVersion = taskVersions.get(row.initial_task_id)
        const department = departments.get(row.department_id)
        const visitType = visitTypes.get(row.visit_type_id)
        if (
          patientResource === undefined
          || location === undefined
          || encounterVersion === undefined
          || taskVersion === undefined
          || department === undefined
          || visitType === undefined
        ) {
          return []
        }
        const patient = patientSummary(patientResource)
        const locationNameZh = typeof location.name === 'string' ? location.name : row.location_id
        const locationAliases = Array.isArray(location.alias) ? location.alias : []
        const locationNameEn = locationAliases.find((alias): alias is string => typeof alias === 'string')
          ?? locationNameZh
        const triage = row.vital_json === null || row.triage_recorded_at === null
          ? undefined
          : {
              ...triageRecordContentSchema.parse(JSON.parse(row.vital_json)),
              recordedAt: row.triage_recorded_at,
            }
        return [{
          arrivedAt: row.arrived_at,
          caseId: row.case_id,
          department: {
            id: row.department_id,
            nameEn: department.name_en,
            nameZh: department.name_zh,
          },
          encounterId: row.encounter_id,
          encounterVersion,
          location: {
            id: row.location_id,
            nameEn: locationNameEn,
            nameZh: locationNameZh,
          },
          patient,
          ...(previsitBadges?.get(row.registration_id) === undefined ? {} : { previsit: previsitBadges.get(row.registration_id)! }),
          registrationId: row.registration_id,
          registrationNumber: row.registration_number,
          riskFlags: this.#context.patientAllergyWarnings(context, patient.id),
          status: row.status,
          taskId: row.initial_task_id,
          taskVersion,
          ...(triage === undefined ? {} : { triage }),
          visitType: {
            id: row.visit_type_id,
            nameEn: visitType.name_en,
            nameZh: visitType.name_zh,
          },
        }]
      }),
      page,
      pageSize,
      total,
    }
  }

  recordTriage(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
    triage: {
      acuityCode: 'level-1' | 'level-2' | 'level-3' | 'level-4'
      bloodPressure: { diastolicMmHg: number; systolicMmHg: number }
      chiefComplaint: string
      heightCm?: number | undefined
      oxygenSaturationPct: number
      pulseBpm: number
      respirationBpm: number
      temperatureC: number
      weightKg?: number | undefined
    }
  }): CommandResponse<{
    doctorTaskId: string
    encounterId: string
    encounterVersion: string
    observationId: string
    status: 'awaiting-doctor'
  }> {
    let eventPayload: OutpatientTriageRecordedPayload | undefined
    const response = this.#context.commands.execute({
      context: input.context,
      dataSchema: triageResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId, ...input.triage },
      operation: 'encounter.record-triage',
    }, transaction => {
      this.#context.assertRole(input.context, ['triage-nurse'])
      const outpatientCase = this.#context.cases.findCaseForTriageByEncounter(input.context, input.encounterId)
      if (outpatientCase === undefined || outpatientCase.status !== 'awaiting-triage') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not awaiting triage')
      }
      this.#context.assertExpectedVersions(input.expectedVersions, [
        `Encounter/${outpatientCase.encounter_id}`,
        `Task/${outpatientCase.initial_task_id}`,
      ])
      const encounter = transaction.fhir.read(input.context, 'Encounter', outpatientCase.encounter_id)
      const triageTask = transaction.fhir.read(input.context, 'Task', outpatientCase.initial_task_id)
      const observationId = uuidv7()
      const doctorTaskId = uuidv7()
      const triageId = uuidv7()
      const now = this.#context.virtualTime(input.context)
      const observation = transaction.fhir.create(input.context, {
        resourceType: 'Observation',
        id: observationId,
        status: 'final',
        category: [{
          coding: [{
            code: 'vital-signs',
            display: 'Vital Signs',
            system: 'http://terminology.hl7.org/CodeSystem/observation-category',
          }],
        }],
        code: { text: 'Outpatient triage vital signs' },
        subject: { reference: `Patient/${outpatientCase.patient_id}` },
        encounter: { reference: `Encounter/${outpatientCase.encounter_id}` },
        effectiveDateTime: now,
        performer: [{ reference: `Practitioner/${input.context.practitionerId}` }],
        component: buildVitalObservationComponents(input.triage),
        note: [{ text: input.triage.chiefComplaint }],
      })
      const triageProvenance = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Provenance',
        id: uuidv7(),
        target: [{ reference: `Observation/${observationId}` }],
        recorded: now,
        activity: { text: 'Outpatient triage vital signs recording' },
        agent: provenanceAgents(input.context, 'Triage nurse'),
      })
      const updatedEncounter = transaction.fhir.update(input.context, {
        ...encounter,
        status: 'in-progress',
      }, encounter.meta?.versionId ?? '1')
      const completedTriageTask = transaction.fhir.update(input.context, {
        ...triageTask,
        status: 'completed',
        executionPeriod: { end: now },
      }, triageTask.meta?.versionId ?? '1')
      const doctorTask = transaction.fhir.create(input.context, {
        resourceType: 'Task',
        id: doctorTaskId,
        status: 'requested',
        intent: 'order',
        code: { text: 'Outpatient consultation' },
        for: { reference: `Patient/${outpatientCase.patient_id}` },
        focus: { reference: `Encounter/${outpatientCase.encounter_id}` },
        owner: { reference: 'PractitionerRole/practitioner-role-outpatient-doctor' },
        authoredOn: now,
      })
      this.#context.cases.insertTriageRecord(input.context, {
        triageId,
        caseId: outpatientCase.case_id,
        encounterId: outpatientCase.encounter_id,
        acuityCode: input.triage.acuityCode,
        chiefComplaint: input.triage.chiefComplaint,
        vitalJson: JSON.stringify(input.triage),
        recordedAt: now,
        observationId: observation.id,
        observationVersion: observation.meta?.versionId ?? '1',
      })
      this.#context.cases.markCaseTriaged(input.context, {
        caseId: outpatientCase.case_id,
        doctorTaskId,
        updatedAt: now,
      })
      eventPayload = {
        caseId: outpatientCase.case_id,
        encounterId: outpatientCase.encounter_id,
        triageId,
        acuityCode: input.triage.acuityCode,
        doctorTaskId,
      }
      return {
        data: {
          doctorTaskId,
          encounterId: outpatientCase.encounter_id,
          encounterVersion: updatedEncounter.meta?.versionId ?? '2',
          observationId,
          status: 'awaiting-doctor' as const,
        },
        effects: [
          { kind: 'created' as const, resource: observation },
          { kind: 'created' as const, resource: triageProvenance },
          { kind: 'updated' as const, resource: updatedEncounter },
          { kind: 'updated' as const, resource: completedTriageTask },
          { kind: 'created' as const, resource: doctorTask },
        ].map(effect => ({
          kind: effect.kind,
          reference: `${effect.resource.resourceType}/${effect.resource.id}`,
          versionId: effect.resource.meta?.versionId ?? '1',
        })),
      }
    })
    if (eventPayload !== undefined) {
      this.#context.events.publish(OUTPATIENT_TRIAGE_RECORDED_EVENT, eventPayload, input.context)
    }
    return response
  }
}
