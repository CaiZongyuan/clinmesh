import {
  insuranceSettlementSchema,
  type InsuranceSource,
  type InsuranceTarget,
} from '@clinmesh/contracts/insurance'
import { adjustChargeItemsToTotal } from '@clinmesh/core/insurance'
import { z } from 'zod'
import type { ActorContext, RepositoryContext } from '../../../kernel/index.ts'
import { parseFrozenCoverageJson } from '../domain/catalog-insurance-coverage.ts'
import type { BillingRepository } from '../infra/billing-repository.ts'
import { InsuranceError, type BillingOutpatientContextPort } from '../ports.ts'

const syntheticCoverage = {
  registration: { sourcePrefix: 'Registration/', included: false, priorSelfPayBps: 0 },
  laboratory: { sourcePrefix: 'ServiceRequest/', included: true, priorSelfPayBps: 1000 },
  examination: { sourcePrefix: 'ServiceRequest/', included: true, priorSelfPayBps: 1000 },
  imaging: { sourcePrefix: 'ServiceRequest/', included: false, priorSelfPayBps: 0 },
  pathology: { sourcePrefix: 'ServiceRequest/', included: false, priorSelfPayBps: 0 },
  medication: { sourcePrefix: 'Prescription/', included: true, priorSelfPayBps: 2000 },
} as const

function prescriptionItemLabel(snapshotJson: string, fallbackId: string): string {
  try {
    const parsed = z.object({
      genericName: z.string().min(1).optional(),
      display: z.string().min(1).optional(),
    }).safeParse(JSON.parse(snapshotJson))
    if (parsed.success) return parsed.data.genericName ?? parsed.data.display ?? fallbackId
  } catch {
    /* Fall back to medication_id when snapshot lacks display fields. */
  }
  return fallbackId
}

export function readOutpatientInsuranceAllocationsFromRepository(
  repository: BillingRepository,
  context: RepositoryContext,
  caseId: string,
): Set<string> {
  const activeJsons = repository.listActiveInsuranceEventJsonsForTarget(context, 'outpatient', caseId)
  return new Set(
    activeJsons.flatMap(dataJson => (
      insuranceSettlementSchema
        .parse(JSON.parse(dataJson))
        .allocations.map(item => item.reference)
    )),
  )
}

/** 优先读取原费用/处方明细冻结的品规级甲乙丙快照；仅历史 NULL 行回退分类合成规则。 */
export function readOutpatientInsuranceSourceFromPorts(
  repository: BillingRepository,
  outpatientContext: BillingOutpatientContextPort,
  context: ActorContext,
  target: InsuranceTarget,
): InsuranceSource {
  const patient = outpatientContext.readCaseBinding(context, target.id)
  if (patient === undefined) {
    throw new InsuranceError('INSURANCE_SOURCE_MISSING', '本次门诊不存在', 404)
  }

  const allCharges = repository.listCaseChargesWithAdjustments(context, target.id)
  const billingEntries = repository.listInvestigationBillingByCase(context, target.id)
  const cancelledRequestIds = outpatientContext.listCancelledInvestigationRequestIds(context)
  const cancelledChargeItemIds = new Set(
    billingEntries
      .filter(entry => entry.charge_item_id !== null && cancelledRequestIds.has(entry.request_id))
      .map(entry => entry.charge_item_id!),
  )
  const withdrawnPrescriptionIds = outpatientContext.listWithdrawnPrescriptionIds(context)

  const charges = allCharges.filter(charge => {
    if (cancelledChargeItemIds.has(charge.charge_item_id)) return false
    if (charge.source_reference.startsWith('Prescription/')) {
      const prescriptionId = charge.source_reference.slice('Prescription/'.length)
      if (withdrawnPrescriptionIds.has(prescriptionId)) return false
    }
    return true
  })

  const allocated = readOutpatientInsuranceAllocationsFromRepository(repository, context, target.id)

  return {
    target,
    patientId: patient.patientId,
    accountId: patient.accountId,
    encounterId: patient.encounterId,
    charges: charges
      .filter(charge => !allocated.has(`ChargeItem/${charge.charge_item_id}`))
      .map(charge => {
        const legacy = Object.hasOwn(syntheticCoverage, charge.category)
          ? syntheticCoverage[charge.category as keyof typeof syntheticCoverage]
          : undefined
        if (legacy === undefined) {
          throw new InsuranceError(
            'INSURANCE_COVERAGE_UNAVAILABLE',
            '原费用缺少合成医保目录映射，不可按零值结算',
            409,
          )
        }
        if (!charge.source_reference.startsWith(legacy.sourcePrefix)) {
          throw new InsuranceError(
            'INSURANCE_COVERAGE_MISSING',
            '原费用缺少合成目录映射，不可按零值结算',
          )
        }
        const outerCode = `synthetic-op-${charge.category}:${charge.source_reference}`
        if (charge.category === 'medication') {
          const prescriptionId = charge.source_reference.slice('Prescription/'.length)
          const itemRows = outpatientContext.listPrescriptionItems(context, prescriptionId)
          const hasFrozenItemData = itemRows.some(
            row => row.unitPriceFen !== null || row.coverageJson !== null,
          )
          if (hasFrozenItemData) {
            const rawItems = itemRows.map(row => {
              const resolved = parseFrozenCoverageJson(row.coverageJson)
              if (row.unitPriceFen === null || resolved.status !== 'valid') {
                throw new InsuranceError(
                  'INSURANCE_COVERAGE_UNAVAILABLE',
                  '处方明细缺少合成医保目录映射，不可按零值结算',
                  409,
                )
              }
              return {
                id: row.medicationRequestId,
                label: prescriptionItemLabel(row.medicationSnapshotJson, row.medicationId),
                quantity: row.quantity,
                amountFen: row.unitPriceFen * row.quantity,
                coverage: resolved.coverage,
              }
            })
            const adjustedItems = adjustChargeItemsToTotal(rawItems, charge.amount_fen)
            const first = adjustedItems[0]!
            const single = adjustedItems.length === 1
            const anyIncluded = adjustedItems.some(item => item.coverage.included)
            const uniform = adjustedItems.every(
              item =>
                item.coverage.included === first.coverage.included
                && item.coverage.priorSelfPayBps === first.coverage.priorSelfPayBps,
            )
            return {
              reference: `ChargeItem/${charge.charge_item_id}`,
              label: charge.description_zh,
              version: String(charge.version),
              amountFen: charge.amount_fen,
              coverage: {
                code: outerCode,
                version: single ? first.coverage.version : 'synthetic-op-directory-v2',
                included: anyIncluded,
                priorSelfPayBps: uniform ? first.coverage.priorSelfPayBps : 0,
              },
              items: adjustedItems,
            }
          }
        }
        const resolved = parseFrozenCoverageJson(charge.coverage_json)
        if (resolved.status === 'invalid') {
          throw new InsuranceError(
            'INSURANCE_COVERAGE_UNAVAILABLE',
            '原费用缺少合成医保目录映射，不可按零值结算',
            409,
          )
        }
        if (resolved.status === 'valid') {
          return {
            reference: `ChargeItem/${charge.charge_item_id}`,
            label: charge.description_zh,
            version: String(charge.version),
            amountFen: charge.amount_fen,
            coverage: {
              ...resolved.coverage,
              code: outerCode,
            },
          }
        }
        return {
          reference: `ChargeItem/${charge.charge_item_id}`,
          label: charge.description_zh,
          version: String(charge.version),
          amountFen: charge.amount_fen,
          coverage: {
            code: outerCode,
            version: 'synthetic-op-directory-v1',
            included: legacy.included,
            priorSelfPayBps: legacy.priorSelfPayBps,
          },
        }
      }),
  }
}
