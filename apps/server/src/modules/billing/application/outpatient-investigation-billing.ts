import { insuranceSettlementSchema } from '@clinmesh/contracts/insurance'
import { createHash } from 'node:crypto'
import {
  outpatientInvestigationBillingSchema,
  outpatientInvestigationPriceSchema,
  type LaboratoryServiceSnapshot,
  type OutpatientInvestigationPrice,
} from '@clinmesh/contracts/his'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type {
  ActorContext,
  CommandEffect,
  CommandTransaction,
  FhirRepository,
  PaymentGatePolicy,
  RepositoryContext,
} from '../../../kernel/index.ts'
import {
  laboratoryOutpatientPrice,
  publishedLaboratoryOutpatientPrice,
  serviceOutpatientPrice,
  type InvestigationCategory,
} from '../domain/investigation-pricing.ts'
import type { BillingRepository } from '../infra/billing-repository.ts'
import { BillingError, type BillingOutpatientContextPort } from '../ports.ts'
import { readInsuranceCoverageFromRepository } from './insurance-service.ts'
import { readOutpatientInsuranceAllocationsFromRepository } from './outpatient-insurance.ts'
import { PaymentLedger } from './payment-ledger.ts'

const billingRowSchema = z.object({
  request_id: z.string(),
  case_id: z.string(),
  payment_policy: z.enum(['legacy-unbilled', 'prepaid-v1', 'external-v1', 'waived-v1']),
  charge_item_id: z.string().min(1).nullable(),
  price_json: z.string().min(1).nullable(),
  released_at: z.iso.datetime({ offset: true }).nullable(),
  release_json: z.string().nullable(),
  status: z.enum(['issued', 'accepted', 'in-progress', 'generation-failed', 'reported', 'acknowledged', 'cancelled']),
  request_kind: z.enum(['laboratory', 'imaging', 'pathology', 'examination']),
  total_fen: z.number().int().nonnegative().nullable(),
  charge_version: z.number().int().positive().nullable(),
}).refine(
  row => row.payment_policy !== 'prepaid-v1' || (
    row.charge_item_id !== null && row.price_json !== null && row.total_fen !== null && row.charge_version !== null
  ),
  '预付费原申请必须保留完整的原费用与价格',
)

type BillingRow = z.infer<typeof billingRowSchema>

const releaseSchema = z.object({
  chargeItemId: z.string().min(1),
  chargeVersion: z.number().int().positive(),
  paidFen: z.number().int().nonnegative(),
  insuranceFen: z.number().int().nonnegative(),
  amountFen: z.number().int().positive(),
}).strict().refine(
  release => release.paidFen + release.insuranceFen >= release.amountFen,
  '财务放行快照必须足额覆盖原费用',
)

export interface OutpatientInvestigationBillingOptions {
  readonly repository: BillingRepository
  readonly outpatientContext: BillingOutpatientContextPort
  readonly fhir?: FhirRepository | undefined
  readonly ledger?: PaymentLedger
  readonly effectivePaymentGatePolicy?: PaymentGatePolicy | undefined
}

/** 原申请拥有门诊应收与一次性放行；资金事实仍由共享账务拥有。 */
export class OutpatientInvestigationBilling {
  readonly #repository: BillingRepository
  readonly #outpatientContext: BillingOutpatientContextPort
  readonly #fhir: FhirRepository | undefined
  readonly #ledger: PaymentLedger
  readonly #effectivePaymentGatePolicy: PaymentGatePolicy

  constructor(options: OutpatientInvestigationBillingOptions) {
    this.#repository = options.repository
    this.#outpatientContext = options.outpatientContext
    this.#fhir = options.fhir
    this.#ledger = options.ledger ?? new PaymentLedger(options.repository)
    this.#effectivePaymentGatePolicy = options.effectivePaymentGatePolicy ?? 'required'
  }

  priceForLaboratory(service: LaboratoryServiceSnapshot) {
    return laboratoryOutpatientPrice(service)
  }

  priceForPublishedLaboratory(item: { id: string; version: number; priceFen: number }) {
    return publishedLaboratoryOutpatientPrice(item)
  }

  priceForService(category: 'imaging' | 'pathology' | 'examination', serviceId: string) {
    return serviceOutpatientPrice(category, serviceId)
  }

  issue(
    transaction: CommandTransaction,
    context: ActorContext,
    input: {
      requestId: string
      serviceRequestId: string
      caseId: string
      category: InvestigationCategory
      descriptionZh: string
      descriptionEn: string
      price: OutpatientInvestigationPrice | undefined
      coverageJson?: string | null | undefined
      now: string
    },
  ): {
    billing: z.infer<typeof outpatientInvestigationBillingSchema> | undefined
    effects: CommandEffect[]
  } {
    if (this.#effectivePaymentGatePolicy === 'external' || this.#effectivePaymentGatePolicy === 'waived') {
      const paymentPolicy = this.#effectivePaymentGatePolicy === 'external' ? 'external-v1' : 'waived-v1'
      this.#repository.insertReleasedPolicyInvestigationBilling(context, {
        requestId: input.requestId,
        caseId: input.caseId,
        paymentPolicy,
        releasedAt: input.now,
        releaseJson: JSON.stringify({
          policy: this.#effectivePaymentGatePolicy,
          releasedBy: 'payment-gate-policy',
        }),
      })
      transaction.enqueue({
        dedupKey: `outpatient-investigation:${input.requestId}:accept:${paymentPolicy}`,
        kind: `${input.category}.accept-request`,
        payload: { requestId: input.requestId },
      })
      return {
        billing: undefined,
        effects: [],
      }
    }
    const price = input.price
    const virtualDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(input.now))
    if (price === undefined || price.effectiveOn > virtualDate) {
      throw new BillingError('CATALOG_CONFLICT', '缺少当前有效的本院门诊价格，请配置价格后重新保存并审阅申请')
    }
    const owner = this.#outpatientContext.readCaseBinding(context, input.caseId)
    if (owner === undefined) {
      throw new BillingError('WORKFLOW_CONFLICT', '原门诊病例不存在')
    }
    const fhir = this.#fhir ?? transaction.fhir
    const chargeItem = fhir.create(context, {
      resourceType: 'ChargeItem',
      id: uuidv7(),
      status: 'billable',
      code: { text: input.descriptionZh },
      subject: { reference: `Patient/${owner.patientId}` },
      encounter: { reference: `Encounter/${owner.encounterId}` },
      account: [{ reference: `Account/${owner.accountId}` }],
      occurrenceDateTime: input.now,
      quantity: { value: 1, unit: price.unit },
      service: [{ reference: { reference: `ServiceRequest/${input.serviceRequestId}` } }],
      unitPriceComponent: { type: 'base', amount: { currency: price.currency, value: price.priceFen / 100 } },
      note: [{ text: `${price.source}; ${price.id}; version ${price.version}` }],
    })
    this.#repository.insertChargeRecord(context, {
      chargeId: uuidv7(),
      caseId: input.caseId,
      accountId: owner.accountId,
      chargeItemId: chargeItem.id,
      category: input.category,
      sourceReference: `ServiceRequest/${input.serviceRequestId}`,
      descriptionZh: input.descriptionZh,
      descriptionEn: input.descriptionEn,
      unitPriceFen: price.priceFen,
      totalFen: price.priceFen,
      createdAt: input.now,
      coverageJson: input.coverageJson ?? null,
    })
    this.#repository.insertInvestigationBilling(context, {
      requestId: input.requestId,
      caseId: input.caseId,
      chargeItemId: chargeItem.id,
      priceJson: JSON.stringify(price),
    })
    return {
      billing: this.read(context, input.requestId)!,
      effects: [{ kind: 'created' as const, reference: `ChargeItem/${chargeItem.id}`, versionId: chargeItem.meta?.versionId ?? '1' }],
    }
  }

  #row(context: ActorContext, requestId: string): BillingRow | undefined {
    const stored = this.#repository.findInvestigationBilling(context, requestId)
    if (stored === undefined) return undefined
    const request = this.#outpatientContext.readInvestigationRequestState(context, requestId)
    if (request === undefined) return undefined
    return billingRowSchema.parse({
      ...stored,
      status: request.status,
      request_kind: request.requestKind,
    })
  }

  #prepaid(
    row: BillingRow | undefined,
  ): row is BillingRow & { charge_item_id: string; price_json: string; total_fen: number; charge_version: number } {
    return (
      row?.payment_policy === 'prepaid-v1'
      && row.charge_item_id !== null
      && row.price_json !== null
      && row.total_fen !== null
      && row.charge_version !== null
    )
  }

  #assertKnownPolicy(context: ActorContext, requestId: string, row: BillingRow | undefined): void {
    if (row !== undefined) return
    const admissionId = this.#outpatientContext.readInvestigationRequestAdmissionId(context, requestId)
    if (admissionId === null) {
      throw new BillingError('WORKFLOW_CONFLICT', '原门诊检查缺少持久化计费策略，不能绕过财务门禁')
    }
  }

  #money(context: ActorContext, row: BillingRow & { charge_item_id: string; total_fen: number }) {
    const balance = this.#ledger.balance(context, row.charge_item_id)
    const insuranceFen = readInsuranceCoverageFromRepository(this.#repository, context, `ChargeItem/${row.charge_item_id}`)
    const adjustedFen = this.#repository.sumFinancialChargeAdjustments(context, row.charge_item_id)
    return {
      ...balance,
      insuranceFen,
      adjustedFen,
      remainingFen: Math.max(0, row.total_fen - adjustedFen - balance.paidFen - insuranceFen),
    }
  }

  unpaidInvestigationIds(context: RepositoryContext, requestIds: readonly string[]): ReadonlySet<string> {
    const unpaid = new Set<string>()
    if (!requestIds.length) return unpaid
    const charges = this.#repository.listInvestigationAmounts(context, requestIds)
    if (!charges.length) return unpaid
    const balances = new Map(this.#repository.readOutpatientChargeBalances(context, charges.map(row => row.chargeItemId))
      .map(row => [row.chargeItemId, row]))
    const coverage = new Map<string, number>()
    for (const json of this.#repository.listActiveInsuranceEventJsons(context, charges.map(row => row.caseId))) {
      for (const item of insuranceSettlementSchema.parse(JSON.parse(json)).allocations) {
        coverage.set(item.reference, (coverage.get(item.reference) ?? 0) + item.fundFen + item.accountFen)
      }
    }
    for (const charge of charges) {
      const balance = balances.get(charge.chargeItemId)!
      const insuranceFen = coverage.get(`ChargeItem/${charge.chargeItemId}`) ?? 0
      if (balance.unresolved > 0 || balance.paidFen + insuranceFen < charge.amountFen) unpaid.add(charge.requestId)
    }
    return unpaid
  }

  read(context: ActorContext, requestId: string) {
    const row = this.#row(context, requestId)
    if (!this.#prepaid(row)) return undefined
    const money = this.#money(context, row)
    return outpatientInvestigationBillingSchema.parse({
      chargeItemId: row.charge_item_id,
      price: outpatientInvestigationPriceSchema.parse(JSON.parse(row.price_json)),
      quantity: 1,
      paidFen: money.paidFen,
      insuranceFen: money.insuranceFen,
      remainingFen: money.remainingFen,
      ...(row.released_at === null ? {} : { releasedAt: row.released_at }),
      status: row.status === 'cancelled'
        ? 'cancelled'
        : money.unresolved > 0
          ? 'ambiguous'
          : money.remainingFen === 0
            ? 'paid'
            : money.paidFen + money.insuranceFen > 0
              ? 'partial'
              : 'pending',
    })
  }

  readByCharge(context: ActorContext, chargeItemId: string) {
    const requestId = this.#repository.findInvestigationRequestIdForCharge(context, chargeItemId)
    if (requestId === undefined) return undefined
    const billing = this.read(context, requestId)
    return billing === undefined ? undefined : { requestId, billing }
  }

  enqueueIfPaid(transaction: CommandTransaction, context: ActorContext, chargeItemId: string): boolean {
    const requestId = this.#repository.findInvestigationRequestIdForCharge(context, chargeItemId)
    if (requestId === undefined) return false
    const row = this.#row(context, requestId)
    if (!this.#prepaid(row) || row.status !== 'issued' || row.released_at !== null) return true
    const money = this.#money(context, row)
    if (money.unresolved > 0 || money.remainingFen !== 0) return true
    const revision = createHash('sha256')
      .update(JSON.stringify([row.charge_version, money.paidFen, money.insuranceFen]))
      .digest('hex')
    transaction.enqueue({
      dedupKey: `outpatient-investigation:${row.request_id}:accept:${revision}`,
      kind: `${row.request_kind}.accept-request`,
      payload: { requestId: row.request_id },
    })
    return true
  }

  /** 旧门诊与住院不重定价；首次受理将资金许可与临床状态放在同一事务。 */
  assertAndRelease(context: ActorContext, requestId: string, now: string): void {
    const row = this.#row(context, requestId)
    this.#assertKnownPolicy(context, requestId, row)
    if (row?.payment_policy === 'external-v1' || row?.payment_policy === 'waived-v1') {
      if (row.status === 'cancelled') {
        throw new BillingError('WORKFLOW_CONFLICT', '原检查申请已取消，不能继续受理')
      }
      if (row.released_at === null) {
        this.#repository.markInvestigationBillingReleased(context, requestId, now, JSON.stringify({
          policy: row.payment_policy === 'external-v1' ? 'external' : 'waived',
          releasedBy: 'payment-gate-policy',
        }))
      }
      return
    }
    if (!this.#prepaid(row)) return
    const money = this.#money(context, row)
    if (row.status === 'cancelled' || money.unresolved > 0 || money.remainingFen !== 0) {
      throw new BillingError('WORKFLOW_CONFLICT', '原检查申请尚未收齐费用，或原收退款结果仍待确认')
    }
    this.#repository.markInvestigationBillingReleased(context, requestId, now, JSON.stringify({
      chargeItemId: row.charge_item_id,
      chargeVersion: row.charge_version,
      paidFen: money.paidFen,
      insuranceFen: money.insuranceFen,
      amountFen: row.total_fen - money.adjustedFen,
    }))
  }

  assertReleased(context: ActorContext, requestId: string): void {
    const row = this.#row(context, requestId)
    this.#assertKnownPolicy(context, requestId, row)
    if (row?.payment_policy === 'external-v1' || row?.payment_policy === 'waived-v1') {
      if (row.status === 'cancelled' || row.released_at === null || row.release_json === null) {
        throw new BillingError('WORKFLOW_CONFLICT', '原检查申请尚未取得放行许可或已取消')
      }
      return
    }
    if (!this.#prepaid(row)) return
    if (row.released_at === null || row.release_json === null || row.status === 'cancelled') {
      throw new BillingError('WORKFLOW_CONFLICT', '原检查申请尚未取得财务放行许可')
    }
    const release = releaseSchema.parse(JSON.parse(row.release_json))
    if (release.chargeItemId !== row.charge_item_id) {
      throw new BillingError('WORKFLOW_CONFLICT', '财务放行许可与原费用不匹配')
    }
  }

  cancel(
    transaction: CommandTransaction,
    context: ActorContext,
    requestId: string,
    now: string,
    reasonCode: string,
  ): CommandEffect[] {
    const row = this.#row(context, requestId)
    if (!this.#prepaid(row)) return []
    const money = this.#money(context, row)
    if (money.unresolved > 0) {
      throw new BillingError('WORKFLOW_CONFLICT', '请先查明原收款或退款结果，再取消检查')
    }
    if (readOutpatientInsuranceAllocationsFromRepository(this.#repository, context, row.case_id).has(`ChargeItem/${row.charge_item_id}`)) {
      throw new BillingError('WORKFLOW_CONFLICT', '请收费员先撤销本检查的有效医保待遇，再取消检查')
    }
    const amountFen = row.total_fen - money.adjustedFen
    if (amountFen === 0) return []
    const adjustmentId = uuidv7()
    this.#repository.insertFinancialChargeAdjustment(context, {
      adjustmentId,
      chargeItemId: row.charge_item_id,
      amountFen,
      reason: `取消原检查申请 ${requestId}：${reasonCode}`,
      metadataJson: JSON.stringify({ requestId, status: row.status, cause: 'clinical-request-cancelled' }),
      createdAt: now,
    })
    const fhir = this.#fhir ?? transaction.fhir
    const chargeItem = fhir.read(context, 'ChargeItem', row.charge_item_id)
    const updated = fhir.update(context, {
      ...chargeItem,
      status: 'not-billable',
      note: [
        ...(Array.isArray(chargeItem.note) ? chargeItem.note : []),
        { text: `取消原申请 ${requestId}，冲减 ${amountFen} 分，退款另行办理。` },
      ],
    }, chargeItem.meta?.versionId ?? String(row.charge_version))
    this.#repository.incrementChargeRecordVersion(context, row.charge_item_id)
    return [
      { kind: 'created', reference: `ChargeAdjustment/${adjustmentId}`, versionId: '1' },
      { kind: 'updated', reference: `ChargeItem/${row.charge_item_id}`, versionId: updated.meta?.versionId ?? String(row.charge_version + 1) },
    ]
  }

  pendingCancellationRefundChargeIds(context: ActorContext): string[] {
    const caseIds = this.#outpatientContext.listCaseIdsForScenarioRun(context)
    const billings = this.#repository.listPrepaidInvestigationBillingsForCases(context, caseIds)
    const cancelledRequestIds = this.#outpatientContext.listCancelledInvestigationRequestIds(context)
    return billings
      .filter(entry => cancelledRequestIds.has(entry.request_id))
      .flatMap(({ request_id }) => {
        const row = this.#row(context, request_id)
        if (!this.#prepaid(row)) return []
        const money = this.#money(context, row)
        return money.paidFen > 0 || money.unresolved > 0 ? [row.charge_item_id] : []
      })
  }

  hasPendingCancellationRefunds(context: ActorContext): boolean {
    return this.pendingCancellationRefundChargeIds(context).length > 0
  }
}
