import type { ClinicalOverrideInput, ClinicalQualityReceipt } from '@clinmesh/contracts/clinical-quality'
import type { FhirResource } from '@clinmesh/contracts/fhir'
import {
  acknowledgeImagingReportResponseSchema,
  caseImagingServiceCatalogSchema,
  correctImagingReportResponseSchema,
  imagingReportSchema,
  imagingRequestActionResponseSchema,
  imagingRequestDraftResponseSchema,
  imagingRequestSchema,
  imagingRequestStateSchema,
  imagingServiceSnapshotSchema,
  issueImagingRequestResponseSchema,
  signedDiagnosticReportStatusSchema,
  type ApiConflict,
  type ImagingServiceSnapshot,
} from '@clinmesh/contracts/his'
import type { ImagingExamCode } from '@clinmesh/contracts/imaging'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  ExpectedVersionConflictError,
  commandRequestHash,
  provenanceAgents,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
  type CommandTransaction,
  type FhirRepository,
} from '../../../kernel/index.ts'
import {
  CLASS_B_10_COVERAGE,
  freezeCatalogCoverageJson,
  type BillingInvestigationPort,
} from '../../billing/ports.ts'
import type { HospitalCatalogRepository } from '../../hospital-catalog/index.ts'
import {
  imagingRequestPolicy,
  imagingServiceBaseline,
} from '../domain/request-policies.ts'
import type {
  DiagnosticsRepository,
  ImagingRequestRow,
  ReportRevisionRow,
} from '../infra/diagnostics-repository.ts'
import {
  DIAGNOSTICS_REPORT_CORRECTED_HOOK,
  DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  type DiagnosticsContextPort,
  type DiagnosticsLegacyDraftOwnershipGuard,
  type ImagingResult,
} from '../ports.ts'
import {
  assertInpatientRequestScopeFromPort,
  inpatientRequestOwnerFromPort,
} from './clinical-request-context.ts'
import type { ClinicalRequestKernel } from './clinical-request-kernel.ts'
import { createDiagnosticsWorkflowError } from './diagnostics-events.ts'

export { imagingRequestPolicy, imagingServiceBaseline }
export type { ImagingResult }

const imagingServiceCodeSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/imaging-service'
const freeTextIndicationCode = 'free-text'

const systemResponseSchema = z.object({
  requestId: z.string().min(1),
  status: z.enum(['accepted', 'cancelled', 'generation-failed', 'in-progress']),
}).strict()

const reportSystemResponseSchema = z.object({
  diagnosticReportId: z.string().min(1),
  requestId: z.string().min(1),
  status: z.literal('reported'),
  studyId: z.string().min(1),
}).strict()

/** 放射适配器使用的门诊工作流能力：病例定位、责任校验与当前 Virtual Time。 */
export interface ImagingRequestHost {
  assertCaseResponsibility(context: ActorContext, caseId: string): void
  assertCaseReadable?(context: ActorContext, caseId: string): void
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
  virtualTime(context: ActorContext): string
}

function resourceEffect(resource: FhirResource) {
  return {
    kind: resource.meta?.versionId === '1' ? 'created' as const : 'updated' as const,
    reference: `${resource.resourceType}/${resource.id}`,
    versionId: resource.meta?.versionId ?? '1',
  }
}

/**
 * 放射申请适配器：草稿、开立、执行、报告、已阅和更正。申请生命周期（受理、开始、失败、重试、取消、
 * 确认已阅与修订关联）由共享申请内核承担，这里只拥有放射的内容规则与本院检查记录。
 */
export class ImagingRequestService {
  readonly #billing: BillingInvestigationPort
  readonly #catalog: HospitalCatalogRepository
  readonly #commands: CommandExecutor
  readonly #contextPort: DiagnosticsContextPort
  readonly #fhir: FhirRepository
  readonly #host: ImagingRequestHost
  readonly #repository: DiagnosticsRepository
  readonly #requests: ClinicalRequestKernel
  #legacyDraftOwnershipGuard: DiagnosticsLegacyDraftOwnershipGuard | undefined

  constructor(input: {
    billing: BillingInvestigationPort
    catalog: HospitalCatalogRepository
    commands: CommandExecutor
    contextPort: DiagnosticsContextPort
    fhir: FhirRepository
    host: ImagingRequestHost
    repository: DiagnosticsRepository
    requests: ClinicalRequestKernel
  }) {
    this.#billing = input.billing
    this.#catalog = input.catalog
    this.#commands = input.commands
    this.#contextPort = input.contextPort
    this.#fhir = input.fhir
    this.#host = input.host
    this.#repository = input.repository
    this.#requests = input.requests
  }

  /** 把基线放射服务写入每个活动 Epoch 的本院服务目录；已存在的服务不改动。 */
  ensureServices(): void {
    const epochs = this.#contextPort.listActiveWorkspaceEpochs()
    for (const current of epochs) {
      for (const service of imagingServiceBaseline) {
        const priceFen = service.examCode === 'chest-radiograph' ? 8000 : 30000
        this.#catalog.ensureBaselineHospitalService({
          workspaceId: current.workspaceId,
          epoch: current.epoch,
          serviceId: service.id,
          code: service.code,
          nameZh: service.name,
          nameEn: service.name,
          version: service.version,
          initialConfigJson: JSON.stringify({ imagingService: service }),
          serviceConfigKey: 'imagingService',
          outpatientBillingJson: JSON.stringify(service.outpatientBilling),
          insuranceCoverageJson: JSON.stringify(service.insuranceCoverage),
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
            insuranceCoverage: CLASS_B_10_COVERAGE,
          }),
          inpatientInvestigationBillingCoverageJson: JSON.stringify(CLASS_B_10_COVERAGE),
        })
      }
    }
  }

  /** 医生可开立的放射服务；是否开展由医院启用状态与素材就绪共同决定，不参考病例病情。 */
  serviceCatalog(context: ActorContext, readyExamCodes: ReadonlySet<ImagingExamCode>) {
    this.#assertRole(context, ['outpatient-doctor', 'inpatient-doctor', 'ward-nurse'])
    const services = this.#catalog
      .listActiveServicesByConfigKey(context.workspaceId, context.epoch, 'imagingService')
      .map(row => imagingServiceSnapshotSchema.parse(JSON.parse(row.config_json).imagingService))
    return caseImagingServiceCatalogSchema.parse({
      items: services.map(service => ({ available: readyExamCodes.has(service.examCode), service })),
    })
  }

  /**
   * 阅片读取的授权：门诊医生、当前 Workspace/Epoch 内已发布且未取消的检查、具备病例读取权或对应报告复核授权；
   * 住院检查则核对住院医生/病区护士科室与病区归属。
   * 检查不存在时返回 undefined；岗位或责任不符时抛出权限错误。
   */
  studyAccess(context: ActorContext, studyId: string) {
    this.#assertRole(context, ['outpatient-doctor', 'inpatient-doctor', 'ward-nurse'])
    const study = this.#repository.findPublishedImagingStudy(context, studyId)
    if (study === undefined) return undefined
    if (context.roleCode === 'outpatient-doctor') {
      this.#requests.assertStudyReadable(context, imagingRequestPolicy, () => {
        if (this.#host.assertCaseReadable) this.#host.assertCaseReadable(context, study.case_id)
        else this.#host.assertCaseResponsibility(context, study.case_id)
      }, () => this.#requiredRequest(context, study.request_id))
    } else {
      const admission = assertInpatientRequestScopeFromPort(
        this.#contextPort,
        context,
        study.case_id,
        ['inpatient-doctor', 'ward-nurse'],
        'read',
      )
      if (admission === undefined) {
        throw createDiagnosticsWorkflowError(this.#contextPort, 'ROLE_NOT_ALLOWED', '当前科室或病区不负责本次住院影像')
      }
    }
    return {
      assetId: study.asset_id,
      assetOutput: JSON.parse(study.asset_output_json) as unknown,
      examCode: study.exam_code,
    }
  }

  state(context: ActorContext, caseId: string) {
    if (['inpatient-doctor', 'ward-nurse'].includes(context.roleCode)) {
      assertInpatientRequestScopeFromPort(this.#contextPort, context, caseId, ['inpatient-doctor', 'ward-nurse'], 'read')
    }
    const draft = this.#repository.findImagingDraftState(context, caseId)
    return imagingRequestStateSchema.parse({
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
    return typeof this.#repository.findImagingDraftState(context, caseId)?.draft_service_id === 'string'
  }

  setLegacyDraftOwnershipGuard(guard: DiagnosticsLegacyDraftOwnershipGuard | undefined): void {
    this.#legacyDraftOwnershipGuard = guard
  }

  readUncommittedDraft(
    context: ActorContext,
    caseId: string,
  ): { readonly kind: 'imaging'; readonly serviceId: string; readonly indication: string } | undefined {
    const row = this.#repository.findImagingDraftState(context, caseId)
    if (row === undefined || row.draft_service_id === null || row.draft_indication === null) return undefined
    return {
      kind: 'imaging',
      serviceId: row.draft_service_id,
      indication: row.draft_indication,
    }
  }

  saveDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    indication: string
    serviceId: string
  }) {
    return this.#commands.execute({
      context: input.context,
      dataSchema: imagingRequestDraftResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        expectedDraftVersion: input.expectedDraftVersion,
        indication: input.indication,
        serviceId: input.serviceId,
      },
      operation: 'imaging-request.save-draft',
      authorize: () => {
        this.#assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#host.caseByEncounter(input.context, input.encounterId)
        this.#host.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
    }, transaction => this.applySaveDraft(transaction, input))
  }

  applySaveDraft(_transaction: CommandTransaction, input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    indication: string
    serviceId: string
  }) {
    const outpatientCase = this.#caseForAction(input.context, input.encounterId)
    if (input.bypassChangesetOwnershipGuard !== true) {
      this.#legacyDraftOwnershipGuard?.assertLegacyDraftWritable({
        context: input.context,
        caseId: outpatientCase.case_id,
        groupKind: 'investigation-batch',
        investigationKind: 'imaging',
        operationId: 'encounter.imaging-request.draft.set',
      })
    }
    this.#host.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    const service = this.#activeService(input.context, input.serviceId)
    const current = this.#repository.findImagingDraftState(input.context, outpatientCase.case_id)
    if ((current?.version ?? 0) !== input.expectedDraftVersion) throw this.#draftConflict()
    const draftVersion = input.expectedDraftVersion + 1
    const now = this.#host.virtualTime(input.context)
    if (current === undefined) {
      this.#repository.insertImagingDraftState(input.context, {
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
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }) {
    return this.#commands.execute({
      context: input.context,
      dataSchema: imagingRequestDraftResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId, expectedDraftVersion: input.expectedDraftVersion },
      operation: 'imaging-request.delete-draft',
      authorize: () => {
        this.#assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#host.caseByEncounter(input.context, input.encounterId)
        this.#host.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
    }, transaction => this.applyDeleteDraft(transaction, input))
  }

  applyDeleteDraft(_transaction: CommandTransaction, input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }) {
    const outpatientCase = this.#caseForAction(input.context, input.encounterId)
    if (input.bypassChangesetOwnershipGuard !== true) {
      this.#legacyDraftOwnershipGuard?.assertLegacyDraftWritable({
        context: input.context,
        caseId: outpatientCase.case_id,
        groupKind: 'investigation-batch',
        investigationKind: 'imaging',
        operationId: 'encounter.imaging-request.draft.delete',
      })
    }
    this.#host.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    const current = this.#repository.findImagingDraftState(input.context, outpatientCase.case_id)
    if (current?.version !== input.expectedDraftVersion || current.draft_service_id === null) {
      throw this.#draftConflict({
        currentStatus: current === undefined ? 'missing' : current.draft_service_id === null ? 'empty' : 'draft',
        ...(current === undefined ? {} : { currentVersion: String(current.version) }),
        expectedVersion: String(input.expectedDraftVersion),
        owner: 'imaging-request-draft',
        resource: `ImagingRequestDraft/${outpatientCase.case_id}`,
      })
    }
    this.#updateDraft(input.context, outpatientCase.case_id, current.version, {
      now: this.#host.virtualTime(input.context),
    })
    const draftVersion = current.version + 1
    return {
      data: { caseId: outpatientCase.case_id, draftVersion },
      effects: [{
        kind: 'updated' as const,
        reference: `ImagingRequestDraft/${outpatientCase.case_id}`,
        versionId: String(draftVersion),
      }],
    }
  }

  issue(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    /** 当前至少有一套已发布且已安装素材的检查；本院未开展的服务不能开立。 */
    readyExamCodes: ReadonlySet<ImagingExamCode>
    supportingInfo?: Array<{ reference: { reference: string } }>
  }) {
    return this.#commands.execute({
      context: input.context,
      dataSchema: issueImagingRequestResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
        encounterId: input.encounterId,
        expectedDraftVersion: input.expectedDraftVersion,
      },
      operation: 'imaging-request.issue',
      authorize: () => {
        this.#assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#host.caseByEncounter(input.context, input.encounterId)
        this.#host.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
    }, transaction => this.applyIssue(transaction, input))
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
      /** 当前至少有一套已发布且已安装素材的检查；本院未开展的服务不能开立。 */
      readyExamCodes: ReadonlySet<ImagingExamCode>
      supportingInfo?: Array<{ reference: { reference: string } }>
    },
  ) {
    const outpatientCase = this.#caseForAction(input.context, input.encounterId)
    this.#host.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    const draft = this.#repository.findImagingDraftState(input.context, outpatientCase.case_id)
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
    const service = imagingServiceSnapshotSchema.parse(JSON.parse(draft.draft_service_snapshot_json))
    if (JSON.stringify(this.#activeService(input.context, service.id)) !== JSON.stringify(service)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'CATALOG_CONFLICT',
        'The imaging service changed after the draft was saved',
      )
    }
    if (!input.readyExamCodes.has(service.examCode)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'CATALOG_CONFLICT',
        'The imaging service is not currently offered',
      )
    }
    if (this.#repository.hasActiveRequestForCatalogItem(input.context, outpatientCase.case_id, service.id)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'IMAGING_REQUEST_DUPLICATE',
        'An active imaging request already exists for this service',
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
      operation: 'imaging-request.issue',
      orderDisplay: service.name,
      orderKind: 'imaging',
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
      category: [{
        coding: [{ code: '363679005', display: 'Imaging', system: 'http://snomed.info/sct' }],
      }],
      code: {
        concept: {
          coding: [{ code: service.code, display: service.name, system: imagingServiceCodeSystem }],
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
        coding: [{
          code: 'imaging-request-execution',
          system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/task-kind',
        }],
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
      requestKind: 'imaging',
      catalogItemId: service.id,
      serviceSnapshotJson: JSON.stringify(service),
      indicationCode: freeTextIndicationCode,
      serviceRequestId: serviceRequest.id!,
      executionTaskId: task.id!,
      authoredBy,
      authoredAt: now,
    })
    this.#repository.insertImagingRequestDetail(input.context, {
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
          category: 'imaging',
          descriptionZh: service.name,
          descriptionEn: service.name,
          price: service.outpatientBilling,
          coverageJson: freezeCatalogCoverageJson(
            `synthetic-op-imaging:ServiceRequest/${serviceRequest.id!}`,
            `item-v${service.version}`,
            service.insuranceCoverage,
          ),
          now,
        })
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
    try {
      return this.#commands.execute({
        authorize: () => {
          this.#assertRole(input.context, ['outpatient-doctor'])
          const request = this.#repository.findImagingRequestRow(input.context, input.requestId)
          if (request === undefined) {
            throw createDiagnosticsWorkflowError(
              this.#contextPort,
              'WORKFLOW_CONFLICT',
              'The imaging request was not found',
            )
          }
          this.#host.assertCaseResponsibility(input.context, request.case_id)
          if (request.authored_by !== (input.context.practitionerId ?? input.context.actorId)) {
            throw createDiagnosticsWorkflowError(
              this.#contextPort,
              'WORKFLOW_CONFLICT',
              'The imaging request was not found',
            )
          }
        },
        context: input.context,
        dataSchema: imagingRequestActionResponseSchema.shape.data,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        input: {
          expectedRequestVersion: input.expectedRequestVersion,
          reasonCode: input.reasonCode,
          requestId: input.requestId,
        },
        operation: 'imaging-request.cancel',
      }, (transaction) => {
        const request = this.#requiredRequest(input.context, input.requestId)
        this.#host.assertExpectedVersions(input.expectedVersions, [
          `ServiceRequest/${request.service_request_id}`,
          `Task/${request.execution_task_id}`,
        ])
        const cancelled = this.#requests.cancel(
          imagingRequestPolicy,
          transaction,
          input.context,
          request,
          {
            expectedRequestVersion: input.expectedRequestVersion,
            now: this.#host.virtualTime(input.context),
            reasonCode: input.reasonCode,
          },
        )
        return {
          data: { request: this.#projectedRequest(input.context, request.request_id) },
          effects: [...[cancelled.serviceRequest, cancelled.task].map(resourceEffect), ...cancelled.chargeEffects],
        }
      })
    } catch (error) {
      if (!(error instanceof ExpectedVersionConflictError)) throw error
      throw this.#requests.relatedVersionConflict(
        imagingRequestPolicy,
        this.#requiredRequest(input.context, input.requestId),
        input.expectedRequestVersion,
      )
    }
  }

  accept(input: { context: ActorContext; eventId: string; requestId: string }) {
    return this.#commands.execute({
      context: input.context,
      dataSchema: systemResponseSchema,
      expectedVersions: {},
      idempotencyKey: input.eventId,
      input: { requestId: input.requestId },
      operation: 'imaging-request.accept',
    }, (transaction) => {
      this.#assertRole(input.context, ['ris-system'])
      const request = this.#requiredRequest(input.context, input.requestId)
      const accepted = this.#requests.accept(
        imagingRequestPolicy,
        transaction,
        input.context,
        request,
        this.#host.virtualTime(input.context),
      )
      return accepted.status === 'cancelled'
        ? { data: { requestId: request.request_id, status: 'cancelled' as const }, effects: [] }
        : { data: { requestId: request.request_id, status: 'accepted' as const }, effects: [resourceEffect(accepted.task)] }
    })
  }

  start(input: { context: ActorContext; eventId: string; requestId: string }) {
    return this.#commands.execute({
      context: input.context,
      dataSchema: systemResponseSchema,
      expectedVersions: {},
      idempotencyKey: input.eventId,
      input: { requestId: input.requestId },
      operation: 'imaging-request.start',
    }, (transaction) => {
      this.#assertRole(input.context, ['ris-system'])
      const request = this.#requiredRequest(input.context, input.requestId)
      const task = this.#requests.start(
        imagingRequestPolicy,
        transaction,
        input.context,
        request,
        {
          enqueueReport: true,
          now: this.#host.virtualTime(input.context),
        },
      )
      return { data: { requestId: request.request_id, status: 'in-progress' as const }, effects: [resourceEffect(task)] }
    })
  }

  /** 在同一事务发布本院检查记录、报告、Provenance 与申请完成效果。 */
  report(input: { context: ActorContext; eventId: string; requestId: string; result: ImagingResult }) {
    return this.#commands.execute({
      context: input.context,
      dataSchema: reportSystemResponseSchema,
      expectedVersions: {},
      idempotencyKey: input.eventId,
      input: {
        reportContentSha256: input.result.reportContentSha256,
        requestId: input.requestId,
      },
      operation: 'imaging-request.report',
    }, (transaction) => {
      this.#assertRole(input.context, ['ris-system'])
      const request = this.#requiredRequest(input.context, input.requestId)
      if (request.status === 'reported' && request.diagnostic_report_id !== null) {
        return {
          data: {
            diagnosticReportId: request.diagnostic_report_id,
            requestId: request.request_id,
            status: 'reported' as const,
            studyId: this.#reportContent(input.context, request.diagnostic_report_id).study_id,
          },
          effects: [],
        }
      }
      if (request.status !== 'in-progress') {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'Only an in-progress imaging request can be reported',
        )
      }
      const serviceRequest = transaction.fhir.read(input.context, 'ServiceRequest', request.service_request_id)
      const task = transaction.fhir.read(input.context, 'Task', request.execution_task_id)
      if (serviceRequest.status !== 'active' || task.status !== 'in-progress') {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'The formal imaging request is not in progress',
        )
      }
      const service = imagingServiceSnapshotSchema.parse(JSON.parse(request.service_snapshot_json))
      const now = this.#contextPort.reportClock?.complete(
        input.context, request.case_id, service.name, service.modality === 'CT' ? 60 : 30,
      ) ?? this.#host.virtualTime(input.context)
      // 本院检查使用新生成的标识，不复用来源 UID；检查记录与报告在同一事务中创建。
      const studyId = uuidv7()
      const studyInstanceUid = `2.25.${BigInt(`0x${uuidv7().replaceAll('-', '')}`).toString()}`
      // ImagingStudy 是本院检查记录的只读投影，只携带本院标识，不含素材或来源信息。
      const projections: FhirResource[] = [transaction.fhir.createProjection(input.context, {
        resourceType: 'ImagingStudy',
        id: studyId,
        status: 'available',
        identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${studyInstanceUid}` }],
        modality: [{
          coding: [{ code: service.modality, system: 'http://dicom.nema.org/resources/ontology/DCM' }],
        }],
        subject: { reference: `Patient/${request.patient_id}` },
        encounter: { reference: `Encounter/${request.encounter_id}` },
        started: now,
        basedOn: [{ reference: `ServiceRequest/${request.service_request_id}` }],
        description: service.name,
      })]
      this.#repository.insertImagingStudy(input.context, {
        studyId,
        requestId: request.request_id,
        caseId: request.case_id,
        examCode: request.exam_code,
        studyInstanceUid,
        assetId: input.result.assetId,
        assetOutputJson: JSON.stringify(input.result.assetOutput),
        performedAt: now,
      })
      const report = this.#createReport(transaction, input.context, request, {
        now,
        result: input.result,
        serviceName: service.name,
        serviceCode: service.code,
        studyId,
      })
      const completed = this.#requests.completeReport(
        imagingRequestPolicy,
        transaction,
        input.context,
        request,
        {
          diagnosticReportId: report.id!,
          now,
          resultSnapshotId: null,
          serviceRequest,
          task,
        },
      )
      const provenance = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Provenance',
        id: uuidv7(),
        target: [
          { reference: `DiagnosticReport/${report.id}` },
          { reference: `ServiceRequest/${request.service_request_id}` },
          { reference: `Task/${request.execution_task_id}` },
        ],
        recorded: now,
        activity: { text: 'Imaging report issuance from a reviewed imaging asset' },
        agent: provenanceAgents(input.context, 'Imaging report issuer'),
      })
      return {
        data: { diagnosticReportId: report.id!, requestId: request.request_id, status: 'reported' as const, studyId },
        effects: [...projections, report, provenance, completed.serviceRequest, completed.task]
          .map(resourceEffect)
          .concat(completed.chargeEffects),
      }
    })
  }

  fail(input: {
    context: ActorContext
    error: { code: string; message: string }
    eventId: string
    requestId: string
  }) {
    return this.#commands.execute({
      context: input.context,
      dataSchema: systemResponseSchema,
      expectedVersions: {},
      idempotencyKey: input.eventId,
      input: { errorCode: input.error.code, requestId: input.requestId },
      operation: 'imaging-request.fail',
    }, (transaction) => {
      this.#assertRole(input.context, ['ris-system'])
      const request = this.#requiredRequest(input.context, input.requestId)
      const failedTask = this.#requests.failGeneration(
        imagingRequestPolicy,
        transaction,
        input.context,
        request,
        {
          error: input.error,
          now: this.#host.virtualTime(input.context),
        },
      )
      return {
        data: { requestId: request.request_id, status: 'generation-failed' as const },
        effects: failedTask === undefined ? [] : [resourceEffect(failedTask)],
      }
    })
  }

  retry(input: {
    context: ActorContext
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
  }) {
    return this.#commands.execute({
      authorize: () => {
        this.#assertRole(input.context, ['outpatient-doctor'])
        const request = this.#repository.findImagingRequestRow(input.context, input.requestId)
        if (request !== undefined) {
          this.#host.assertCaseResponsibility(input.context, request.case_id)
        }
      },
      context: input.context,
      dataSchema: imagingRequestActionResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { expectedRequestVersion: input.expectedRequestVersion, requestId: input.requestId },
      operation: 'imaging-request.retry',
    }, (transaction) => {
      this.#assertRole(input.context, ['outpatient-doctor'])
      const request = this.#requiredRequest(input.context, input.requestId)
      this.#requests.assertRetryable(imagingRequestPolicy, input.context, request, input.expectedRequestVersion)
      this.#host.assertExpectedVersions(input.expectedVersions, [`Task/${request.execution_task_id}`])
      const task = this.#requests.retryGeneration(
        imagingRequestPolicy,
        transaction,
        input.context,
        request,
        this.#host.virtualTime(input.context),
      )
      return {
        data: { request: this.#projectedRequest(input.context, request.request_id) },
        effects: [resourceEffect(task)],
      }
    })
  }

  applyAcknowledgement(transaction: CommandTransaction, input: {
    signing?: boolean
    context: ActorContext; requestId: string; diagnosticReportId: string
    expectedRequestVersion: number; expectedVersions: Record<string, string>; studyAvailable: boolean; validateExisting?: boolean
  }) {
    this.#assertRole(input.context, ['outpatient-doctor'])
    this.#host.assertExpectedVersions(input.expectedVersions, [`DiagnosticReport/${input.diagnosticReportId}`])
    const request = this.#requiredRequest(input.context, input.requestId)
    return this.#requests.acknowledge(
      imagingRequestPolicy,
      transaction,
      input.context,
      request,
      {
        validateExisting: input.validateExisting === true,
        assertReportContent: () => {
          this.#reportContent(input.context, input.diagnosticReportId)
          // 像素丢失或损坏时保留报告，但不开放新的确认。
          if (!input.studyAvailable) {
            throw createDiagnosticsWorkflowError(
              this.#contextPort,
              'IMAGING_STUDY_UNAVAILABLE',
              'The imaging study is not available for viewing; the report cannot be acknowledged',
            )
          }
        },
        diagnosticReportId: input.diagnosticReportId,
        signing: input.signing === true,
        expectedRequestVersion: input.expectedRequestVersion,
        now: this.#host.virtualTime(input.context),
      },
    )
  }

  acknowledge(input: {
    context: ActorContext
    diagnosticReportId: string
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
    /** 本次检查的影像当前是否可读；只约束新的确认，已有确认按原回执返回。 */
    studyAvailable: boolean
  }) {
    return this.#commands.execute({
      authorize: () => {
        this.#assertRole(input.context, ['outpatient-doctor'])
        const request = this.#repository.findImagingRequestRow(input.context, input.requestId)
        if (request !== undefined) {
          this.#requests.assertCanAcknowledge(
            imagingRequestPolicy,
            input.context,
            request,
            input.diagnosticReportId,
          )
        }
      },
      beforeReplay: () => {
        this.#assertRole(input.context, ['outpatient-doctor'])
        const request = this.#requiredRequest(input.context, input.requestId)
        this.#requests.assertCanReplayAcknowledgement(
          imagingRequestPolicy,
          input.context,
          request,
          input.diagnosticReportId,
        )
      },
      context: input.context,
      dataSchema: acknowledgeImagingReportResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        diagnosticReportId: input.diagnosticReportId,
        expectedRequestVersion: input.expectedRequestVersion,
        requestId: input.requestId,
      },
      operation: 'imaging-report.acknowledge',
    }, (transaction) => {
      const acknowledgement = this.applyAcknowledgement(transaction, input)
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
          ? [{
              kind: 'created' as const,
              reference: `ReportAcknowledgement/${acknowledgement.acknowledgementId}`,
              versionId: '1',
            }]
          : [],
      }
    })
  }

  /** 管理员更正：用同一素材另一份已核对发布的报告内容修订签发新报告；原报告与原确认保留。 */
  correct(input: {
    context: ActorContext
    diagnosticReportId: string
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reason: string
    reportRevision: number
    requestId: string
    /**
     * 从当前素材清单解析出的报告内容，或解析失败的原因。清单可变，因此只在命令真正执行时使用：
     * 相同幂等键的重试先返回已提交的回执，不受清单此后变化影响。
     */
    resolution: { result: ImagingResult } | { error: unknown }
  }) {
    const commandInput = {
      diagnosticReportId: input.diagnosticReportId,
      expectedRequestVersion: input.expectedRequestVersion,
      reason: input.reason,
      reportRevision: input.reportRevision,
      requestId: input.requestId,
    }
    return this.#commands.execute({
      authorize: () => {
        this.#assertRole(input.context, ['administrator'])
        this.#contextPort.assertAdminTaskAllowed?.(input.context, {
          kind: 'report-correction',
          requestKind: 'imaging',
          requestId: input.requestId,
          diagnosticReportId: input.diagnosticReportId,
        })
      },
      context: input.context,
      dataSchema: correctImagingReportResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: commandInput,
      ...(input.context.roleCode === 'administrator'
        ? {
            legacyRequestHashes: [commandRequestHash({
              context: { ...input.context, roleCode: 'ris-system' },
              expectedVersions: input.expectedVersions,
              input: commandInput,
              operation: 'imaging-report.correct',
            })],
          }
        : {}),
      operation: 'imaging-report.correct',
      contextRequirement: 'current',
    }, (transaction) => {
      if ('error' in input.resolution) throw input.resolution.error
      const { result } = input.resolution
      this.#host.assertExpectedVersions(input.expectedVersions, [`DiagnosticReport/${input.diagnosticReportId}`])
      const request = this.#requiredRequest(input.context, input.requestId)
      const conflict = (currentStatus: NonNullable<ApiConflict['currentStatus']>): ApiConflict => ({
        currentStatus,
        currentVersion: String(request.version),
        expectedVersion: String(input.expectedRequestVersion),
        owner: 'imaging-report',
        resource: `DiagnosticReport/${input.diagnosticReportId}`,
      })
      if (request.version !== input.expectedRequestVersion) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'IMAGING_REQUEST_VERSION_CONFLICT',
          `The imaging request is "${request.status}" at version ${request.version}; expected version ${input.expectedRequestVersion}`,
          conflict(request.status),
        )
      }
      if (request.diagnostic_report_id !== input.diagnosticReportId) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'The imaging report is superseded; only the latest signed report can be corrected',
          conflict('superseded'),
        )
      }
      if (request.status !== 'reported' && request.status !== 'acknowledged') {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          `The imaging report cannot be corrected while the request status is "${request.status}"`,
          conflict(request.status),
        )
      }
      const sourceReportResource = transaction.fhir.read(
        input.context,
        'DiagnosticReport',
        input.diagnosticReportId,
      )
      if (!signedDiagnosticReportStatusSchema.safeParse(sourceReportResource.status).success) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'Only a signed imaging report can be corrected',
        )
      }
      const current = this.#reportContent(input.context, input.diagnosticReportId)
      const assetId = this.#repository.findImagingStudyAssetId(input.context, current.study_id)
      // 更正不能更换像素，也不能重发同一份内容。
      if (assetId !== result.assetId || current.report_revision === result.reportRevision) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'The correction must use another reviewed report revision of the same imaging asset',
        )
      }
      const now = this.#host.virtualTime(input.context)
      const service = imagingServiceSnapshotSchema.parse(JSON.parse(request.service_snapshot_json))
      const report = this.#createReport(transaction, input.context, request, {
        now,
        result,
        serviceCode: service.code,
        serviceName: service.name,
        status: 'corrected',
        studyId: current.study_id,
      })
      const provenance = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Provenance',
        id: uuidv7(),
        target: [{ reference: `DiagnosticReport/${report.id}` }],
        recorded: now,
        activity: { text: 'Imaging report correction' },
        reason: [{ concept: { text: input.reason } }],
        agent: provenanceAgents(input.context, 'Imaging report corrector'),
        entity: [{ role: 'revision', what: { reference: `DiagnosticReport/${input.diagnosticReportId}` } }],
      })
      this.#requests.recordReportRevision(
        imagingRequestPolicy,
        input.context,
        request,
        {
          diagnosticReportId: report.id!,
          now,
          provenanceId: provenance.id!,
          reason: input.reason,
          revisionOfDiagnosticReportId: input.diagnosticReportId,
        },
      )
      const closureEffects: CommandEffect[] = []
      transaction.publishHook(DIAGNOSTICS_REPORT_CORRECTED_HOOK, {
        recordClosureEffect: effect => { closureEffects.push(effect) },
        kind: 'imaging',
        requestId: request.request_id,
        caseId: request.case_id,
        context: input.context,
        previousReportReference: `DiagnosticReport/${input.diagnosticReportId}/_history/${sourceReportResource.meta?.versionId ?? '1'}`,
        reportReference: `DiagnosticReport/${report.id}/_history/${report.meta?.versionId ?? '1'}`,
        status: 'corrected',
      })
      return {
        data: {
          diagnosticReportId: report.id!,
          previousDiagnosticReportId: input.diagnosticReportId,
          provenanceId: provenance.id!,
          requestId: request.request_id,
          requestVersion: request.version + 1,
          status: 'reported' as const,
        },
        effects: [...[report, provenance].map(resourceEffect), ...closureEffects],
      }
    })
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

  #createReport(
    transaction: CommandTransaction,
    context: ActorContext,
    request: ImagingRequestRow,
    input: {
      now: string
      result: ImagingResult
      serviceCode: string
      serviceName: string
      status?: 'final' | 'corrected' | undefined
      studyId: string
    },
  ): FhirResource {
    const report = transaction.fhir.create(context, {
      resourceType: 'DiagnosticReport',
      id: uuidv7(),
      status: input.status ?? 'final',
      category: [{
        coding: [{ code: 'RAD', display: 'Radiology', system: 'http://terminology.hl7.org/CodeSystem/v2-0074' }],
      }],
      code: {
        coding: [{ code: input.serviceCode, display: input.serviceName, system: imagingServiceCodeSystem }],
        text: `${input.serviceName}报告`,
      },
      subject: { reference: `Patient/${request.patient_id}` },
      encounter: { reference: `Encounter/${request.encounter_id}` },
      basedOn: [{ reference: `ServiceRequest/${request.service_request_id}` }],
      effectiveDateTime: input.now,
      issued: input.now,
      study: [{ reference: `ImagingStudy/${input.studyId}` }],
      conclusion: input.result.impression,
    })
    this.#repository.insertImagingReportContent(context, {
      diagnosticReportId: report.id!,
      requestId: request.request_id,
      studyId: input.studyId,
      reportRevision: input.result.reportRevision,
      reportContentSha256: input.result.reportContentSha256,
      technique: input.result.technique,
      findings: input.result.findings,
      impression: input.result.impression,
      issuedAt: input.now,
    })
    transaction.publishHook(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
      kind: 'imaging',
      context,
      caseId: request.case_id,
      reportReference: `DiagnosticReport/${report.id}/_history/${report.meta?.versionId ?? '1'}`,
    })
    return report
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
        'The Encounter cannot edit or issue an imaging request',
      )
    }
    return outpatientCase
  }

  #activeService(context: ActorContext, serviceId: string): ImagingServiceSnapshot {
    const row = this.#catalog.findActiveServiceByConfigKey(
      context.workspaceId,
      context.epoch,
      serviceId,
      'imagingService',
    )
    if (row === undefined) {
      throw createDiagnosticsWorkflowError(this.#contextPort, 'CATALOG_CONFLICT', 'The imaging service is unavailable')
    }
    return imagingServiceSnapshotSchema.parse(JSON.parse(row.config_json).imagingService)
  }

  /** 以版本 CAS 更新草稿；不给内容时清空草稿。 */
  #updateDraft(
    context: ActorContext,
    caseId: string,
    currentVersion: number,
    input: { indication?: string; now: string; service?: ImagingServiceSnapshot },
  ): void {
    const changed = this.#repository.updateImagingDraftState(context, {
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
      'IMAGING_REQUEST_VERSION_CONFLICT',
      'The imaging request draft version has changed',
      conflict,
    )
  }

  #requiredRequest(context: ActorContext, requestId: string): ImagingRequestRow {
    const request = this.#repository.findImagingRequestRow(context, requestId)
    if (request === undefined) {
      throw createDiagnosticsWorkflowError(this.#contextPort, 'WORKFLOW_CONFLICT', 'The imaging request was not found')
    }
    return request
  }

  #projectedRequests(context: ActorContext, caseId: string) {
    return this.#repository
      .listImagingRequestRows(context, caseId)
      .map(request => this.#project(context, request))
  }

  #projectedRequest(context: ActorContext, requestId: string) {
    return this.#project(context, this.#requiredRequest(context, requestId))
  }

  #project(context: ActorContext, request: ImagingRequestRow) {
    const serviceRequest = this.#fhir.read(context, 'ServiceRequest', request.service_request_id)
    const task = this.#fhir.read(context, 'Task', request.execution_task_id)
    const reports = request.diagnostic_report_id === null
      ? []
      : this.#reportVersions(context, request.request_id, request.diagnostic_report_id)
    const billing = this.#billing.readOutpatientInvestigation(context, request.request_id)
    return imagingRequestSchema.parse({
      ...(billing === undefined ? {} : { billing }),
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

  /** 从当前报告沿修订关系回溯到首份报告，按签发顺序返回。 */
  readReviewReport(context: ActorContext, requestId: string, reportId: string) {
    return this.#reportVersions(context, requestId, reportId).at(-1)
  }

  #reportVersions(context: ActorContext, requestId: string, diagnosticReportId: string) {
    const chain: Array<{ diagnosticReportId: string; revision?: ReportRevisionRow }> = []
    let currentId: string | undefined = diagnosticReportId
    while (currentId !== undefined) {
      if (chain.some(entry => entry.diagnosticReportId === currentId)) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'The imaging report revision chain is cyclic',
        )
      }
      const revision = this.#repository.findReportRevision(context, currentId)
      if (revision !== undefined && revision.request_id !== requestId) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'The imaging report revision does not belong to its request',
        )
      }
      chain.push({ diagnosticReportId: currentId, ...(revision === undefined ? {} : { revision }) })
      currentId = revision?.revision_of_diagnostic_report_id
    }
    return chain.reverse().map((entry, index) => {
      const content = this.#reportContent(context, entry.diagnosticReportId)
      const resource = this.#fhir.read(context, 'DiagnosticReport', entry.diagnosticReportId)
      const acknowledgement = this.#repository.findReportAcknowledgement(context, entry.diagnosticReportId, Number(resource.meta!.versionId))
      return imagingReportSchema.parse({
        ...(acknowledgement === undefined
          ? {}
          : {
              acknowledgement: {
                acknowledgedAt: acknowledgement.acknowledged_at,
                acknowledgedBy: acknowledgement.acknowledged_by,
                id: acknowledgement.acknowledgement_id,
              },
            }),
        diagnosticReportId: entry.diagnosticReportId,
        diagnosticReportVersion: resource.meta?.versionId ?? '1',
        examinedAt: content.performed_at,
        findings: content.findings,
        impression: content.impression,
        issuedAt: content.issued_at,
        revisionNumber: index + 1,
        ...(entry.revision === undefined
          ? {}
          : {
              revisionOfDiagnosticReportId: entry.revision.revision_of_diagnostic_report_id,
              revisionReason: entry.revision.reason,
            }),
        status: signedDiagnosticReportStatusSchema.parse(resource.status),
        studyId: content.study_id,
        technique: content.technique,
      })
    })
  }

  #reportContent(context: ActorContext, diagnosticReportId: string) {
    const row = this.#repository.findImagingReportContent(context, diagnosticReportId)
    if (row === undefined) {
      throw createDiagnosticsWorkflowError(this.#contextPort, 'WORKFLOW_CONFLICT', 'The imaging report was not found')
    }
    return row
  }
}
