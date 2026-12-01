import type { InpatientDrgSimulation } from '@clinmesh/contracts/inpatient-drg-simulation'
import {
  inpatientMaterialEstimateCandidateSchema,
  inpatientMaterialEstimateDraftSchema,
} from '@clinmesh/contracts/inpatient-material-estimate'
import { pciSelectionEvidenceSchema } from '@clinmesh/contracts/inpatient-pci-selection'
import type { SurgeryExecutionStage } from '@clinmesh/contracts/inpatient-surgery'
import { equivalentMaterialSuggestions } from '@clinmesh/core/inpatient-equivalent-materials'
import type { z } from 'zod'
import type { ActorContext } from '../../../kernel/index.ts'
import {
  materialEstimateBasisSchema,
  PCI_EQUIVALENT_GROUPS,
  supportsMaterialEstimate,
} from '../domain/inpatient-cost-helpers.ts'
import type { InpatientBillingRepository } from '../infra/inpatient-billing-repository.ts'
import {
  BillingError,
  isDomainCodedError,
  type BillingInpatientContextPort,
  type BillingMaterialEstimateBasisResult,
  type DrgMaterialEstimateReadPort,
} from '../ports.ts'
import { canonicalJsonHash } from './canonical-json.ts'
import { readInpatientCostsFromDeps } from './inpatient-costs.ts'
import type { InpatientMaterialPlans } from './inpatient-material-plans.ts'
import type { InpatientMaterialReservations } from './inpatient-material-reservations.ts'

export { materialEstimateBasisSchema, supportsMaterialEstimate }

export interface MaterialEstimateBasisDeps {
  readonly repository: InpatientBillingRepository
  readonly inpatientContext: BillingInpatientContextPort
  readonly reservations: InpatientMaterialReservations
  readonly materialPlans: InpatientMaterialPlans
  readonly getDrgReadPort: () => DrgMaterialEstimateReadPort | undefined
}

/** 只读取本岗位正式资料；未结构化的测量保留缺项，不从病例作者底稿推断。 */
export function readMaterialEstimateBasisFromDeps(
  deps: MaterialEstimateBasisDeps,
  context: ActorContext,
  admissionId: string,
  requestId: string,
  stage: SurgeryExecutionStage = 'primary',
): BillingMaterialEstimateBasisResult {
  const surgery = deps.inpatientContext.readSurgery(context, admissionId)
  const request = surgery.requests.find(item => item.id === requestId)
  if (request === undefined) {
    throw new BillingError('INPATIENT_SURGERY_NOT_FOUND', '未找到本次住院的手术计划', 404)
  }
  const { virtualTime: _time, encounterVersion: _version, ...surgeryFacts } = surgery
  const { history: _history, ...selected } = deps.inpatientContext.readPciSelection(context, admissionId, requestId)
  const selectionDraft = selected.drafts?.find(
    draft => draft.requestId === requestId
      && (selected.confirmation === null || draft.confirmedSelectionVersion === selected.confirmation.version || (draft.edited && draft.confirmedSelectionVersion === null)),
  )
  // 人工一次确认只追加确认事实，不改变已经审阅的同一草稿临床依据。
  const selection = selectionDraft
    ? { ...selected, confirmation: null, drafts: [{ ...selectionDraft, confirmedSelectionVersion: null }] }
    : selected
  const candidates: z.infer<typeof inpatientMaterialEstimateCandidateSchema>[] = []
  const missing: string[] = []
  const effectiveProcedure = stage === 'ad-hoc-pci' ? (request.adHocPci?.procedure ?? request.plannedProcedure) : request.plannedProcedure
  const code = effectiveProcedure.coding.code
  const angiography = code === '88.5500' || code === '88.5600'
  const evidencePackage = angiography
    ? { id: 'clinmesh-angiography-estimate', version: '2026-10-28.r1' }
    : { id: selection.evidencePackage.id, version: selection.evidencePackage.version }
  if (angiography) {
    const quantity = code === '88.5500' ? 1 : 2
    const material = deps.inpatientContext.readSurgeryCatalog(context).materials.find(
      item => item.id === 'hospital-material-catheter' && item.version === 1,
    )
    const item = material !== undefined && 'chargeDefinition' in material ? material : null
    const problems = item === null
      ? ['本院缺少已核验版本的造影导管或计价单位']
      : item.chargeDefinition.unit !== '根'
        ? ['当前目录单位不匹配已核验的造影根数依据']
        : item.chargeDefinition.priceFen <= 0
          ? ['造影导管缺少有效正数院内价']
          : []
    const quantityBasis = `正式计划 ${code} 明确${quantity}根导管；仅适用于本合成造影方案，不适用于 PCI 或真实临床选型。`
    candidates.push({
      materialId: 'hospital-material-catheter',
      catalogVersion: 1,
      item,
      expectedQuantity: quantity,
      selected: true,
      equivalenceGroupId: null,
      eligibility: problems.length > 0 ? 'unavailable' : 'valid',
      missing: problems,
      quantityBasis,
      evidence: pciSelectionEvidenceSchema.parse({
        id: quantity === 1 ? 'angiography-one-catheter' : 'angiography-two-catheter',
        version: evidencePackage.version,
        synthetic: true,
        scope: `仅限正式选择 ${code} 的合成冠脉造影计划。`,
        applicability: '仅核验合成目录的诊断性冠脉造影，不推断病变长度、管径或支架需求。',
        compatibility: '合成方案仅核验 hospital-material-catheter v1；不等价于 PCI 导引导管，不扩展至其他器械。',
        specification: '合成造影导管 v1（不声明真实器械型号）',
        quantityBasis,
        sourceLocator: `apps/server/src/application/inpatient-material-estimate-basis.ts#${evidencePackage.version}/${code}`,
      }),
    })
  } else {
    const matched = selection.confirmation?.parameters.requestId === requestId || selectionDraft !== undefined
    const parameters = selectionDraft?.parameters ?? selection.confirmation?.parameters
    if (!matched) {
      missing.push('请核实本计划真实缺少的 PCI 测量、部位、数量来源与具体候选；已有正式确认会自动带入')
    }
    for (const candidate of [...selection.candidates, ...selection.alternatives]) {
      const basis = parameters?.plannedQuantities.find(item => item.category === candidate.category)?.basis ?? '尚无本计划正式数量依据'
      candidates.push({
        materialId: candidate.materialId,
        catalogVersion: candidate.materialVersion,
        item: candidate.item,
        evidence: candidate.evidence,
        quantityBasis: basis,
        selected: selection.candidates.some(item => item.materialId === candidate.materialId),
        equivalenceGroupId: PCI_EQUIVALENT_GROUPS.find(group => group.members.some(member => member.materialId === candidate.materialId))?.id ?? null,
        expectedQuantity: matched ? candidate.expectedQuantity : null,
        eligibility: matched ? candidate.eligibility : 'incomplete',
        missing: matched ? candidate.missing : ['尚无本计划确认的适用与数量依据', ...candidate.missing],
      })
    }
    // 手填路径只消费已认可集合；报告草稿按明确的合成数量依据核验。
    if (selectionDraft) {
      for (const candidate of candidates.filter(item => item.selected)) {
        if (candidate.eligibility !== 'valid') missing.push(...candidate.missing)
      }
    } else if (selection.confirmation?.parameters.requestId === requestId) {
      const approved = selection.confirmation.parameters.approvedMaterialIds
      for (const materialId of approved) {
        if (!candidates.some(candidate => candidate.materialId === materialId)) missing.push(`${materialId}: 不在已发布的 PCI 候选中`)
      }
      for (const candidate of candidates.filter(item => approved.includes(item.materialId))) missing.push(...candidate.missing)
      if (approved.length === 0) missing.push('尚无医生确认的具体 PCI 候选')
    }
  }
  if (!supportsMaterialEstimate(code)) missing.push('本次术式尚无已核验耗材方案')
  for (const candidate of candidates.filter(item => item.selected)) {
    if (candidate.eligibility === 'unavailable') missing.push(...candidate.missing)
  }
  const { preopCheck: _check, consentConfirmation: _consent, preopOrderPolicy: _policy, ...plan } = request
  const estimate = materialEstimateBasisSchema.parse({
    request: plan,
    diagnosis: deps.inpatientContext.readOrderDiagnosis(context, admissionId),
    investigations: deps.inpatientContext.readInvestigations(context, admissionId),
    candidates,
    evidencePackage,
  })
  const stored = deps.repository.findMaterialEstimateDraftAndStatus(context, admissionId, requestId, stage)
  const draft = stored?.draft_json ? inpatientMaterialEstimateDraftSchema.parse(JSON.parse(stored.draft_json)) : null
  const isStageActive = stage === 'ad-hoc-pci'
    ? (request.status === 'standby-pci' && request.adHocPci?.status === 'converted')
    : ['requested', 'ready'].includes(request.status)
  const stageInProgress = surgery.inProgress.some(item => item.requestId === requestId && (item.executionStage ?? 'primary') === stage)
  const preview = isStageActive && !stageInProgress && stored?.status !== 'cancelled' && (draft === null || draft.confirmedRevision !== draft.revision)
  const forecast = draft?.items ?? candidates
    .filter(candidate => candidate.eligibility === 'valid' && candidate.selected)
    .map(candidate => ({ materialId: candidate.materialId, catalogVersion: candidate.catalogVersion, quantity: candidate.expectedQuantity! }))
  const remaining = forecast
    .filter(item => candidates.some(candidate => candidate.materialId === item.materialId && candidate.eligibility === 'valid'))
    .map(item => ({ materialId: item.materialId, quantity: item.quantity }))
    .toSorted((a, b) => a.materialId.localeCompare(b.materialId))
  const planned = preview && (draft !== null || forecast.length > 0)
    ? {
        requestId,
        surgeryStage: stage,
        items: forecast.flatMap(item => {
          const candidate = candidates.find(candidate => candidate.materialId === item.materialId && candidate.catalogVersion === item.catalogVersion)
          if (!candidate?.item || candidate.item.chargeDefinition.priceFen <= 0) {
            missing.push(`${item.materialId} 缺少本次可核验的院内价格，当前清单费用尚不完整`)
            return []
          }
          return [{
            materialId: item.materialId,
            catalogVersion: item.catalogVersion,
            quantity: item.quantity,
            unitPriceFen: candidate.item.chargeDefinition.priceFen,
            display: candidate.item.display,
          }]
        }),
      }
    : undefined
  let evaluated: InpatientDrgSimulation | null | undefined
  const drgReadPort = deps.getDrgReadPort()
  if (isStageActive) {
    if (drgReadPort === undefined) {
      evaluated = null
    } else {
      try {
        evaluated = drgReadPort.simulate(context, admissionId, { medications: [], services: [], primarySurgeryRequestId: requestId })
      } catch (error) {
        if (!isDomainCodedError(error) || error.code !== 'DRG_RULES_NOT_CONFIGURED') throw error
        evaluated = null
      }
    }
  }
  const costs = readInpatientCostsFromDeps(
    deps,
    context,
    admissionId,
    planned ? { ...planned, incomplete: planned.items.length !== forecast.length } : undefined,
    evaluated,
  )
  // 每份全住院 costs 都包含其他计划；只发布本计划当前阶段可独立合并的预留差额。
  const reservations = planned ? deps.reservations.reservations(context, admissionId).reservations : []
  const materialDraftReservationBasis = planned
    ? reservations
        .filter(item => item.status === 'reserved' && (item.remainingQuantity ?? item.quantity - item.consumedQuantity) > 0)
        .map((item): [string, number, number] => {
          const quantity = item.remainingQuantity ?? item.quantity - item.consumedQuantity
          return [item.id, quantity, item.priceFen * quantity]
        })
        .toSorted((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    : null
  const ownReservedFen = planned
    ? reservations
        .filter(item => item.requestId === requestId && (item.surgeryStage ?? 'primary') === stage && item.status === 'reserved')
        .reduce((sum, item) => sum + item.priceFen * (item.remainingQuantity ?? item.quantity - item.consumedQuantity), 0)
    : 0
  const delta = planned?.items.length === forecast.length
    ? planned.items.reduce((sum, item) => sum + item.unitPriceFen * item.quantity, 0) - ownReservedFen
    : null
  const materialDraftDeltaFen = draft !== null && delta !== null && Number.isSafeInteger(delta) ? delta : null
  const equivalentSuggestions = angiography ? [] : equivalentMaterialSuggestions(selection, forecast, costs)
  const input = {
    equivalentSuggestions,
    selection: angiography ? { ...selection, confirmation: null, candidates: [], drafts: [] } : selection,
    surgery: { ...surgeryFacts, requests: [estimate.request], executions: [], inProgress: [] },
    rulesFingerprint: canonicalJsonHash({ diagnosis: estimate.diagnosis, investigations: estimate.investigations }),
    stage: 'preoperative' as const,
    remaining,
    estimate,
    costs,
  }
  return {
    materialDraftDeltaFen,
    materialDraftReservationBasis,
    input,
    missing: [...new Set(missing)],
    fingerprint: canonicalJsonHash(input),
    request,
    candidates,
  }
}
