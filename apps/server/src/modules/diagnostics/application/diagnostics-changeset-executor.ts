import {
  inpatientOrderInvestigationGroupPayloadSchema,
  laboratoryBatchItemSchema,
  pathologyBatchItemSchema,
  serviceIndicationBatchItemSchema,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { ImagingExamCode } from '@clinmesh/contracts/imaging'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  provenanceAgents,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
} from '../../../kernel/index.ts'
import { examinationServiceBaseline } from '../domain/request-policies.ts'
import type { DiagnosticsRepository } from '../infra/diagnostics-repository.ts'
import {
  DiagnosticsError,
  type ClinicalRequestKind,
  type DiagnosticsChangesetExecutionResult,
  type DiagnosticsChangesetExecutorPort,
  type DiagnosticsContextPort,
  type DiagnosticsExternalResolversPort,
  type DiagnosticsOutpatientHostPort,
  type DiagnosticsPreparedBatchContext,
} from '../ports.ts'
import type { ExaminationRequestService } from './examination-request-service.ts'
import type { ImagingRequestService } from './imaging-request-service.ts'
import type { InpatientInvestigations } from './inpatient-investigations.ts'
import type { OutpatientLaboratoryService } from './outpatient-laboratory-service.ts'
import type { PathologyRequestService } from './pathology-request-service.ts'

const outpatientReadyExaminationExamCodes = new Set(
  examinationServiceBaseline.map(service => service.examCode),
)

const OPERATION_META_BY_KIND: Readonly<Record<ClinicalRequestKind, {
  readonly catalogOperationId: string
  readonly commandOperation: string
}>> = Object.freeze({
  laboratory: {
    catalogOperationId: 'encounter.laboratory-request.issue',
    commandOperation: 'laboratory-request.issue',
  },
  examination: {
    catalogOperationId: 'encounter.examination-request.issue',
    commandOperation: 'examination-request.issue',
  },
  imaging: {
    catalogOperationId: 'encounter.imaging-request.issue',
    commandOperation: 'imaging-request.issue',
  },
  pathology: {
    catalogOperationId: 'encounter.pathology-request.issue',
    commandOperation: 'pathology-request.issue',
  },
})

const batchDataSchema = z.record(z.string(), z.unknown())

export interface DiagnosticsChangesetExecutorOptions {
  readonly commands: CommandExecutor
  readonly contextPort: DiagnosticsContextPort
  readonly examination: ExaminationRequestService
  readonly externalResolvers: DiagnosticsExternalResolversPort
  readonly imaging: ImagingRequestService
  readonly inpatientInvestigations: InpatientInvestigations
  readonly laboratory: OutpatientLaboratoryService
  readonly outpatientHost: DiagnosticsOutpatientHostPort
  readonly pathology: PathologyRequestService
  readonly repository: DiagnosticsRepository
}

/**
 * 门诊四类检查组（`investigation-batch`）与住院检查开立组（`inpatient-order` / `investigation-issue`）内部执行器：
 * 门诊检查同组事务内逐项保存草稿（显式绕过旧草稿所有权守卫）并正式开立，任一项失败则整组原子回滚；
 * 住院检查按单条独立命令执行并同步登记起草智能体至 FHIR Provenance。
 */
export class DiagnosticsChangesetExecutor implements DiagnosticsChangesetExecutorPort {
  readonly #commands: CommandExecutor
  readonly #contextPort: DiagnosticsContextPort
  readonly #examination: ExaminationRequestService
  readonly #externalResolvers: DiagnosticsExternalResolversPort
  readonly #imaging: ImagingRequestService
  readonly #inpatientInvestigations: InpatientInvestigations
  readonly #laboratory: OutpatientLaboratoryService
  readonly #outpatientHost: DiagnosticsOutpatientHostPort
  readonly #pathology: PathologyRequestService
  readonly #repository: DiagnosticsRepository

  constructor(options: DiagnosticsChangesetExecutorOptions) {
    this.#commands = options.commands
    this.#contextPort = options.contextPort
    this.#examination = options.examination
    this.#externalResolvers = options.externalResolvers
    this.#imaging = options.imaging
    this.#inpatientInvestigations = options.inpatientInvestigations
    this.#laboratory = options.laboratory
    this.#outpatientHost = options.outpatientHost
    this.#pathology = options.pathology
    this.#repository = options.repository
  }

  async prepareOutpatientInvestigationBatch(
    context: ActorContext,
    input: {
      readonly caseId: string
      readonly investigationKind: ClinicalRequestKind
    },
  ): Promise<DiagnosticsPreparedBatchContext> {
    if (input.investigationKind === 'imaging') {
      const imagingReadyExamCodes = await this.#externalResolvers.imagingReadyExamCodes()
      return { imagingReadyExamCodes }
    }
    if (input.investigationKind === 'pathology') {
      const pathologyOffering = await this.#externalResolvers.pathologyOffering(context, {
        outpatientCaseId: input.caseId,
      })
      return { pathologyOffering }
    }
    return {}
  }

  executeOutpatientInvestigationBatch(input: {
    readonly context: ActorContext
    readonly caseId: string
    readonly encounterId: string
    readonly investigationKind: ClinicalRequestKind
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly prepared?: DiagnosticsPreparedBatchContext | undefined
    readonly clinicalOverride?: ClinicalOverrideInput | undefined
    readonly draftingAgentActorIds?: readonly string[] | undefined
    readonly onBeforeItemIssue?: ((index: number, item: unknown) => void) | undefined
  }): DiagnosticsChangesetExecutionResult {
    const meta = OPERATION_META_BY_KIND[input.investigationKind]
    const encounterRef = `Encounter/${input.encounterId}`
    const encounterVersion = input.expectedVersions[encounterRef]
    if (encounterVersion === undefined) {
      throw new DiagnosticsError(
        'WORKFLOW_CONFLICT',
        `Expected versions must include ${encounterRef}`,
        409,
      )
    }

    const items = this.#parseBatchItems(input.investigationKind, input.payload)
    if (items.length === 0) {
      throw new DiagnosticsError(
        'WORKFLOW_CONFLICT',
        `检查组（${input.investigationKind}）缺少待开立的检查项目`,
        409,
      )
    }

    const response = this.#commands.execute({
      authorize: () => {
        this.#outpatientHost.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#outpatientHost.caseByEncounter(input.context, input.encounterId)
        this.#outpatientHost.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: batchDataSchema,
      expectedVersions: { [encounterRef]: encounterVersion },
      idempotencyKey: input.idempotencyKey,
      input: {
        caseId: input.caseId,
        encounterId: input.encounterId,
        investigationKind: input.investigationKind,
        items,
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
      },
      operation: meta.commandOperation,
    }, transaction => {
      const expectedVersions = { [encounterRef]: encounterVersion }
      const effects: CommandEffect[] = []
      const warnings: string[] = []
      const issuedRequests: Record<string, unknown>[] = []
      const serviceRequestRefs: string[] = []

      const issueItem = (item: typeof items[number], index: number) => {
        const itemDraftKey = `${input.idempotencyKey}:item-${index}:draft`
        const itemIssueKey = `${input.idempotencyKey}:item-${index}:issue`

        if (input.investigationKind === 'laboratory') {
          const labItem = item as z.infer<typeof laboratoryBatchItemSchema>
          const currentVersion = this.#repository.findLaboratoryDraftState(
            input.context,
            input.caseId,
          )?.version ?? 0
          const draftRes = this.#laboratory.applySaveLaboratoryRequestDraft(transaction, {
            bypassChangesetOwnershipGuard: true,
            catalogItemId: labItem.catalogItemId,
            context: input.context,
            encounterId: input.encounterId,
            expectedDraftVersion: currentVersion,
            expectedVersions,
            idempotencyKey: itemDraftKey,
            indicationCode: labItem.indicationCode,
          })
          const issueRes = this.#laboratory.applyIssueLaboratoryRequest(transaction, {
            clinicalOverride: input.clinicalOverride,
            context: input.context,
            encounterId: input.encounterId,
            expectedDraftVersion: draftRes.data.draftVersion,
            expectedVersions,
            idempotencyKey: itemIssueKey,
          })
          effects.push(...draftRes.effects, ...issueRes.effects)
          for (const effect of issueRes.effects) {
            if (effect.kind === 'created' && effect.reference.startsWith('ServiceRequest/')) {
              serviceRequestRefs.push(effect.reference)
            }
          }
          issuedRequests.push(issueRes.data.request as Record<string, unknown>)
        } else if (input.investigationKind === 'examination') {
          const examItem = item as z.infer<typeof serviceIndicationBatchItemSchema>
          const currentVersion = this.#repository.findExaminationDraftState(
            input.context,
            input.caseId,
          )?.version ?? 0
          const draftRes = this.#examination.applySaveDraft(transaction, {
            bypassChangesetOwnershipGuard: true,
            context: input.context,
            encounterId: input.encounterId,
            expectedDraftVersion: currentVersion,
            expectedVersions,
            idempotencyKey: itemDraftKey,
            indication: examItem.indication,
            serviceId: examItem.serviceId,
          })
          const issueRes = this.#examination.applyIssue(transaction, {
            clinicalOverride: input.clinicalOverride,
            context: input.context,
            encounterId: input.encounterId,
            expectedDraftVersion: draftRes.data.draftVersion,
            expectedVersions,
            idempotencyKey: itemIssueKey,
            readyExamCodes: outpatientReadyExaminationExamCodes,
          })
          effects.push(...draftRes.effects, ...issueRes.effects)
          for (const effect of issueRes.effects) {
            if (effect.kind === 'created' && effect.reference.startsWith('ServiceRequest/')) {
              serviceRequestRefs.push(effect.reference)
            }
          }
          issuedRequests.push(issueRes.data.request as Record<string, unknown>)
        } else if (input.investigationKind === 'imaging') {
          const imagingItem = item as z.infer<typeof serviceIndicationBatchItemSchema>
          const readyExamCodes = input.prepared?.imagingReadyExamCodes
          if (readyExamCodes === undefined) {
            throw new DiagnosticsError(
              'WORKFLOW_CONFLICT',
              '放射检查组缺少预解析的可开展项目清单',
              409,
            )
          }
          const currentVersion = this.#repository.findImagingDraftState(
            input.context,
            input.caseId,
          )?.version ?? 0
          const draftRes = this.#imaging.applySaveDraft(transaction, {
            bypassChangesetOwnershipGuard: true,
            context: input.context,
            encounterId: input.encounterId,
            expectedDraftVersion: currentVersion,
            expectedVersions,
            idempotencyKey: itemDraftKey,
            indication: imagingItem.indication,
            serviceId: imagingItem.serviceId,
          })
          const issueRes = this.#imaging.applyIssue(transaction, {
            clinicalOverride: input.clinicalOverride,
            context: input.context,
            encounterId: input.encounterId,
            expectedDraftVersion: draftRes.data.draftVersion,
            expectedVersions,
            idempotencyKey: itemIssueKey,
            readyExamCodes,
          })
          effects.push(...draftRes.effects, ...issueRes.effects)
          for (const effect of issueRes.effects) {
            if (effect.kind === 'created' && effect.reference.startsWith('ServiceRequest/')) {
              serviceRequestRefs.push(effect.reference)
            }
          }
          issuedRequests.push(issueRes.data.request as Record<string, unknown>)
        } else {
          const pathologyItem = item as z.infer<typeof pathologyBatchItemSchema>
          const offering = input.prepared?.pathologyOffering
          if (offering === undefined) {
            throw new DiagnosticsError(
              'WORKFLOW_CONFLICT',
              '病理会诊组缺少预解析的可送检手术清单',
              409,
            )
          }
          const currentVersion = this.#repository.findPathologyDraftState(
            input.context,
            input.caseId,
          )?.version ?? 0
          const draftRes = this.#pathology.applySaveDraft(transaction, {
            bypassChangesetOwnershipGuard: true,
            context: input.context,
            encounterId: input.encounterId,
            expectedDraftVersion: currentVersion,
            expectedVersions,
            idempotencyKey: itemDraftKey,
            purpose: pathologyItem.purpose,
            serviceId: pathologyItem.serviceId,
            sourceProcedureReference: pathologyItem.sourceProcedureReference,
            sourceProcedures: offering.sourceProcedures,
          })
          const issueRes = this.#pathology.applyIssue(transaction, {
            clinicalOverride: input.clinicalOverride,
            context: input.context,
            encounterId: input.encounterId,
            expectedDraftVersion: draftRes.data.draftVersion,
            expectedVersions,
            idempotencyKey: itemIssueKey,
            readyExamCodes: offering.readyExamCodes,
            sourceProcedures: offering.sourceProcedures,
          })
          effects.push(...draftRes.effects, ...issueRes.effects)
          for (const effect of issueRes.effects) {
            if (effect.kind === 'created' && effect.reference.startsWith('ServiceRequest/')) {
              serviceRequestRefs.push(effect.reference)
            }
          }
          issuedRequests.push(issueRes.data.request as Record<string, unknown>)
        }
      }

      for (const [index, item] of items.entries()) {
        input.onBeforeItemIssue?.(index, item)
        try {
          issueItem(item, index)
        } catch (error) {
          if (error instanceof Error && Object.isExtensible(error)) {
            Object.defineProperty(error, 'investigationRowId', { value: item.rowId })
          }
          throw error
        }
      }

      const provenanceId = uuidv7()
      const recordedAt = this.#contextPort.virtualTime(input.context)
      const provenance = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Provenance',
        id: provenanceId,
        target: serviceRequestRefs.length > 0
          ? serviceRequestRefs.map(reference => ({ reference }))
          : [{ reference: encounterRef }],
        recorded: recordedAt,
        activity: { text: `Outpatient ${input.investigationKind} batch signing` },
        agent: provenanceAgents(input.context, 'Investigation order signer', {
          draftingAgentActorIds: input.draftingAgentActorIds,
        }),
      })
      effects.push({
        kind: 'created',
        reference: `Provenance/${provenance.id}`,
        versionId: provenance.meta?.versionId ?? '1',
      })

      return {
        data: {
          investigationKind: input.investigationKind,
          provenanceId,
          requests: issuedRequests,
        },
        effects,
        warnings,
      }
    })

    return {
      catalogOperationId: meta.catalogOperationId,
      commandOperation: meta.commandOperation,
      data: response.data,
      effects: response.effects,
      warnings: response.warnings,
      updatedVersions: {},
    }
  }

  async prepareInpatientInvestigation(
    _context: ActorContext,
    input: {
      readonly admissionId: string
      readonly investigationKind: 'laboratory' | 'examination' | 'imaging' | null
    },
  ): Promise<DiagnosticsPreparedBatchContext> {
    if (input.investigationKind !== 'imaging') {
      return {}
    }
    const imagingReadyExamCodes = await this.#externalResolvers.imagingReadyExamCodes()
    return { imagingReadyExamCodes }
  }

  executeInpatientInvestigationGroup(input: {
    readonly context: ActorContext
    readonly admissionId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly prepared?: DiagnosticsPreparedBatchContext | undefined
    readonly clinicalOverride?: ClinicalOverrideInput | undefined
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): DiagnosticsChangesetExecutionResult {
    const encounterRef = `Encounter/${input.admissionId}`
    const encounterVersion = input.expectedVersions[encounterRef]
    if (encounterVersion === undefined) {
      throw new DiagnosticsError(
        'WORKFLOW_CONFLICT',
        `Expected versions must include ${encounterRef}`,
        409,
      )
    }
    const parsed = inpatientOrderInvestigationGroupPayloadSchema.parse(input.payload)
    const investigationKind = parsed.investigationKind
    if (investigationKind === undefined) {
      throw new DiagnosticsError(
        'INPATIENT_INVESTIGATION_UNAVAILABLE',
        '住院检查开立草稿缺少检查类别（investigationKind）',
        409,
      )
    }
    const ready: ReadonlySet<ImagingExamCode> = input.prepared?.imagingReadyExamCodes ?? new Set<ImagingExamCode>()

    let selection:
      | { readonly kind: 'laboratory'; readonly catalogItemId: string; readonly indicationCode: string }
      | { readonly kind: 'examination'; readonly serviceId: string; readonly indication: string }
      | { readonly kind: 'imaging'; readonly serviceId: string; readonly indication: string }
    let selectedId: string

    if (investigationKind === 'laboratory') {
      if (parsed.catalogItemId === undefined || parsed.indicationCode === undefined) {
        throw new DiagnosticsError(
          'INPATIENT_INVESTIGATION_UNAVAILABLE',
          '住院检验开立草稿缺少检验项目编号（catalogItemId）或适应症编码（indicationCode）',
          409,
        )
      }
      selectedId = parsed.catalogItemId
      selection = {
        kind: 'laboratory',
        catalogItemId: parsed.catalogItemId,
        indicationCode: parsed.indicationCode,
      }
    } else {
      if (parsed.serviceId === undefined || parsed.indication === undefined || parsed.indication.trim().length < 2) {
        throw new DiagnosticsError(
          'INPATIENT_INVESTIGATION_UNAVAILABLE',
          '住院检查或影像开立草稿缺少服务编号（serviceId）或有效临床指征（indication）',
          409,
        )
      }
      selectedId = parsed.serviceId
      selection = {
        kind: investigationKind,
        serviceId: parsed.serviceId,
        indication: parsed.indication.trim(),
      }
    }

    const resolvedCatalogVersion = parsed.catalogVersion
      ?? this.#inpatientInvestigations.catalog(input.context, ready).items.find(
        item => item.id === selectedId && item.kind === investigationKind,
      )?.version
    if (resolvedCatalogVersion === undefined) {
      throw new DiagnosticsError(
        'INPATIENT_INVESTIGATION_UNAVAILABLE',
        '该住院检查项目尚未开展或目录版本无法解析',
        409,
      )
    }

    const issueResult = this.#inpatientInvestigations.issue(
      input.context,
      {
        admissionId: input.admissionId,
        encounterVersion,
        catalogVersion: resolvedCatalogVersion,
        ...(parsed.surgeryExecutionId === undefined ? {} : { surgeryExecutionId: parsed.surgeryExecutionId }),
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
        selection,
      },
      input.idempotencyKey,
      ready,
      { draftingAgentActorIds: input.draftingAgentActorIds ?? [] },
    )
    const serviceRequestRef = issueResult.effects.find(
      effect => effect.kind === 'created' && effect.reference.startsWith('ServiceRequest/'),
    )?.reference
    const provenanceRef = issueResult.effects.find(
      effect => effect.kind === 'created' && effect.reference.startsWith('Provenance/'),
    )?.reference
    return {
      catalogOperationId: 'inpatient.investigation.issue',
      commandOperation: 'inpatient.investigation.issue',
      data: {
        admissionId: input.admissionId,
        investigationKind,
        ...(serviceRequestRef === undefined ? {} : { serviceRequestId: serviceRequestRef.slice('ServiceRequest/'.length) }),
        ...(provenanceRef === undefined ? {} : { provenanceId: provenanceRef.slice('Provenance/'.length) }),
        investigations: issueResult.data,
      },
      effects: issueResult.effects,
      warnings: issueResult.warnings,
      updatedVersions: {},
    }
  }

  #parseBatchItems(
    kind: ClinicalRequestKind,
    payload: Record<string, unknown>,
  ): Array<
    | z.infer<typeof laboratoryBatchItemSchema>
    | z.infer<typeof serviceIndicationBatchItemSchema>
    | z.infer<typeof pathologyBatchItemSchema>
  > {
    if (kind === 'laboratory') {
      return z.object({ items: z.array(laboratoryBatchItemSchema) }).strict().parse(payload).items
    }
    if (kind === 'examination' || kind === 'imaging') {
      return z.object({ items: z.array(serviceIndicationBatchItemSchema) }).strict().parse(payload).items
    }
    return z.object({ items: z.array(pathologyBatchItemSchema) }).strict().parse(payload).items
  }
}
