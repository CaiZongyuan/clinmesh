import type { ClinicalOverrideInput, ClinicalQualityReceipt } from '@clinmesh/contracts/clinical-quality'
import type { FhirResource } from '@clinmesh/contracts/fhir'
import {
  acknowledgeExaminationReportResponseSchema,
  caseExaminationServiceCatalogSchema,
  examinationReportSchema,
  examinationRequestActionResponseSchema,
  examinationRequestDraftResponseSchema,
  examinationRequestSchema,
  examinationRequestStateSchema,
  examinationServiceSnapshotSchema,
  issueExaminationRequestResponseSchema,
  type ApiConflict,
  type ExaminationServiceSnapshot,
} from '@clinmesh/contracts/his'
import { investigationResultContentSchema } from '@clinmesh/contracts/scenario'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  ExpectedVersionConflictError,
  provenanceAgents,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
  type CommandTransaction,
  type FhirRepository,
} from '../../../kernel/index.ts'
import {
  freezeCatalogCoverageJson,
  type BillingInvestigationPort,
} from '../../billing/ports.ts'
import type { HospitalCatalogRepository } from '../../hospital-catalog/index.ts'
import {
  examinationRequestPolicy,
  examinationServiceBaseline,
} from '../domain/request-policies.ts'
import type {
  DiagnosticsRepository,
  ExaminationRequestRow,
} from '../infra/diagnostics-repository.ts'
import {
  DIAGNOSTICS_REQUEST_CREATED_EVENT,
  type DiagnosticsContextPort,
  type ExaminationResult,
} from '../ports.ts'
import {
  assertInpatientRequestScopeFromPort,
  inpatientRequestOwnerFromPort,
} from './clinical-request-context.ts'
import type { ClinicalRequestKernel } from './clinical-request-kernel.ts'
import {
  canonicalJsonHash,
  createDiagnosticsWorkflowError,
  type DiagnosticsEventPublisher,
  type PendingDiagnosticsEvent,
} from './diagnostics-events.ts'

export { examinationRequestPolicy, examinationServiceBaseline }
export type { ExaminationResult }

type ExaminationExamCode = ExaminationServiceSnapshot['examCode']

const examinationServiceCodeSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/examination-service'
const freeTextIndicationCode = 'free-text'

const systemResponseSchema = z.object({
  requestId: z.string().min(1),
  status: z.enum(['accepted', 'cancelled', 'generation-failed', 'in-progress']),
}).strict()

const reportSystemResponseSchema = z.object({
  diagnosticReportId: z.string().min(1),
  requestId: z.string().min(1),
  status: z.literal('reported'),
}).strict()

/** 功能检查适配器使用的门诊工作流能力：病例定位、责任校验与当前 Virtual Time。 */
export interface ExaminationRequestHost {
  assertCaseResponsibility(context: ActorContext, caseId: string): void
  assertExpectedVersions(expectedVersions: Record<string, string>, references: string[]): void
  caseByEncounter(context: ActorContext, encounterId: string): { case_id: string; patient_id: string; status: string }
  enforceOrderIndication?(input: {
    asOf: string
    candidateCodes?: readonly string[] | undefined
    catalogItemId?: string | undefined
    caseId: string
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    itemCode: string
    operation: string
    orderDisplay?: string | undefined
    orderKind: 'imaging' | 'examination' | 'laboratory'
    patientId: string
    subjectReference: string
  }): { effects: CommandEffect[]; receipt?: ClinicalQualityReceipt }
  hasConsultation(context: ActorContext, caseId: string): boolean
  reportPublished(transaction: CommandTransaction, context: ActorContext, caseId: string, reportReference: string): void
  virtualTime(context: ActorContext): string
}

function resourceEffect(resource: FhirResource) {
  return {
    kind: resource.meta?.versionId === '1' ? ('created' as const) : ('updated' as const),
    reference: `${resource.resourceType}/${resource.id}`,
    versionId: resource.meta?.versionId ?? '1',
  }
}

/**
 * 功能检查申请适配器：草稿、开立、执行、报告与已阅。申请生命周期由共享申请内核承担，
 * 这里拥有功能检查的内容规则、确定性报告和本院检查记录。
 */
export class ExaminationRequestService {
  readonly #billing: BillingInvestigationPort
  readonly #catalog: HospitalCatalogRepository
  readonly #commands: CommandExecutor
  readonly #contextPort: DiagnosticsContextPort
  readonly #events: DiagnosticsEventPublisher
  readonly #fhir: FhirRepository
  readonly #host: ExaminationRequestHost
  readonly #repository: DiagnosticsRepository
  readonly #requests: ClinicalRequestKernel

  constructor(input: {
    billing: BillingInvestigationPort
    catalog: HospitalCatalogRepository
    commands: CommandExecutor
    contextPort: DiagnosticsContextPort
    events: DiagnosticsEventPublisher
    fhir: FhirRepository
    host: ExaminationRequestHost
    repository: DiagnosticsRepository
    requests: ClinicalRequestKernel
  }) {
    this.#billing = input.billing
    this.#catalog = input.catalog
    this.#commands = input.commands
    this.#contextPort = input.contextPort
    this.#events = input.events
    this.#fhir = input.fhir
    this.#host = input.host
    this.#repository = input.repository
    this.#requests = input.requests
  }

  /** 把基线功能检查服务写入每个活动 Epoch 的本院服务目录；已存在的服务不改动。 */
  ensureServices(): void {
    const epochs = this.#contextPort.listActiveWorkspaceEpochs()
    for (const current of epochs) {
      for (const service of examinationServiceBaseline) {
        const priceFen = service.examCode === 'ecg-12-lead' ? 3000 : 18000
        this.#catalog.ensureBaselineHospitalService({
          workspaceId: current.workspaceId,
          epoch: current.epoch,
          serviceId: service.id,
          code: service.code,
          nameZh: service.name,
          nameEn: service.name,
          version: service.version,
          initialConfigJson: JSON.stringify({ examinationService: service, insuranceCoverage: service.insuranceCoverage }),
          serviceConfigKey: 'examinationService',
          outpatientBillingJson: JSON.stringify(service.outpatientBilling),
          insuranceCoverageJson: JSON.stringify(service.insuranceCoverage),
          topLevelInsuranceCoverageJson: JSON.stringify(service.insuranceCoverage),
          inpatientInvestigationBillingJson: JSON.stringify({
            id: `charge-definition-inpatient-${service.id}`,
            version: 1,
            effectiveOn: '2026-08-24',
            display: service.name,
            priceFen,
            currency: 'CNY',
            trigger: 'execution-completed',
            source: 'synthetic-hospital-price-2026',
            availableScopes: ['inpatient'],
          }),
        })
      }
    }
  }

  /** 医生可开立的功能检查服务；是否开展由医院启用状态与服务就绪共同决定，不参考病例病情。 */
  serviceCatalog(
    context: ActorContext,
    readyExamCodes: ReadonlySet<ExaminationExamCode> = new Set(['ecg-12-lead', 'tte']),
  ) {
    this.#assertRole(context, ['outpatient-doctor', 'inpatient-doctor', 'ward-nurse'])
    const services = this.#catalog
      .listActiveServicesByConfigKey(context.workspaceId, context.epoch, 'examinationService')
      .map(row => examinationServiceSnapshotSchema.parse(JSON.parse(row.config_json).examinationService))
    return caseExaminationServiceCatalogSchema.parse({
      items: services.map(service => ({ available: readyExamCodes.has(service.examCode), service })),
    })
  }

  /**
   * 读取当前 Workspace/Epoch 的申请状态；门诊由宿主责任校验，住院按当前岗位绑定。
   */
  state(context: ActorContext, caseId: string) {
    if (['inpatient-doctor', 'ward-nurse'].includes(context.roleCode)) {
      assertInpatientRequestScopeFromPort(this.#contextPort, context, caseId)
    }
    const draft = this.#repository.findExaminationDraftState(context, caseId)
    return examinationRequestStateSchema.parse({
      ...(draft?.draft_service_snapshot_json === null || draft?.draft_service_snapshot_json === undefined
        ? {}
        : {
            draft: {
              indication: draft.draft_indication,
              service: JSON.parse(draft.draft_service_snapshot_json),
            },
          }),
      draftVersion: draft?.version ?? 0,
      requests: this.#projectedRequests(context, caseId),
    })
  }

  hasDraft(context: ActorContext, caseId: string): boolean {
    return typeof this.#repository.findExaminationDraftState(context, caseId)?.draft_service_id === 'string'
  }

  saveDraft(input: {
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    indication: string
    serviceId: string
  }) {
    return this.#commands.execute(
      {
        context: input.context,
        dataSchema: examinationRequestDraftResponseSchema.shape.data,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        input: {
          encounterId: input.encounterId,
          expectedDraftVersion: input.expectedDraftVersion,
          indication: input.indication,
          serviceId: input.serviceId,
        },
        operation: 'examination-request.save-draft',
        authorize: () => {
          this.#assertRole(input.context, ['outpatient-doctor'])
          const outpatientCase = this.#host.caseByEncounter(input.context, input.encounterId)
          this.#host.assertCaseResponsibility(input.context, outpatientCase.case_id)
        },
      },
      transaction => this.applySaveDraft(transaction, input),
    )
  }

  applySaveDraft(
    _transaction: CommandTransaction,
    input: {
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
      indication: string
      serviceId: string
    },
  ) {
    const outpatientCase = this.#caseForAction(input.context, input.encounterId)
    this.#host.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    const service = this.#activeService(input.context, input.serviceId)
    const current = this.#repository.findExaminationDraftState(input.context, outpatientCase.case_id)
    if ((current?.version ?? 0) !== input.expectedDraftVersion) throw this.#draftConflict()
    const draftVersion = input.expectedDraftVersion + 1
    const now = this.#host.virtualTime(input.context)
    if (current === undefined) {
      this.#repository.insertExaminationDraftState(input.context, {
        caseId: outpatientCase.case_id,
        version: draftVersion,
        serviceId: service.id,
        indication: input.indication,
        serviceSnapshotJson: JSON.stringify(service),
        updatedBy: input.context.actorId,
        updatedAt: now,
      })
    } else {
      this.#updateDraft(input.context, outpatientCase.case_id, current.version, {
        indication: input.indication,
        now,
        service,
      })
    }
    return { data: { caseId: outpatientCase.case_id, draftVersion }, effects: [] }
  }

  deleteDraft(input: {
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }) {
    return this.#commands.execute(
      {
        context: input.context,
        dataSchema: examinationRequestDraftResponseSchema.shape.data,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        input: { encounterId: input.encounterId, expectedDraftVersion: input.expectedDraftVersion },
        operation: 'examination-request.delete-draft',
        authorize: () => {
          this.#assertRole(input.context, ['outpatient-doctor'])
          const outpatientCase = this.#host.caseByEncounter(input.context, input.encounterId)
          this.#host.assertCaseResponsibility(input.context, outpatientCase.case_id)
        },
      },
      transaction => this.applyDeleteDraft(transaction, input),
    )
  }

  applyDeleteDraft(
    _transaction: CommandTransaction,
    input: {
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
    },
  ) {
    const outpatientCase = this.#caseForAction(input.context, input.encounterId)
    this.#host.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    const current = this.#repository.findExaminationDraftState(input.context, outpatientCase.case_id)
    if (current?.version !== input.expectedDraftVersion || current.draft_service_id === null) {
      throw this.#draftConflict({
        currentStatus: current === undefined ? 'missing' : current.draft_service_id === null ? 'empty' : 'draft',
        ...(current === undefined ? {} : { currentVersion: String(current.version) }),
        expectedVersion: String(input.expectedDraftVersion),
        owner: 'examination-request-draft',
        resource: `ExaminationRequestDraft/${outpatientCase.case_id}`,
      })
    }
    this.#updateDraft(input.context, outpatientCase.case_id, current.version, {
      now: this.#host.virtualTime(input.context),
    })
    const draftVersion = current.version + 1
    return {
      data: { caseId: outpatientCase.case_id, draftVersion },
      effects: [
        {
          kind: 'updated' as const,
          reference: `ExaminationRequestDraft/${outpatientCase.case_id}`,
          versionId: String(draftVersion),
        },
      ],
    }
  }

  issue(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    /** 当前至少有一套已发布且已安装服务的检查；本院未开展的服务不能开立。 */
    readyExamCodes: ReadonlySet<ExaminationExamCode>
  }) {
    const pendingEvents: PendingDiagnosticsEvent[] = []
    const response = this.#commands.execute(
      {
        context: input.context,
        dataSchema: issueExaminationRequestResponseSchema.shape.data,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        input: {
          ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
          encounterId: input.encounterId,
          expectedDraftVersion: input.expectedDraftVersion,
        },
        operation: 'examination-request.issue',
        authorize: () => {
          this.#assertRole(input.context, ['outpatient-doctor'])
          const outpatientCase = this.#host.caseByEncounter(input.context, input.encounterId)
          this.#host.assertCaseResponsibility(input.context, outpatientCase.case_id)
        },
      },
      transaction => this.applyIssue(transaction, input, pendingEvents),
    )
    this.#events.flush(pendingEvents)
    return response
  }

  applyIssue(
    transaction: CommandTransaction,
    input: {
      clinicalOverride?: ClinicalOverrideInput | undefined
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
      /** 当前至少有一套已发布且已安装服务的检查；本院未开展的服务不能开立。 */
      readyExamCodes: ReadonlySet<ExaminationExamCode>
      supportingInfo?: Array<{ reference: { reference: string } }>
    },
    pendingEvents?: PendingDiagnosticsEvent[],
  ) {
    const outpatientCase = this.#caseForAction(input.context, input.encounterId)
    this.#host.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    const draft = this.#repository.findExaminationDraftState(input.context, outpatientCase.case_id)
    if (
      draft?.version !== input.expectedDraftVersion
      || draft.draft_service_id === null
      || draft.draft_indication === null
      || draft.draft_service_snapshot_json === null
    ) {
      throw this.#draftConflict()
    }
    this.#contextPort.assertOutpatientOrderPrerequisites(input.context, outpatientCase.case_id)
    // 开立使用草稿保存时冻结的服务定义；服务此后变更时要求重新保存草稿。
    const service = examinationServiceSnapshotSchema.parse(JSON.parse(draft.draft_service_snapshot_json))
    if (JSON.stringify(this.#activeService(input.context, service.id)) !== JSON.stringify(service)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'CATALOG_CONFLICT',
        'The examination service changed after the draft was saved',
      )
    }
    if (!input.readyExamCodes.has(service.examCode)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'CATALOG_CONFLICT',
        'The examination service is not currently offered',
      )
    }
    if (this.#repository.hasActiveRequestForCatalogItem(input.context, outpatientCase.case_id, service.id)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'EXAMINATION_REQUEST_DUPLICATE',
        'An active examination request already exists for this service',
      )
    }
    const now = this.#host.virtualTime(input.context)
    const quality = this.#host.enforceOrderIndication?.({
      asOf: now,
      candidateCodes: [service.code, service.examCode, service.id],
      catalogItemId: service.id,
      caseId: outpatientCase.case_id,
      clinicalOverride: input.clinicalOverride,
      context: input.context,
      itemCode: service.code,
      operation: 'examination-request.issue',
      orderDisplay: service.name,
      orderKind: 'examination',
      patientId: outpatientCase.patient_id,
      subjectReference: `Encounter/${input.encounterId}`,
    }) ?? { effects: [] }
    const requestId = uuidv7()
    const authoredBy = input.context.practitionerId ?? input.context.actorId
    const serviceRequest = transaction.fhir.create(input.context, {
      resourceType: 'ServiceRequest',
      id: uuidv7(),
      status: 'active',
      intent: 'order',
      category: [
        {
          coding: [{ code: '363679005', display: 'Examination', system: 'http://snomed.info/sct' }],
        },
      ],
      code: {
        concept: {
          coding: [{ code: service.code, display: service.name, system: examinationServiceCodeSystem }],
          text: service.name,
        },
      },
      subject: { reference: `Patient/${outpatientCase.patient_id}` },
      encounter: { reference: `Encounter/${input.encounterId}` },
      authoredOn: now,
      requester: { reference: `PractitionerRole/${input.context.practitionerRoleId}` },
      ...(input.supportingInfo && input.supportingInfo.length > 0 ? { supportingInfo: input.supportingInfo } : {}),
      reason: [{ concept: { text: draft.draft_indication } }],
    })
    const task = transaction.fhir.create(input.context, {
      resourceType: 'Task',
      id: uuidv7(),
      status: 'requested',
      intent: 'order',
      code: {
        coding: [
          {
            code: 'examination-request-execution',
            system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/task-kind',
          },
        ],
        text: `${service.name}执行`,
      },
      focus: { reference: `ServiceRequest/${serviceRequest.id}` },
      for: { reference: `Patient/${outpatientCase.patient_id}` },
      encounter: { reference: `Encounter/${input.encounterId}` },
      authoredOn: now,
      requester: { reference: `PractitionerRole/${input.context.practitionerRoleId}` },
      owner: { reference: 'Organization/organization-clinmesh' },
    })
    this.#repository.insertClinicalRequest(input.context, {
      requestId,
      caseId: outpatientCase.case_id,
      requestKind: 'examination',
      catalogItemId: service.id,
      serviceSnapshotJson: JSON.stringify(service),
      indicationCode: freeTextIndicationCode,
      serviceRequestId: serviceRequest.id!,
      executionTaskId: task.id!,
      authoredBy,
      authoredAt: now,
    })
    this.#repository.insertExaminationRequestDetail(input.context, {
      requestId,
      examCode: service.examCode,
      indication: draft.draft_indication,
    })
    this.#updateDraft(input.context, outpatientCase.case_id, draft.version, { now })
    const isInpatient = inpatientRequestOwnerFromPort(this.#contextPort, input.context, outpatientCase.case_id) !== undefined
    const billing = isInpatient
      ? undefined
      : this.#billing.issueOutpatientInvestigation(transaction, input.context, {
          requestId,
          serviceRequestId: serviceRequest.id!,
          caseId: outpatientCase.case_id,
          category: 'examination',
          descriptionZh: service.name,
          descriptionEn: service.name,
          price: service.outpatientBilling,
          coverageJson: freezeCatalogCoverageJson(
            `synthetic-op-examination:ServiceRequest/${serviceRequest.id!}`,
            `item-v${service.version}`,
            service.insuranceCoverage,
          ),
          now,
        })
    this.#events.record(
      pendingEvents,
      DIAGNOSTICS_REQUEST_CREATED_EVENT,
      {
        requestId,
        caseId: outpatientCase.case_id,
        encounterId: input.encounterId,
        kind: 'examination',
        scope: isInpatient ? 'inpatient' : 'outpatient',
        serviceRequestId: serviceRequest.id!,
        executionTaskId: task.id!,
        catalogItemId: service.id,
        authoredBy,
      },
      { workspaceId: input.context.workspaceId, epoch: input.context.epoch, occurredAt: now },
    )
    return {
      data: {
        caseId: outpatientCase.case_id,
        draftVersion: draft.version + 1,
        request: this.#projectedRequest(input.context, requestId),
      },
      effects: [...[serviceRequest, task].map(resourceEffect), ...(billing?.effects ?? []), ...quality.effects],
      ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
    }
  }

  cancel(input: {
    context: ActorContext
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reasonCode: 'no-longer-needed'
    requestId: string
  }) {
    const pendingEvents: PendingDiagnosticsEvent[] = []
    try {
      const response = this.#commands.execute(
        {
          authorize: () => {
            this.#assertRole(input.context, ['outpatient-doctor'])
            const request = this.#repository.findExaminationRequestRow(input.context, input.requestId)
            if (request === undefined) {
              throw createDiagnosticsWorkflowError(
                this.#contextPort,
                'WORKFLOW_CONFLICT',
                'The examination request was not found',
              )
            }
            this.#host.assertCaseResponsibility(input.context, request.case_id)
            if (request.authored_by !== (input.context.practitionerId ?? input.context.actorId)) {
              throw createDiagnosticsWorkflowError(
                this.#contextPort,
                'WORKFLOW_CONFLICT',
                'The examination request was not found',
              )
            }
          },
          context: input.context,
          dataSchema: examinationRequestActionResponseSchema.shape.data,
          expectedVersions: input.expectedVersions,
          idempotencyKey: input.idempotencyKey,
          input: {
            expectedRequestVersion: input.expectedRequestVersion,
            reasonCode: input.reasonCode,
            requestId: input.requestId,
          },
          operation: 'examination-request.cancel',
        },
        (transaction) => {
          const request = this.#requiredRequest(input.context, input.requestId)
          this.#host.assertExpectedVersions(input.expectedVersions, [
            `ServiceRequest/${request.service_request_id}`,
            `Task/${request.execution_task_id}`,
          ])
          const cancelled = this.#requests.cancel(
            examinationRequestPolicy,
            transaction,
            input.context,
            request,
            {
              expectedRequestVersion: input.expectedRequestVersion,
              now: this.#host.virtualTime(input.context),
              reasonCode: input.reasonCode,
            },
            pendingEvents,
          )
          return {
            data: { request: this.#projectedRequest(input.context, request.request_id) },
            effects: [...[cancelled.serviceRequest, cancelled.task].map(resourceEffect), ...cancelled.chargeEffects],
          }
        },
      )
      this.#events.flush(pendingEvents)
      return response
    } catch (error) {
      if (!(error instanceof ExpectedVersionConflictError)) throw error
      throw this.#requests.relatedVersionConflict(
        examinationRequestPolicy,
        this.#requiredRequest(input.context, input.requestId),
        input.expectedRequestVersion,
      )
    }
  }

  accept(input: { context: ActorContext; eventId: string; requestId: string }) {
    const pendingEvents: PendingDiagnosticsEvent[] = []
    const response = this.#commands.execute(
      {
        context: input.context,
        dataSchema: systemResponseSchema,
        expectedVersions: {},
        idempotencyKey: input.eventId,
        input: { requestId: input.requestId },
        operation: 'examination-request.accept',
      },
      (transaction) => {
        this.#assertRole(input.context, ['ris-system'])
        const request = this.#requiredRequest(input.context, input.requestId)
        const accepted = this.#requests.accept(
          examinationRequestPolicy,
          transaction,
          input.context,
          request,
          this.#host.virtualTime(input.context),
          pendingEvents,
        )
        return accepted.status === 'cancelled'
          ? { data: { requestId: request.request_id, status: 'cancelled' as const }, effects: [] }
          : {
              data: { requestId: request.request_id, status: 'accepted' as const },
              effects: [resourceEffect(accepted.task)],
            }
      },
    )
    this.#events.flush(pendingEvents)
    return response
  }

  start(input: { context: ActorContext; eventId: string; requestId: string }) {
    const pendingEvents: PendingDiagnosticsEvent[] = []
    const response = this.#commands.execute(
      {
        context: input.context,
        dataSchema: systemResponseSchema,
        expectedVersions: {},
        idempotencyKey: input.eventId,
        input: { requestId: input.requestId },
        operation: 'examination-request.start',
      },
      (transaction) => {
        this.#assertRole(input.context, ['ris-system'])
        const request = this.#requiredRequest(input.context, input.requestId)
        const task = this.#requests.start(
          examinationRequestPolicy,
          transaction,
          input.context,
          request,
          {
            enqueueReport: true,
            now: this.#host.virtualTime(input.context),
          },
          pendingEvents,
        )
        return {
          data: { requestId: request.request_id, status: 'in-progress' as const },
          effects: [resourceEffect(task)],
        }
      },
    )
    this.#events.flush(pendingEvents)
    return response
  }

  /** 在同一事务发布本院检查记录、报告、Provenance 与申请完成效果。 */
  report(input: { context: ActorContext; eventId: string; requestId: string; result: ExaminationResult }) {
    const pendingEvents: PendingDiagnosticsEvent[] = []
    const response = this.#commands.execute(
      {
        context: input.context,
        dataSchema: reportSystemResponseSchema,
        expectedVersions: {},
        idempotencyKey: input.eventId,
        input: { requestId: input.requestId, snapshotId: input.result.snapshotId },
        operation: 'examination-request.report',
      },
      (transaction) => {
        this.#assertRole(input.context, ['ris-system'])
        const request = this.#requiredRequest(input.context, input.requestId)
        if (request.status === 'reported' && request.diagnostic_report_id !== null) {
          return {
            data: {
              requestId: request.request_id,
              diagnosticReportId: request.diagnostic_report_id,
              status: 'reported' as const,
            },
            effects: [],
          }
        }
        if (request.status !== 'in-progress') {
          throw createDiagnosticsWorkflowError(
            this.#contextPort,
            'WORKFLOW_CONFLICT',
            'Only an in-progress functional examination can be reported',
          )
        }
        const serviceRequest = transaction.fhir.read(input.context, 'ServiceRequest', request.service_request_id)
        const task = transaction.fhir.read(input.context, 'Task', request.execution_task_id)
        const now = this.#host.virtualTime(input.context)
        const service = examinationServiceSnapshotSchema.parse(JSON.parse(request.service_snapshot_json))
        const observations = input.result.content.results.map(result =>
          transaction.fhir.create(input.context, {
            resourceType: 'Observation',
            id: uuidv7(),
            status: 'final',
            code: {
              coding: [{ system: examinationServiceCodeSystem, code: result.code, display: result.display }],
              text: result.display,
            },
            subject: { reference: `Patient/${request.patient_id}` },
            encounter: { reference: `Encounter/${request.encounter_id}` },
            effectiveDateTime: now,
            basedOn: [{ reference: `ServiceRequest/${request.service_request_id}` }],
            ...(typeof result.value === 'number'
              ? {
                  valueQuantity: {
                    value: result.value,
                    ...(result.unit === undefined
                      ? {}
                      : { unit: result.unit.display, system: result.unit.system, code: result.unit.code }),
                  },
                }
              : typeof result.value === 'boolean'
                ? { valueBoolean: result.value }
                : typeof result.value === 'string'
                  ? { valueString: result.value }
                  : { valueCodeableConcept: { coding: [result.value] } }),
            interpretation: [
              {
                coding: [
                  {
                    system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation',
                    code: { normal: 'N', high: 'H', low: 'L', abnormal: 'A' }[result.interpretation],
                  },
                ],
              },
            ],
            referenceRange: [{ text: result.referenceRange.text }],
          }),
        )
        const report = transaction.fhir.create(input.context, {
          resourceType: 'DiagnosticReport',
          id: uuidv7(),
          status: 'final',
          code: {
            coding: [{ system: examinationServiceCodeSystem, code: service.code, display: service.name }],
            text: `${service.name}报告`,
          },
          subject: { reference: `Patient/${request.patient_id}` },
          encounter: { reference: `Encounter/${request.encounter_id}` },
          basedOn: [{ reference: `ServiceRequest/${request.service_request_id}` }],
          effectiveDateTime: now,
          issued: now,
          result: observations.map(item => ({ reference: `Observation/${item.id}` })),
          conclusion: input.result.content.conclusion,
        })
        this.#repository.insertExaminationReportContent(input.context, {
          diagnosticReportId: report.id!,
          requestId: request.request_id,
          caseId: request.case_id,
          contentJson: JSON.stringify(input.result.content),
          issuedAt: now,
        })
        const completed = this.#requests.completeReport(
          examinationRequestPolicy,
          transaction,
          input.context,
          request,
          {
            diagnosticReportId: report.id!,
            now,
            resultSnapshotId: input.result.snapshotId,
            serviceRequest,
            task,
          },
          pendingEvents,
        )
        this.#host.reportPublished(
          transaction,
          input.context,
          request.case_id,
          `DiagnosticReport/${report.id}/_history/${report.meta!.versionId}`,
        )
        const provenance = transaction.fhir.createImmutable(input.context, {
          resourceType: 'Provenance',
          id: uuidv7(),
          target: [report, ...observations, completed.serviceRequest, completed.task].map(item => ({
            reference: `${item.resourceType}/${item.id}`,
          })),
          recorded: now,
          activity: { text: 'Functional examination report issuance' },
          agent: provenanceAgents(input.context, 'Functional examination report issuer'),
        })
        return {
          data: { requestId: request.request_id, diagnosticReportId: report.id!, status: 'reported' as const },
          effects: [...observations, report, provenance, completed.serviceRequest, completed.task]
            .map(resourceEffect)
            .concat(completed.chargeEffects),
        }
      },
    )
    this.#events.flush(pendingEvents)
    return response
  }

  fail(input: { context: ActorContext; error: { code: string; message: string }; eventId: string; requestId: string }) {
    const pendingEvents: PendingDiagnosticsEvent[] = []
    const response = this.#commands.execute(
      {
        context: input.context,
        dataSchema: systemResponseSchema,
        expectedVersions: {},
        idempotencyKey: input.eventId,
        input: { errorCode: input.error.code, requestId: input.requestId },
        operation: 'examination-request.fail',
      },
      (transaction) => {
        this.#assertRole(input.context, ['ris-system'])
        const request = this.#requiredRequest(input.context, input.requestId)
        const failedTask = this.#requests.failGeneration(
          examinationRequestPolicy,
          transaction,
          input.context,
          request,
          {
            error: input.error,
            now: this.#host.virtualTime(input.context),
          },
          pendingEvents,
        )
        return {
          data: { requestId: request.request_id, status: 'generation-failed' as const },
          effects: failedTask === undefined ? [] : [resourceEffect(failedTask)],
        }
      },
    )
    this.#events.flush(pendingEvents)
    return response
  }

  retry(input: {
    context: ActorContext
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
  }) {
    const pendingEvents: PendingDiagnosticsEvent[] = []
    const response = this.#commands.execute(
      {
        authorize: () => {
          this.#assertRole(input.context, ['outpatient-doctor'])
          const request = this.#repository.findExaminationRequestRow(input.context, input.requestId)
          if (request !== undefined) {
            this.#host.assertCaseResponsibility(input.context, request.case_id)
          }
        },
        context: input.context,
        dataSchema: examinationRequestActionResponseSchema.shape.data,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        input: { expectedRequestVersion: input.expectedRequestVersion, requestId: input.requestId },
        operation: 'examination-request.retry',
      },
      (transaction) => {
        this.#assertRole(input.context, ['outpatient-doctor'])
        const request = this.#requiredRequest(input.context, input.requestId)
        this.#requests.assertRetryable(examinationRequestPolicy, input.context, request, input.expectedRequestVersion)
        if (
          request.generation_error_code === 'INVESTIGATION_UNSUPPORTED'
          || request.generation_error_code === 'INVESTIGATION_TRUTH_INCOMPATIBLE'
        ) {
          throw createDiagnosticsWorkflowError(
            this.#contextPort,
            'WORKFLOW_CONFLICT',
            'The examination source cannot produce a compatible result; cancel or revise the request',
          )
        }
        this.#host.assertExpectedVersions(input.expectedVersions, [`Task/${request.execution_task_id}`])
        const task = this.#requests.retryGeneration(
          examinationRequestPolicy,
          transaction,
          input.context,
          request,
          this.#host.virtualTime(input.context),
          pendingEvents,
        )
        return {
          data: { request: this.#projectedRequest(input.context, request.request_id) },
          effects: [resourceEffect(task)],
        }
      },
    )
    this.#events.flush(pendingEvents)
    return response
  }

  acknowledge(input: {
    context: ActorContext
    diagnosticReportId: string
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
  }) {
    const pendingEvents: PendingDiagnosticsEvent[] = []
    const response = this.#commands.execute(
      {
        authorize: () => {
          this.#assertRole(input.context, ['outpatient-doctor'])
          const request = this.#repository.findExaminationRequestRow(input.context, input.requestId)
          if (request !== undefined) {
            this.#host.assertCaseResponsibility(input.context, request.case_id)
          }
        },
        context: input.context,
        dataSchema: acknowledgeExaminationReportResponseSchema.shape.data,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        input: {
          diagnosticReportId: input.diagnosticReportId,
          expectedRequestVersion: input.expectedRequestVersion,
          requestId: input.requestId,
        },
        operation: 'examination-report.acknowledge',
      },
      (transaction) => {
        this.#assertRole(input.context, ['outpatient-doctor'])
        this.#host.assertExpectedVersions(input.expectedVersions, [`DiagnosticReport/${input.diagnosticReportId}`])
        const request = this.#requiredRequest(input.context, input.requestId)
        const acknowledgement = this.#requests.acknowledge(
          examinationRequestPolicy,
          transaction,
          input.context,
          request,
          {
            assertReportContent: () => {
              this.#reportContent(input.context, input.diagnosticReportId)
            },
            diagnosticReportId: input.diagnosticReportId,
            expectedRequestVersion: input.expectedRequestVersion,
            now: this.#host.virtualTime(input.context),
          },
          pendingEvents,
        )
        return {
          data: {
            acknowledgementId: acknowledgement.acknowledgementId,
            acknowledgedAt: acknowledgement.acknowledgedAt,
            acknowledgedBy: acknowledgement.acknowledgedBy,
            diagnosticReportId: acknowledgement.diagnosticReportId,
            requestId: acknowledgement.requestId,
            requestVersion: acknowledgement.requestVersion,
            status: 'acknowledged' as const,
          },
          effects: acknowledgement.created
            ? [
                {
                  kind: 'created' as const,
                  reference: `ReportAcknowledgement/${acknowledgement.acknowledgementId}`,
                  versionId: '1',
                },
              ]
            : [],
        }
      },
    )
    this.#events.flush(pendingEvents)
    return response
  }

  publishedReportText(context: ActorContext, caseId: string, diagnosticReportId: string) {
    const row = this.#reportContent(context, diagnosticReportId)
    if (row.case_id !== caseId) {
      throw createDiagnosticsWorkflowError(this.#contextPort, 'WORKFLOW_CONFLICT', '功能检查报告不属于该病例')
    }
    const report = this.#reportVersions(context, row.request_id, diagnosticReportId)[0]!
    return {
      text: [report.technique, report.findings, report.impression].join('\n'),
      reportContentHash: canonicalJsonHash(JSON.parse(row.content_json)),
    }
  }

  #assertRole(context: ActorContext, roles: readonly string[]): void {
    if (!roles.includes(context.roleCode)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'ROLE_NOT_ALLOWED',
        'The active Practitioner Role cannot perform this action',
      )
    }
  }

  #caseForAction(context: ActorContext, encounterId: string) {
    const admission = assertInpatientRequestScopeFromPort(this.#contextPort, context, encounterId, ['inpatient-doctor'])
    if (admission !== undefined) {
      if (admission.status !== 'admitted' || admission.source_case_id === null) {
        throw createDiagnosticsWorkflowError(this.#contextPort, 'WORKFLOW_CONFLICT', '本次住院缺少可用合成病例来源或不在院')
      }
      return { case_id: admission.admission_id, patient_id: admission.patient_id, status: 'admitted' }
    }
    this.#assertRole(context, ['outpatient-doctor'])
    const outpatientCase = this.#host.caseByEncounter(context, encounterId)
    this.#host.assertCaseResponsibility(context, outpatientCase.case_id)
    if (outpatientCase.status !== 'first-visit' || !this.#host.hasConsultation(context, outpatientCase.case_id)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        'The Encounter cannot edit or issue an examination request',
      )
    }
    return outpatientCase
  }

  #activeService(context: ActorContext, serviceId: string): ExaminationServiceSnapshot {
    const row = this.#catalog.findActiveServiceByConfigKey(
      context.workspaceId,
      context.epoch,
      serviceId,
      'examinationService',
    )
    if (row === undefined) {
      throw createDiagnosticsWorkflowError(this.#contextPort, 'CATALOG_CONFLICT', 'The examination service is unavailable')
    }
    return examinationServiceSnapshotSchema.parse(JSON.parse(row.config_json).examinationService)
  }

  /** 以版本 CAS 更新草稿；不给内容时清空草稿。 */
  #updateDraft(
    context: ActorContext,
    caseId: string,
    currentVersion: number,
    input: { indication?: string; now: string; service?: ExaminationServiceSnapshot },
  ): void {
    const changed = this.#repository.updateExaminationDraftState(context, {
      caseId,
      currentVersion,
      serviceId: input.service?.id ?? null,
      indication: input.service === undefined ? null : (input.indication ?? null),
      serviceSnapshotJson: input.service === undefined ? null : JSON.stringify(input.service),
      updatedBy: context.actorId,
      updatedAt: input.now,
    })
    if (!changed) throw this.#draftConflict()
  }

  #draftConflict(conflict?: ApiConflict): Error {
    return createDiagnosticsWorkflowError(
      this.#contextPort,
      'EXAMINATION_REQUEST_VERSION_CONFLICT',
      'The examination request draft version has changed',
      conflict,
    )
  }

  #requiredRequest(context: ActorContext, requestId: string): ExaminationRequestRow {
    const request = this.#repository.findExaminationRequestRow(context, requestId)
    if (request === undefined) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        'The examination request was not found',
      )
    }
    return request
  }

  #projectedRequests(context: ActorContext, caseId: string) {
    return this.#repository
      .listExaminationRequestRows(context, caseId)
      .map(request => this.#project(context, request))
  }

  #projectedRequest(context: ActorContext, requestId: string) {
    return this.#project(context, this.#requiredRequest(context, requestId))
  }

  #project(context: ActorContext, request: ExaminationRequestRow) {
    const serviceRequest = this.#fhir.read(context, 'ServiceRequest', request.service_request_id)
    const task = this.#fhir.read(context, 'Task', request.execution_task_id)
    const reports = request.diagnostic_report_id === null
      ? []
      : this.#reportVersions(context, request.request_id, request.diagnostic_report_id)
    return examinationRequestSchema.parse({
      billing: this.#billing.readOutpatientInvestigation(context, request.request_id),
      authoredAt: serviceRequest.authoredOn,
      ...(request.generation_error_code === null || request.generation_error_message === null
        ? {}
        : { generationError: { code: request.generation_error_code, message: request.generation_error_message } }),
      id: request.request_id,
      indication: request.indication,
      previousReports: reports.slice(0, -1),
      ...(reports.length === 0 ? {} : { report: reports.at(-1) }),
      service: JSON.parse(request.service_snapshot_json),
      serviceRequestId: request.service_request_id,
      serviceRequestVersion: serviceRequest.meta?.versionId ?? '1',
      status: request.status,
      taskId: request.execution_task_id,
      taskVersion: task.meta?.versionId ?? '1',
      version: request.version,
    })
  }

  #reportVersions(context: ActorContext, requestId: string, diagnosticReportId: string) {
    const row = this.#reportContent(context, diagnosticReportId)
    if (row.request_id !== requestId) {
      throw createDiagnosticsWorkflowError(this.#contextPort, 'WORKFLOW_CONFLICT', '功能检查报告不属于该申请')
    }
    const content = investigationResultContentSchema.parse(JSON.parse(row.content_json))
    const report = this.#fhir.read(context, 'DiagnosticReport', diagnosticReportId)
    const acknowledgement = this.#repository.findReportAcknowledgement(context, diagnosticReportId)
    return [
      examinationReportSchema.parse({
        diagnosticReportId,
        diagnosticReportVersion: report.meta!.versionId,
        examinedAt: row.issued_at,
        issuedAt: row.issued_at,
        findings: content.results
          .map(
            item =>
              `${item.display}：${typeof item.value === 'object' ? item.value.display : String(item.value)}${item.unit?.display ?? ''}`,
          )
          .join('；'),
        impression: content.conclusion,
        technique: examinationServiceSnapshotSchema.parse(
          JSON.parse(this.#requiredRequest(context, requestId).service_snapshot_json),
        ).method,
        results: content.results,
        status: 'final',
        revisionNumber: 1,
        ...(acknowledgement === undefined
          ? {}
          : {
              acknowledgement: {
                id: acknowledgement.acknowledgement_id,
                acknowledgedAt: acknowledgement.acknowledged_at,
                acknowledgedBy: acknowledgement.acknowledged_by,
              },
            }),
      }),
    ]
  }

  #reportContent(context: ActorContext, diagnosticReportId: string) {
    const row = this.#repository.findExaminationReportContent(context, diagnosticReportId)
    if (row === undefined) {
      throw createDiagnosticsWorkflowError(this.#contextPort, 'WORKFLOW_CONFLICT', '功能检查报告不存在')
    }
    return row
  }
}
