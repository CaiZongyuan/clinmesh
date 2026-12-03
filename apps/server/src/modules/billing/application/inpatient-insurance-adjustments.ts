import { createHash } from 'node:crypto'
import {
  inpatientFinancialInsuranceCancelInputSchema,
  inpatientFinancialInsuranceConfirmInputSchema,
  inpatientFinancialInsurancePreviewInputSchema,
  inpatientFinancialResponseSchema,
} from '@clinmesh/contracts/inpatient-finance'
import { insurancePreviewSchema, type InsuranceSource } from '@clinmesh/contracts/insurance'
import type { ActorContext, CommandEffect, CommandExecutor } from '../../../kernel/index.ts'
import type { InpatientBillingRepository } from '../infra/inpatient-billing-repository.ts'
import { BillingError, type BillingInpatientContextPort } from '../ports.ts'
import type { InpatientFinancialAdjustments } from './inpatient-financial-adjustments.ts'
import type { InpatientPayments } from './inpatient-payments.ts'
import type { InsuranceService } from './insurance-service.ts'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export interface InpatientInsuranceAdjustmentsOptions {
  readonly repository: InpatientBillingRepository
  readonly inpatientContext: BillingInpatientContextPort
  readonly commands: CommandExecutor
  readonly insurance: InsuranceService
  readonly payments: InpatientPayments
  readonly financialAdjustments: InpatientFinancialAdjustments
}

/** A correction composes immutable insurance events with the existing financial Command owner. */
export class InpatientInsuranceAdjustments {
  readonly #repository: InpatientBillingRepository
  readonly #inpatientContext: BillingInpatientContextPort
  readonly #commands: CommandExecutor
  readonly #insurance: InsuranceService
  readonly #payments: InpatientPayments
  readonly #financialAdjustments: InpatientFinancialAdjustments

  constructor(options: InpatientInsuranceAdjustmentsOptions) {
    this.#repository = options.repository
    this.#inpatientContext = options.inpatientContext
    this.#commands = options.commands
    this.#insurance = options.insurance
    this.#payments = options.payments
    this.#financialAdjustments = options.financialAdjustments
  }

  get insurance(): InsuranceService {
    return this.#insurance
  }

  #cycles(context: ActorContext, admissionId: string) {
    return this.#repository.listInpatientInsuranceAdjustmentCycles(context, admissionId).map(({ replacementSettlementId, ...row }) => ({
      ...row,
      ...(replacementSettlementId === null ? {} : { replacementSettlementId }),
    }))
  }

  source(context: ActorContext, admissionId: string, source: InsuranceSource): InsuranceSource {
    const rows = this.#repository.listInpatientFinancialAdjustmentsByRowOrder(context, admissionId)
    return {
      ...source,
      charges: source.charges.map(charge => {
        const changes = rows.filter(row => charge.reference === `ChargeItem/${row.charge_id}`)
        return changes.length === 0
          ? charge
          : {
              ...charge,
              amountFen: charge.amountFen + changes.reduce((sum, row) => sum + (row.direction === 'increase' ? row.amount_fen : -row.amount_fen), 0),
              version: hash([charge.version, changes]),
            }
      }),
    }
  }

  projection(context: ActorContext, admissionId: string) {
    const original = this.#inpatientContext.readDischargeSnapshot(context, admissionId).insurance
    if (original === undefined) return undefined
    const active = this.#insurance.validAllocation(context, original.target)
    const sourceFingerprint = hash(this.source(context, admissionId, original.source))
    return {
      original,
      ...(active !== undefined ? { active } : {}),
      balance: this.#insurance.balance(context, original.source.patientId, original.year),
      sourceFingerprint,
      ready: active?.sourceFingerprint === sourceFingerprint,
      cycles: this.#cycles(context, admissionId),
    }
  }

  #basis(context: ActorContext, admissionId: string, adjustmentId: string) {
    const snapshot = this.#financialAdjustments.snapshot(context, admissionId)
    const insurance = snapshot.insurance
    if (insurance === undefined || snapshot.adjustments.at(-1)?.adjustmentId !== adjustmentId) {
      throw new BillingError('INPATIENT_INSURANCE_ADJUSTMENT_REQUIRED', '医保更正须关联当前住院最新财务调整')
    }
    if (snapshot.reservedCollectFen + snapshot.reservedFen > 0 || this.#payments.pendingCount(context, admissionId) > 0) {
      throw new BillingError('INPATIENT_FUNDS_PENDING', '资金结果未查明，不能更正医保待遇')
    }
    return { snapshot, insurance, cycle: insurance.cycles.find(row => row.adjustmentId === adjustmentId) }
  }

  cancel(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientFinancialInsuranceCancelInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.financial.insurance.cancel',
      expectedVersions: {},
      dataSchema: inpatientFinancialResponseSchema.shape.data,
      authorize: () => this.#financialAdjustments.authorize(context),
    }, () => {
      const { snapshot, insurance, cycle } = this.#basis(context, input.admissionId, input.adjustmentId)
      if (
        snapshot.fingerprint !== input.expectedFingerprint
        || cycle !== undefined
        || insurance.active?.id !== input.settlementId
        || insurance.balance.version !== input.expectedBalanceVersion
      ) {
        throw new BillingError('INPATIENT_INSURANCE_PREVIEW_STALE', '待遇或账目已变化，请重新审阅更正依据')
      }
      const effects: CommandEffect[] = []
      const compensation = this.#insurance.compensate(context, input.settlementId, effects)
      this.#repository.insertInpatientInsuranceAdjustment(context, input.adjustmentId, input.admissionId, input.settlementId, compensation.id)
      effects.push({ kind: 'created', reference: `InpatientInsuranceAdjustment/${input.adjustmentId}`, versionId: '1' })
      return { data: this.#financialAdjustments.snapshot(context, input.admissionId), effects }
    })
  }

  preview(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientFinancialInsurancePreviewInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.financial.insurance.preview',
      expectedVersions: {},
      dataSchema: insurancePreviewSchema,
      authorize: () => this.#financialAdjustments.authorize(context),
    }, () => {
      const { snapshot, insurance, cycle } = this.#basis(context, input.admissionId, input.adjustmentId)
      if (snapshot.fingerprint !== input.expectedFingerprint || cycle === undefined || cycle.replacementSettlementId !== undefined || insurance.active !== undefined) {
        throw new BillingError('INPATIENT_INSURANCE_PREVIEW_STALE', '请先补偿原待遇，再审阅更正后待遇')
      }
      const source = this.source(context, input.admissionId, insurance.original.source)
      const data = this.#insurance.previewForSource(context, source, insurance.original.planCode, insurance.original.year)
      this.#repository.insertInpatientInsuranceAdjustmentPreview(context, data.previewId, input.adjustmentId)
      return { data, effects: [{ kind: 'created' as const, reference: `InsurancePreview/${data.previewId}`, versionId: '1' }] }
    })
  }

  confirm(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientFinancialInsuranceConfirmInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.financial.insurance.confirm',
      expectedVersions: {},
      dataSchema: inpatientFinancialResponseSchema.shape.data,
      authorize: () => this.#financialAdjustments.authorize(context),
    }, () => {
      const { insurance, cycle } = this.#basis(context, input.admissionId, input.adjustmentId)
      const binding = this.#repository.hasInpatientInsuranceAdjustmentPreview(context, input.previewId, input.adjustmentId)
      const { settlement } = this.#insurance.reviewedPreview(context, input.previewId, input.commitToken)
      if (
        !binding
        || cycle === undefined
        || cycle.replacementSettlementId !== undefined
        || insurance.active !== undefined
        || settlement.year !== insurance.original.year
        || settlement.planCode !== insurance.original.planCode
        || settlement.sourceFingerprint !== insurance.sourceFingerprint
        || settlement.balanceVersion !== insurance.balance.version
      ) {
        throw new BillingError('INPATIENT_INSURANCE_PREVIEW_STALE', '费用或原年度患者余额已变化，请重新预览并审阅')
      }
      const effects: CommandEffect[] = []
      this.#insurance.recordSettlement(context, settlement, effects)
      this.#repository.updateInpatientInsuranceAdjustmentReplacement(context, input.adjustmentId, settlement.id)
      effects.push({ kind: 'updated', reference: `InpatientInsuranceAdjustment/${input.adjustmentId}`, versionId: '2' })
      return { data: this.#financialAdjustments.snapshot(context, input.admissionId), effects }
    })
  }
}
