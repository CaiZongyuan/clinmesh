import type { ClinicalOverrideInput, ClinicalQualityReceipt } from '@clinmesh/contracts/clinical-quality'
import type { FhirResource } from '@clinmesh/contracts/fhir'
import type { OrderIndicationOrderKind } from '@clinmesh/core/indication-rules'
import {
  acknowledgePathologyReportResponseSchema,
  casePathologyServiceCatalogSchema,
  correctPathologyReportResponseSchema,
  issuePathologyRequestResponseSchema,
  pathologyReportSchema,
  pathologyRequestActionResponseSchema,
  pathologyRequestDraftResponseSchema,
  pathologyRequestSchema,
  pathologyRequestStateSchema,
  pathologyServiceSnapshotSchema,
  signedDiagnosticReportStatusSchema,
  type ApiConflict,
  type PathologyServiceSnapshot,
} from '@clinmesh/contracts/his'
import {
  pathologySourceProcedureSchema,
  type PathologyExamCode,
  type PathologySourceProcedure,
} from '@clinmesh/contracts/pathology'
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
  freezeCatalogCoverageJson,
  type BillingInvestigationPort,
} from '../../billing/ports.ts'
import type { HospitalCatalogRepository } from '../../hospital-catalog/index.ts'
import {
  pathologyRequestPolicy,
  pathologyServiceBaseline,
} from '../domain/request-policies.ts'
import type {
  DiagnosticsRepository,
  PathologyRequestRow,
  ReportRevisionRow,
} from '../infra/diagnostics-repository.ts'
import {
  DIAGNOSTICS_REPORT_CORRECTED_HOOK,
  DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  type DiagnosticsContextPort,
  type DiagnosticsLegacyDraftOwnershipGuard,
  type PathologyResult,
} from '../ports.ts'
import type { ClinicalRequestKernel } from './clinical-request-kernel.ts'
import { createDiagnosticsWorkflowError } from './diagnostics-events.ts'

export { pathologyRequestPolicy, pathologyServiceBaseline }
export type { PathologyResult }

const pathologyServiceCodeSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/pathology-service'
const freeTextIndicationCode = 'free-text'
/** 一次会诊含一张切片，本院按送检顺序给出显示标签。 */
const slideLabel = '1'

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

/** 病理适配器使用的门诊工作流能力：病例定位、责任校验与当前 Virtual Time。 */
export interface PathologyRequestHost {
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
    orderKind: OrderIndicationOrderKind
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
 * 病理会诊申请适配器：草稿、开立、执行、报告、已阅和更正。申请生命周期（受理即收片登记、开始即阅片中、
 * 失败、重试、取消、确认已阅与修订关联）由共享申请内核承担，这里只拥有会诊的内容规则、所选来源手术与本院检查记录。
 */
export class PathologyRequestService {
  readonly #billing: BillingInvestigationPort
  readonly #catalog: HospitalCatalogRepository
  readonly #commands: CommandExecutor
  readonly #contextPort: DiagnosticsContextPort
  readonly #fhir: FhirRepository
  readonly #host: PathologyRequestHost
  readonly #repository: DiagnosticsRepository
  readonly #requests: ClinicalRequestKernel
  #legacyDraftOwnershipGuard: DiagnosticsLegacyDraftOwnershipGuard | undefined

  constructor(input: {
    billing: BillingInvestigationPort
    catalog: HospitalCatalogRepository
    commands: CommandExecutor
    contextPort: DiagnosticsContextPort
    fhir: FhirRepository
    host: PathologyRequestHost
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

  /** 把基线病理服务写入每个活动 Epoch 的本院服务目录；已存在的服务不改动。 */
  ensureServices(): void {
    const epochs = this.#contextPort.listActiveWorkspaceEpochs()
    for (const current of epochs) {
      for (const service of pathologyServiceBaseline) {
        this.#catalog.ensureBaselineHospitalService({
          workspaceId: current.workspaceId,
          epoch: current.epoch,
          serviceId: service.id,
          code: service.code,
          nameZh: service.name,
          nameEn: service.name,
          version: service.version,
          initialConfigJson: JSON.stringify({ pathologyService: service }),
          serviceConfigKey: 'pathologyService',
          outpatientBillingJson: JSON.stringify(service.outpatientBilling),
          insuranceCoverageJson: JSON.stringify(service.insuranceCoverage),
        })
      }
    }
  }

  /**
   * 医生可开立的病理会诊服务；是否开展由医院启用状态与素材就绪共同决定，不参考病例病情。
   * `sourceProcedures` 是调用方从病例可见来源病史中取得的可送检手术。
   */
  serviceCatalog(
    context: ActorContext,
    readyExamCodes: ReadonlySet<PathologyExamCode>,
    sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>,
  ) {
    this.#assertRole(context, ['outpatient-doctor'])
    const services = this.#catalog
      .listActiveServicesByConfigKey(context.workspaceId, context.epoch, 'pathologyService')
      .map(row => pathologyServiceSnapshotSchema.parse(JSON.parse(row.config_json).pathologyService))
    return casePathologyServiceCatalogSchema.parse({
      items: services.map(service => ({
        available: readyExamCodes.has(service.examCode),
        service,
        sourceProcedures: sourceProcedures.get(service.examCode) ?? [],
      })),
    })
  }

  /**
   * 阅片读取的授权：当前 Workspace/Epoch 内已发布且未取消的病理检查，执行者是门诊医生具备病例读取权或对应报告复核授权。
   * 岗位不符时抛出权限错误；不是病理检查时返回 undefined，交给其他影像来源判断；责任不符时抛出权限错误。
   */
  studyAccess(context: ActorContext, studyId: string) {
    // 先校验岗位：其他岗位对存在与不存在的检查得到相同的拒绝。
    this.#assertRole(context, ['outpatient-doctor'])
    const study = this.#repository.findPublishedPathologyStudy(context, studyId)
    if (study === undefined) return undefined
    this.#requests.assertStudyReadable(context, pathologyRequestPolicy, () => {
      if (this.#host.assertCaseReadable) this.#host.assertCaseReadable(context, study.case_id)
      else this.#host.assertCaseResponsibility(context, study.case_id)
    }, () => this.#requiredRequest(context, study.request_id))
    return {
      assetId: study.asset_id,
      assetOutput: JSON.parse(study.asset_output_json) as unknown,
      examCode: study.exam_code,
      slideLabel,
    }
  }

  state(context: ActorContext, caseId: string) {
    const draft = this.#repository.findPathologyDraftState(context, caseId)
    return pathologyRequestStateSchema.parse({
      ...(draft?.draft_service_snapshot_json === null || draft?.draft_service_snapshot_json === undefined
        || draft.draft_source_procedure_json === null
        ? {}
        : {
            draft: {
              purpose: draft.draft_purpose,
              service: JSON.parse(draft.draft_service_snapshot_json),
              sourceProcedure: JSON.parse(draft.draft_source_procedure_json),
            },
          }),
      draftVersion: draft?.version ?? 0,
      requests: this.#projectedRequests(context, caseId),
    })
  }

  hasDraft(context: ActorContext, caseId: string): boolean {
    return typeof this.#repository.findPathologyDraftState(context, caseId)?.draft_service_id === 'string'
  }

  setLegacyDraftOwnershipGuard(guard: DiagnosticsLegacyDraftOwnershipGuard | undefined): void {
    this.#legacyDraftOwnershipGuard = guard
  }

  readUncommittedDraft(
    context: ActorContext,
    caseId: string,
  ): {
    readonly kind: 'pathology'
    readonly serviceId: string
    readonly purpose: string
    readonly sourceProcedureReference: string
  } | undefined {
    const row = this.#repository.findPathologyDraftState(context, caseId)
    if (
      row === undefined
      || row.draft_service_id === null
      || row.draft_purpose === null
      || row.draft_source_procedure_json === null
    ) {
      return undefined
    }
    const sourceProcedure = JSON.parse(row.draft_source_procedure_json) as { reference?: unknown }
    if (typeof sourceProcedure.reference !== 'string' || sourceProcedure.reference.length === 0) {
      return undefined
    }
    return {
      kind: 'pathology',
      serviceId: row.draft_service_id,
      purpose: row.draft_purpose,
      sourceProcedureReference: sourceProcedure.reference,
    }
  }

  saveDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    purpose: string
    serviceId: string
    sourceProcedureReference: string
    /** 该病例可见来源病史中各项会诊当前可送检的手术；只在命令真正执行时使用。 */
    sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>
  }) {
    return this.#commands.execute({
      context: input.context,
      dataSchema: pathologyRequestDraftResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        expectedDraftVersion: input.expectedDraftVersion,
        purpose: input.purpose,
        serviceId: input.serviceId,
        sourceProcedureReference: input.sourceProcedureReference,
      },
      operation: 'pathology-request.save-draft',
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
    purpose: string
    serviceId: string
    sourceProcedureReference: string
    /** 该病例可见来源病史中各项会诊当前可送检的手术；只在命令真正执行时使用。 */
    sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>
  }) {
    const outpatientCase = this.#caseForAction(input.context, input.encounterId)
    if (input.bypassChangesetOwnershipGuard !== true) {
      this.#legacyDraftOwnershipGuard?.assertLegacyDraftWritable({
        context: input.context,
        caseId: outpatientCase.case_id,
        groupKind: 'investigation-batch',
        investigationKind: 'pathology',
        operationId: 'encounter.pathology-request.draft.set',
      })
    }
    this.#host.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    const service = this.#activeService(input.context, input.serviceId)
    const sourceProcedure = this.#selectableProcedure(input.sourceProcedures, service, input.sourceProcedureReference)
    const current = this.#repository.findPathologyDraftState(input.context, outpatientCase.case_id)
    if ((current?.version ?? 0) !== input.expectedDraftVersion) throw this.#draftConflict()
    const draftVersion = input.expectedDraftVersion + 1
    const now = this.#host.virtualTime(input.context)
    if (current === undefined) {
      this.#repository.insertPathologyDraftState(input.context, {
        caseId: outpatientCase.case_id,
        version: draftVersion,
        serviceId: service.id,
        purpose: input.purpose,
        serviceSnapshotJson: JSON.stringify(service),
        sourceProcedureJson: JSON.stringify(sourceProcedure),
        updatedBy: input.context.actorId,
        updatedAt: now,
      })
    } else {
      this.#updateDraft(input.context, outpatientCase.case_id, current.version, {
        content: { purpose: input.purpose, service, sourceProcedure },
        now,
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
      dataSchema: pathologyRequestDraftResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId, expectedDraftVersion: input.expectedDraftVersion },
      operation: 'pathology-request.delete-draft',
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
        investigationKind: 'pathology',
        operationId: 'encounter.pathology-request.draft.delete',
      })
    }
    this.#host.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    const current = this.#repository.findPathologyDraftState(input.context, outpatientCase.case_id)
    if (current?.version !== input.expectedDraftVersion || current.draft_service_id === null) {
      throw this.#draftConflict({
        currentStatus: current === undefined ? 'missing' : current.draft_service_id === null ? 'empty' : 'draft',
        ...(current === undefined ? {} : { currentVersion: String(current.version) }),
        expectedVersion: String(input.expectedDraftVersion),
        owner: 'pathology-request-draft',
        resource: `PathologyRequestDraft/${outpatientCase.case_id}`,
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
        reference: `PathologyRequestDraft/${outpatientCase.case_id}`,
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
    /** 当前至少有一份已发布且已安装切片的会诊；本院未开展的服务不能开立。 */
    readyExamCodes: ReadonlySet<PathologyExamCode>
    /** 该病例可见来源病史中各项会诊当前可送检的手术；只在命令真正执行时使用。 */
    sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>
  }) {
    return this.#commands.execute({
      context: input.context,
      dataSchema: issuePathologyRequestResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        expectedDraftVersion: input.expectedDraftVersion,
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
      },
      operation: 'pathology-request.issue',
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
      /** 当前至少有一份已发布且已安装切片的会诊；本院未开展的服务不能开立。 */
      readyExamCodes: ReadonlySet<PathologyExamCode>
      /** 该病例可见来源病史中各项会诊当前可送检的手术；只在命令真正执行时使用。 */
      sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>
    },
  ) {
    const outpatientCase = this.#caseForAction(input.context, input.encounterId)
    this.#host.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    const draft = this.#repository.findPathologyDraftState(input.context, outpatientCase.case_id)
    if (
      draft?.version !== input.expectedDraftVersion
      || draft.draft_service_id === null
      || draft.draft_purpose === null
      || draft.draft_service_snapshot_json === null
      || draft.draft_source_procedure_json === null
    ) {
      throw this.#draftConflict()
    }
    this.#contextPort.assertOutpatientOrderPrerequisites(input.context, outpatientCase.case_id)
    // 开立使用草稿保存时冻结的服务定义；服务此后变更时要求重新保存草稿。
    const service = pathologyServiceSnapshotSchema.parse(JSON.parse(draft.draft_service_snapshot_json))
    if (JSON.stringify(this.#activeService(input.context, service.id)) !== JSON.stringify(service)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'CATALOG_CONFLICT',
        'The pathology service changed after the draft was saved',
      )
    }
    if (!input.readyExamCodes.has(service.examCode)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'CATALOG_CONFLICT',
        'The pathology service is not currently offered',
      )
    }
    // 开立时所选手术必须仍在病例的可见清单内并与服务相容；保存的是来源引用快照，不引用本院资源。
    const sourceProcedure = this.#selectableProcedure(
      input.sourceProcedures,
      service,
      pathologySourceProcedureSchema.parse(JSON.parse(draft.draft_source_procedure_json)).sourceReference,
    )
    // 申请内核对同一病例的同一服务只允许一条进行中的申请；另一次既往手术的会诊在前一条出报告或取消后开立。
    if (this.#repository.hasActiveRequestForCatalogItem(input.context, outpatientCase.case_id, service.id)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'PATHOLOGY_REQUEST_DUPLICATE',
        'An active pathology consultation already exists for this service',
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
      operation: 'pathology-request.issue',
      orderDisplay: service.name,
      orderKind: 'pathology',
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
        coding: [{ code: 'SP', display: 'Surgical Pathology', system: 'http://terminology.hl7.org/CodeSystem/v2-0074' }],
      }],
      code: {
        concept: {
          coding: [{ code: service.code, display: service.name, system: pathologyServiceCodeSystem }],
          text: service.name,
        },
      },
      subject: { reference: `Patient/${outpatientCase.patient_id}` },
      encounter: { reference: `Encounter/${input.encounterId}` },
      authoredOn: now,
      requester: { reference: `PractitionerRole/${input.context.practitionerRoleId}` },
      reason: [{ concept: { text: draft.draft_purpose } }],
      // 送检标本来自既往来源手术；来源病史不是本院资源，这里只留文字说明。
      note: [{
        text: `送检既往手术：${sourceProcedure.display ?? sourceProcedure.code}（${sourceProcedure.performedAt.slice(0, 10)}）`,
      }],
    })
    const task = transaction.fhir.create(input.context, {
      resourceType: 'Task',
      id: uuidv7(),
      status: 'requested',
      intent: 'order',
      code: {
        coding: [{
          code: 'pathology-request-execution',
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
      requestKind: 'pathology',
      catalogItemId: service.id,
      serviceSnapshotJson: JSON.stringify(service),
      indicationCode: freeTextIndicationCode,
      serviceRequestId: serviceRequest.id!,
      executionTaskId: task.id!,
      authoredBy,
      authoredAt: now,
    })
    this.#repository.insertPathologyRequestDetail(input.context, {
      requestId,
      examCode: service.examCode,
      purpose: draft.draft_purpose,
      sourceProcedureReference: sourceProcedure.sourceReference,
      sourceProcedureJson: JSON.stringify(sourceProcedure),
    })
    this.#updateDraft(input.context, outpatientCase.case_id, draft.version, { now })
    const billing = this.#billing.issueOutpatientInvestigation(transaction, input.context, {
      requestId,
      serviceRequestId: serviceRequest.id!,
      caseId: outpatientCase.case_id,
      category: 'pathology',
      descriptionZh: service.name,
      descriptionEn: service.name,
      price: service.outpatientBilling,
      coverageJson: freezeCatalogCoverageJson(
        `synthetic-op-pathology:ServiceRequest/${serviceRequest.id!}`,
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
      effects: [...[serviceRequest, task].map(resourceEffect), ...billing.effects, ...quality.effects],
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
          const request = this.#repository.findPathologyRequestRow(input.context, input.requestId)
          if (request === undefined) {
            throw createDiagnosticsWorkflowError(
              this.#contextPort,
              'WORKFLOW_CONFLICT',
              'The pathology request was not found',
            )
          }
          this.#host.assertCaseResponsibility(input.context, request.case_id)
          if (request.authored_by !== (input.context.practitionerId ?? input.context.actorId)) {
            throw createDiagnosticsWorkflowError(
              this.#contextPort,
              'WORKFLOW_CONFLICT',
              'The pathology request was not found',
            )
          }
        },
        context: input.context,
        dataSchema: pathologyRequestActionResponseSchema.shape.data,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        input: {
          expectedRequestVersion: input.expectedRequestVersion,
          reasonCode: input.reasonCode,
          requestId: input.requestId,
        },
        operation: 'pathology-request.cancel',
      }, (transaction) => {
        const request = this.#requiredRequest(input.context, input.requestId)
        this.#host.assertExpectedVersions(input.expectedVersions, [
          `ServiceRequest/${request.service_request_id}`,
          `Task/${request.execution_task_id}`,
        ])
        const cancelled = this.#requests.cancel(
          pathologyRequestPolicy,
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
        pathologyRequestPolicy,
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
      operation: 'pathology-request.accept',
    }, (transaction) => {
      this.#assertRole(input.context, ['pathology-system'])
      const request = this.#requiredRequest(input.context, input.requestId)
      const accepted = this.#requests.accept(
        pathologyRequestPolicy,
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
      operation: 'pathology-request.start',
    }, (transaction) => {
      this.#assertRole(input.context, ['pathology-system'])
      const request = this.#requiredRequest(input.context, input.requestId)
      const task = this.#requests.start(
        pathologyRequestPolicy,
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

  /** 在同一事务发布标本、本院检查记录、报告、Provenance 与申请完成效果。 */
  report(input: { context: ActorContext; eventId: string; requestId: string; result: PathologyResult }) {
    return this.#commands.execute({
      context: input.context,
      dataSchema: reportSystemResponseSchema,
      expectedVersions: {},
      idempotencyKey: input.eventId,
      input: {
        reportContentSha256: input.result.reportContentSha256,
        requestId: input.requestId,
      },
      operation: 'pathology-request.report',
    }, (transaction) => {
      this.#assertRole(input.context, ['pathology-system'])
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
          'Only an in-progress pathology request can be reported',
        )
      }
      const serviceRequest = transaction.fhir.read(input.context, 'ServiceRequest', request.service_request_id)
      const task = transaction.fhir.read(input.context, 'Task', request.execution_task_id)
      if (serviceRequest.status !== 'active' || task.status !== 'in-progress') {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'The formal pathology request is not in progress',
        )
      }
      const service = pathologyServiceSnapshotSchema.parse(JSON.parse(request.service_snapshot_json))
      const now = this.#contextPort.reportClock?.complete(
        input.context, request.case_id, service.name, 4320,
      ) ?? this.#host.virtualTime(input.context)
      const sourceProcedure = pathologySourceProcedureSchema.parse(JSON.parse(request.source_procedure_json))
      // 标本是患者带来的既往手术切片：采集时间取所选来源手术的时间，接收时间是本院收片时间。
      // 来源手术没有本院 Procedure，不写 collection.procedure；R5 的容器须引用 Device，玻片数量写在说明中。
      const specimen = transaction.fhir.create(input.context, {
        resourceType: 'Specimen',
        id: uuidv7(),
        status: 'available',
        type: {
          coding: [{ code: 'TISS', display: 'Tissue', system: 'http://terminology.hl7.org/CodeSystem/v2-0487' }],
          text: `${service.bodySite}组织`,
        },
        subject: { reference: `Patient/${request.patient_id}` },
        request: [{ reference: `ServiceRequest/${request.service_request_id}` }],
        collection: { collectedDateTime: sourceProcedure.performedAt, bodySite: { concept: { text: service.bodySite } } },
        receivedTime: now,
        processing: [{ description: 'HE 染色', method: { text: '苏木精-伊红（HE）染色' } }],
        note: [{
          text: `既往手术切片会诊：${sourceProcedure.display ?? sourceProcedure.code}（${sourceProcedure.performedAt.slice(0, 10)}），玻片 ${input.result.slideCount} 张`,
        }],
      })
      // 本院检查使用新生成的标识，不复用来源 UID；标本、检查记录与报告在同一事务中创建。
      const studyId = uuidv7()
      const newDicomUid = () => `2.25.${BigInt(`0x${uuidv7().replaceAll('-', '')}`).toString()}`
      const studyInstanceUid = newDicomUid()
      // ImagingStudy 是本院检查记录的只读投影：每张切片一个序列，只携带本院标识，不含素材或来源信息。
      const projections: FhirResource[] = [transaction.fhir.createProjection(input.context, {
        resourceType: 'ImagingStudy',
        id: studyId,
        status: 'available',
        identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${studyInstanceUid}` }],
        modality: [{ coding: [{ code: 'SM', system: 'http://dicom.nema.org/resources/ontology/DCM' }] }],
        subject: { reference: `Patient/${request.patient_id}` },
        encounter: { reference: `Encounter/${request.encounter_id}` },
        started: now,
        basedOn: [{ reference: `ServiceRequest/${request.service_request_id}` }],
        numberOfSeries: input.result.slideCount,
        description: service.name,
        series: [{
          uid: newDicomUid(),
          number: 1,
          modality: { coding: [{ code: 'SM', system: 'http://dicom.nema.org/resources/ontology/DCM' }] },
          description: `HE 切片 ${slideLabel}`,
          specimen: [{ reference: `Specimen/${specimen.id}` }],
        }],
      })]
      this.#repository.insertPathologyStudy(input.context, {
        studyId,
        requestId: request.request_id,
        caseId: request.case_id,
        examCode: request.exam_code,
        studyInstanceUid,
        specimenId: specimen.id!,
        assetId: input.result.assetId,
        assetOutputJson: JSON.stringify(input.result.assetOutput),
        receivedAt: now,
      })
      const report = this.#createReport(transaction, input.context, request, {
        now,
        result: input.result,
        serviceName: service.name,
        serviceCode: service.code,
        specimenId: specimen.id!,
        studyId,
      })
      const completed = this.#requests.completeReport(
        pathologyRequestPolicy,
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
          { reference: `Specimen/${specimen.id}` },
          { reference: `ServiceRequest/${request.service_request_id}` },
          { reference: `Task/${request.execution_task_id}` },
        ],
        recorded: now,
        activity: { text: 'Pathology consultation report issuance from a reviewed slide asset' },
        agent: provenanceAgents(input.context, 'Pathology report issuer'),
      })
      return {
        data: { diagnosticReportId: report.id!, requestId: request.request_id, status: 'reported' as const, studyId },
        effects: [specimen, ...projections, report, provenance, completed.serviceRequest, completed.task].map(resourceEffect),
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
      operation: 'pathology-request.fail',
    }, (transaction) => {
      this.#assertRole(input.context, ['pathology-system'])
      const request = this.#requiredRequest(input.context, input.requestId)
      const failedTask = this.#requests.failGeneration(
        pathologyRequestPolicy,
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
        const request = this.#repository.findPathologyRequestRow(input.context, input.requestId)
        if (request !== undefined) {
          this.#host.assertCaseResponsibility(input.context, request.case_id)
        }
      },
      context: input.context,
      dataSchema: pathologyRequestActionResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { expectedRequestVersion: input.expectedRequestVersion, requestId: input.requestId },
      operation: 'pathology-request.retry',
    }, (transaction) => {
      this.#assertRole(input.context, ['outpatient-doctor'])
      const request = this.#requiredRequest(input.context, input.requestId)
      this.#requests.assertRetryable(pathologyRequestPolicy, input.context, request, input.expectedRequestVersion)
      this.#host.assertExpectedVersions(input.expectedVersions, [`Task/${request.execution_task_id}`])
      const task = this.#requests.retryGeneration(
        pathologyRequestPolicy,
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
      pathologyRequestPolicy,
      transaction,
      input.context,
      request,
      {
        validateExisting: input.validateExisting === true,
        assertReportContent: () => {
          this.#reportContent(input.context, input.diagnosticReportId)
          // 切片丢失或损坏时保留报告，但不开放新的确认。
          if (!input.studyAvailable) {
            throw createDiagnosticsWorkflowError(
              this.#contextPort,
              'IMAGING_STUDY_UNAVAILABLE',
              'The slide is not available for viewing; the report cannot be acknowledged',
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
    /** 本次会诊的切片当前是否可读；只约束新的确认，已有确认按原回执返回。 */
    studyAvailable: boolean
  }) {
    return this.#commands.execute({
      authorize: () => {
        this.#assertRole(input.context, ['outpatient-doctor'])
        const request = this.#repository.findPathologyRequestRow(input.context, input.requestId)
        if (request !== undefined) {
          this.#requests.assertCanAcknowledge(
            pathologyRequestPolicy,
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
          pathologyRequestPolicy,
          input.context,
          request,
          input.diagnosticReportId,
        )
      },
      context: input.context,
      dataSchema: acknowledgePathologyReportResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        diagnosticReportId: input.diagnosticReportId,
        expectedRequestVersion: input.expectedRequestVersion,
        requestId: input.requestId,
      },
      operation: 'pathology-report.acknowledge',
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
    resolution: { result: PathologyResult } | { error: unknown }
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
          requestKind: 'pathology',
          requestId: input.requestId,
          diagnosticReportId: input.diagnosticReportId,
        })
      },
      context: input.context,
      dataSchema: correctPathologyReportResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: commandInput,
      ...(input.context.roleCode === 'administrator'
        ? {
            legacyRequestHashes: [commandRequestHash({
              context: { ...input.context, roleCode: 'pathology-system' },
              expectedVersions: input.expectedVersions,
              input: commandInput,
              operation: 'pathology-report.correct',
            })],
          }
        : {}),
      operation: 'pathology-report.correct',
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
        owner: 'pathology-report',
        resource: `DiagnosticReport/${input.diagnosticReportId}`,
      })
      if (request.version !== input.expectedRequestVersion) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'PATHOLOGY_REQUEST_VERSION_CONFLICT',
          `The pathology request is "${request.status}" at version ${request.version}; expected version ${input.expectedRequestVersion}`,
          conflict(request.status),
        )
      }
      if (request.diagnostic_report_id !== input.diagnosticReportId) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'The pathology report is superseded; only the latest signed report can be corrected',
          conflict('superseded'),
        )
      }
      if (request.status !== 'reported' && request.status !== 'acknowledged') {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          `The pathology report cannot be corrected while the request status is "${request.status}"`,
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
          'Only a signed pathology report can be corrected',
        )
      }
      const current = this.#reportContent(input.context, input.diagnosticReportId)
      const assetId = this.#repository.findPathologyStudyAssetId(input.context, current.study_id)
      // 更正不能更换切片，也不能重发同一份内容。
      if (assetId !== result.assetId || current.report_revision === result.reportRevision) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'The correction must use another reviewed report revision of the same slide asset',
        )
      }
      const now = this.#host.virtualTime(input.context)
      const service = pathologyServiceSnapshotSchema.parse(JSON.parse(request.service_snapshot_json))
      const report = this.#createReport(transaction, input.context, request, {
        now,
        result,
        serviceCode: service.code,
        serviceName: service.name,
        specimenId: current.specimen_id,
        status: 'corrected',
        studyId: current.study_id,
      })
      const provenance = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Provenance',
        id: uuidv7(),
        target: [{ reference: `DiagnosticReport/${report.id}` }],
        recorded: now,
        activity: { text: 'Pathology report correction' },
        reason: [{ concept: { text: input.reason } }],
        agent: provenanceAgents(input.context, 'Pathology report corrector'),
        entity: [{ role: 'revision', what: { reference: `DiagnosticReport/${input.diagnosticReportId}` } }],
      })
      this.#requests.recordReportRevision(
        pathologyRequestPolicy,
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
        kind: 'pathology',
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
    request: PathologyRequestRow,
    input: {
      now: string
      result: PathologyResult
      serviceCode: string
      serviceName: string
      specimenId: string
      status?: 'final' | 'corrected' | undefined
      studyId: string
    },
  ): FhirResource {
    const report = transaction.fhir.create(context, {
      resourceType: 'DiagnosticReport',
      id: uuidv7(),
      status: input.status ?? 'final',
      category: [{
        coding: [{ code: 'SP', display: 'Surgical Pathology', system: 'http://terminology.hl7.org/CodeSystem/v2-0074' }],
      }],
      code: {
        coding: [{ code: input.serviceCode, display: input.serviceName, system: pathologyServiceCodeSystem }],
        text: `${input.serviceName}报告`,
      },
      subject: { reference: `Patient/${request.patient_id}` },
      encounter: { reference: `Encounter/${request.encounter_id}` },
      basedOn: [{ reference: `ServiceRequest/${request.service_request_id}` }],
      effectiveDateTime: input.now,
      issued: input.now,
      specimen: [{ reference: `Specimen/${input.specimenId}` }],
      study: [{ reference: `ImagingStudy/${input.studyId}` }],
      conclusion: input.result.diagnosis,
    })
    this.#repository.insertPathologyReportContent(context, {
      diagnosticReportId: report.id!,
      requestId: request.request_id,
      studyId: input.studyId,
      reportRevision: input.result.reportRevision,
      reportContentSha256: input.result.reportContentSha256,
      microscopy: input.result.microscopy,
      diagnosis: input.result.diagnosis,
      immunohistochemistry: input.result.immunohistochemistry,
      note: input.result.note,
      slideCount: input.result.slideCount,
      issuedAt: input.now,
    })
    transaction.publishHook(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
      kind: 'pathology',
      context,
      caseId: request.case_id,
      reportReference: `DiagnosticReport/${report.id}/_history/${report.meta?.versionId ?? '1'}`,
    })
    return report
  }

  /** 所选来源手术必须在病例当前可送检的清单内；返回清单中的条目作为快照。 */
  #selectableProcedure(
    sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>,
    service: PathologyServiceSnapshot,
    sourceReference: string,
  ): PathologySourceProcedure {
    const found = sourceProcedures.get(service.examCode)?.find(item => item.sourceReference === sourceReference)
    if (found === undefined) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'PATHOLOGY_SOURCE_PROCEDURE_UNAVAILABLE',
        'The selected source procedure is not in the visible history or does not fit this consultation',
      )
    }
    return found
  }

  #caseForAction(context: ActorContext, encounterId: string) {
    this.#assertRole(context, ['outpatient-doctor'])
    const outpatientCase = this.#host.caseByEncounter(context, encounterId)
    this.#host.assertCaseResponsibility(context, outpatientCase.case_id)
    if (outpatientCase.status !== 'first-visit' || !this.#host.hasConsultation(context, outpatientCase.case_id)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        'The Encounter cannot edit or issue a pathology request',
      )
    }
    return outpatientCase
  }

  #activeService(context: ActorContext, serviceId: string): PathologyServiceSnapshot {
    const row = this.#catalog.findActiveServiceByConfigKey(
      context.workspaceId,
      context.epoch,
      serviceId,
      'pathologyService',
    )
    if (row === undefined) {
      throw createDiagnosticsWorkflowError(this.#contextPort, 'CATALOG_CONFLICT', 'The pathology service is unavailable')
    }
    return pathologyServiceSnapshotSchema.parse(JSON.parse(row.config_json).pathologyService)
  }

  /** 以版本 CAS 更新草稿；不给内容时清空草稿。 */
  #updateDraft(
    context: ActorContext,
    caseId: string,
    currentVersion: number,
    input: {
      content?: { purpose: string; service: PathologyServiceSnapshot; sourceProcedure: PathologySourceProcedure }
      now: string
    },
  ): void {
    const changed = this.#repository.updatePathologyDraftState(context, {
      caseId,
      currentVersion,
      serviceId: input.content?.service.id ?? null,
      purpose: input.content?.purpose ?? null,
      serviceSnapshotJson: input.content === undefined ? null : JSON.stringify(input.content.service),
      sourceProcedureJson: input.content === undefined ? null : JSON.stringify(input.content.sourceProcedure),
      updatedBy: context.actorId,
      updatedAt: input.now,
    })
    if (!changed) throw this.#draftConflict()
  }

  #draftConflict(conflict?: ApiConflict): Error {
    return createDiagnosticsWorkflowError(
      this.#contextPort,
      'PATHOLOGY_REQUEST_VERSION_CONFLICT',
      'The pathology request draft version has changed',
      conflict,
    )
  }

  #requiredRequest(context: ActorContext, requestId: string): PathologyRequestRow {
    const request = this.#repository.findPathologyRequestRow(context, requestId)
    if (request === undefined) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        'The pathology request was not found',
      )
    }
    return request
  }

  #projectedRequests(context: ActorContext, caseId: string) {
    return this.#repository
      .listPathologyRequestRows(context, caseId)
      .map(request => this.#project(context, request))
  }

  #projectedRequest(context: ActorContext, requestId: string) {
    return this.#project(context, this.#requiredRequest(context, requestId))
  }

  #project(context: ActorContext, request: PathologyRequestRow) {
    const serviceRequest = this.#fhir.read(context, 'ServiceRequest', request.service_request_id)
    const task = this.#fhir.read(context, 'Task', request.execution_task_id)
    const reports = request.diagnostic_report_id === null
      ? []
      : this.#reportVersions(context, request, request.diagnostic_report_id)
    const billing = this.#billing.readOutpatientInvestigation(context, request.request_id)
    return pathologyRequestSchema.parse({
      ...(billing === undefined ? {} : { billing }),
      authoredAt: serviceRequest.authoredOn,
      ...(request.generation_error_code === null || request.generation_error_message === null
        ? {}
        : { generationError: { code: request.generation_error_code, message: request.generation_error_message } }),
      id: request.request_id,
      previousReports: reports.slice(0, -1),
      purpose: request.purpose,
      ...(reports.length === 0 ? {} : { report: reports.at(-1) }),
      service: JSON.parse(request.service_snapshot_json),
      serviceRequestId: request.service_request_id,
      serviceRequestVersion: serviceRequest.meta?.versionId ?? '1',
      sourceProcedure: JSON.parse(request.source_procedure_json),
      status: request.status,
      taskId: request.execution_task_id,
      taskVersion: task.meta?.versionId ?? '1',
      version: request.version,
    })
  }

  /** 从当前报告沿修订关系回溯到首份报告，按签发顺序返回。 */
  readReviewReport(context: ActorContext, requestId: string, reportId: string) {
    return this.#reportVersions(context, this.#requiredRequest(context, requestId), reportId).at(-1)
  }

  #reportVersions(context: ActorContext, request: PathologyRequestRow, diagnosticReportId: string) {
    const requestId = request.request_id
    const sourceProcedure = pathologySourceProcedureSchema.parse(JSON.parse(request.source_procedure_json))
    const chain: Array<{ diagnosticReportId: string; revision?: ReportRevisionRow }> = []
    let currentId: string | undefined = diagnosticReportId
    while (currentId !== undefined) {
      if (chain.some(entry => entry.diagnosticReportId === currentId)) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'The pathology report revision chain is cyclic',
        )
      }
      const revision = this.#repository.findReportRevision(context, currentId)
      if (revision !== undefined && revision.request_id !== requestId) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          'The pathology report revision does not belong to its request',
        )
      }
      chain.push({ diagnosticReportId: currentId, ...(revision === undefined ? {} : { revision }) })
      currentId = revision?.revision_of_diagnostic_report_id
    }
    return chain.reverse().map((entry, index) => {
      const content = this.#reportContent(context, entry.diagnosticReportId)
      const resource = this.#fhir.read(context, 'DiagnosticReport', entry.diagnosticReportId)
      const acknowledgement = this.#repository.findReportAcknowledgement(context, entry.diagnosticReportId, Number(resource.meta!.versionId))
      return pathologyReportSchema.parse({
        ...(acknowledgement === undefined
          ? {}
          : {
              acknowledgement: {
                acknowledgedAt: acknowledgement.acknowledged_at,
                acknowledgedBy: acknowledgement.acknowledged_by,
                id: acknowledgement.acknowledgement_id,
              },
            }),
        diagnosis: content.diagnosis,
        diagnosticReportId: entry.diagnosticReportId,
        diagnosticReportVersion: resource.meta?.versionId ?? '1',
        immunohistochemistry: content.immunohistochemistry,
        issuedAt: content.issued_at,
        microscopy: content.microscopy,
        note: content.note,
        receivedAt: content.received_at,
        revisionNumber: index + 1,
        ...(entry.revision === undefined
          ? {}
          : {
              revisionOfDiagnosticReportId: entry.revision.revision_of_diagnostic_report_id,
              revisionReason: entry.revision.reason,
            }),
        specimen: {
          procedure: sourceProcedure,
          slideCount: content.slide_count,
          specimenId: content.specimen_id,
          stain: 'HE',
        },
        status: signedDiagnosticReportStatusSchema.parse(resource.status),
        studyId: content.study_id,
      })
    })
  }

  #reportContent(context: ActorContext, diagnosticReportId: string) {
    const row = this.#repository.findPathologyReportContent(context, diagnosticReportId)
    if (row === undefined) {
      throw createDiagnosticsWorkflowError(this.#contextPort, 'WORKFLOW_CONFLICT', 'The pathology report was not found')
    }
    return row
  }
}
