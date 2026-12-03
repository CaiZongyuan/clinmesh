import type { InsuranceCoverage, InsuranceSource } from '@clinmesh/contracts/insurance'
import { z } from 'zod'
import type { ActorContext } from '../../../kernel/index.ts'
import { parseFrozenCoverageJson } from '../domain/catalog-insurance-coverage.ts'
import type { InpatientBillingRepository } from '../infra/inpatient-billing-repository.ts'
import { BillingError, type BillingInpatientContextPort } from '../ports.ts'
import { canonicalJsonHash } from './canonical-json.ts'
import type { InpatientPayments } from './inpatient-payments.ts'

// Legacy category fallback rules for pre-0118 rows or direct billing.record fixtures where coverage_json IS NULL.
const coverageRules: Record<string, { included: boolean; priorSelfPayBps: number }> = {
  bed: { included: true, priorSelfPayBps: 0 },
  service: { included: true, priorSelfPayBps: 0 },
  laboratory: { included: true, priorSelfPayBps: 0 },
  surgery: { included: true, priorSelfPayBps: 0 },
  medication: { included: true, priorSelfPayBps: 1000 },
  examination: { included: true, priorSelfPayBps: 1000 },
  imaging: { included: true, priorSelfPayBps: 1000 },
  material: { included: false, priorSelfPayBps: 0 },
}

export interface InpatientInsuranceSourceOptions {
  readonly repository: InpatientBillingRepository
  readonly inpatientContext: BillingInpatientContextPort
  readonly payments: InpatientPayments
}

/** Reads the authoritative inpatient charges without creating a second bill. */
export class InpatientInsuranceSource {
  readonly #repository: InpatientBillingRepository
  readonly #inpatientContext: BillingInpatientContextPort
  readonly #payments: InpatientPayments

  constructor(options: InpatientInsuranceSourceOptions) {
    this.#repository = options.repository
    this.#inpatientContext = options.inpatientContext
    this.#payments = options.payments
  }

  read(context: ActorContext, target: { kind: 'inpatient'; id: string }): InsuranceSource {
    const admission = this.#inpatientContext.readAdmissionBinding(context, target.id)
    const { charges } = this.#inpatientContext.readOrderChargeFacts(context, target.id)
    const coverageRows = this.#repository.listInpatientChargeCoverages(context, target.id)
    const coverageByChargeId = new Map(coverageRows.map(item => [item.charge_id, item.coverage_json]))
    return {
      target,
      patientId: admission.patientId,
      accountId: target.id,
      encounterId: target.id,
      charges: charges.filter(charge => charge.reversalOf === undefined).map(charge => {
        const resolved = parseFrozenCoverageJson(coverageByChargeId.get(charge.id) ?? null)
        let coverage: InsuranceCoverage
        if (resolved.status === 'valid') {
          coverage = resolved.coverage
        } else if (resolved.status === 'invalid') {
          throw new BillingError('INSURANCE_COVERAGE_UNAVAILABLE', '该住院费用尚未配置合成医保覆盖规则')
        } else {
          const rule = coverageRules[charge.kind]
          if (rule === undefined) {
            throw new BillingError('INSURANCE_COVERAGE_UNAVAILABLE', '该住院费用尚未配置合成医保覆盖规则')
          }
          coverage = { code: `synthetic-inpatient-${charge.kind}`, version: '1', ...rule }
        }
        const reversals = charges.filter(item => item.reversalOf === charge.id)
        const amountFen = z.number().int().nonnegative().safe().parse(
          charge.amountFen + reversals.reduce((sum, item) => sum + item.amountFen, 0),
        )
        return {
          reference: `ChargeItem/${charge.id}`,
          label: charge.label,
          version: canonicalJsonHash({ charge, reversals }),
          amountFen,
          coverage,
        }
      }),
    }
  }

  assertFirstSettlementWritable(context: ActorContext, admissionId: string): void {
    const admission = this.#inpatientContext.readAdmissionBinding(context, admissionId)
    if (admission.status !== 'departed' || admission.financialStatus !== 'open' || admission.recordStatus === 'archived') {
      throw new BillingError('INSURANCE_INPATIENT_STATE_CONFLICT', '仅已出区且首次财务尚未完成的住院可办理本次医保结算或撤销')
    }
    if (this.#payments.pendingCount(context, admissionId) > 0) {
      throw new BillingError('INPATIENT_FUNDS_PENDING', '请先查明原收退款结果，再撤销或重审医保待遇')
    }
  }
}
