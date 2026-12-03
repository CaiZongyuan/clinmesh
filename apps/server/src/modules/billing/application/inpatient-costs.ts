import {
  inpatientCostsSchema,
  inpatientSurgeryUsageSchema,
  type InpatientCosts,
  type InpatientDrgSimulation,
  type InpatientSurgeryUsage,
} from '@clinmesh/contracts/inpatient-drg-simulation'
import { pciSelectionProcedureCodes } from '@clinmesh/contracts/inpatient-pci-selection'
import type { SurgeryExecutionStage } from '@clinmesh/contracts/inpatient-surgery'
import type { ActorContext } from '../../../kernel/index.ts'
import { validateInpatientCostExplanation } from '../domain/inpatient-cost-helpers.ts'
import type { InpatientBillingRepository } from '../infra/inpatient-billing-repository.ts'
import {
  BillingError,
  isDomainCodedError,
  type BillingInpatientContextPort,
  type BillingPlannedMaterialInput,
  type DrgMaterialEstimateReadPort,
} from '../ports.ts'
import { canonicalJsonHash } from './canonical-json.ts'
import { pendingMaterialDraftCostDeltaFromDeps } from './inpatient-material-cost-projection.ts'
import type { InpatientMaterialPlans } from './inpatient-material-plans.ts'
import type { InpatientMaterialReservations } from './inpatient-material-reservations.ts'

export interface InpatientCostsDeps {
  readonly repository: InpatientBillingRepository
  readonly inpatientContext: BillingInpatientContextPort
  readonly reservations: InpatientMaterialReservations
  readonly materialPlans: InpatientMaterialPlans
  readonly getDrgReadPort: () => DrgMaterialEstimateReadPort | undefined
}

/** 仅从当前岗位可见的正式事实和既有计价器读取；不依赖模型或持续跟进授权。 */
export function readInpatientCostsFromDeps(
  deps: InpatientCostsDeps,
  context: ActorContext,
  admissionId: string,
  planned?: BillingPlannedMaterialInput,
  evaluated?: InpatientDrgSimulation | null,
): InpatientCosts {
  const drgReadPort = deps.getDrgReadPort()
  let simulation: InpatientDrgSimulation | null = evaluated ?? null
  if (evaluated === undefined && drgReadPort !== undefined) {
    try {
      simulation = drgReadPort.simulate(context, admissionId, undefined)
    } catch (error) {
      if (!isDomainCodedError(error) || error.code !== 'DRG_RULES_NOT_CONFIGURED') throw error
    }
  }
  const priced = planned === undefined && simulation !== null
    ? simulation
    : deps.reservations.costProjection(context, admissionId, undefined, planned)
  const pendingDrafts = pendingMaterialDraftCostDeltaFromDeps(
    deps,
    context,
    admissionId,
    planned ? { requestId: planned.requestId, surgeryStage: planned.surgeryStage ?? 'primary' } : undefined,
  )
  const projectionMissing = [
    ...pendingDrafts.missing,
    ...(planned?.incomplete ? ['当前计划耗材工作稿缺少可核验价格，预计费用暂不可用'] : []),
  ]
  const projectionComplete = projectionMissing.length === 0
  const sum = (items: typeof priced.committed.items) => items.reduce((total, item) => total + (item.estimatedFen ?? 0), 0)
  const currentGrouping = simulation?.grouping.formal ?? null
  const projectedGrouping = simulation?.grouping.projected ?? null
  const currentPaymentReference = simulation?.paymentReference ?? null
  const projectedPaymentReference = projectedGrouping === null || drgReadPort === undefined
    ? null
    : drgReadPort.paymentReference(projectedGrouping)
  const components = {
    formalChargesFen: priced.formal.chargesFen,
    pendingOrdersFen: sum(priced.committed.items.filter(item => item.kind !== 'surgery')),
    remainingMaterialsFen: sum(priced.reserved.items) + pendingDrafts.deltaFen,
    plannedSurgeryFen: sum(priced.committed.items.filter(item => item.kind === 'surgery')),
    projectedTotalFen: priced.coverage.estimatedTotalFen + pendingDrafts.deltaFen,
  }
  const paymentStatus = simulation === null
    ? 'rules-unavailable'
    : currentGrouping?.status !== 'grouped'
      ? 'grouping-incomplete'
      : currentPaymentReference === null
        ? 'reference-missing'
        : 'available'
  const facts = {
    projectionComplete,
    projectionMissing,
    components,
    currentGrouping,
    projectedGrouping,
    currentPaymentReference,
    projectedPaymentReference,
    currentDifferenceFen: !projectionComplete || currentPaymentReference === null
      ? null
      : currentPaymentReference.referenceFen - components.projectedTotalFen,
    projectedDifferenceFen: !projectionComplete || projectedPaymentReference === null
      ? null
      : projectedPaymentReference.referenceFen - components.projectedTotalFen,
    paymentStatus,
    paymentMessage: !projectionComplete
      ? projectionMissing.join('；')
      : paymentStatus === 'rules-unavailable'
        ? '医院尚未启用医保分组'
        : paymentStatus === 'grouping-incomplete'
          ? '诊断或手术记录不全，暂时无法分组'
          : paymentStatus === 'reference-missing'
            ? `已分到${currentGrouping!.drgCode}组，但暂无支付参考，金额暂不可估`
            : '医院支付参考与患者医保待遇分别核对；严格等效候选由规则筛选，数量和术式由医生确认。',
    exceptionAlert: currentPaymentReference === null || currentPaymentReference.referenceFen <= 0
      ? 'unknown'
      : BigInt(components.formalChargesFen) > 3n * BigInt(currentPaymentReference.referenceFen)
        ? 'triggered'
        : 'below-threshold',
  }
  return inpatientCostsSchema.parse({ ...facts, fingerprint: canonicalJsonHash(facts) })
}

export function assertInpatientCostExplanation(
  explanation: string | null,
  costs?: InpatientCosts | null,
  usage: ReadonlyArray<Pick<InpatientSurgeryUsage, 'usedFen' | 'additionalFen'>> = [],
  equivalentAmounts: readonly number[] = [],
): void {
  const checked = validateInpatientCostExplanation(explanation, costs, usage, equivalentAmounts)
  if (!checked.ok) {
    throw new BillingError('INPATIENT_DRG_COST_EXPLANATION_INVALID', checked.message)
  }
}

export function readInpatientSurgeryUsageFromDeps(
  deps: Pick<InpatientCostsDeps, 'inpatientContext' | 'materialPlans'>,
  context: ActorContext,
  admissionId: string,
): InpatientSurgeryUsage[] {
  const surgery = deps.inpatientContext.readSurgery(context, admissionId)
  const usage: InpatientSurgeryUsage[] = []
  for (const execution of [...surgery.inProgress, ...surgery.executions]) {
    const stage: SurgeryExecutionStage = execution.executionStage ?? 'primary'
    const basis = deps.materialPlans.forRequest(context, admissionId, execution.requestId, stage)
    const plan = basis.history.find(item => item.reference === basis.effectiveReference)
    const isPciExecution = pciSelectionProcedureCodes.includes(execution.actualProcedure.coding.code)
    const selection = basis.status === 'missing' && isPciExecution
      ? deps.inpatientContext.readPciSelection(context, admissionId, execution.requestId, 'confirmation')
      : null
    const selected = selection?.confirmation?.parameters.requestId === execution.requestId
    const planned = plan?.items ?? (
      selection !== null && selected
        ? selection.candidates
            .filter(item => item.eligibility === 'valid' && item.item !== null)
            .map(item => ({
              materialId: item.materialId,
              catalogVersion: item.materialVersion,
              display: item.item!.display,
              quantity: item.expectedQuantity!,
              unit: item.item!.chargeDefinition.unit,
              unitPriceFen: item.item!.chargeDefinition.priceFen,
            }))
        : []
    )
    const keys = new Set([
      ...planned.map(item => `${item.materialId}@${item.catalogVersion}`),
      ...execution.materials.map(use => `${use.item.id}@${use.item.version}`),
    ])
    for (const key of keys) {
      const item = planned.find(candidate => `${candidate.materialId}@${candidate.catalogVersion}` === key)
      const uses = execution.materials.filter(use => `${use.item.id}@${use.item.version}` === key)
      const material = uses[0]?.item
      const approved = selection?.confirmation?.parameters.approvedMaterialIds.includes(item?.materialId ?? material!.id) ?? false
      const quantity = item?.quantity ?? (plan !== undefined || (selected && !approved) ? 0 : null)
      const actualQuantity = uses.reduce((sum, use) => sum + use.quantity, 0)
      const excessQuantity = quantity === null ? 0 : Math.max(0, actualQuantity - quantity)
      usage.push(inpatientSurgeryUsageSchema.parse({
        requestId: execution.requestId,
        executionId: execution.id,
        procedureDisplay: execution.actualProcedure.coding.display,
        materialId: item?.materialId ?? material!.id,
        catalogVersion: item?.catalogVersion ?? material!.version,
        display: item?.display ?? material!.display,
        unit: item?.unit ?? material!.chargeDefinition.unit,
        plannedQuantity: quantity,
        actualQuantity,
        remainingQuantity: quantity === null ? null : Math.max(0, quantity - actualQuantity),
        unplanned: quantity === 0 && actualQuantity > 0,
        excessQuantity,
        usedFen: uses.reduce((sum, use) => sum + use.amountFen, 0),
        additionalFen: excessQuantity * (item?.unitPriceFen ?? material!.chargeDefinition.priceFen),
      }))
    }
  }
  return usage
}
