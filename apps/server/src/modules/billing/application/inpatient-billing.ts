import {
  inpatientChargeReverseInputSchema,
  inpatientChargeSchema,
  inpatientChargesResponseSchema,
  inpatientChargesSchema,
} from '@clinmesh/contracts/inpatient-clinical'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext, CommandExecutor, FhirRepository, RepositoryContext } from '../../../kernel/index.ts'
import type { InpatientBillingRepository } from '../infra/inpatient-billing-repository.ts'
import { BillingError, type BillingInpatientChargeFacts, type BillingInpatientContextPort } from '../ports.ts'

export type InpatientEffects = Array<{ kind: 'created' | 'updated'; reference: string; versionId: string }>

export interface InpatientBillingOptions {
  readonly repository: InpatientBillingRepository
  readonly inpatientContext: BillingInpatientContextPort
  readonly fhir: FhirRepository
  readonly commands?: CommandExecutor | undefined
}

function shanghaiBusinessDate(iso: string): string {
  return new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 10)
}

/** 调用者持有 Command 事务；费用与 FHIR 投影一起提交。 */
export class InpatientBilling {
  readonly #repository: InpatientBillingRepository
  readonly #inpatientContext: BillingInpatientContextPort
  readonly #fhir: FhirRepository
  readonly #commands: CommandExecutor | undefined

  constructor(options: InpatientBillingOptions) {
    this.#repository = options.repository
    this.#inpatientContext = options.inpatientContext
    this.#fhir = options.fhir
    this.#commands = options.commands
  }

  record(
    context: ActorContext,
    input: {
      admissionId: string
      organizationId: string
      kind: 'bed' | 'medication' | 'service' | 'surgery' | 'material' | 'laboratory' | 'imaging' | 'examination'
      sourceId: string
      serviceDate: string
      amountFen: number
      virtualTime: string
      label: string
      coverageJson?: string | null | undefined
    },
    effects: InpatientEffects,
  ): boolean {
    this.#inpatientContext.assertNotArchived(context, input.admissionId)
    const amount = z.number().int().nonnegative().safe().parse(input.amountFen)
    const patient = this.#inpatientContext.readAdmissionFinancialState(context, input.admissionId)
    if (patient.financialStatus !== 'open') {
      throw new BillingError('INPATIENT_ACCOUNT_SETTLED', '已结算住院账户不能新增费用')
    }
    const id = uuidv7()
    const inserted = this.#repository.insertInpatientChargeIfAbsent(context, {
      chargeId: id,
      admissionId: input.admissionId,
      organizationId: input.organizationId,
      kind: input.kind,
      sourceId: input.sourceId,
      serviceDate: input.serviceDate,
      amountFen: amount,
      virtualTime: input.virtualTime,
      coverageJson: input.coverageJson ?? null,
    })
    if (!inserted) return false
    this.#fhir.create(context, {
      resourceType: 'ChargeItem',
      id,
      status: 'billable',
      code: {
        text: input.label,
        ...(input.kind === 'bed'
          ? { coding: [{ system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/inpatient-charge', code: 'bed-day' }] }
          : {}),
      },
      subject: { reference: `Patient/${patient.patientId}` },
      encounter: { reference: `Encounter/${input.admissionId}` },
      account: [{ reference: `Account/${input.admissionId}` }],
      occurrenceDateTime: input.virtualTime,
      performingOrganization: { reference: `Organization/${input.organizationId}` },
      totalPriceComponent: { amount: { value: amount / 100, currency: 'CNY' } },
    })
    effects.push({ kind: 'created', reference: `ChargeItem/${id}`, versionId: '1' })
    return true
  }

  /** 原费用精确冲正，岗位授权由所属 Command 保持；不接受任意反向金额。 */
  reverse(
    context: ActorContext,
    input: {
      admissionId: string
      chargeId: string
      expectedChargeVersion: number
      reason: string
      serviceDate: string
      virtualTime: string
    },
    effects: InpatientEffects,
  ): string {
    this.#inpatientContext.assertNotArchived(context, input.admissionId)
    const admission = this.#inpatientContext.readAdmissionFinancialState(context, input.admissionId)
    const charge = this.#repository.findInpatientCharge(context, input.admissionId, input.chargeId)
    if (
      admission.financialStatus !== 'open'
      || charge === undefined
      || charge.version !== input.expectedChargeVersion
      || charge.reversal_of !== null
      || this.#repository.hasInpatientChargeReversal(context, input.chargeId)
    ) {
      throw new BillingError('INPATIENT_CHARGE_CONFLICT', '账目已结算、版本已变化或该费用已冲正')
    }
    const id = uuidv7()
    this.#repository.insertInpatientChargeReversal(context, {
      chargeId: id,
      admissionId: input.admissionId,
      organizationId: charge.organization_id,
      originalChargeId: charge.charge_id,
      serviceDate: input.serviceDate,
      amountFen: -charge.amount_fen,
      virtualTime: input.virtualTime,
      reason: input.reason,
      coverageJson: charge.coverage_json,
    })
    this.#fhir.create(context, {
      resourceType: 'ChargeItem',
      id,
      status: 'billable',
      code: { text: `费用冲正：${input.reason}` },
      partOf: [{ reference: `ChargeItem/${charge.charge_id}` }],
      subject: { reference: `Patient/${admission.patientId}` },
      encounter: { reference: `Encounter/${input.admissionId}` },
      account: [{ reference: `Account/${input.admissionId}` }],
      occurrenceDateTime: input.virtualTime,
      totalPriceComponent: { amount: { value: -charge.amount_fen / 100, currency: 'CNY' } },
    })
    effects.push({ kind: 'created', reference: `ChargeItem/${id}`, versionId: '1' })
    return id
  }

  readChargeFacts(context: RepositoryContext, admissionId: string): BillingInpatientChargeFacts {
    const charges = this.#repository.listInpatientCharges(context, admissionId)
      .map(row => inpatientChargeSchema.parse({
        id: row.charge_id,
        label: z.object({ text: z.string().min(1) }).parse(this.#fhir.read(context, 'ChargeItem', row.charge_id).code).text,
        kind: row.kind,
        sourceId: row.source_id,
        organizationId: row.organization_id,
        serviceDate: row.service_date,
        amountFen: row.amount_fen,
        virtualTime: row.virtual_time,
        version: row.version,
        ...(row.reversal_of === null ? {} : { reversalOf: row.reversal_of }),
        ...(row.reason === null ? {} : { reason: row.reason }),
      }))
    return { charges, chargesFen: charges.reduce((sum, charge) => sum + charge.amountFen, 0) }
  }

  readCharges(context: ActorContext, admissionId: string) {
    this.#inpatientContext.assertReadRole(context, ['cashier'])
    const admission = this.#inpatientContext.readAdmissionBinding(context, admissionId)
    return inpatientChargesSchema.parse({
      admissionId,
      financialStatus: admission.financialStatus,
      ...this.readChargeFacts(context, admissionId),
    })
  }

  reverseChargeCommand(context: ActorContext, raw: unknown, idempotencyKey: string) {
    if (this.#commands === undefined) {
      throw new BillingError('BILLING_SUBSERVICE_UNAVAILABLE', 'Billing command executor is not wired', 503)
    }
    const input = inpatientChargeReverseInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.charge.reverse',
      expectedVersions: {},
      dataSchema: inpatientChargesResponseSchema.shape.data,
      authorize: () => {
        this.#inpatientContext.assertRole(context, ['cashier'])
        this.#inpatientContext.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.#inpatientContext.assertNotArchived(context, input.admissionId)
      const effects: InpatientEffects = []
      const now = this.#inpatientContext.virtualTime(context)
      this.reverse(context, {
        ...input,
        serviceDate: shanghaiBusinessDate(now),
        virtualTime: now,
      }, effects)
      return { data: this.readCharges(context, input.admissionId), effects }
    })
  }
}
