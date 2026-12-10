import type { ClinicalQualityReceipt } from '@clinmesh/contracts/clinical-quality'
import { examinationExamCodeSchema } from '@clinmesh/contracts/his'
import type { ImagingExamCode } from '@clinmesh/contracts/imaging'
import {
  inpatientInvestigationAcknowledgeInputSchema,
  inpatientInvestigationActionInputSchema,
  inpatientInvestigationCatalogSchema,
  inpatientInvestigationIssueInputSchema,
  inpatientInvestigationResponseSchema,
  inpatientInvestigationsSchema,
} from '@clinmesh/contracts/inpatient-investigations'
import { resolveLaboratorySpecimenContainer } from '@clinmesh/core/laboratory-specimen-container'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  provenanceAgents,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
} from '../../../kernel/index.ts'
import {
  buildFrozenCatalogCoverage,
  readConfigInsuranceCoverage,
} from '../../billing/ports.ts'
import {
  inpatientInvestigationBillingSchema,
  inpatientLaboratoryConfiguration,
  type HospitalCatalogRepository,
} from '../../hospital-catalog/index.ts'
import { classifyInpatientLaboratoryCategory } from '../domain/inpatient-laboratory-category.ts'
import {
  examinationRequestPolicy,
  imagingRequestPolicy,
  inpatientReadyExamCodes,
  laboratoryRequestPolicy,
} from '../domain/request-policies.ts'
import type { DiagnosticsRepository } from '../infra/diagnostics-repository.ts'
import type {
  DiagnosticsContextPort,
  DiagnosticsInpatientHostPort,
} from '../ports.ts'
import type { ClinicalRequestKernel } from './clinical-request-kernel.ts'
import { createDiagnosticsInpatientError } from './diagnostics-events.ts'
import type { ExaminationRequestService } from './examination-request-service.ts'
import type { ImagingRequestService } from './imaging-request-service.ts'
import type { OutpatientLaboratoryService } from './outpatient-laboratory-service.ts'

const inpatientRequestPolicies = {
  laboratory: laboratoryRequestPolicy,
  imaging: imagingRequestPolicy,
  examination: examinationRequestPolicy,
}

export interface InpatientInvestigationsOptions {
  readonly catalog: HospitalCatalogRepository
  readonly commands: CommandExecutor
  readonly contextPort: DiagnosticsContextPort
  readonly examination: ExaminationRequestService
  readonly imaging: ImagingRequestService
  readonly inpatientHost: DiagnosticsInpatientHostPort
  readonly laboratory: OutpatientLaboratoryService
  readonly repository: DiagnosticsRepository
  readonly requests: ClinicalRequestKernel
}

/** 住院送检与临床责任；执行和报告仍由 LIS/RIS 适配器与申请内核拥有。 */
export class InpatientInvestigations {
  readonly #catalog: HospitalCatalogRepository
  readonly #commands: CommandExecutor
  readonly #contextPort: DiagnosticsContextPort
  readonly #examination: ExaminationRequestService
  readonly #imaging: ImagingRequestService
  readonly #inpatientHost: DiagnosticsInpatientHostPort
  readonly #laboratory: OutpatientLaboratoryService
  readonly #repository: DiagnosticsRepository
  readonly #requests: ClinicalRequestKernel

  constructor(options: InpatientInvestigationsOptions) {
    this.#catalog = options.catalog
    this.#commands = options.commands
    this.#contextPort = options.contextPort
    this.#examination = options.examination
    this.#imaging = options.imaging
    this.#inpatientHost = options.inpatientHost
    this.#laboratory = options.laboratory
    this.#repository = options.repository
    this.#requests = options.requests
  }

  assertNoPending(context: ActorContext, admissionId: string): void {
    if (this.#repository.hasPendingInpatientInvestigation(context, admissionId)) {
      throw createDiagnosticsInpatientError(
        this.#contextPort,
        'INPATIENT_INVESTIGATION_PENDING',
        '仍有未完成或未取消的检查检验申请',
      )
    }
  }

  request(context: ActorContext, admissionId: string, requestId: string) {
    this.#inpatientHost.assertRole(context, ['inpatient-doctor', 'ward-nurse'])
    this.#inpatientHost.admissionBinding(context, admissionId)
    const request = this.#repository.findInpatientInvestigationRequest(context, admissionId, requestId)
    if (request === undefined) {
      throw createDiagnosticsInpatientError(
        this.#contextPort,
        'INPATIENT_INVESTIGATION_NOT_FOUND',
        '未找到本次住院检查',
        404,
      )
    }
    return request
  }

  read(context: ActorContext, admissionId: string) {
    this.#inpatientHost.assertReadRole(context, ['inpatient-doctor', 'ward-nurse'])
    this.#inpatientHost.readAdmissionBinding(context, admissionId)
    return this.readSnapshot(context, admissionId)
  }

  readSnapshot(context: ActorContext, admissionId: string) {
    this.#inpatientHost.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    const binding = this.#inpatientHost.readAdmissionBinding(context, admissionId)
    const scoped: ActorContext = context.roleCode === 'medical-records'
      ? { ...context, roleCode: 'inpatient-doctor', organizationId: binding.organizationId, locationId: binding.wardId }
      : context
    const sent = this.#repository.listSentInpatientInvestigations(context, admissionId)
    const postopRows = this.#repository.listPostoperativeInvestigations(context, admissionId)
    const postopByRequestId = new Map(postopRows.map(row => [row.request_id, row.surgery_execution_id]))
    const attachSurgery = <T extends { id: string }>(items: T[]) => items.map(item => {
      const surgeryExecutionId = postopByRequestId.get(item.id)
      return surgeryExecutionId === undefined ? item : { ...item, surgeryExecutionId }
    })
    return inpatientInvestigationsSchema.parse({
      admissionId,
      laboratoryRequests: attachSurgery(this.#laboratory.inpatientLaboratoryRequests(scoped, admissionId)),
      imagingRequests: attachSurgery(this.#imaging.state(scoped, admissionId).requests),
      examinationRequests: attachSurgery(this.#examination.state(scoped, admissionId).requests),
      sent: sent.map(row => ({ requestId: row.request_id, sentAt: row.sent_at, sentBy: row.sent_by })),
    })
  }

  catalog(context: ActorContext, ready: ReadonlySet<ImagingExamCode>) {
    this.#inpatientHost.assertRole(context, ['inpatient-doctor', 'ward-nurse'])
    const rows = this.#catalog.listActiveHospitalServices(context.workspaceId, context.epoch)
    return inpatientInvestigationCatalogSchema.parse({
      items: rows.flatMap<z.infer<typeof inpatientInvestigationCatalogSchema>['items'][number]>(row => {
        const raw: unknown = JSON.parse(row.config_json)
        const record = z.record(z.string(), z.unknown()).safeParse(raw)
        const config = record.success ? record.data : {}
        const examination = z.object({ name: z.string(), examCode: examinationExamCodeSchema }).safeParse(config.examinationService)
        const imaging = z.object({ name: z.string(), examCode: z.enum(['chest-radiograph', 'chest-ct-plain']) }).safeParse(config.imagingService)
        const billing = inpatientInvestigationBillingSchema.safeParse(config.inpatientInvestigationBilling)
        if (examination.success && inpatientReadyExamCodes.has(examination.data.examCode) && billing.success) {
          return [{
            id: row.service_id,
            kind: 'examination' as const,
            display: examination.data.name,
            version: row.version,
            priceFen: billing.data.priceFen,
            available: true,
            indicationCodes: [],
          }]
        }
        if (imaging.success && billing.success) {
          return [{
            id: row.service_id,
            kind: 'imaging' as const,
            display: imaging.data.name,
            version: row.version,
            priceFen: billing.data.priceFen,
            available: ready.has(imaging.data.examCode),
            indicationCodes: [],
          }]
        }
        const laboratory = inpatientLaboratoryConfiguration(raw)
        if (laboratory.service?.doctorOrderable) {
          const { priceFen, missingFields, service } = laboratory
          const available = missingFields.length === 0
          const isPanel = service.componentServiceIds.length > 0
          const laboratoryCategory = classifyInpatientLaboratoryCategory({
            hasPciSupplement: config.pciDataSupplement !== undefined && config.pciDataSupplement !== null,
            localCode: service.localCode,
            referenceCode: service.referenceConcept.code,
          })
          const specimenContainer = resolveLaboratorySpecimenContainer({
            referenceCode: service.referenceConcept.code,
            specimen: service.specimen,
            specimenContainer: service.specimenContainer,
          })
          const assayKeys = Array.from(new Set(
            service.reportDefinition.results.length > 0
              ? service.reportDefinition.results.map(result => `${result.referenceConcept.system}#${result.referenceConcept.code}`)
              : [`${service.referenceConcept.system}#${service.referenceConcept.code}`],
          ))
          return [{
            id: row.service_id,
            kind: 'laboratory' as const,
            display: service.nameZh,
            version: row.version,
            ...(priceFen === undefined ? {} : { priceFen }),
            available,
            ...(available ? {} : { unavailableReason: priceFen === undefined ? 'unpriced' as const : 'not-offered' as const }),
            indicationCodes: service.allowedIndicationCodes,
            isPanel,
            ...(isPanel ? { memberCount: service.componentServiceIds.length } : {}),
            assayKeys,
            laboratoryCategory,
            specimen: service.specimen.display,
            specimenContainer,
          }]
        }
        return []
      }),
    })
  }

  issue(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    ready: ReadonlySet<ImagingExamCode>,
    options?: { readonly draftingAgentActorIds?: readonly string[] | undefined },
  ) {
    const input = inpatientInvestigationIssueInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.investigation.issue',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientInvestigationsSchema,
      authorize: () => {
        this.#inpatientHost.assertRole(context, ['inpatient-doctor'])
        this.#inpatientHost.assertAdmitted(context, input.admissionId)
      },
    }, transaction => {
      this.#inpatientHost.assertNotArchived(context, input.admissionId)
      if (input.surgeryExecutionId !== undefined) {
        this.#inpatientHost.assertSurgeryExecution(context, input.admissionId, input.surgeryExecutionId)
      }
      const selectedId = input.selection.kind !== 'laboratory' ? input.selection.serviceId : input.selection.catalogItemId
      const available = this.catalog(context, ready).items.find(
        item => item.id === selectedId && item.kind === input.selection.kind,
      )
      if (available === undefined || !available.available || available.priceFen === undefined) {
        throw createDiagnosticsInpatientError(
          this.#contextPort,
          'INPATIENT_INVESTIGATION_UNAVAILABLE',
          '该检查尚未开展或没有声明住院价目',
        )
      }
      if (available.version !== input.catalogVersion) {
        throw createDiagnosticsInpatientError(
          this.#contextPort,
          'INPATIENT_INVESTIGATION_CATALOG_CONFLICT',
          '检查目录或价目版本已变化，请重新选择',
        )
      }
      const versions = { [`Encounter/${input.admissionId}`]: input.encounterVersion }
      const supportingInfo = input.surgeryExecutionId === undefined
        ? undefined
        : [{ reference: { reference: `Procedure/${input.surgeryExecutionId}` } }]
      let requestId: string
      let effects: CommandEffect[]
      let clinicalQuality: ClinicalQualityReceipt | undefined
      const overrideOption = input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }
      if (input.selection.kind === 'examination') {
        const draft = this.#examination.state(context, input.admissionId)
        const saved = this.#examination.applySaveDraft(transaction, {
          context,
          encounterId: input.admissionId,
          expectedDraftVersion: draft.draftVersion,
          expectedVersions: versions,
          idempotencyKey,
          indication: input.selection.indication,
          serviceId: input.selection.serviceId,
        })
        const issued = this.#examination.applyIssue(transaction, {
          ...overrideOption,
          context,
          encounterId: input.admissionId,
          expectedDraftVersion: saved.data.draftVersion,
          expectedVersions: versions,
          idempotencyKey,
          readyExamCodes: inpatientReadyExamCodes,
          ...(supportingInfo === undefined ? {} : { supportingInfo }),
        })
        requestId = issued.data.request.id
        effects = issued.effects
        clinicalQuality = issued.clinicalQuality
      } else if (input.selection.kind === 'imaging') {
        const draft = this.#imaging.state(context, input.admissionId)
        const saved = this.#imaging.applySaveDraft(transaction, {
          context,
          encounterId: input.admissionId,
          expectedDraftVersion: draft.draftVersion,
          expectedVersions: versions,
          idempotencyKey,
          indication: input.selection.indication,
          serviceId: input.selection.serviceId,
        })
        const issued = this.#imaging.applyIssue(transaction, {
          ...overrideOption,
          context,
          encounterId: input.admissionId,
          expectedDraftVersion: saved.data.draftVersion,
          expectedVersions: versions,
          idempotencyKey,
          readyExamCodes: ready,
          ...(supportingInfo === undefined ? {} : { supportingInfo }),
        })
        requestId = issued.data.request.id
        effects = issued.effects
        clinicalQuality = issued.clinicalQuality
      } else {
        const currentVersion = this.#repository.findLaboratoryDraftVersion(context, input.admissionId)
        const saved = this.#laboratory.applySaveLaboratoryRequestDraft(transaction, {
          context,
          encounterId: input.admissionId,
          expectedDraftVersion: currentVersion ?? 0,
          expectedVersions: versions,
          idempotencyKey,
          catalogItemId: input.selection.catalogItemId,
          indicationCode: input.selection.indicationCode,
        })
        const issued = this.#laboratory.applyIssueLaboratoryRequest(transaction, {
          ...overrideOption,
          context,
          encounterId: input.admissionId,
          expectedDraftVersion: saved.data.draftVersion,
          expectedVersions: versions,
          idempotencyKey,
          ...(supportingInfo === undefined ? {} : { supportingInfo }),
        })
        requestId = issued.data.request.id
        effects = issued.effects
        clinicalQuality = issued.clinicalQuality
      }
      const stored = this.#catalog.findHospitalServiceConfig(context.workspaceId, context.epoch, available.id)
      if (stored === undefined) {
        throw createDiagnosticsInpatientError(
          this.#contextPort,
          'INPATIENT_INVESTIGATION_CATALOG_CONFLICT',
          '检查冻结收费定义不一致',
        )
      }
      const config: unknown = JSON.parse(stored.config_json)
      const definition = input.selection.kind === 'laboratory'
        ? inpatientLaboratoryConfiguration(config).chargeDefinition
        : z.object({ inpatientInvestigationBilling: inpatientInvestigationBillingSchema }).parse(config).inpatientInvestigationBilling
      if (definition === undefined || definition.priceFen !== available.priceFen) {
        throw createDiagnosticsInpatientError(
          this.#contextPort,
          'INPATIENT_INVESTIGATION_CATALOG_CONFLICT',
          '检查冻结收费定义不一致',
        )
      }
      const coverage = input.selection.kind === 'imaging'
        ? readConfigInsuranceCoverage(stored.config_json, 'inpatientInvestigationBilling')
          ?? readConfigInsuranceCoverage(stored.config_json, 'imagingService')
        : input.selection.kind === 'examination'
          ? readConfigInsuranceCoverage(stored.config_json, 'examinationService')
          : readConfigInsuranceCoverage(stored.config_json, 'laboratoryService')
      const insuranceCoverage = buildFrozenCatalogCoverage(
        `synthetic-inpatient-${input.selection.kind}:${available.id}`,
        `item-v${available.version}`,
        coverage,
      )
      this.#repository.insertInpatientInvestigation(context, {
        requestId,
        admissionId: input.admissionId,
        priceFen: available.priceFen,
        chargeDefinitionJson: JSON.stringify({
          ...definition,
          display: available.display,
          trigger: 'execution-completed',
          serviceId: available.id,
          catalogVersion: available.version,
          insuranceCoverage,
        }),
      })
      if (input.surgeryExecutionId !== undefined) {
        this.#repository.insertInpatientPostoperativeInvestigation(context, {
          admissionId: input.admissionId,
          requestId,
          surgeryExecutionId: input.surgeryExecutionId,
        })
      }
      const finalEffects: CommandEffect[] = [...effects]
      if (options?.draftingAgentActorIds !== undefined) {
        const serviceRequestTargets = effects
          .filter(effect => effect.kind === 'created' && effect.reference.startsWith('ServiceRequest/'))
          .map(effect => ({ reference: effect.reference }))
        const provenanceId = uuidv7()
        const provenance = transaction.fhir.createImmutable(context, {
          resourceType: 'Provenance',
          id: provenanceId,
          target: serviceRequestTargets.length > 0
            ? serviceRequestTargets
            : [{ reference: `Encounter/${input.admissionId}` }],
          recorded: this.#contextPort.virtualTime(context),
          activity: { text: 'Inpatient investigation order signing' },
          agent: provenanceAgents(context, 'Inpatient investigation order signer', {
            draftingAgentActorIds: options.draftingAgentActorIds,
          }),
        })
        finalEffects.push({
          kind: 'created' as const,
          reference: `Provenance/${provenance.id}`,
          versionId: provenance.meta?.versionId ?? '1',
        })
      }
      return {
        data: this.read(context, input.admissionId),
        effects: finalEffects,
        ...(clinicalQuality === undefined ? {} : { clinicalQuality }),
      }
    })
  }

  action(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'send' | 'cancel' | 'retry') {
    const input = inpatientInvestigationActionInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: `inpatient.investigation.${action}`,
      expectedVersions: {},
      dataSchema: inpatientInvestigationResponseSchema.shape.data,
      authorize: () => {
        this.#inpatientHost.assertRole(context, action === 'send' ? ['ward-nurse'] : ['inpatient-doctor'])
        this.#inpatientHost.assertAdmitted(context, input.admissionId)
      },
    }, transaction => {
      this.#inpatientHost.assertNotArchived(context, input.admissionId)
      const request = this.request(context, input.admissionId, input.requestId)
      const service = transaction.fhir.read(context, 'ServiceRequest', request.service_request_id)
      const task = transaction.fhir.read(context, 'Task', request.execution_task_id)
      if (
        request.version !== input.expectedRequestVersion
        || service.meta!.versionId !== input.serviceRequestVersion
        || task.meta!.versionId !== input.taskVersion
      ) {
        throw createDiagnosticsInpatientError(
          this.#contextPort,
          'INPATIENT_INVESTIGATION_VERSION_CONFLICT',
          '检查申请或执行任务版本已变化',
        )
      }
      const policy = inpatientRequestPolicies[request.request_kind]
      const now = this.#contextPort.virtualTime(context)
      let effects: CommandEffect[] = []
      if (action === 'send') {
        if (request.status !== 'issued') {
          throw createDiagnosticsInpatientError(
            this.#contextPort,
            'INPATIENT_INVESTIGATION_STATE_CONFLICT',
            '仅待送检申请可以送检',
          )
        }
        const sent = this.#repository.markInpatientInvestigationSent(context, {
          requestId: request.request_id,
          sentAt: now,
          sentBy: context.actorId,
          sentByPractitionerRoleId: context.practitionerRoleId,
        })
        if (!sent) {
          throw createDiagnosticsInpatientError(
            this.#contextPort,
            'INPATIENT_INVESTIGATION_STATE_CONFLICT',
            '该申请已送检',
          )
        }
        transaction.enqueue({
          dedupKey: `${policy.dedupPrefix}:${request.request_id}:accept`,
          kind: `${request.request_kind}.accept-request`,
          payload: { requestId: request.request_id },
        })
        effects = [{ kind: 'created', reference: `InpatientInvestigationDispatch/${request.request_id}`, versionId: '1' }]
      } else if (action === 'cancel') {
        const sent = this.#repository.isInpatientInvestigationSent(context, request.request_id)
        if (sent && request.status !== 'generation-failed') {
          throw createDiagnosticsInpatientError(
            this.#contextPort,
            'INPATIENT_INVESTIGATION_STATE_CONFLICT',
            '已送检申请不能撤销，应继续完成报告',
          )
        }
        const cancelled = this.#requests.cancel(
          policy,
          transaction,
          context,
          request,
          { expectedRequestVersion: input.expectedRequestVersion, now, reasonCode: 'no-longer-needed' },
        )
        effects = [cancelled.serviceRequest, cancelled.task].map(resource => ({
          kind: 'updated' as const,
          reference: `${resource.resourceType}/${resource.id}`,
          versionId: resource.meta!.versionId!,
        }))
      } else {
        const generationErrorCode = this.#repository.findRequestGenerationErrorCode(context, input.requestId)
        if (['INVESTIGATION_TRUTH_INCOMPATIBLE', 'INVESTIGATION_UNSUPPORTED'].includes(generationErrorCode ?? '')) {
          throw createDiagnosticsInpatientError(
            this.#contextPort,
            'INPATIENT_INVESTIGATION_STATE_CONFLICT',
            '不支持或来源不相容的检验不可重试，请取消申请',
          )
        }
        this.#requests.assertRetryable(policy, context, request, input.expectedRequestVersion)
        const updated = this.#requests.retryGeneration(policy, transaction, context, request, now)
        effects = [{ kind: 'updated', reference: `Task/${updated.id}`, versionId: updated.meta!.versionId! }]
      }
      return { data: this.read(context, input.admissionId), effects }
    })
  }

  acknowledge(context: ActorContext, raw: unknown, idempotencyKey: string, studyAvailable: boolean) {
    const input = inpatientInvestigationAcknowledgeInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.investigation.acknowledge',
      expectedVersions: { [`DiagnosticReport/${input.diagnosticReportId}`]: input.diagnosticReportVersion },
      dataSchema: inpatientInvestigationsSchema,
      authorize: () => {
        this.#inpatientHost.assertRole(context, ['inpatient-doctor'])
        const request = this.#repository.findInpatientInvestigationRequest(context, input.admissionId, input.requestId)
        if (request !== undefined) {
          const policy = inpatientRequestPolicies[request.request_kind]
          this.#requests.assertCanAcknowledge(policy, context, request, input.diagnosticReportId)
        } else {
          this.#inpatientHost.admissionBinding(context, input.admissionId)
        }
      },
      beforeReplay: () => {
        this.#inpatientHost.assertRole(context, ['inpatient-doctor'])
        const request = this.#repository.findInpatientInvestigationRequest(context, input.admissionId, input.requestId)
        if (request === undefined) {
          throw createDiagnosticsInpatientError(
            this.#contextPort,
            'INPATIENT_INVESTIGATION_NOT_FOUND',
            '未找到本次住院检查',
            404,
          )
        }
        const policy = inpatientRequestPolicies[request.request_kind]
        this.#requests.assertCanReplayAcknowledgement(policy, context, request, input.diagnosticReportId)
      },
    }, transaction => {
      this.#inpatientHost.assertNotArchived(context, input.admissionId)
      const request = this.#repository.findInpatientInvestigationRequest(context, input.admissionId, input.requestId)
      if (request === undefined) {
        throw createDiagnosticsInpatientError(
          this.#contextPort,
          'INPATIENT_INVESTIGATION_NOT_FOUND',
          '未找到本次住院检查',
          404,
        )
      }
      const service = transaction.fhir.read(context, 'ServiceRequest', request.service_request_id)
      const task = transaction.fhir.read(context, 'Task', request.execution_task_id)
      if (service.meta!.versionId !== input.serviceRequestVersion || task.meta!.versionId !== input.taskVersion) {
        throw createDiagnosticsInpatientError(
          this.#contextPort,
          'INPATIENT_INVESTIGATION_VERSION_CONFLICT',
          '检查申请或执行任务版本已变化',
        )
      }
      const policy = inpatientRequestPolicies[request.request_kind]
      const acknowledgement = this.#requests.acknowledge(
        policy,
        transaction,
        context,
        request,
        {
          diagnosticReportId: input.diagnosticReportId,
          expectedRequestVersion: input.expectedRequestVersion,
          now: this.#contextPort.virtualTime(context),
          assertReportContent: () => {
            const facts = this.read(context, input.admissionId)
            const projected = (
              request.request_kind === 'imaging'
                ? facts.imagingRequests
                : request.request_kind === 'examination'
                  ? facts.examinationRequests
                  : facts.laboratoryRequests
            ).find(item => item.id === request.request_id)
            if (projected?.report?.diagnosticReportId !== input.diagnosticReportId) {
              throw createDiagnosticsInpatientError(
                this.#contextPort,
                'INPATIENT_INVESTIGATION_STATE_CONFLICT',
                '仅可确认本次检查的当前正式报告',
              )
            }
            if (request.request_kind === 'imaging' && !studyAvailable) {
              throw createDiagnosticsInpatientError(
                this.#contextPort,
                'IMAGING_STUDY_UNAVAILABLE',
                '影像当前不可读取，不能确认已阅',
              )
            }
          },
        },
      )
      return {
        data: this.read(context, input.admissionId),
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
}
