import { rowSchema } from './previsit.ts'
import { createHash } from 'node:crypto'
import { type ClinicianParticipationInput, consultationModeInputSchema, consultationModeResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { type RoleplayAnswer } from '@clinmesh/contracts/patient-channel'
import type { PatientChannelPort, PatientChannelSession, PatientChannelTarget } from '../../identity/ports.ts'
import {
  doctorCaseHistorySchema,
  doctorCompletedHistoryDetailSchema,
  type DoctorCaseHistoryDetail,
  type DoctorCaseHistoryDetailInput,
  type DoctorCaseHistoryInput,
} from '@clinmesh/contracts/agent'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import {
  clinicalCatalogSchema,
  commandResponseSchema,
  completeHospitalServiceResponseSchema,
  consultationTurnSchema,
  clinicalDocumentDraftContentSchema,
  doctorCaseDetailSchema,
  doctorCompletedCaseDetailSchema,
  doctorCompletedCaseListSchema,
  doctorCompletedCaseTimelineEventSchema,
  doctorQueueItemSchema,
  doctorQueueViewStatusGroups,
  orderHospitalServiceResponseSchema,
  serviceCatalogSearchSchema,
  startVisitResponseSchema,
  type ClinicalCatalog,
  type DoctorQueueItem,
  type DoctorQueueView,
} from '@clinmesh/contracts/his'
import {
  scenarioHospitalServiceCatalogItemSchema,
  type PatientPersonaRevisionContent,
} from '@clinmesh/contracts/scenario'
import type { OrderIndicationOrderKind } from '@clinmesh/core/indication-rules'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type {
  ActorContext,
  CommandEffect,
  CommandResponse,
  CommandTransaction,
  InTransactionHookTransactionView,
} from '../../../kernel/index.ts'
import {
  casePresentation,
  consultationTurnDto,
  encounterCompletionResourceSchema,
  isInpatientHistoryEntry,
  patientSummary,
  priorConditionSchema,
  readPatientPayerTypeExtension,
  storedDiagnosisDraftContentSchema,
  structuredClinicalDocumentFromComposition,
  triageRecordContentSchema,
  type ConsultationTurnDto,
} from '../domain/outpatient-rules.ts'
import { resolveActorKind } from '../../../kernel/index.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { OutpatientCaseSourceService } from './outpatient-case-source-service.ts'
import type { OutpatientClinicalDocumentService } from './outpatient-clinical-document-service.ts'
import type { OutpatientDiagnosisService } from './outpatient-diagnosis-service.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'

const serviceCatalogConfigSchema = scenarioHospitalServiceCatalogItemSchema.omit({
  active: true,
  code: true,
  id: true,
  name: true,
  organizationId: true,
  priceFen: true,
  status: true,
}).passthrough()

const appendConsultationTurnResponseSchema = commandResponseSchema(z.object({
  caseId: z.string().min(1),
  consultationVersion: z.number().int().positive(),
  turn: consultationTurnSchema,
}).strict())

const actionTraceEffectSchema = z.object({
  kind: z.enum(['created', 'updated']),
  reference: z.string().regex(/^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]+$/),
  versionId: z.string().regex(/^\d+$/),
}).strict()

export interface OutpatientConsultationServiceOptions {
  readonly context: OutpatientWorkflowContext
  readonly caseSources: OutpatientCaseSourceService
  readonly clinicalDocuments: OutpatientClinicalDocumentService
  readonly diagnoses: OutpatientDiagnosisService
}

/**
 * Doctor workbench, clinical/service catalogs, hospital service orders,
 * doctor queue & completed cases, patient history, visit transitions,
 * and consultation turn / persona dialogue persistence.
 */
export class OutpatientConsultationService {
  readonly #context: OutpatientWorkflowContext
  readonly #caseSources: OutpatientCaseSourceService
  readonly #clinicalDocuments: OutpatientClinicalDocumentService
  readonly #diagnoses: OutpatientDiagnosisService

  constructor(options: OutpatientConsultationServiceOptions) {
    this.#context = options.context
    this.#caseSources = options.caseSources
    this.#clinicalDocuments = options.clinicalDocuments
    this.#diagnoses = options.diagnoses
  }

  // ── Catalogs & General Hospital Services ───────────────────────────────────

  clinicalCatalog(context: ActorContext): ClinicalCatalog {
    this.#context.assertRole(context, ['outpatient-doctor'])
    const rows = this.#context.catalog.listActiveClinicalItems(context)
    const diagnoses = this.#context.catalog.listActiveDiagnoses(context)
    const medicationSlice = this.#context.pharmacy.outpatientMedicationCatalogSlice(
      context,
      rows.filter(row => row.kind === 'medication'),
    )
    return clinicalCatalogSchema.parse({
      diagnoses: diagnoses.map(diagnosis => ({
        code: diagnosis.code,
        id: diagnosis.item_id,
        nameEn: diagnosis.name_en,
        nameZh: diagnosis.name_zh,
        system: diagnosis.code_system,
        version: diagnosis.version,
      })),
      laboratory: this.#context.diagnostics.outpatientLaboratoryCatalogItems(
        context,
        rows.filter(row => row.kind === 'laboratory'),
      ),
      ...medicationSlice,
    })
  }

  serviceCatalog(context: ActorContext, input: { page: number; pageSize: number; query?: string }) {
    this.#context.assertRole(context, ['administrator', 'outpatient-doctor'])
    const { total, rows } = this.#context.catalog.searchGeneralHospitalServices(context, input)
    return serviceCatalogSearchSchema.parse({
      items: rows.map(row => ({
        ...serviceCatalogConfigSchema.strip().parse(JSON.parse(row.config_json) as unknown),
        code: row.code,
        id: row.service_id,
        nameEn: row.name_en,
        nameZh: row.name_zh,
        version: row.version,
      })),
      page: input.page,
      pageSize: input.pageSize,
      total,
    })
  }

  orderHospitalService(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
    serviceId: string
  }) {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: orderHospitalServiceResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
        encounterId: input.encounterId,
        serviceId: input.serviceId,
      },
      operation: 'hospital-service.order',
    }, transaction => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      this.#context.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
      const encounter = transaction.fhir.read(input.context, 'Encounter', input.encounterId)
      if (encounter.status !== 'in-progress') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter cannot order a Hospital Service')
      }
      const service = this.#context.catalog.findActiveGeneralHospitalService(input.context, input.serviceId)
      if (service === undefined) throw new WorkflowError('CATALOG_CONFLICT', 'The Hospital Service is unavailable')
      const config = serviceCatalogConfigSchema.parse(JSON.parse(service.config_json) as unknown)
      if (!config.availableScopes.includes('outpatient')) {
        throw new WorkflowError('CATALOG_CONFLICT', 'The Hospital Service is unavailable for outpatient care')
      }
      const now = this.#context.virtualTime(input.context)
      const orderKind: OrderIndicationOrderKind = ({
        EXAMINATION: 'examination',
        IMAGING: 'imaging',
        LABORATORY: 'laboratory',
      } as const)[config.category.code as 'EXAMINATION' | 'IMAGING' | 'LABORATORY'] ?? 'procedure'
      const quality = this.#context.hasCds
        ? this.#context.cds.enforceOrderIndication(input.context, {
            asOf: now,
            candidateCodes: [service.code, config.nationalService.code, service.service_id],
            catalogItemId: service.service_id,
            clinicalOverride: input.clinicalOverride,
            gate: 'outpatient-prescription',
            itemCode: service.code,
            operation: 'hospital-service.order',
            orderDisplay: service.name_zh,
            orderKind,
            subject: { id: outpatientCase.case_id, kind: 'outpatient', patientId: outpatientCase.patient_id },
            subjectReference: `Encounter/${input.encounterId}`,
          })
        : { effects: [] as CommandEffect[], receipt: undefined }
      const serviceRequestId = uuidv7()
      const taskId = `task-hospital-service-${serviceRequestId}`
      const chargeItemId = `charge-hospital-service-${serviceRequestId}`
      const hospitalOrgRef = this.#context.resolveHospitalOrganizationReference(transaction.fhir, input.context)
      const serviceRequest = transaction.fhir.create(input.context, {
        resourceType: 'ServiceRequest',
        id: serviceRequestId,
        status: 'active',
        intent: 'order',
        code: {
          concept: {
            coding: [{
              code: service.code,
              display: service.name_zh,
              system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/hospital-service',
            }, {
              code: config.nationalService.code,
              display: config.nationalService.display,
              system: config.nationalService.system,
              version: config.nationalService.version,
            }],
            text: service.name_zh,
          },
        },
        subject: { reference: `Patient/${outpatientCase.patient_id}` },
        encounter: { reference: `Encounter/${input.encounterId}` },
        authoredOn: now,
        requester: { reference: `PractitionerRole/${input.context.practitionerRoleId}` },
        performer: [{ reference: hospitalOrgRef }],
      })
      const task = transaction.fhir.create(input.context, {
        resourceType: 'Task',
        id: taskId,
        status: 'requested',
        intent: 'order',
        code: { text: `${service.name_zh}执行` },
        focus: { reference: `ServiceRequest/${serviceRequestId}` },
        for: { reference: `Patient/${outpatientCase.patient_id}` },
        encounter: { reference: `Encounter/${input.encounterId}` },
        authoredOn: now,
        requester: { reference: `PractitionerRole/${input.context.practitionerRoleId}` },
        owner: { reference: hospitalOrgRef },
      })
      const requiresLocalPayment = this.#context.requiresLocalPayment
      const chargeItem = requiresLocalPayment
        ? transaction.fhir.create(input.context, {
            resourceType: 'ChargeItem',
            id: chargeItemId,
            status: 'billable',
            identifier: [{
              system: 'https://caizongyuan.github.io/clinmesh/fhir/sid/charge-definition',
              value: config.chargeDefinition.id,
            }],
            code: { text: service.name_zh },
            subject: { reference: `Patient/${outpatientCase.patient_id}` },
            encounter: { reference: `Encounter/${input.encounterId}` },
            account: [{ reference: `Account/${outpatientCase.account_id}` }],
            occurrenceDateTime: now,
            quantity: { value: 1 },
            unitPriceComponent: {
              amount: {
                currency: config.chargeDefinition.currency,
                value: config.chargeDefinition.priceFen / 100,
              },
            },
          }, { sourceModule: 'billing' })
        : undefined
      return {
        data: {
          chargeDefinitionId: config.chargeDefinition.id,
          ...(requiresLocalPayment ? { chargeItemId } : {}),
          hospitalServiceId: service.service_id,
          nationalServiceId: config.nationalService.id,
          serviceRequestId,
          serviceRequestVersion: serviceRequest.meta?.versionId ?? '1',
          status: 'requested' as const,
          taskId,
          taskVersion: task.meta?.versionId ?? '1',
          totalFen: requiresLocalPayment ? config.chargeDefinition.priceFen : 0,
        },
        effects: [
          ...[serviceRequest, task, ...(chargeItem === undefined ? [] : [chargeItem])].map(resource => ({
            kind: 'created' as const,
            reference: `${resource.resourceType}/${resource.id}`,
            versionId: resource.meta?.versionId ?? '1',
          })),
          ...quality.effects,
        ],
        ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
      }
    })
  }

  completeHospitalService(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    serviceRequestId: string
  }) {
    const taskId = `task-hospital-service-${input.serviceRequestId}`
    const chargeItemId = `charge-hospital-service-${input.serviceRequestId}`
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const serviceRequest = this.#context.fhir.readBatch(
          input.context,
          'ServiceRequest',
          [input.serviceRequestId],
        ).get(input.serviceRequestId)
        if (serviceRequest === undefined) return
        const encounterRef = z.object({
          encounter: z.object({ reference: z.string().regex(/^Encounter\/[A-Za-z0-9.-]+$/) }),
        }).passthrough().safeParse(serviceRequest)
        if (!encounterRef.success) return
        const outpatientCase = this.#context.caseByEncounter(
          input.context,
          encounterRef.data.encounter.reference.slice('Encounter/'.length),
        )
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: completeHospitalServiceResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { serviceRequestId: input.serviceRequestId },
      operation: 'hospital-service.complete',
    }, transaction => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      this.#context.assertExpectedVersions(input.expectedVersions, [
        `ServiceRequest/${input.serviceRequestId}`,
        `Task/${taskId}`,
      ])
      const serviceRequest = transaction.fhir.read(input.context, 'ServiceRequest', input.serviceRequestId)
      const task = transaction.fhir.read(input.context, 'Task', taskId)
      const encounterReference = z.object({
        encounter: z.object({ reference: z.string().regex(/^Encounter\/[A-Za-z0-9.-]+$/) }),
      }).passthrough().parse(serviceRequest).encounter.reference
      const outpatientCase = this.#context.caseByEncounter(
        input.context,
        encounterReference.slice('Encounter/'.length),
      )
      this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      if (serviceRequest.status !== 'active' || task.status !== 'requested') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Hospital Service is not awaiting execution')
      }
      const now = this.#context.virtualTime(input.context)
      const completedRequest = transaction.fhir.update(input.context, {
        ...serviceRequest,
        status: 'completed',
      }, serviceRequest.meta?.versionId ?? '1')
      const completedTask = transaction.fhir.update(input.context, {
        ...task,
        status: 'completed',
        executionPeriod: { end: now },
      }, task.meta?.versionId ?? '1')
      const hasChargeItem = transaction.fhir.tryRead(input.context, 'ChargeItem', chargeItemId) !== undefined
      return {
        data: {
          ...(hasChargeItem ? { chargeItemId } : {}),
          serviceRequestId: input.serviceRequestId,
          serviceRequestVersion: completedRequest.meta?.versionId ?? '2',
          status: 'completed' as const,
          taskId,
          taskVersion: completedTask.meta?.versionId ?? '2',
        },
        effects: [completedRequest, completedTask].map(resource => ({
          kind: 'updated' as const,
          reference: `${resource.resourceType}/${resource.id}`,
          versionId: resource.meta?.versionId ?? '2',
        })),
      }
    })
  }

  // ── Doctor Queue, Case Detail, Completed Cases & History ───────────────────

  #queueProgress(context: ActorContext, caseIds: string[]) {
    const progress = new Map<string, DoctorQueueItem['investigationProgress']>()
    if (!this.#context.hasDiagnostics) return progress
    const requests = this.#context.diagnostics.queueRequests(context, caseIds)
    const unpaid = this.#context.hasBilling
      ? this.#context.billing.unpaidInvestigationIds(context, requests.filter(item => item.status === 'issued').map(item => item.requestId))
      : new Set<string>()
    const byCase = new Map<string, typeof requests>()
    for (const request of requests) {
      const group = byCase.get(request.caseId)
      if (group) group.push(request)
      else byCase.set(request.caseId, [request])
    }
    for (const [caseId, items] of byCase) {
      if (items.every(item => item.status === 'acknowledged')) continue
      if (items.every(item => item.status === 'reported' || item.status === 'acknowledged')) {
        progress.set(caseId, 'reports-ready')
      } else if (items.some(item => item.status === 'reported' || item.status === 'acknowledged')) {
        progress.set(caseId, 'partial-reports')
      } else {
        progress.set(caseId, items.some(item => unpaid.has(item.requestId)) ? 'awaiting-payment' : 'in-progress')
      }
    }
    return progress
  }

  doctorQueue(context: ActorContext, pageSize: number, page = 1, view?: DoctorQueueView) {
    this.#context.assertRole(context, ['outpatient-doctor'])
    const statuses: readonly string[] = view === undefined
      ? [...doctorQueueViewStatusGroups.waiting, ...doctorQueueViewStatusGroups.active]
      : doctorQueueViewStatusGroups[view]
    const accessPredicate = this.#context.accessJudgment?.buildOutpatientQueueAccessPredicate(context, {
      workspaceIdExpr: 'outpatient_case.workspace_id',
      epochExpr: 'outpatient_case.epoch',
      caseIdExpr: 'outpatient_case.case_id',
      patientIdExpr: 'outpatient_case.patient_id',
      statusExpr: 'outpatient_case.status',
    })
    const excludedCaseIds = this.#context.externalContext.listArchivedDoctorQueueCaseIds?.(context) ?? []
    const filtered = view === 'testing' || view === 'reports-ready'
      ? this.#queueProgress(context, this.#context.cases.authorizedDoctorQueueIds(context, statuses, accessPredicate, excludedCaseIds))
      : undefined
    const caseIds = filtered && Array.from(filtered).flatMap(([id, state]) =>
      (state === 'reports-ready') === (view === 'reports-ready') ? [id] : [])
    const { total, rows: paged } = this.#context.cases.listDoctorQueuePage(context, {
      caseIds,
      ...(excludedCaseIds.length > 0 ? { excludedCaseIds } : {}),
      statuses,
      ...(accessPredicate === undefined ? {} : { accessPredicate }),
      page,
      pageSize,
    })
    if (paged.length === 0) {
      return { items: [], page, pageSize, total }
    }
    const progress = filtered ?? this.#queueProgress(context, paged.map(row => row.case_id))
    const taskIds = paged.flatMap(row => (row.doctor_task_id === null ? [] : [row.doctor_task_id]))
    const fhirBatch = this.#context.fhir.readMultiTypeBatch(context, {
      resources: [
        { resourceType: 'Encounter', ids: paged.map(row => row.encounter_id) },
        { resourceType: 'Patient', ids: paged.map(row => row.patient_id) },
      ],
      versionIds: [
        { resourceType: 'Task', ids: taskIds },
      ],
    })
    const encounters = fhirBatch.resources.get('Encounter') ?? new Map()
    const patients = fhirBatch.resources.get('Patient') ?? new Map()
    const taskVersions = fhirBatch.versionIds.get('Task') ?? new Map()
    const previsit = context.agentGrantId === undefined ? this.#context.previsitTasks()?.progressByVisit(context,
      paged.flatMap(row => row.status === 'awaiting-doctor' ? [{ visitId: row.registration_id, patientId: row.patient_id }] : []),
    ) : undefined
    const intakeByCase = new Map<string, ReturnType<typeof rowSchema.parse> | null>()
    if (context.agentGrantId === undefined) {
      const started = paged.filter(row => encounters.get(row.encounter_id)?.status === 'in-progress')
      if (started.length > 0) {
        for (const raw of this.#context.cases.boundPrevisitBatch(context, started.map(row => row.case_id))) {
          const intake = rowSchema.parse(raw)
          if (intake.case_id) intakeByCase.set(intake.case_id, intakeByCase.has(intake.case_id) ? null : intake)
        }
      }
    }
    const insuredPatientIds = this.#context.hasBilling
      ? this.#context.billing.listInsuredPatientIds(context, paged.map(row => row.patient_id))
      : new Set<string>()
    const departments = this.#context.catalog.listActiveOutpatientItemsByKindAndIds(
      context,
      'department',
      paged.map(row => row.department_id),
    )
    return {
      items: paged.flatMap(row => {
        const encounter = encounters.get(row.encounter_id)
        const patient = patients.get(row.patient_id)
        const taskVersion = row.doctor_task_id === null ? undefined : taskVersions.get(row.doctor_task_id)
        if (encounter === undefined || patient === undefined || taskVersion === undefined) return []
        const triage = row.vital_json === null
          ? undefined
          : triageRecordContentSchema.parse(JSON.parse(row.vital_json))
        const presentation = casePresentation(triage)
        const intake = intakeByCase.get(row.case_id)
        if (presentation && intake?.packs_json.includes('conversation') && intake.rounds) {
          const chiefComplaint = intake.turns_json.at(-1)?.chiefComplaint
          if (chiefComplaint) presentation.chiefComplaint = chiefComplaint
        }
        const payerType = insuredPatientIds.has(row.patient_id)
          ? 'social-insurance' as const
          : readPatientPayerTypeExtension(patient)
        const departmentRow = departments.get(row.department_id)
        return [{
          arrivedAt: row.arrived_at,
          investigationProgress: progress.get(row.case_id),
          previsitProgress: previsit?.get(row.registration_id),
          caseId: row.case_id,
          ...(departmentRow === undefined ? {} : {
            department: {
              id: departmentRow.item_id,
              code: departmentRow.code,
              name: departmentRow.name_zh,
            },
          }),
          ...(row.diagnostic_report_id === null ? {} : { diagnosticReportId: row.diagnostic_report_id }),
          encounterId: row.encounter_id,
          encounterVersion: encounter.meta?.versionId ?? '1',
          patient: patientSummary(patient),
          ...(payerType === undefined ? {} : { payerType }),
          registrationNumber: doctorQueueItemSchema.shape.registrationNumber.parse(row.registration_number),
          presentation,
          status: row.status,
          taskId: row.doctor_task_id!,
          taskVersion,
          ...(triage === undefined || row.acuity_code === null || row.chief_complaint === null
            ? {}
            : {
                triage: {
                  acuityCode: row.acuity_code,
                  chiefComplaint: row.chief_complaint,
                  temperatureC: triage.temperatureC,
                },
              }),
        }]
      }),
      page,
      pageSize,
      total,
    }
  }

  doctorCompletedCases(context: ActorContext, filters: {
    completedFrom?: string | undefined
    completedTo?: string | undefined
    diagnosisCatalogItemId?: string | undefined
    page: number
    pageSize: number
    patientId?: string | undefined
  }) {
    this.#context.assertRole(context, ['outpatient-doctor'])
    this.#context.requiredPractitionerRoleId(context)
    if (this.#context.accessJudgment !== undefined) {
      const { predicate, completedAtExpr } = this.#context.accessJudgment.buildOutpatientCompletedAccessPredicate(
        context,
        {
          workspaceIdExpr: 'outpatient_case.workspace_id',
          epochExpr: 'outpatient_case.epoch',
          caseIdExpr: 'outpatient_case.case_id',
          patientIdExpr: 'outpatient_case.patient_id',
        },
        {
          ...(filters.completedFrom === undefined ? {} : { completedFrom: filters.completedFrom }),
          ...(filters.completedTo === undefined ? {} : { completedTo: filters.completedTo }),
        },
      )
      const diagnosisFilter = filters.diagnosisCatalogItemId === undefined
        ? undefined
        : {
            catalogItemId: filters.diagnosisCatalogItemId,
            diagnosisCode: this.#context.catalog.findDiagnosisByIdAnyStatus(
              context,
              filters.diagnosisCatalogItemId,
            )?.code,
          }
      const { total, rows: paged } = this.#context.cases.listDoctorCompletedCasesPage(context, {
        accessPredicate: predicate,
        completedAtExpr,
        ...(filters.patientId === undefined ? {} : { patientId: filters.patientId }),
        ...(diagnosisFilter === undefined ? {} : { diagnosisFilter }),
        page: filters.page,
        pageSize: filters.pageSize,
      })
      const encounters = this.#context.fhir.readBatch(context, 'Encounter', paged.map(row => row.encounter_id))
      const patients = this.#context.fhir.readBatch(context, 'Patient', paged.map(row => row.patient_id))
      return doctorCompletedCaseListSchema.parse({
        items: paged.flatMap(row => {
          const patient = patients.get(row.patient_id)
          const encounterResource = encounters.get(row.encounter_id)
          if (patient === undefined || encounterResource === undefined) return []
          const parsedEncounter = encounterCompletionResourceSchema.safeParse(encounterResource)
          if (!parsedEncounter.success) return []
          const primaryDiagnosis = this.#diagnoses.completedCaseDiagnosis(context, row.case_id)
            ?.entries.find(entry => entry.role === 'primary')
          return [{
            caseId: row.case_id,
            completedAt: parsedEncounter.data.actualPeriod.end ?? row.completed_at,
            encounterId: parsedEncounter.data.id,
            encounterVersion: parsedEncounter.data.meta.versionId,
            patient: patientSummary(patient),
            ...(primaryDiagnosis === undefined ? {} : { primaryDiagnosis }),
          }]
        }),
        page: filters.page,
        pageSize: filters.pageSize,
        total,
      })
    }
    const practitionerRoleId = this.#context.requiredPractitionerRoleId(context)
    const candidates = this.#context.cases.listResponsibleCases(context, practitionerRoleId, filters.patientId)
    const encounters = this.#context.fhir.readBatch(context, 'Encounter', candidates.map(row => row.encounter_id))
    const patients = this.#context.fhir.readBatch(context, 'Patient', candidates.map(row => row.patient_id))

    const completedRows = candidates.flatMap(row => {
      const patient = patients.get(row.patient_id)
      const encounterResource = encounters.get(row.encounter_id)
      if (patient === undefined || encounterResource === undefined) return []
      const parsedEncounter = encounterCompletionResourceSchema.safeParse(encounterResource)
      if (!parsedEncounter.success || parsedEncounter.data.status !== 'completed' || parsedEncounter.data.actualPeriod.end === undefined) {
        return []
      }
      const endDate = parsedEncounter.data.actualPeriod.end.slice(0, 10)
      if (filters.completedFrom !== undefined && endDate < filters.completedFrom) return []
      if (filters.completedTo !== undefined && endDate > filters.completedTo) return []
      if (filters.diagnosisCatalogItemId !== undefined) {
        const hasConfirmed = this.#context.diagnoses.hasCurrentConfirmedCatalogItem(
          context,
          row.case_id,
          filters.diagnosisCatalogItemId,
        )
        if (!hasConfirmed) {
          const legacyDiagnosis = this.#diagnoses.completedCaseDiagnosis(context, row.case_id)
          const matchesLegacy = legacyDiagnosis !== undefined
            && legacyDiagnosis.id.startsWith('legacy-')
            && legacyDiagnosis.entries.some(
              entry => entry.catalogItemId === filters.diagnosisCatalogItemId && entry.verificationStatus === 'confirmed',
            )
          if (!matchesLegacy) return []
        }
      }
      return [{
        caseId: row.case_id,
        completedAt: parsedEncounter.data.actualPeriod.end,
        encounter: parsedEncounter.data,
        patient,
      }]
    })

    completedRows.sort((left, right) => (
      right.completedAt.localeCompare(left.completedAt)
      || left.caseId.localeCompare(right.caseId)
    ))

    const total = completedRows.length
    const paged = completedRows.slice((filters.page - 1) * filters.pageSize, filters.page * filters.pageSize)
    return doctorCompletedCaseListSchema.parse({
      items: paged.map(row => {
        const primaryDiagnosis = this.#diagnoses.completedCaseDiagnosis(context, row.caseId)
          ?.entries.find(entry => entry.role === 'primary')
        return {
          caseId: row.caseId,
          completedAt: row.completedAt,
          encounterId: row.encounter.id,
          encounterVersion: row.encounter.meta.versionId,
          patient: patientSummary(row.patient),
          ...(primaryDiagnosis === undefined ? {} : { primaryDiagnosis }),
        }
      }),
      page: filters.page,
      pageSize: filters.pageSize,
      total,
    })
  }

  doctorCaseHistory(context: ActorContext, currentCaseId: string, input: DoctorCaseHistoryInput) {
    const patientId = this.#doctorHistoryPatient(context, currentCaseId)
    if (input.source === 'visible-source') {
      return this.#caseSources.doctorVisibleHistory(context, currentCaseId, patientId, input)
    }
    const outpatient = this.#context.accessJudgment !== undefined
      ? (() => {
          const { predicate, completedAtExpr } = this.#context.accessJudgment.buildOutpatientCompletedAccessPredicate(
            context,
            {
              workspaceIdExpr: 'outpatient_case.workspace_id',
              epochExpr: 'outpatient_case.epoch',
              caseIdExpr: 'outpatient_case.case_id',
              patientIdExpr: 'outpatient_case.patient_id',
            },
          )
          const { rows } = this.#context.cases.listDoctorCompletedCasesPage(context, {
            accessPredicate: predicate,
            completedAtExpr,
            patientId,
            page: 1,
            pageSize: 500,
            skipTotalCount: true,
          })
          const encounters = this.#context.fhir.readBatch(context, 'Encounter', rows.map(row => row.encounter_id))
          return rows.flatMap(row => {
            const resource = encounters.get(row.encounter_id)
            if (resource === undefined) return []
            const parsed = encounterCompletionResourceSchema.safeParse(resource)
            if (!parsed.success || parsed.data.status !== 'completed' || parsed.data.actualPeriod.end === undefined) return []
            return [{
              clinicalDate: parsed.data.actualPeriod.end,
              entryId: row.case_id,
              resourceType: 'Encounter',
              source: input.source,
              title: '本院完诊记录',
            }]
          })
        })()
      : (() => {
          const practitionerRoleId = this.#context.requiredPractitionerRoleId(context)
          const responsible = this.#context.cases.listResponsibleCases(context, practitionerRoleId, patientId)
          const encounters = this.#context.fhir.readBatch(context, 'Encounter', responsible.map(row => row.encounter_id))
          return responsible.flatMap(row => {
            const resource = encounters.get(row.encounter_id)
            if (resource === undefined) return []
            const parsed = encounterCompletionResourceSchema.safeParse(resource)
            if (!parsed.success || parsed.data.status !== 'completed' || parsed.data.actualPeriod.end === undefined) return []
            return [{
              clinicalDate: parsed.data.actualPeriod.end,
              entryId: row.case_id,
              resourceType: 'Encounter',
              source: input.source,
              title: '本院完诊记录',
            }]
          })
        })()
    const items = [...outpatient, ...this.#caseSources.inpatientHistoryItems(context, patientId)]
      .sort((left, right) => Date.parse(right.clinicalDate) - Date.parse(left.clinicalDate) || left.entryId.localeCompare(right.entryId))
    return doctorCaseHistorySchema.parse({
      page: input.page,
      pageSize: input.pageSize,
      total: items.length,
      availability: items.length === 0 ? 'no-data' : 'available',
      coverage: 'current-patient-responsible-doctor',
      items: items.slice((input.page - 1) * input.pageSize, input.page * input.pageSize).map(item => (
        item.resourceType === 'Encounter'
          ? { ...item, title: this.#diagnoses.completedCaseDiagnosis(context, item.entryId)?.entries.find(entry => entry.role === 'primary')?.display ?? item.title }
          : item
      )),
      source: input.source,
    })
  }

  doctorCaseHistoryDetail(context: ActorContext, currentCaseId: string, input: DoctorCaseHistoryDetailInput) {
    const patientId = this.#doctorHistoryPatient(context, currentCaseId)
    if (input.source === 'visible-source') {
      return this.#caseSources.doctorVisibleHistoryDetail(context, currentCaseId, patientId, input.entryId)
    }
    if (isInpatientHistoryEntry(input.entryId)) {
      return doctorCompletedHistoryDetailSchema.parse(
        this.#caseSources.inpatientHistoryDetail(context, patientId, input.entryId),
      )
    }
    if (!this.#caseSources.doctorHistoryEntryAllowed(context, currentCaseId, input)) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The authorized history entry was not found')
    }
    return doctorCompletedHistoryDetailSchema.parse({
      entryId: input.entryId,
      record: this.doctorCompletedCaseDetail(context, input.entryId),
      source: input.source,
    })
  }

  doctorRecommendationHistory(context: ActorContext, currentCaseId: string): DoctorCaseHistoryDetail[] {
    const patientId = this.#doctorHistoryPatient(context, currentCaseId)
    const history: DoctorCaseHistoryDetail[] = this.#caseSources.doctorVisibleHistoryDetails(
      context,
      currentCaseId,
      patientId,
    )
    for (let page = 1; ; page += 1) {
      const completed = this.doctorCaseHistory(context, currentCaseId, { source: 'local-completed', page, pageSize: 20 })
      for (const item of completed.items) {
        history.push(this.doctorCaseHistoryDetail(context, currentCaseId, {
          source: 'local-completed',
          entryId: item.entryId,
        }))
      }
      if (page * completed.pageSize >= completed.total) break
    }
    return history
  }

  #doctorHistoryPatient(context: ActorContext, caseId: string): string {
    this.#context.assertRole(context, ['outpatient-doctor'])
    this.#context.externalContext.assertCurrentWorkspaceContext(context)
    this.#context.assertCaseReadable(context, caseId)
    const found = this.#context.cases.findCaseInScenarioRun(context, caseId)
    if (found === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The current outpatient case was not found')
    }
    const patient = this.#context.fhir.readBatch(context, 'Patient', [found.patient_id]).get(found.patient_id)
    const encounter = this.#context.fhir.readBatch(context, 'Encounter', [found.encounter_id]).get(found.encounter_id)
    if (patient === undefined || encounter === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The current outpatient case was not found')
    }
    if (encounter.status !== 'in-progress') {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The current outpatient case was not found')
    }
    return found.patient_id
  }

  doctorCompletedCaseDetail(context: ActorContext, caseId: string) {
    this.#context.assertRole(context, ['outpatient-doctor'])
    const found = this.#context.cases.findCaseById(context, caseId)
    if (found === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The completed outpatient case was not found')
    }
    this.#context.assertCaseReadable(context, found.case_id, found.patient_id)
    const patientResource = this.#context.fhir.readBatch(context, 'Patient', [found.patient_id]).get(found.patient_id)
    const encounterResource = this.#context.fhir.readBatch(context, 'Encounter', [found.encounter_id]).get(found.encounter_id)
    if (patientResource === undefined || encounterResource === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The completed outpatient case was not found')
    }
    const parsedEncounter = encounterCompletionResourceSchema.safeParse(encounterResource)
    if (!parsedEncounter.success || parsedEncounter.data.status !== 'completed' || parsedEncounter.data.actualPeriod.end === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The completed outpatient case was not found')
    }
    const encounter = parsedEncounter.data
    const consultation = this.#context.consultationSnapshot(context, caseId)
    const diagnosis = this.#diagnoses.completedCaseDiagnosis(context, caseId)
    const medicationConclusion = this.#context.hasPharmacy
      ? this.#context.pharmacy.completedCaseMedicationConclusion(context, caseId)
      : undefined
    const clinicalDocuments = this.#clinicalDocuments.completedCaseClinicalDocuments(context, caseId)
    const laboratoryRequests = this.#context.hasDiagnostics
      ? this.#context.diagnostics.completedCaseLaboratoryRequests(context, caseId)
      : []
    const facts = doctorCompletedCaseDetailSchema.omit({ timeline: true }).parse({
      caseId,
      clinicalDocuments,
      completedAt: encounter.actualPeriod.end,
      ...(consultation === undefined ? {} : {
        consultation: {
          turns: consultation.turns,
          version: consultation.version,
        },
      }),
      ...(diagnosis === undefined ? {} : { diagnosis }),
      encounter: {
        id: encounter.id,
        status: encounter.status,
        versionId: encounter.meta.versionId,
      },
      imagingRequests: this.#context.hasDiagnostics
        ? this.#context.diagnostics.imagingState(context, caseId).requests
        : [],
      examinationRequests: this.#context.hasDiagnostics
        ? this.#context.diagnostics.examinationState(context, caseId).requests
        : [],
      laboratoryRequests,
      pathologyRequests: this.#context.hasDiagnostics
        ? this.#context.diagnostics.pathologyState(context, caseId).requests
        : [],
      ...(medicationConclusion === undefined ? {} : { medicationConclusion }),
      patient: patientSummary(patientResource),
    })
    const diagnosisHistory = this.#context.diagnosisHistory(context, caseId)
    return doctorCompletedCaseDetailSchema.parse({
      ...facts,
      ...(diagnosisHistory.length > 0 ? { diagnosisHistory } : {}),
      timeline: this.#completedCaseTimeline(context, {
        ...facts,
        ...(diagnosisHistory.length > 0 ? { diagnosisHistory } : {}),
        encounterId: encounter.id,
      }),
    })
  }

  doctorRecommendationMedications(context: ActorContext) {
    return this.#context.pharmacy.doctorRecommendationMedications(context)
  }

  doctorCaseDetail(context: ActorContext, caseId: string) {
    return this.#doctorCaseSnapshot(context, caseId)
  }

  readAdviceContext(context: ActorContext, caseId: string) {
    this.#context.assertRole(context, ['outpatient-doctor'])
    const row = this.#context.cases.findAdviceCase(context, caseId)
    if (!row || row.doctor_task_id === null) throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
    this.#context.assertCaseReadable(context, caseId, row.patient_id)
    const resources = this.#context.fhir.readReferencesBatch(context, [
      { resourceType: 'Patient', id: row.patient_id },
      ...row.composition_ids.map(id => ({ resourceType: 'Composition' as const, id })),
    ])
    const patient = resources.get(`Patient/${row.patient_id}`)
    if (!patient) throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
    let signed
    for (const id of row.composition_ids) {
      const composition = resources.get(`Composition/${id}`)
      if (!composition) throw new WorkflowError('WORKFLOW_CONFLICT', '找不到已签署的病历')
      signed = structuredClinicalDocumentFromComposition(composition)
      if (signed) break
    }
    const draft = row.draft_json === null ? undefined : clinicalDocumentDraftContentSchema.parse(JSON.parse(row.draft_json))
    return {
      patient: patientSummary(patient),
      triage: row.vital_json === null ? undefined : triageRecordContentSchema.parse(JSON.parse(row.vital_json)),
      chiefComplaint: draft?.chiefComplaint ?? signed?.chiefComplaint ?? '',
      signed,
      ...this.#context.visitInvestigations(context, caseId, Boolean(row.has_consultation)),
    }
  }

  #requireReadableDoctorCase(context: ActorContext, caseId: string) {
    this.#context.assertRole(context, ['outpatient-doctor'])
    const row = this.#context.cases.findDoctorCaseJoinRow(context, caseId)
    if (row === undefined || row.doctor_task_id === null) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
    }
    const access = this.#context.assertCaseReadable(context, row.case_id, row.patient_id)
    return { row, access, taskId: row.doctor_task_id }
  }

  #doctorCaseSnapshot(context: ActorContext, caseId: string) {
    const { row, access, taskId } = this.#requireReadableDoctorCase(context, caseId)
    const resources = this.#context.fhir.readReferencesBatch(context, [
      { resourceType: 'Patient', id: row.patient_id },
      { resourceType: 'Encounter', id: row.encounter_id },
    ])
    const patientResource = resources.get(`Patient/${row.patient_id}`)
    const encounter = resources.get(`Encounter/${row.encounter_id}`)
    const taskVersion = this.#context.fhir.readVersionIdsBatch(context, 'Task', [taskId]).get(taskId)
    if (patientResource === undefined || encounter === undefined || taskVersion === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
    }
    const triage = row.vital_json === null
      ? undefined
      : triageRecordContentSchema.parse(JSON.parse(row.vital_json))
    const report = row.diagnostic_report_id === null || !this.#context.hasDiagnostics
      ? undefined
      : this.#context.diagnostics.lisOrderSummary(context, row.diagnostic_report_id)
    const drafts = this.#clinicalDocuments.clinicalDraftSummary(context, caseId)
    const patient = patientSummary(patientResource)
    const priorFacts: z.infer<typeof doctorCaseDetailSchema>['priorFacts'] = []
    const priorParameters = new URLSearchParams({ _count: '100', patient: `Patient/${patient.id}` })
    const priorAccessFilter = this.#context.accessJudgment === undefined
      ? undefined
      : { actor: context, predicatePort: this.#context.accessJudgment }
    for (;;) {
      const page = this.#context.fhir.search(
        context,
        'Condition',
        priorParameters,
        priorAccessFilter === undefined ? undefined : { accessFilter: priorAccessFilter },
      )
      priorFacts.push(...page.resources.flatMap(resource => {
        const condition = priorConditionSchema.parse(resource)
        if (condition.encounter?.reference === `Encounter/${encounter.id}`) return []
        const verificationCodes = condition.verificationStatus?.coding?.map(coding => coding.code) ?? []
        if (verificationCodes.includes('refuted') || verificationCodes.includes('entered-in-error')) return []
        const coding = condition.code?.coding?.[0]
        return [{
          clinicalStatus: condition.clinicalStatus?.coding?.[0]?.code ?? '',
          code: coding?.code ?? '',
          display: condition.code?.text ?? coding?.display ?? '',
          id: resource.id,
          ...(condition.recordedDate === undefined ? {} : { recordedDate: condition.recordedDate }),
        }]
      }))
      if (page.nextCursor === undefined) break
      priorParameters.set('_cursor', page.nextCursor)
    }
    const presentation = casePresentation(triage)
    if (presentation && context.agentGrantId === undefined && encounter.status === 'in-progress') {
      const bound = this.#context.cases.boundPrevisit(context, row.case_id, row.patient_id)
      const intake = bound.length === 1 ? rowSchema.parse(bound[0]) : undefined
      if (intake?.packs_json.includes('conversation') && intake.rounds) {
        const note = { chiefComplaint: intake.turns_json.at(-1)?.chiefComplaint, summary: intake.summary }
        if (note.chiefComplaint) {
          presentation.chiefComplaint = note.chiefComplaint
          presentation.summary = note.summary
        }
      }
    }
    const consultation = this.#context.consultationSnapshot(context, row.case_id)
    const investigations = this.#context.visitInvestigations(context, row.case_id, consultation !== undefined)
    const { clinicalDocument, signedCount } = this.#clinicalDocuments.clinicalDocumentState(
      context, row.case_id, encounter.status === 'in-progress' ? investigations : undefined,
    )
    const diagnosisState = this.#context.diagnosisState(context, row.case_id)
    const diagnosisDraft = diagnosisState?.draft_json === null || diagnosisState?.draft_json === undefined
      ? undefined
      : storedDiagnosisDraftContentSchema.parse(JSON.parse(diagnosisState.draft_json))
    const diagnosisHistory = diagnosisState === undefined ? [] : this.#context.diagnosisHistory(context, row.case_id)
    const diagnosisConfirmation = diagnosisHistory.at(-1)
    const medicationConclusion = this.#context.hasPharmacy
      ? this.#context.pharmacy.medicationConclusionState(context, row.case_id)
      : undefined
    const payerType = this.#context.hasBilling && this.#context.billing.listInsuredPatientIds(context, [patient.id]).has(patient.id)
      ? 'social-insurance' as const
      : readPatientPayerTypeExtension(patientResource)
    const departmentRow = this.#context.catalog.findActiveOutpatientItem(context, row.department_id, 'department')
    const requiresSameVisitReview = this.#context.requiresSameVisitReview(context, row.case_id)
    return {
      ...(requiresSameVisitReview ? { requiresSameVisitReview: true } : {}),
      ...(payerType === undefined ? {} : { payerType }),
      allergies: this.#context.patientAllergyWarnings(context, patient.id),
      careTeamAccess: {
        canClaim: access.canClaim,
        canWrite: access.canWrite,
        handoffReadonly: access.handoffReadonly,
        ...(access.readonlyUntil === undefined ? {} : { readonlyUntil: access.readonlyUntil }),
      },
      caseId: row.case_id,
      ...(departmentRow === undefined ? {} : {
        department: {
          id: departmentRow.item_id,
          code: departmentRow.code,
          name: departmentRow.name_zh,
        },
      }),
      clinicalHistory: {
        ...this.#caseSources.readClinicalHistoryContext(context, row.case_id, patientResource, encounter).requirements,
        classificationEditable: context.agentGrantId === undefined
          && signedCount === 0
          && encounter.status === 'in-progress'
          && access.canWrite,
      },
      registrationNumber: doctorCaseDetailSchema.shape.registrationNumber.parse(row.registration_number),
      ...(clinicalDocument === undefined ? {} : { clinicalDocument }),
      ...(consultation === undefined ? {} : { consultation }),
      ...(diagnosisState === undefined ? {} : {
        diagnosis: {
          ...(diagnosisConfirmation === undefined ? {} : { confirmation: diagnosisConfirmation }),
          ...(diagnosisHistory.length > 0 ? { history: diagnosisHistory } : {}),
          ...(diagnosisDraft === undefined || diagnosisDraft.entries.length === 0 ? {} : { draft: diagnosisDraft }),
          draftVersion: diagnosisState.version,
        },
      }),
      encounter: {
        id: encounter.id,
        status: encounter.status,
        versionId: encounter.meta?.versionId,
      },
      ...investigations,
      ...(this.#context.hasDiagnostics
        ? { timeAdvances: this.#context.diagnostics.timeAdvances?.(context, row.case_id) ?? [],
            sameVisitReportViews: this.#context.diagnostics.sameVisitReportViews(context, row.case_id) } : {}),
      ...(medicationConclusion === undefined ? {} : { medicationConclusion }),
      patient,
      presentation,
      priorFacts,
      ...(report === undefined ? {} : { report }),
      ...(drafts === undefined ? {} : { drafts }),
      status: row.status,
      taskId,
      taskVersion,
      ...(triage === undefined ? {} : { triage: { ...triage, ...(row.triage_recorded_at && { recordedAt: row.triage_recorded_at }) } }),
    } as z.infer<typeof doctorCaseDetailSchema>
  }

  // ── Visit Transitions & Consultation Dialogue Turns ────────────────────────

  startFirstVisit(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<{ encounterVersion: string; status: 'first-visit'; taskVersion: string }> {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.cases.findCaseByEncounter(input.context, input.encounterId)
        if (outpatientCase !== undefined) {
          this.#context.assertCaseClaimableOrWritable(input.context, outpatientCase.case_id, outpatientCase.patient_id)
        }
      },
      context: input.context,
      dataSchema: startVisitResponseSchema.shape.data.extend({ status: z.literal('first-visit') }),
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId },
      operation: 'encounter.start-first-visit',
    }, transaction => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      this.#context.assertCaseClaimableOrWritable(input.context, outpatientCase.case_id, outpatientCase.patient_id)
      if (outpatientCase.status !== 'awaiting-doctor' || outpatientCase.doctor_task_id === null) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not awaiting a first visit')
      }
      const transition = this.#transitionToFirstVisit(input.context, transaction, {
        caseId: outpatientCase.case_id,
        departmentId: outpatientCase.department_id,
        encounterId: input.encounterId,
        expectedVersions: input.expectedVersions,
        patientId: outpatientCase.patient_id,
        previousStatus: 'awaiting-doctor',
        queueTaskId: outpatientCase.doctor_task_id,
      })
      transaction.onCommit(() => {
        this.#context.emitClinicalEvent({
          kind: 'encounter-start',
          context: input.context,
          caseId: outpatientCase.case_id,
          encounterId: input.encounterId,
        })
      })
      return {
        data: {
          encounterVersion: transition.encounterVersion,
          status: 'first-visit' as const,
          taskVersion: transition.taskVersion,
        },
        effects: transition.effects,
      }
    })
  }

  startRevisit(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<{ encounterVersion: string; status: 'revisit-draft'; taskVersion: string }> {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: startVisitResponseSchema.shape.data.extend({ status: z.literal('revisit-draft') }),
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId },
      operation: 'encounter.start-revisit',
    }, transaction => {
      this.#context.assertRole(input.context, ['outpatient-doctor'])
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      if (outpatientCase.status !== 'awaiting-revisit' || outpatientCase.doctor_task_id === null) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not awaiting revisit')
      }
      this.#context.assertExpectedVersions(input.expectedVersions, [
        `Encounter/${input.encounterId}`,
        `Task/${outpatientCase.doctor_task_id}`,
      ])
      const encounter = transaction.fhir.read(input.context, 'Encounter', input.encounterId)
      const task = transaction.fhir.read(input.context, 'Task', outpatientCase.doctor_task_id)
      const now = this.#context.virtualTime(input.context)
      const updatedEncounter = transaction.fhir.update(input.context, {
        ...encounter,
        status: 'in-progress',
        extension: [
          ...(Array.isArray(encounter.extension) ? encounter.extension : []),
          {
            url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/workflow-phase',
            valueCode: 'revisit-draft',
          },
        ],
      }, encounter.meta?.versionId ?? '1')
      const updatedTask = transaction.fhir.update(input.context, {
        ...task,
        status: 'in-progress',
        executionPeriod: { start: now },
        owner: { reference: `PractitionerRole/${input.context.practitionerRoleId}` },
      }, task.meta?.versionId ?? '1')
      this.#context.cases.updateCaseStatus(input.context, {
        caseId: outpatientCase.case_id,
        status: 'revisit-draft',
        updatedAt: now,
        expectedStatus: 'awaiting-revisit',
      })
      return {
        data: {
          encounterVersion: updatedEncounter.meta?.versionId ?? '6',
          status: 'revisit-draft' as const,
          taskVersion: updatedTask.meta?.versionId ?? '2',
        },
        effects: [updatedEncounter, updatedTask].map(resource => ({
          kind: 'updated' as const,
          reference: `${resource.resourceType}/${resource.id}`,
          versionId: resource.meta?.versionId ?? '1',
        })),
      }
    })
  }

  roleplaySubject(target: PatientChannelTarget, issuer?: ActorContext) {
    const visit = this.#context.cases.findCaseById(target, target.scopeId)
    if (!visit?.doctor_task_id || visit.status === 'completed'
      || this.#context.consultations.findConsultationState(target, target.scopeId)?.mode !== 'human-roleplay') return
    return { patientId: visit.patient_id, canIssue: issuer?.roleCode === 'administrator' }
  }

  roleplayQuestion(session: PatientChannelSession) {
    const state = this.#context.consultations.findConsultationState(session, session.scopeId)
    if (state?.mode !== 'human-roleplay') throw new WorkflowError('WORKFLOW_CONFLICT', '对讲已结束')
    const last = this.#context.consultations.findLastTextTurn(session, session.scopeId)
    return { version: state.version, question: last?.speaker === 'doctor'
      ? { id: last.turn_id, message: last.message_text } : null }
  }

  answerRoleplay(context: ActorContext, session: PatientChannelSession, input: RoleplayAnswer, consume: () => void) {
    const caseId = session.scopeId
    const idempotencyKey = createHash('sha256').update(JSON.stringify([session.sessionId, caseId, input.doctorTurnId])).digest('hex')
    return this.#context.commands.execute({
      context, operation: 'consultation.roleplay.answer', idempotencyKey, expectedVersions: {},
      input: { caseId, ...input }, dataSchema: z.strictObject({ version: z.int().positive() }),
    }, transaction => {
      consume()
      const visit = this.#context.cases.findCaseById(context, caseId)
      const current = this.roleplayQuestion(session)
      if (!visit || visit.patient_id !== session.patientId || visit.status === 'completed'
        || this.#context.fhir.read(context, 'Encounter', visit.encounter_id).status !== 'in-progress'
        || current.question?.id !== input.doctorTurnId || current.version !== input.expectedConsultationVersion) {
        throw new WorkflowError('WORKFLOW_CONFLICT', '问题已变化，请刷新')
      }
      const { turn, consultationVersion } = this.#insertConsultationTurn(context, caseId, {
        expectedVersion: current.version, kind: 'text', message: input.message, source: 'patient-channel', speaker: 'patient',
      })
      transaction.onCommit(() => this.#context.emitClinicalEvent({
        kind: 'consultation-answer', context, caseId, encounterId: visit.encounter_id,
      }))
      return { data: { version: consultationVersion }, effects: [
        { kind: 'created', reference: 'ConsultationTurn/' + turn.id, versionId: '1' },
        { kind: 'updated', reference: 'Consultation/' + caseId, versionId: String(consultationVersion) },
      ] }
    }).data
  }

  cancelAttempt: ((id: string) => void) | undefined

  switchMode(context: ActorContext, input: z.infer<typeof consultationModeInputSchema> | ClinicianParticipationInput, idempotencyKey: string,
    channel: PatientChannelPort, doctorForRole: (roleId: string, previousActor: string | null) => ActorContext | undefined, resume: (actor: ActorContext, encounterId: string, version: number) => void) {
    const { caseId, mode, expectedConsultationVersion } = input
    let cancelled: string | undefined
    let pending: { actor: ActorContext; encounterId: string } | undefined
    const result = this.#context.commands.execute({
      context, operation: 'encounterId' in input ? 'doctor.consultation.participate' : 'admin.consultation-mode.set', input, idempotencyKey, expectedVersions: {},
      dataSchema: consultationModeResponseSchema.shape.data,
      authorize: () => {
        if (!('encounterId' in input)) return this.#context.assertRole(context, ['administrator'])
        this.#context.assertRole(context, ['outpatient-doctor'])
        if (resolveActorKind(context) !== 'human' || context.agentGrantId !== undefined || !input.confirmed
          || this.#context.cases.findCaseResponsibility(context, caseId)?.practitioner_role_id !== this.#context.requiredPractitionerRoleId(context)) {
          throw new WorkflowError('ROLE_NOT_ALLOWED', '仅限本次责任医生本人确认')
        }
        this.#context.assertCaseResponsibility(context, caseId)
      },
    }, transaction => {
      const visit = this.#context.cases.findCaseById(context, caseId)
      const state = this.#context.consultationState(context, caseId)
      if (!visit?.doctor_task_id || visit.status === 'completed' || ('encounterId' in input && input.encounterId !== visit.encounter_id)
        || state?.version !== expectedConsultationVersion
        || this.#context.fhir.read(context, 'Encounter', visit.encounter_id).status !== 'in-progress') {
        throw new WorkflowError('WORKFLOW_CONFLICT', '问诊已变化，请刷新')
      }
      if ('answer' in input && input.answer) {
        const last = this.#context.consultations.findLastTextTurn(context, caseId)
        if (mode !== 'face-to-face' || state.mode !== mode || last?.speaker !== 'doctor'
          || last.turn_id !== input.answer.doctorTurnId) {
          throw new WorkflowError('WORKFLOW_CONFLICT', '应答方或待答问题已变化，请核对')
        }
        const { turn, consultationVersion: version } = this.#insertConsultationTurn(context, caseId, {
          expectedVersion: state.version, kind: 'text', message: input.answer.message,
          source: 'patient-in-person', speaker: 'patient',
        })
        transaction.onCommit(() => this.#context.emitClinicalEvent({
          kind: 'consultation-answer', context, caseId, encounterId: visit.encounter_id,
        }))
        return { data: { caseId, previousMode: state.mode, mode, version }, effects: [
          { kind: 'created', reference: 'ConsultationTurn/' + turn.id, versionId: '1' },
          { kind: 'updated', reference: 'Consultation/' + caseId, versionId: String(version) },
        ] }
      }
      if (state.mode === mode) return { data: { caseId, previousMode: state.mode, mode, version: state.version }, effects: [] }
      const repo = this.#context.consultations
      if (!repo.switchMode(context, caseId, state.version, mode)) throw new WorkflowError('WORKFLOW_CONFLICT', '问诊已变化')
      channel.revokeRoleplay({ ...context, scopeId: caseId, scopeKind: 'roleplay' })
      const last = repo.findLastTextTurn(context, caseId)
      if (last?.speaker === 'doctor') {
        const executing = repo.findExecutingReplyAttemptForTurn(context, last.turn_id)
        cancelled = executing?.attempt_id
        if (executing) repo.finishReplyAttempt(context, executing.attempt_id, 'failed', 'CONSULTATION_REPLY_UNAVAILABLE')
        const role = this.#context.cases.findCaseResponsibility(context, caseId)
        if (mode === 'simulated-agent') {
          const actor = role && doctorForRole(role.practitioner_role_id, last.actor_id)
          if (!actor) throw new WorkflowError('WORKFLOW_CONFLICT', '无法确认当前责任医生，请核对交接和岗位授权')
          pending = { encounterId: visit.encounter_id, actor }
        }
      }
      const version = state.version + 1
      return { data: { caseId, previousMode: state.mode, mode, version },
        effects: [{ kind: 'updated', reference: 'Consultation/' + caseId, versionId: String(version) }] }
    })
    if (cancelled) this.cancelAttempt?.(cancelled)
    if (pending) resume(pending.actor, pending.encounterId, result.data.version)
    return result
  }

  humanRoleplay(context: ActorContext, caseId: string) {
    const state = this.#context.consultationState(context, caseId)
    return state !== undefined && state.mode !== 'simulated-agent'
  }

  appendDoctorConsultationTurn(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    expectedConsultationVersion: number
    idempotencyKey: string
    message: string
  }): CommandResponse<{ caseId: string; consultationVersion: number; turn: ConsultationTurnDto }> {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        if (outpatientCase.status === 'awaiting-doctor') {
          this.#context.assertCaseClaimableOrWritable(input.context, outpatientCase.case_id, outpatientCase.patient_id)
        } else {
          this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
        }
      },
      context: input.context,
      dataSchema: appendConsultationTurnResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        expectedConsultationVersion: input.expectedConsultationVersion,
        message: input.message,
      },
      operation: 'consultation.doctor-turn.append',
    }, transaction => {
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      if (outpatientCase.doctor_task_id === null || outpatientCase.status === 'completed') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not available for consultation')
      }
      if (outpatientCase.status === 'awaiting-doctor') {
        this.#context.assertCaseClaimableOrWritable(input.context, outpatientCase.case_id, outpatientCase.patient_id)
      } else {
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      }
      const encounter = this.#context.fhir.read(input.context, 'Encounter', input.encounterId)
      if (encounter.status !== 'in-progress') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not available for consultation')
      }
      const lastText = this.#context.consultations.findLastTextTurn(input.context, outpatientCase.case_id)
      if (lastText?.speaker === 'doctor') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'Retry the unanswered doctor message before sending another')
      }
      const firstVisitTransition = outpatientCase.status === 'awaiting-doctor'
        ? this.#transitionToFirstVisit(input.context, transaction, {
            caseId: outpatientCase.case_id,
            departmentId: outpatientCase.department_id,
            encounterId: input.encounterId,
            expectedVersions: input.expectedVersions,
            patientId: outpatientCase.patient_id,
            previousStatus: 'awaiting-doctor',
            queueTaskId: outpatientCase.doctor_task_id,
          })
        : undefined
      this.#context.assertExpectedVersions(input.expectedVersions, [
        `Encounter/${input.encounterId}`,
        `Task/${outpatientCase.doctor_task_id}`,
      ])
      const turn = this.#insertConsultationTurn(input.context, outpatientCase.case_id, {
        expectedVersion: input.expectedConsultationVersion,
        kind: 'text',
        message: input.message,
        source: 'doctor-typed',
        speaker: 'doctor',
      })
      return {
        data: {
          caseId: outpatientCase.case_id,
          consultationVersion: turn.consultationVersion,
          turn: turn.turn,
        },
        effects: [...(firstVisitTransition?.effects ?? []), {
          kind: 'created' as const,
          reference: `ConsultationTurn/${turn.turn.id}`,
          versionId: '1',
        }, {
          kind: 'updated' as const,
          reference: `Consultation/${outpatientCase.case_id}`,
          versionId: String(turn.consultationVersion),
        }],
      }
    })
  }

  appendPatientConsultationTurn(input: {
    context: ActorContext
    encounterId: string
    doctorSequence: number
    idempotencyKey: string
    message: string
    personaRevision: number
    attemptId: string
  }): CommandResponse<{ caseId: string; consultationVersion: number; turn: ConsultationTurnDto }> {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        if (outpatientCase.status === 'awaiting-doctor') {
          this.#context.assertCaseClaimableOrWritable(input.context, outpatientCase.case_id, outpatientCase.patient_id)
        } else {
          this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
        }
      },
      context: input.context,
      dataSchema: appendConsultationTurnResponseSchema.shape.data,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        doctorSequence: input.doctorSequence,
        personaRevision: input.personaRevision,
      },
      operation: 'consultation.patient-turn.append',
    }, transaction => {
      const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
      if (outpatientCase.doctor_task_id === null || outpatientCase.status === 'completed') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not available for consultation')
      }
      if (outpatientCase.status === 'awaiting-doctor') {
        this.#context.assertCaseClaimableOrWritable(input.context, outpatientCase.case_id, outpatientCase.patient_id)
      } else {
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      }
      const encounter = this.#context.fhir.read(input.context, 'Encounter', input.encounterId)
      if (encounter.status !== 'in-progress') {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not available for consultation')
      }
      const pending = this.lastUnansweredDoctorTurn(input.context, input.encounterId)
      if (this.humanRoleplay(input.context, outpatientCase.case_id) || pending?.turn.sequence !== input.doctorSequence
        || this.#context.consultations.findExecutingReplyAttemptForTurn(input.context, pending.turn.id)?.attempt_id !== input.attemptId) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The doctor message is no longer awaiting a reply')
      }
      const turn = this.#insertConsultationTurn(input.context, outpatientCase.case_id, {
        expectedVersion: pending.consultationVersion,
        kind: 'text',
        message: input.message,
        personaRevision: input.personaRevision,
        source: 'patient-agent',
        speaker: 'patient',
      })
      transaction.onCommit(() => {
        this.#context.emitClinicalEvent({
          kind: 'consultation-answer',
          context: input.context,
          caseId: outpatientCase.case_id,
          encounterId: input.encounterId,
        })
      })
      return {
        data: {
          caseId: outpatientCase.case_id,
          consultationVersion: turn.consultationVersion,
          turn: turn.turn,
        },
        effects: [{
          kind: 'created' as const,
          reference: `ConsultationTurn/${turn.turn.id}`,
          versionId: '1',
        }, {
          kind: 'updated' as const,
          reference: `Consultation/${outpatientCase.case_id}`,
          versionId: String(turn.consultationVersion),
        }],
      }
    })
  }

  patientTurnAfter(
    context: ActorContext,
    encounterId: string,
    doctorSequence: number,
  ): { consultationVersion: number; turn: ConsultationTurnDto } | undefined {
    this.#context.assertRole(context, ['outpatient-doctor'])
    const outpatientCase = this.#context.caseByEncounter(context, encounterId)
    const state = this.#context.consultationState(context, outpatientCase.case_id)
    if (state === undefined) return undefined
    const row = this.#context.consultations.findNextTextTurnAfterSequence(
      context,
      outpatientCase.case_id,
      doctorSequence,
    )
    if (row === undefined || row.speaker !== 'patient' || row.source !== 'patient-agent') return undefined
    return {
      consultationVersion: state.version,
      turn: consultationTurnDto(row),
    }
  }

  lastUnansweredDoctorTurn(context: ActorContext, encounterId: string) {
    this.#context.assertRole(context, ['outpatient-doctor'])
    const outpatientCase = this.#context.caseByEncounter(context, encounterId)
    const state = this.#context.consultationState(context, outpatientCase.case_id)
    if (state === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The Consultation Record is unavailable')
    }
    this.#context.assertCaseResponsibility(context, outpatientCase.case_id)
    const last = this.#context.consultations.findLastTextTurn(context, outpatientCase.case_id)
    if (last === undefined || last.speaker !== 'doctor') return undefined
    return {
      caseId: outpatientCase.case_id,
      consultationVersion: state.version,
      turn: consultationTurnDto(last),
    }
  }

  appendPersonaOpeningTurn(
    context: ActorContext,
    caseId: string,
    persona: { content: PatientPersonaRevisionContent; revision: number },
  ): void {
    const state = this.#context.consultationState(context, caseId)
    if (state === undefined) return
    if (this.#context.consultations.hasAnyConsultationTurn(context, caseId)) return
    this.#insertConsultationTurn(context, caseId, {
      expectedVersion: state.version,
      kind: 'text',
      message: persona.content.openingStatement,
      personaRevision: persona.revision,
      source: 'persona-opening',
      speaker: 'patient',
    })
  }

  appendReportCardTurn(
    _transaction: InTransactionHookTransactionView | undefined,
    context: ActorContext,
    caseId: string,
    input: { reportName: string; reportReference: string },
  ): void {
    if (this.#context.externalContext.isInpatientCase(context, caseId)) return
    const state = this.#context.consultationState(context, caseId)
    if (state === undefined) return
    this.#insertConsultationTurn(context, caseId, {
      expectedVersion: state.version,
      kind: 'report-card',
      message: input.reportName,
      reportReference: input.reportReference,
      source: 'report-card',
      speaker: 'patient',
    })
  }

  caseIdByEncounter(context: ActorContext, encounterId: string): string {
    this.#context.assertRole(context, ['outpatient-doctor'])
    return this.#context.caseByEncounter(context, encounterId).case_id
  }

  assistantConsultationTarget(context: ActorContext, encounterId: string) {
    const visit = this.#context.caseByEncounter(context, encounterId)
    const taskId = visit.doctor_task_id
    if (!taskId || visit.status === 'completed' || visit.status === 'awaiting-doctor') return
    const caseId = this.authorizeConsultation(context, encounterId)
    const state = this.#context.consultationState(context, caseId)
    if (state?.mode !== 'simulated-agent') return
    const encounter = this.#context.fhir.read(context, 'Encounter', encounterId)
    if (encounter.status !== 'in-progress' || !encounter.meta?.versionId) return
    const taskVersion = this.#context.fhir.readVersionIdsBatch(context, 'Task', [taskId]).get(taskId)
    if (!taskVersion) return
    return {
      caseId, expectedConsultationVersion: state.version,
      expectedVersions: { [`Encounter/${encounterId}`]: encounter.meta.versionId, [`Task/${taskId}`]: taskVersion },
    }
  }

  authorizeConsultation(context: ActorContext, encounterId: string, doctorSequence?: number, attemptId?: string): string {
    this.#context.assertRole(context, ['outpatient-doctor'])
    this.#context.externalContext.assertActiveWorkspaceContext(context)
    const outpatientCase = this.#context.caseByEncounter(context, encounterId)
    if (outpatientCase.status === 'awaiting-doctor') {
      this.#context.assertCaseClaimableOrWritable(context, outpatientCase.case_id, outpatientCase.patient_id)
    } else {
      this.#context.assertCaseResponsibility(context, outpatientCase.case_id)
    }
    if (doctorSequence !== undefined) {
      const pending = this.lastUnansweredDoctorTurn(context, encounterId)
      if (this.humanRoleplay(context, outpatientCase.case_id)
        || this.#context.fhir.read(context, 'Encounter', encounterId).status !== 'in-progress'
        || pending?.turn.sequence !== doctorSequence
        || (attemptId && this.#context.consultations.findExecutingReplyAttemptForTurn(context, pending.turn.id)?.attempt_id !== attemptId)) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The doctor message is no longer awaiting a reply')
      }
    }
    return outpatientCase.case_id
  }

  casePersonaBinding(
    context: ActorContext,
    caseId: string,
  ): { content: PatientPersonaRevisionContent; revision: number; syntheticCaseId: string } | undefined {
    this.#context.assertRole(context, ['outpatient-doctor'])
    const source = this.#caseSources.outpatientCaseSource(context, caseId)
    if (source === undefined) return undefined
    return this.#context.externalContext.readCasePersonaBinding(context, source.case_id)
  }

  // ── Private Helpers ────────────────────────────────────────────────────────

  #transitionToFirstVisit(
    context: ActorContext,
    transaction: CommandTransaction,
    input: {
      caseId: string
      departmentId: string
      encounterId: string
      expectedVersions: Record<string, string>
      patientId: string
      previousStatus: 'awaiting-doctor' | 'awaiting-triage'
      queueTaskId: string
    },
  ) {
    const encounterReference = `Encounter/${input.encounterId}`
    const taskReference = `Task/${input.queueTaskId}`
    this.#context.assertExpectedVersions(input.expectedVersions, [encounterReference, taskReference])
    const encounter = transaction.fhir.read(context, 'Encounter', input.encounterId)
    const task = transaction.fhir.read(context, 'Task', input.queueTaskId)
    const now = this.#context.virtualTime(context)
    const updatedEncounter = transaction.fhir.update(context, {
      ...encounter,
      status: 'in-progress',
      extension: [
        ...(Array.isArray(encounter.extension) ? encounter.extension : []),
        {
          url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/workflow-phase',
          valueCode: 'first-visit',
        },
      ],
    }, encounter.meta?.versionId ?? '1')
    const updatedTask = transaction.fhir.update(context, {
      ...task,
      code: { text: 'Outpatient consultation' },
      status: 'in-progress',
      executionPeriod: { start: now },
      owner: { reference: `PractitionerRole/${context.practitionerRoleId}` },
    }, task.meta?.versionId ?? '1')
    const transitioned = this.#context.cases.transitionCaseToFirstVisit(context, {
      caseId: input.caseId,
      queueTaskId: input.queueTaskId,
      previousStatus: input.previousStatus,
      updatedAt: now,
    })
    if (!transitioned) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case state has changed')
    }
    this.#context.assignCaseResponsibility(context, input.caseId, now)
    this.#context.careTeamWrite?.claimOutpatientAttending(context, {
      caseId: input.caseId,
      patientId: input.patientId,
      departmentId: input.departmentId,
      practitionerRoleId: this.#context.requiredPractitionerRoleId(context),
      sourceKind: 'outpatient-claim',
      sourceReference: `Encounter/${input.encounterId}`,
      assignedAt: now,
    })
    this.#context.bindPrevisit(context, input.caseId, now)
    this.#context.cases.markRegistrationInProgress(context, input.caseId)
    const packEffects = this.#context.packSelection?.visitCreated(context, {
      kind: 'outpatient', id: input.caseId, patientId: input.patientId,
    }) ?? []
    return {
      effects: [...[updatedEncounter, updatedTask].map(resource => ({
        kind: 'updated' as const,
        reference: `${resource.resourceType}/${resource.id}`,
        versionId: resource.meta?.versionId ?? '1',
      })), ...packEffects],
      encounterVersion: updatedEncounter.meta?.versionId ?? '1',
      taskVersion: updatedTask.meta?.versionId ?? '1',
    }
  }

  #insertConsultationTurn(
    context: ActorContext,
    caseId: string,
    input: {
      expectedVersion: number
      kind: 'text' | 'report-card'
      message: string
      personaRevision?: number
      reportReference?: string
      source: ConsultationTurnDto['source']
      speaker: ConsultationTurnDto['speaker']
    },
  ): { consultationVersion: number; turn: ConsultationTurnDto } {
    const state = this.#context.consultationState(context, caseId)
    if (state === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The Consultation Record is unavailable')
    }
    if (state.version !== input.expectedVersion) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The Consultation Record version has changed')
    }
    const turnId = uuidv7()
    const assistantGrantId = context.delegatingActorId ? context.agentGrantId : undefined
    const recordedAt = this.#context.virtualTime(context)
    const sequence = state.version
    const consultationVersion = state.version + 1
    this.#context.consultations.insertConsultationTurn(context, {
      assistantGrantId,
      turnId,
      caseId,
      sequence,
      speaker: input.speaker,
      kind: input.kind,
      source: input.source,
      messageText: input.message,
      actorId: context.actorId,
      practitionerId: context.practitionerId ?? null,
      personaRevision: input.personaRevision ?? null,
      reportReference: input.reportReference ?? null,
      recordedAt,
    })
    const updated = this.#context.consultations.updateConsultationVersionOptimistic(
      context,
      caseId,
      state.version,
      consultationVersion,
    )
    if (!updated) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The Consultation Record version has changed')
    }
    return {
      consultationVersion,
      turn: {
        ...(assistantGrantId ? { assistantGrantId } : {}),
        actorId: context.actorId,
        practitionerId: context.practitionerId ?? null,
        id: turnId,
        kind: input.kind,
        messageText: input.message,
        personaRevision: input.personaRevision ?? null,
        recordedAt,
        reportReference: input.reportReference ?? null,
        sequence,
        source: input.source,
        speaker: input.speaker,
      },
    }
  }

  #completedCaseTimeline(
    context: ActorContext,
    input: Pick<
      z.infer<typeof doctorCompletedCaseDetailSchema>,
      | 'clinicalDocuments'
      | 'caseId'
      | 'completedAt'
      | 'consultation'
      | 'diagnosis'
      | 'diagnosisHistory'
      | 'examinationRequests'
      | 'imagingRequests'
      | 'laboratoryRequests'
      | 'medicationConclusion'
      | 'pathologyRequests'
    > & { encounterId: string },
  ) {
    const events: Array<z.input<typeof doctorCompletedCaseTimelineEventSchema>> = [
      ...this.#completedCaseDraftDeletionEvents(context, input.caseId),
    ]
    for (const turn of input.consultation?.turns ?? []) {
      events.push({
        kind: 'consultation-recorded',
        occurredAt: turn.recordedAt,
        reference: `ConsultationTurn/${turn.id}`,
        relatedReferences: [],
      })
    }
    for (const document of input.clinicalDocuments) {
      events.push({
        kind: document.revisionNumber === 1 ? 'clinical-document-signed' : 'clinical-document-revised',
        occurredAt: document.signedAt,
        reference: `Composition/${document.compositionId}`,
        relatedReferences: [
          `Bundle/${document.bundleId}`,
          `ClinicalDocument/${document.documentId}`,
          `Provenance/${document.provenanceId}`,
          ...(document.revisionOfCompositionId === undefined
            ? []
            : [`Composition/${document.revisionOfCompositionId}`]),
        ],
      })
    }
    const allRequestIds = [
      ...input.laboratoryRequests.filter(request => request.status === 'cancelled').map(request => request.id),
      ...input.imagingRequests.map(request => request.id),
      ...input.pathologyRequests.map(request => request.id),
      ...input.examinationRequests.map(request => request.id),
    ]
    const requestTimings = this.#context.hasDiagnostics && allRequestIds.length > 0
      ? this.#context.diagnostics.listRequestTimingsByIds(context, allRequestIds)
      : new Map<string, { readonly authoredAt: string; readonly cancelledAt: string | null }>()

    for (const request of input.laboratoryRequests) {
      const serviceRequest = z.object({
        authoredOn: z.iso.datetime({ offset: true }),
        resourceType: z.literal('ServiceRequest'),
      }).loose().parse(this.#context.fhir.read(context, 'ServiceRequest', request.serviceRequestId))
      events.push({
        kind: 'laboratory-request-issued',
        occurredAt: serviceRequest.authoredOn,
        reference: `ServiceRequest/${request.serviceRequestId}`,
        relatedReferences: [
          `LaboratoryRequest/${request.id}`,
          ...(request.taskId === undefined ? [] : [`Task/${request.taskId}`]),
        ],
      })
      if (request.status === 'cancelled') {
        const timing = requestTimings.get(request.id)
        if (timing?.cancelledAt === null || timing?.cancelledAt === undefined) {
          throw new WorkflowError('WORKFLOW_CONFLICT', 'The cancelled laboratory request timestamp is missing')
        }
        events.push({
          kind: 'laboratory-request-cancelled',
          occurredAt: timing.cancelledAt,
          reference: `LaboratoryRequest/${request.id}`,
          relatedReferences: [
            `ServiceRequest/${request.serviceRequestId}`,
            ...(request.taskId === undefined ? [] : [`Task/${request.taskId}`]),
          ],
        })
      }
      for (const report of [...request.previousReports, ...(request.report === undefined ? [] : [request.report])]) {
        events.push({
          kind: report.revisionNumber === 1 ? 'laboratory-report-issued' : 'laboratory-report-revised',
          occurredAt: report.issuedAt,
          reference: `DiagnosticReport/${report.diagnosticReportId}`,
          relatedReferences: [
            `ServiceRequest/${request.serviceRequestId}`,
            `Specimen/${report.specimenId}`,
            ...report.results.map(result => `Observation/${result.observationId}`),
            ...(report.revisionOfDiagnosticReportId === undefined
              ? []
              : [`DiagnosticReport/${report.revisionOfDiagnosticReportId}`]),
          ],
        })
        if (report.acknowledgement !== undefined) {
          events.push({
            kind: 'laboratory-report-acknowledged',
            occurredAt: report.acknowledgement.acknowledgedAt,
            reference: `ReportAcknowledgement/${report.acknowledgement.id}`,
            relatedReferences: [`DiagnosticReport/${report.diagnosticReportId}`],
          })
        }
      }
    }
    for (const request of input.imagingRequests) {
      const timing = requestTimings.get(request.id)
      if (timing === undefined) throw new WorkflowError('WORKFLOW_CONFLICT', 'The imaging request timing is missing')
      const requestReferences = [`ServiceRequest/${request.serviceRequestId}`, `Task/${request.taskId}`]
      events.push({
        kind: 'imaging-request-issued',
        occurredAt: timing.authoredAt,
        reference: `ServiceRequest/${request.serviceRequestId}`,
        relatedReferences: [`ImagingRequest/${request.id}`, `Task/${request.taskId}`],
      })
      if (timing.cancelledAt !== null) {
        events.push({
          kind: 'imaging-request-cancelled',
          occurredAt: timing.cancelledAt,
          reference: `ImagingRequest/${request.id}`,
          relatedReferences: requestReferences,
        })
      }
      for (const report of [...request.previousReports, ...(request.report === undefined ? [] : [request.report])]) {
        events.push({
          kind: report.revisionNumber === 1 ? 'imaging-report-issued' : 'imaging-report-revised',
          occurredAt: report.issuedAt,
          reference: `DiagnosticReport/${report.diagnosticReportId}`,
          relatedReferences: [
            `ServiceRequest/${request.serviceRequestId}`,
            `ImagingStudy/${report.studyId}`,
            ...(report.revisionOfDiagnosticReportId === undefined
              ? []
              : [`DiagnosticReport/${report.revisionOfDiagnosticReportId}`]),
          ],
        })
        if (report.acknowledgement !== undefined) {
          events.push({
            kind: 'imaging-report-acknowledged',
            occurredAt: report.acknowledgement.acknowledgedAt,
            reference: `ReportAcknowledgement/${report.acknowledgement.id}`,
            relatedReferences: [`DiagnosticReport/${report.diagnosticReportId}`],
          })
        }
      }
    }
    for (const request of input.pathologyRequests) {
      const timing = requestTimings.get(request.id)
      if (timing === undefined) throw new WorkflowError('WORKFLOW_CONFLICT', 'The pathology request timing is missing')
      events.push({
        kind: 'pathology-request-issued',
        occurredAt: timing.authoredAt,
        reference: `ServiceRequest/${request.serviceRequestId}`,
        relatedReferences: [`PathologyRequest/${request.id}`, `Task/${request.taskId}`],
      })
      if (timing.cancelledAt !== null) {
        events.push({
          kind: 'pathology-request-cancelled',
          occurredAt: timing.cancelledAt,
          reference: `PathologyRequest/${request.id}`,
          relatedReferences: [`ServiceRequest/${request.serviceRequestId}`, `Task/${request.taskId}`],
        })
      }
      for (const report of [...request.previousReports, ...(request.report === undefined ? [] : [request.report])]) {
        events.push({
          kind: report.revisionNumber === 1 ? 'pathology-report-issued' : 'pathology-report-revised',
          occurredAt: report.issuedAt,
          reference: `DiagnosticReport/${report.diagnosticReportId}`,
          relatedReferences: [
            `ServiceRequest/${request.serviceRequestId}`,
            `Specimen/${report.specimen.specimenId}`,
            `ImagingStudy/${report.studyId}`,
            ...(report.revisionOfDiagnosticReportId === undefined
              ? []
              : [`DiagnosticReport/${report.revisionOfDiagnosticReportId}`]),
          ],
        })
        if (report.acknowledgement !== undefined) {
          events.push({
            kind: 'pathology-report-acknowledged',
            occurredAt: report.acknowledgement.acknowledgedAt,
            reference: `ReportAcknowledgement/${report.acknowledgement.id}`,
            relatedReferences: [`DiagnosticReport/${report.diagnosticReportId}`],
          })
        }
      }
    }
    for (const request of input.examinationRequests) {
      const timing = requestTimings.get(request.id)
      if (timing === undefined) throw new WorkflowError('WORKFLOW_CONFLICT', 'The examination request timing is missing')
      events.push({
        kind: 'examination-request-issued',
        occurredAt: timing.authoredAt,
        reference: `ServiceRequest/${request.serviceRequestId}`,
        relatedReferences: [`ExaminationRequest/${request.id}`, `Task/${request.taskId}`],
      })
      if (timing.cancelledAt !== null) {
        events.push({
          kind: 'examination-request-cancelled',
          occurredAt: timing.cancelledAt,
          reference: `ExaminationRequest/${request.id}`,
          relatedReferences: [`ServiceRequest/${request.serviceRequestId}`, `Task/${request.taskId}`],
        })
      }
      for (const report of [...request.previousReports, ...(request.report === undefined ? [] : [request.report])]) {
        events.push({
          kind: report.revisionNumber === 1 ? 'examination-report-issued' : 'examination-report-revised',
          occurredAt: report.issuedAt,
          reference: `DiagnosticReport/${report.diagnosticReportId}`,
          relatedReferences: [`ServiceRequest/${request.serviceRequestId}`],
        })
        if (report.acknowledgement !== undefined) {
          events.push({
            kind: 'examination-report-acknowledged',
            occurredAt: report.acknowledgement.acknowledgedAt,
            reference: `ReportAcknowledgement/${report.acknowledgement.id}`,
            relatedReferences: [`DiagnosticReport/${report.diagnosticReportId}`],
          })
        }
      }
    }
    const diagnosisRevisions = (input.diagnosisHistory?.length ?? 0) > 0
      ? input.diagnosisHistory!
      : input.diagnosis === undefined
        ? []
        : [input.diagnosis]
    for (const diagnosis of diagnosisRevisions) {
      const legacyCondition = diagnosis.id.startsWith('legacy-') ? diagnosis.entries[0] : undefined
      events.push({
        kind: 'diagnosis-confirmed',
        occurredAt: diagnosis.confirmedAt,
        reference: legacyCondition === undefined
          ? `DiagnosisConfirmation/${diagnosis.id}`
          : `Condition/${legacyCondition.conditionId}`,
        relatedReferences: [
          ...(legacyCondition === undefined
            ? diagnosis.entries.map(entry => `Condition/${entry.conditionId}`)
            : []),
          `Provenance/${diagnosis.provenanceId}`,
        ],
      })
    }
    for (const prescription of input.medicationConclusion?.prescriptionHistory ?? []) {
      events.push({
        kind: 'prescription-issued',
        occurredAt: prescription.authoredAt,
        reference: `Prescription/${prescription.id}`,
        relatedReferences: prescription.items.map(item => `MedicationRequest/${item.medicationRequestId}`),
      })
      if (prescription.withdrawal !== undefined) {
        events.push({
          kind: 'prescription-withdrawn',
          occurredAt: prescription.withdrawal.withdrawnAt,
          reference: `PrescriptionWithdrawal/${prescription.withdrawal.id}`,
          relatedReferences: [`Prescription/${prescription.id}`],
        })
      }
    }
    for (const noMedication of input.medicationConclusion?.noMedicationHistory ?? []) {
      events.push({
        kind: 'no-medication-confirmed',
        occurredAt: noMedication.authoredAt,
        reference: `NoMedicationConclusion/${noMedication.id}`,
        relatedReferences: [],
      })
      if (noMedication.withdrawal !== undefined) {
        events.push({
          kind: 'no-medication-withdrawn',
          occurredAt: noMedication.withdrawal.withdrawnAt,
          reference: `NoMedicationConclusionWithdrawal/${noMedication.withdrawal.id}`,
          relatedReferences: [`NoMedicationConclusion/${noMedication.id}`],
        })
      }
    }
    events.push({
      kind: 'encounter-completed',
      occurredAt: input.completedAt,
      reference: `Encounter/${input.encounterId}`,
      relatedReferences: [],
    })
    events.sort((left, right) => (
      left.occurredAt.localeCompare(right.occurredAt)
      || left.reference.localeCompare(right.reference)
      || left.kind.localeCompare(right.kind)
    ))
    return z.array(doctorCompletedCaseTimelineEventSchema).parse(events)
  }

  #completedCaseDraftDeletionEvents(context: ActorContext, caseId: string) {
    const rows = this.#context.externalContext.listDraftDeletionTraceRows(context)
    return rows.flatMap(row => {
      const draft = {
        'encounter.delete-prescription-draft': ['PrescriptionDraft', 'prescription-draft-deleted'],
        'examination-request.delete-draft': ['ExaminationRequestDraft', 'examination-request-draft-deleted'],
        'imaging-request.delete-draft': ['ImagingRequestDraft', 'imaging-request-draft-deleted'],
        'laboratory-request.delete-draft': ['LaboratoryRequestDraft', 'laboratory-request-draft-deleted'],
        'pathology-request.delete-draft': ['PathologyRequestDraft', 'pathology-request-draft-deleted'],
      } as const
      const [draftResource, kind] = draft[row.operation]
      const draftReference = `${draftResource}/${caseId}`
      const effects = z.array(actionTraceEffectSchema).parse(JSON.parse(row.effect_json) as unknown)
      if (!effects.some(effect => effect.reference === draftReference)) return []
      return [{
        kind,
        occurredAt: row.virtual_timestamp,
        reference: `ActionTrace/${row.trace_id}`,
        relatedReferences: [draftReference],
      }]
    })
  }
}
