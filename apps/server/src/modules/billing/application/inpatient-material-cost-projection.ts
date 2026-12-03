import { inpatientMaterialEstimateDraftSchema } from '@clinmesh/contracts/inpatient-material-estimate'
import { pciSelectionProcedureCodes } from '@clinmesh/contracts/inpatient-pci-selection'
import type { SurgeryExecutionStage } from '@clinmesh/contracts/inpatient-surgery'
import type { ActorContext } from '../../../kernel/index.ts'
import type { InpatientBillingRepository } from '../infra/inpatient-billing-repository.ts'
import type {
  BillingInpatientContextPort,
  BillingPendingMaterialDraft,
} from '../ports.ts'
import type { InpatientMaterialReservations } from './inpatient-material-reservations.ts'

export interface MaterialCostProjectionDeps {
  readonly repository: InpatientBillingRepository
  readonly inpatientContext: BillingInpatientContextPort
  readonly reservations: InpatientMaterialReservations
}

/** 仅纳入尚未确认、尚未开始且仍有效的当前住院工作稿。 */
export function readPendingMaterialDraftsFromDeps(
  deps: Pick<MaterialCostProjectionDeps, 'repository' | 'inpatientContext'>,
  context: ActorContext,
  admissionId: string,
  overridden?: string | { requestId: string; surgeryStage: SurgeryExecutionStage },
): BillingPendingMaterialDraft[] {
  const overriddenRequestId = typeof overridden === 'string' ? overridden : overridden?.requestId
  const overriddenStage = typeof overridden === 'string' ? undefined : overridden?.surgeryStage
  const surgery = deps.inpatientContext.readSurgery(context, admissionId)
  const activePairs = surgery.requests.flatMap(request => {
    const stage: SurgeryExecutionStage | undefined = ['requested', 'ready'].includes(request.status)
      ? 'primary'
      : request.status === 'standby-pci' && request.adHocPci?.status === 'converted'
        ? 'ad-hoc-pci'
        : undefined
    if (stage === undefined) return []
    if (request.id === overriddenRequestId && (overriddenStage === undefined || overriddenStage === stage)) return []
    if (surgery.inProgress.some(execution => execution.requestId === request.id && (execution.executionStage ?? 'primary') === stage)) return []
    const procedure = stage === 'ad-hoc-pci' ? request.adHocPci!.procedure : request.plannedProcedure
    return [{ request, stage, procedure }]
  })
  if (activePairs.length === 0) return []
  const rows = deps.repository.listActiveMaterialEstimateDrafts(context, admissionId)
  return rows.flatMap(row => {
    const matched = activePairs.find(item => item.request.id === row.request_id && item.stage === row.surgery_stage)
    if (matched === undefined) return []
    const draft = inpatientMaterialEstimateDraftSchema.parse(JSON.parse(row.draft_json))
    return draft.confirmedRevision === draft.revision
      ? []
      : [{ request: matched.request, stage: matched.stage, procedure: matched.procedure, draft }]
  })
}

/** 当前读者在本住院下的明确工作稿；每份只替换自己现有预留，不创建费用或借用原任务权限。 */
export function pendingMaterialDraftCostDeltaFromDeps(
  deps: MaterialCostProjectionDeps,
  context: ActorContext,
  admissionId: string,
  overridden?: string | { requestId: string; surgeryStage: SurgeryExecutionStage },
): { deltaFen: number; missing: string[] } {
  const pending = readPendingMaterialDraftsFromDeps(deps, context, admissionId, overridden)
  if (pending.length === 0) return { deltaFen: 0, missing: [] }
  const reservations = deps.reservations.reservations(context, admissionId).reservations
  const catalog = deps.inpatientContext.readSurgeryCatalog(context).materials
  let deltaFen = 0
  const missing: string[] = []
  for (const { request, stage, procedure, draft } of pending) {
    const selection = pciSelectionProcedureCodes.includes(procedure.coding.code)
      ? deps.inpatientContext.readPciSelection(context, admissionId, request.id)
      : null
    const allowed = selection !== null
      ? [...selection.candidates, ...selection.alternatives].flatMap(candidate => (candidate.item === null ? [] : [candidate.item]))
      : ['88.5500', '88.5600'].includes(procedure.coding.code)
        ? catalog.filter(item => item.id === 'hospital-material-catheter' && item.version === 1)
        : []
    let projectedFen = 0
    let complete = true
    for (const item of draft.items) {
      const material = allowed.find(candidate => candidate.id === item.materialId && candidate.version === item.catalogVersion)
      if (material === undefined || !('chargeDefinition' in material) || material.chargeDefinition.priceFen <= 0) {
        complete = false
        break
      }
      projectedFen += material.chargeDefinition.priceFen * item.quantity
    }
    const reservedFen = reservations
      .filter(item => item.requestId === request.id && (item.surgeryStage ?? 'primary') === stage && item.status === 'reserved')
      .reduce((sum, item) => sum + item.priceFen * (item.remainingQuantity ?? item.quantity - item.consumedQuantity), 0)
    const next = deltaFen + projectedFen - reservedFen
    if (!complete || !Number.isSafeInteger(next)) {
      missing.push(`${procedure.coding.display}的耗材工作稿缺少可核验价格，预计费用暂不可用`)
      continue
    }
    deltaFen = next
  }
  return { deltaFen, missing: [...new Set(missing)] }
}
