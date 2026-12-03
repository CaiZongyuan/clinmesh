import type { InpatientMaterialEstimate } from '@clinmesh/contracts/inpatient-material-estimate'
import {
  inpatientMaterialPlanSchema,
  type InpatientMaterialPlan,
  type InpatientMaterialPlanBasis,
} from '@clinmesh/contracts/inpatient-material-plan'
import type { SurgeryExecutionStage } from '@clinmesh/contracts/inpatient-surgery'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext, CommandEffect, RepositoryContext } from '../../../kernel/index.ts'
import type { InpatientBillingRepository } from '../infra/inpatient-billing-repository.ts'
import type {
  BillingInpatientContextPort,
  BillingMaterialEstimateBasisResult,
  DrgMaterialEstimateReadPort,
} from '../ports.ts'

export interface InpatientMaterialPlansOptions {
  readonly repository: InpatientBillingRepository
  readonly inpatientContext: BillingInpatientContextPort
  readonly getDrgReadPort: () => DrgMaterialEstimateReadPort | undefined
}

/** 两种确认来源共享术后依据解析；旧计划保留其原始归属，不迁写历史。 */
export class InpatientMaterialPlans {
  readonly #repository: InpatientBillingRepository
  readonly #inpatientContext: BillingInpatientContextPort
  readonly #getDrgReadPort: () => DrgMaterialEstimateReadPort | undefined

  constructor(options: InpatientMaterialPlansOptions) {
    this.#repository = options.repository
    this.#inpatientContext = options.inpatientContext
    this.#getDrgReadPort = options.getDrgReadPort
  }

  #estimates(context: RepositoryContext, admissionId: string, requestId: string, stage: SurgeryExecutionStage = 'primary') {
    return this.#repository.listMaterialPlanConfirmationJsons(context, admissionId, requestId, stage)
      .map(snapshotJson => inpatientMaterialPlanSchema.parse(JSON.parse(snapshotJson)))
  }

  forRequest(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage = 'primary',
  ): InpatientMaterialPlanBasis {
    this.#inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.#inpatientContext.readAdmissionBinding(context, admissionId)
    return this.forRequestFacts(context, admissionId, requestId, stage)
  }

  forRequestFacts(
    context: RepositoryContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage = 'primary',
  ): InpatientMaterialPlanBasis {
    const estimates = this.#estimates(context, admissionId, requestId, stage)
    const requestRow = this.#inpatientContext.readSurgeryRequest(context, admissionId, requestId)
    const includeLegacyDrgPlans = stage === 'ad-hoc-pci' || requestRow?.standbyAdHocPci !== 1
    const drgReadPort = this.#getDrgReadPort()
    const legacy: InpatientMaterialPlan[] = includeLegacyDrgPlans && drgReadPort !== undefined
      ? drgReadPort.readPrePlansForRequestFacts(context, admissionId, requestId).map(plan => ({
          reference: `InpatientDrgPlan/${admissionId}/version/${plan.revision}`,
          requestId,
          source: 'drg-agent',
          sourceId: plan.analysisId,
          sourceVersion: plan.revision,
          basisFingerprint: plan.basisFingerprint,
          sources: plan.sources,
          confirmedBy: plan.confirmedBy,
          confirmedAt: plan.confirmedAt,
          supersedes: null,
          reservationIds: [],
          items: plan.items.map(item => {
            const specifications = [
              ...new Set(
                plan.sources.materialEvidence
                  .filter(evidence => item.evidenceIds.includes(evidence.id))
                  .map(evidence => evidence.specification),
              ),
            ]
            return { ...item, specification: specifications.length === 1 ? specifications[0]! : null }
          }),
        }))
      : []
    for (let index = 0; index < legacy.length; index += 1) {
      legacy[index]!.supersedes = legacy[index + 1]?.reference ?? null
    }
    const history = [...estimates, ...legacy]
    const oldConfirmation = this.#repository.findMaterialEstimateDraftAndStatus(context, admissionId, requestId, stage)
    // 老工作稿只证明曾确认过，不能证明原确认时的完整材料快照。
    const confirmedRevision = oldConfirmation?.draft_json
      ? z.object({ confirmedRevision: z.number().nullable() }).parse(JSON.parse(oldConfirmation.draft_json)).confirmedRevision
      : null
    const missingSnapshot = confirmedRevision !== null && !estimates.some(plan => plan.sourceVersion === confirmedRevision)
    const conflict = legacy.length > 0 && (estimates.length > 0 || missingSnapshot)
    return {
      requestId,
      ...(stage === 'ad-hoc-pci' ? { surgeryStage: 'ad-hoc-pci' as const } : {}),
      status: conflict
        ? 'conflict'
        : missingSnapshot
          ? 'unverifiable'
          : history.length > 0
            ? 'confirmed'
            : 'missing',
      effectiveReference: conflict || missingSnapshot ? null : history[0]?.reference ?? null,
      history,
    }
  }

  /** 调用者持有确认 Command 的事务、版本和术前状态校验。 */
  confirmEstimate(
    context: ActorContext,
    admissionId: string,
    input: {
      taskId: string
      requestId: string
      surgeryStage?: SurgeryExecutionStage
      draft: NonNullable<InpatientMaterialEstimate['draft']>
      basis: BillingMaterialEstimateBasisResult
      reservationIds: string[]
    },
    effects: CommandEffect[],
  ): void {
    const stage: SurgeryExecutionStage = input.surgeryStage ?? 'primary'
    const previous = this.#estimates(context, admissionId, input.requestId, stage)[0]
    const confirmationId = uuidv7()
    const { selection, estimate } = input.basis.input
    const plan: InpatientMaterialPlan = {
      reference: `InpatientMaterialPlan/${confirmationId}`,
      requestId: input.requestId,
      source: 'material-estimate',
      sourceId: input.taskId,
      sourceVersion: input.draft.revision,
      basisFingerprint: input.basis.fingerprint,
      sources: {
        requestId: input.requestId,
        ...(selection.confirmation
          ? { selectionConfirmationId: selection.confirmation.id, selectionVersion: selection.confirmation.version }
          : {}),
        evidencePackageId: estimate.evidencePackage.id,
        evidencePackageVersion: estimate.evidencePackage.version,
        materialEvidence: input.basis.candidates.map(candidate => candidate.evidence),
      },
      confirmedBy: context.actorId,
      confirmedAt: this.#inpatientContext.virtualTime(context),
      supersedes: previous?.reference ?? null,
      reservationIds: input.reservationIds,
      items: input.draft.items.map(item => {
        const candidate = input.basis.candidates.find(
          candidate => candidate.materialId === item.materialId && candidate.catalogVersion === item.catalogVersion,
        )!
        const material = candidate.item!
        return {
          ...item,
          display: material.display,
          unit: material.chargeDefinition.unit,
          specification: material.reference?.specification ?? candidate.evidence.specification,
          unitPriceFen: material.chargeDefinition.priceFen,
          estimatedFen: material.chargeDefinition.priceFen * item.quantity,
          quantityBasis: candidate.quantityBasis,
          evidenceIds: [candidate.evidence.id],
        }
      }),
    }
    this.#repository.insertMaterialPlanConfirmation(context, {
      admissionId,
      requestId: input.requestId,
      confirmationId,
      estimateId: input.taskId,
      draftRevision: input.draft.revision,
      snapshotJson: JSON.stringify(plan),
      surgeryStage: stage,
    })
    effects.push({ kind: 'created', reference: plan.reference, versionId: String(plan.sourceVersion) })
  }
}
