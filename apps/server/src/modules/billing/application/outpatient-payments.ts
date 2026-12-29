import { createHmac } from 'node:crypto'
import type { FhirResource } from '@clinmesh/contracts/fhir'
import {
  billingCaseSchema,
  multiChargePaymentPreviewInputSchema,
  multiChargePaymentPreviewResponseSchema,
  multiChargePaymentResponseSchema,
  paymentPreviewResponseSchema,
  paymentRecordedTendersSchema,
  paymentResponseSchema,
  paymentSimulatorRuleSchema,
  paymentTendersSchema,
  type PatientSummary,
} from '@clinmesh/contracts/his'
import type { InsuranceSource } from '@clinmesh/contracts/insurance'
import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'
import type {
  ActorContext,
  CommandEffect,
  CommandExecutor,
  CommandResponse,
  CommandTransaction,
  FhirRepository,
} from '../../../kernel/index.ts'
import type { BillingRepository } from '../infra/billing-repository.ts'
import {
  BILLING_OUTPATIENT_PAYMENT_SETTLED_HOOK,
  BillingError,
  InsuranceError,
  type BillingContextPort,
  type BillingOutpatientContextPort,
  type BillingOutpatientPaymentsPort,
  type BillingSimulatorPort,
} from '../ports.ts'
import type { InsuranceService } from './insurance-service.ts'
import type { OutpatientInvestigationBilling } from './outpatient-investigation-billing.ts'
import { resolvePaymentChannel } from './payment-channel.ts'
import type { PaymentCollection } from './payment-collection.ts'
import type { PaymentLedger } from './payment-ledger.ts'

export interface OutpatientPaymentsServiceOptions {
  readonly repository: BillingRepository
  readonly fhir: FhirRepository
  readonly commands: CommandExecutor
  readonly contextPort: BillingContextPort
  readonly outpatientContext: BillingOutpatientContextPort
  readonly simulator: BillingSimulatorPort
  readonly ledger: PaymentLedger
  readonly collections: PaymentCollection
  readonly outpatientBilling: OutpatientInvestigationBilling
  readonly getInsurance: () => InsuranceService
  readonly now: () => Date
  readonly tokenSecret: string
}

type PaymentCategory = 'laboratory' | 'imaging' | 'pathology' | 'examination' | 'medication'

interface ResolvedPaymentCharge {
  readonly charge_id: string
  readonly charge_item_id: string
  readonly source_reference: string
  readonly total_fen: number
  readonly version: number
  readonly status: string
  readonly case_status: string
  readonly encounter_id: string
  readonly prescription_id: string | null
  readonly prescription_status: string | null
  readonly withdrawn: boolean
}

interface ResolvedPaymentOutcomeTarget {
  readonly charge_id: string
  readonly charge_item_id: string
  readonly current_amount_fen: number
  readonly charge_version: number
  readonly category: PaymentCategory
  readonly case_id: string
  readonly case_status: string
  readonly patient_id: string
  readonly encounter_id: string
  readonly prescription_id: string | null
  readonly prescription_status?: string | null | undefined
  readonly service_request_id: string | null
}

function prescriptionIdFromChargeReference(
  sourceReference: string | undefined,
  fallback?: string | null,
): string | null {
  if (sourceReference !== undefined && sourceReference.startsWith('Prescription/')) {
    return sourceReference.slice('Prescription/'.length)
  }
  return fallback ?? null
}

function patientAddressText(resource: FhirResource): string | undefined {
  const addresses = Array.isArray(resource.address) ? resource.address : []
  const first = addresses[0] as { text?: unknown } | undefined
  return typeof first?.text === 'string' && first.text.length > 0 ? first.text : undefined
}

function patientSummaryFromFhir(resource: FhirResource): PatientSummary {
  const identifier = Array.isArray(resource.identifier)
    ? (resource.identifier[0] as { value?: unknown } | undefined)?.value
    : undefined
  const name = Array.isArray(resource.name)
    ? (resource.name[0] as { text?: unknown } | undefined)?.text
    : undefined
  const clinicalName = typeof name === 'string' ? name : ''
  const address = patientAddressText(resource)
  return {
    ...(address === undefined ? {} : { address }),
    ...(typeof resource.birthDate === 'string' ? { birthDate: resource.birthDate } : {}),
    ...(typeof resource.gender === 'string' ? { gender: resource.gender } : {}),
    id: resource.id,
    identifier: typeof identifier === 'string' ? identifier : '',
    name: clinicalName,
    synthetic: true,
    versionId: resource.meta?.versionId ?? '1',
  }
}

export class OutpatientPaymentsService implements BillingOutpatientPaymentsPort {
  readonly #repository: BillingRepository
  readonly #fhir: FhirRepository
  readonly #commands: CommandExecutor
  readonly #contextPort: BillingContextPort
  readonly #outpatientContext: BillingOutpatientContextPort
  readonly #simulator: BillingSimulatorPort
  readonly #ledger: PaymentLedger
  readonly #collections: PaymentCollection
  readonly #outpatientBilling: OutpatientInvestigationBilling
  readonly #getInsurance: () => InsuranceService
  readonly #now: () => Date
  readonly #tokenSecret: string

  constructor(options: OutpatientPaymentsServiceOptions) {
    this.#repository = options.repository
    this.#fhir = options.fhir
    this.#commands = options.commands
    this.#contextPort = options.contextPort
    this.#outpatientContext = options.outpatientContext
    this.#simulator = options.simulator
    this.#ledger = options.ledger
    this.#collections = options.collections
    this.#outpatientBilling = options.outpatientBilling
    this.#getInsurance = options.getInsurance
    this.#now = options.now
    this.#tokenSecret = options.tokenSecret
  }

  #assertCashier(context: ActorContext): void {
    if (context.actorKind === 'system' && context.actorId === 'system:simulation-cashier' && context.systemScope?.subjectKind === 'outpatient' && context.systemScope.subjectId) return
    if (context.roleCode !== 'cashier') {
      throw new BillingError('ROLE_NOT_ALLOWED', 'The active Practitioner Role cannot perform this action', 403)
    }
  }

  #hashToken(value: string): string {
    return createHmac('sha256', this.#tokenSecret).update(value).digest('hex')
  }

  #actorContextHash(context: ActorContext): string {
    return this.#hashToken(JSON.stringify([
      context.workspaceId,
      context.epoch,
      context.scenarioRunId,
      context.actorId,
      context.roleCode,
      context.practitionerId ?? null,
      context.practitionerRoleId ?? null,
      context.organizationId ?? null,
      context.locationId ?? null,
    ]))
  }

  #assertExpectedVersions(expectedVersions: Record<string, string>, references: string[]): void {
    const missing = references.filter(reference => expectedVersions[reference] === undefined)
    if (missing.length > 0) {
      throw new BillingError('WORKFLOW_CONFLICT', `Expected versions are required for ${missing.join(', ')}`)
    }
  }

  assertOutpatientInsuranceChangeAllowed(
    context: ActorContext,
    source: InsuranceSource,
    action: 'settle' | 'cancel',
  ): void {
    for (const charge of source.charges) {
      const chargeItemId = charge.reference.slice('ChargeItem/'.length)
      const row = this.#repository.findChargeRecordStatusAndCategory(context, chargeItemId)
      if (row === undefined) {
        throw new InsuranceError('INSURANCE_FUNDS_CONFLICT', '原费用记录不存在')
      }
      const balance = this.#ledger.balance(context, chargeItemId)
      if (balance.unresolved > 0 || (action === 'settle' && (row.status === 'paid' || balance.paidFen > 0))) {
        throw new InsuranceError('INSURANCE_FUNDS_CONFLICT', '请先查明原收款或退款结果；已收款费用新增待遇须通过财务更正处理')
      }
    }
  }

  onOutpatientInsuranceAllocationChanged(
    context: ActorContext,
    source: InsuranceSource,
    transaction: CommandTransaction,
    effects: CommandEffect[],
  ): void {
    for (const charge of source.charges) {
      const anyIncluded = charge.items !== undefined && charge.items.length > 0
        ? charge.items.some(item => item.coverage.included)
        : charge.coverage.included
      if (!anyIncluded) continue
      const chargeItemId = charge.reference.slice('ChargeItem/'.length)
      const row = this.#repository.findOutpatientChargeWithAdjustmentsByItemId(context, chargeItemId)
      if (row === undefined) {
        throw new BillingError('WORKFLOW_CONFLICT', '原费用记录不存在')
      }
      const owner = this.#outpatientContext.readCaseBinding(context, row.case_id)
      if (owner === undefined) {
        throw new BillingError('WORKFLOW_CONFLICT', '原门诊病例不存在')
      }
      const prescriptionId = prescriptionIdFromChargeReference(row.source_reference, owner.prescriptionId)
      const prescription = prescriptionId !== null && this.#outpatientContext.readPrescriptionPaymentState !== undefined
        ? this.#outpatientContext.readPrescriptionPaymentState(context, prescriptionId)
        : undefined
      this.#applyPaymentOutcome(transaction, context, {
        ...row,
        case_status: owner.status,
        patient_id: owner.patientId,
        encounter_id: owner.encounterId,
        prescription_id: prescriptionId,
        prescription_status: prescription?.status ?? null,
        service_request_id: owner.serviceRequestId ?? null,
      }, 'success', effects)
    }
  }

  billingCase(input: { context: ActorContext; caseId: string; page: number; pageSize: number }) {
    this.#assertCashier(input.context)
    const binding = this.#outpatientContext.readCaseBinding(input.context, input.caseId)
    if (binding === undefined) {
      throw new BillingError('WORKFLOW_CONFLICT', 'The billing case is unavailable')
    }
    this.#contextPort.assertSubjectAccess?.(
      input.context,
      { subjectKind: 'outpatient', subjectId: input.caseId, patientId: binding.patientId },
      'read',
    )
    const patient = this.#fhir.read(input.context, 'Patient', binding.patientId)
    const withdrawnPrescriptionIds = this.#outpatientContext.listInactivePrescriptionIds(input.context)
    const insurance = this.#getInsurance()
    const charges = this.#repository.listBillingCaseCharges(input.context, input.caseId)
      .filter(charge => {
        if (charge.category !== 'medication' || charge.status === 'paid') return true
        if (!charge.sourceReference.startsWith('Prescription/')) return true
        const prescriptionId = charge.sourceReference.slice('Prescription/'.length)
        return !withdrawnPrescriptionIds.has(prescriptionId)
      })
      .map(charge => {
        const { paidFen } = this.#ledger.balance(input.context, charge.chargeItemId)
        const insuranceFen = insurance.coverage(input.context, `ChargeItem/${charge.chargeItemId}`)
        const amountFen = charge.amountFen - this.#repository.sumFinancialChargeAdjustments(input.context, charge.chargeItemId)
        const investigation = this.#outpatientBilling.readByCharge(input.context, charge.chargeItemId)
        return {
          ...charge,
          amountFen,
          paidFen,
          insuranceFen,
          remainingFen: Math.max(0, amountFen - paidFen - insuranceFen),
          ...(investigation === undefined
            ? {}
            : {
                requestId: investigation.requestId,
                price: investigation.billing.price,
                status: investigation.billing.status === 'cancelled' ? 'cancelled' : charge.status,
              }),
        }
      })
    const { items: payments, ...paymentsPagination } = this.#ledger.attempts(input.context, input.caseId, input.page, input.pageSize)
    return billingCaseSchema.parse({
      accountId: binding.accountId,
      caseId: input.caseId,
      encounterId: binding.encounterId,
      patient: patientSummaryFromFhir(patient),
      charges,
      payments,
      paymentsPagination,
      totalFen: charges.reduce((sum, charge) => sum + charge.amountFen, 0),
      paidFen: charges.reduce((sum, charge) => sum + charge.paidFen, 0),
      remainingFen: charges.reduce((sum, charge) => sum + charge.remainingFen, 0),
    })
  }

  billingQueue(input: {
    category: PaymentCategory
    context: ActorContext
    page: number
    pageSize: number
    status: 'ambiguous' | 'declined' | 'paid' | 'pending'
  }) {
    this.#assertCashier(input.context)
    const statuses = [input.status === 'pending' ? 'billable' : input.status]
    const excludedWithdrawnSourceRefs = input.category === 'medication' && input.status === 'pending'
      ? [...this.#outpatientContext.listInactivePrescriptionIds(input.context)].map(id => `Prescription/${id}`)
      : []
    const cancelledRequestIds = this.#outpatientContext.listCancelledInvestigationRequestIds(input.context)
    const excludedCancelledChargeItemIds = this.#repository.listInvestigationBillingChargeMappings(input.context)
      .filter(entry => cancelledRequestIds.has(entry.request_id))
      .map(entry => entry.charge_item_id)
    const refundChargeIds = input.status === 'paid'
      ? this.#outpatientBilling.pendingCancellationRefundChargeIds(input.context)
      : []
    const { total, rows } = this.#repository.listBillingQueuePage(input.context, {
      category: input.category,
      statuses,
      refundChargeIds,
      excludedWithdrawnSourceRefs,
      excludedCancelledChargeItemIds,
      excludedCaseIds: this.#outpatientContext.listArchivedCaseIds?.(input.context) ?? [],
      page: input.page,
      pageSize: input.pageSize,
    })

    const caseIds = [...new Set(rows.map(row => row.case_id))]
    const bindings = this.#outpatientContext.readCaseBindingsByIds !== undefined
      ? this.#outpatientContext.readCaseBindingsByIds(input.context, caseIds)
      : new Map(
          caseIds.flatMap(caseId => {
            const found = this.#outpatientContext.readCaseBinding(input.context, caseId)
            return found === undefined ? [] : [[caseId, found] as const]
          }),
        )
    const patientIds = [...new Set([...bindings.values()].map(binding => binding.patientId))]
    const patients = this.#fhir.readBatch(input.context, 'Patient', patientIds)

    return {
      items: rows.map(row => {
        const binding = bindings.get(row.case_id)
        if (binding === undefined) {
          throw new BillingError('WORKFLOW_CONFLICT', 'The billing case is unavailable')
        }
        const patientResource = patients.get(binding.patientId)
        if (patientResource === undefined) {
          throw new BillingError('WORKFLOW_CONFLICT', 'The patient record is unavailable')
        }
        const investigation = this.#outpatientBilling.readByCharge(input.context, row.charge_item_id)
        const prescriptionId = row.source_reference.startsWith('Prescription/')
          ? row.source_reference.slice('Prescription/'.length)
          : ''
        return {
          accountId: row.account_id,
          amountFen: investigation?.billing.status === 'cancelled' ? 0 : row.total_fen,
          caseId: row.case_id,
          category: row.category,
          chargeItemId: row.charge_item_id,
          chargeVersion: row.version,
          descriptionEn: row.description_en,
          descriptionZh: row.description_zh,
          encounterId: binding.encounterId,
          sourceReference: row.source_reference,
          ...(investigation === undefined ? {} : { requestId: investigation.requestId, price: investigation.billing.price }),
          lines: row.category === 'medication'
            ? this.#prescriptionChargeLines(input.context, prescriptionId)
            : [{
                descriptionEn: row.description_en,
                descriptionZh: row.description_zh,
                quantity: row.quantity,
                sourceReference: row.source_reference,
                subtotalFen: row.total_fen,
                unitPriceFen: row.unit_price_fen,
              }],
          patient: patientSummaryFromFhir(patientResource),
          status: investigation?.billing.status === 'cancelled' ? 'cancelled' : row.status,
        }
      }),
      page: input.page,
      pageSize: input.pageSize,
      total,
    }
  }

  #prescriptionChargeLines(context: ActorContext, prescriptionId: string) {
    if (this.#outpatientContext.listPrescriptionChargeLines === undefined) {
      throw new BillingError('WORKFLOW_CONFLICT', 'The prescription charge has no medication lines')
    }
    const lines = this.#outpatientContext.listPrescriptionChargeLines(context, prescriptionId)
    if (lines.length === 0) {
      throw new BillingError('WORKFLOW_CONFLICT', 'The prescription charge has no medication lines')
    }
    return lines
  }

  previewMultiChargePayment(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    input: z.infer<typeof multiChargePaymentPreviewInputSchema>
  }): CommandResponse<z.infer<typeof multiChargePaymentPreviewResponseSchema.shape.data>> {
    return this.#commands.execute({
      context: input.context,
      dataSchema: multiChargePaymentPreviewResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: input.input,
      operation: 'payment.multi-charge.preview',
      authorize: () => {
        this.#assertCashier(input.context)
        const parsed = multiChargePaymentPreviewInputSchema.safeParse(input.input)
        if (parsed.success && this.#outpatientContext.readCaseBinding(input.context, parsed.data.caseId) !== undefined) {
          this.#contextPort.assertSubjectAccess?.(
            input.context,
            { subjectKind: 'outpatient', subjectId: parsed.data.caseId },
            'write',
          )
        }
      },
    }, () => {
      this.#assertCashier(input.context)
      const requested = multiChargePaymentPreviewInputSchema.parse(input.input)
      const references = requested.chargeItemIds.map(id => `ChargeItem/${id}`)
      if (Object.keys(input.expectedVersions).length !== references.length
        || references.some(reference => input.expectedVersions[reference] === undefined)) {
        throw new BillingError('WORKFLOW_CONFLICT', '必须逐项提供且仅提供所选费用的预期版本')
      }
      const bill = this.billingCase({ context: input.context, caseId: requested.caseId, page: 1, pageSize: 1 })
      const charges = requested.chargeItemIds.map(chargeItemId => {
        const charge = bill.charges.find(item => item.chargeItemId === chargeItemId)
        if (charge === undefined || charge.category === 'registration' || !['billable', 'declined'].includes(charge.status)
          || charge.remainingFen <= 0) {
          throw new BillingError('WORKFLOW_CONFLICT', '所选费用不可收款，请刷新完整清单')
        }
        const workflow = this.#readPaymentCharge(input.context, requested.caseId, charge.category, chargeItemId)
        if (workflow === undefined) throw new BillingError('WORKFLOW_CONFLICT', '原费用已不可用')
        this.#assertCollectionWorkflow(input.context, charge.category, workflow)
        if (this.#ledger.balance(input.context, chargeItemId).unresolved > 0) {
          throw new BillingError('WORKFLOW_CONFLICT', '请先查询原未知收款或退款，不能再次收款')
        }
        return {
          chargeItemId,
          chargeVersion: charge.chargeVersion,
          category: charge.category,
          descriptionZh: charge.descriptionZh,
          descriptionEn: charge.descriptionEn,
          amountFen: charge.amountFen,
          paidFen: charge.paidFen,
          insuranceFen: charge.insuranceFen,
          remainingFen: charge.remainingFen,
          collectionAmountFen: charge.remainingFen,
        }
      })
      this.#assertExpectedVersions(input.expectedVersions, references)
      const remainingFen = charges.reduce((total, charge) => total + charge.remainingFen, 0)
      const tenders = paymentTendersSchema.parse(requested.tenders ?? [{ method: 'cash', amountFen: remainingFen }])
      if (tenders.reduce((total, tender) => total + tender.amountFen, 0) !== remainingFen) {
        throw new BillingError('WORKFLOW_CONFLICT', '组合支付合计必须等于全部所选费用的剩余应收')
      }
      const previewId = uuidv7()
      const commitToken = `${previewId}.${this.#hashToken(previewId)}`
      const expiresAt = new Date(this.#now().getTime() + 5 * 60_000).toISOString()
      const data = multiChargePaymentPreviewResponseSchema.shape.data.parse({
        amountFen: remainingFen,
        caseId: bill.caseId,
        patientId: bill.patient.id,
        encounterId: bill.encounterId,
        charges,
        channel: 'synthetic-payment',
        commitToken,
        expectedOutcome: resolvePaymentChannel(this.#simulator, input.context, requested.simulatorRule).outcome,
        expiresAt,
        previewId,
        tenders,
        remainingFen,
        totalFen: charges.reduce((total, charge) => total + charge.amountFen, 0),
        paidFen: charges.reduce((total, charge) => total + charge.paidFen, 0),
        insuranceFen: charges.reduce((total, charge) => total + charge.insuranceFen, 0),
      })
      this.#repository.insertMultiChargePaymentPreview(input.context, {
        previewId,
        caseId: bill.caseId,
        patientId: bill.patient.id,
        encounterId: bill.encounterId,
        actorContextJson: JSON.stringify(input.context),
        expectedVersionsJson: JSON.stringify(input.expectedVersions),
        snapshotJson: JSON.stringify(data),
        simulatorRule: requested.simulatorRule,
        tokenHash: this.#hashToken(commitToken),
        expiresAt,
      })
      return { data, effects: [{ kind: 'created', reference: `MultiChargePaymentPreview/${previewId}`, versionId: '1' }] }
    })
  }

  #readMultiChargePreview(context: ActorContext, previewId: string) {
    const row = this.#repository.findMultiChargePaymentPreview(context, previewId)
    if (row === undefined) return undefined
    return {
      ...row,
      simulator_rule: paymentSimulatorRuleSchema.parse(row.simulator_rule),
      snapshot: multiChargePaymentPreviewResponseSchema.shape.data.parse(JSON.parse(row.snapshot_json)),
    }
  }

  #exactPaymentVersions(expectedVersions: Record<string, string>, chargeItemIds: string[]): void {
    const references = chargeItemIds.map(id => `ChargeItem/${id}`)
    if (Object.keys(expectedVersions).length !== references.length || references.some(reference => expectedVersions[reference] === undefined)) {
      throw new BillingError('WORKFLOW_CONFLICT', '必须逐项提供且仅提供原交易全部费用的预期版本')
    }
  }

  #multiPaymentCharges(
    context: ActorContext,
    snapshot: z.infer<typeof multiChargePaymentPreviewResponseSchema>['data'],
  ) {
    const owner = this.#outpatientContext.readCaseBinding(context, snapshot.caseId)
    if (owner === undefined || owner.patientId !== snapshot.patientId || owner.encounterId !== snapshot.encounterId) {
      throw new BillingError('WORKFLOW_CONFLICT', '原收款就诊归属已变化')
    }
    return snapshot.charges.map(frozen => {
      const charge = this.#readPaymentCharge(context, snapshot.caseId, frozen.category, frozen.chargeItemId)
      if (charge === undefined) throw new BillingError('WORKFLOW_CONFLICT', '原收款费用已不可用')
      return {
        ...charge,
        patient_id: owner.patientId,
        encounter_id: owner.encounterId,
        prescription_id: charge.prescription_id,
        service_request_id: owner.serviceRequestId ?? null,
        case_id: snapshot.caseId,
        category: frozen.category,
        charge_version: charge.version,
        current_amount_fen: charge.total_fen,
      }
    })
  }

  #multiPaymentData(
    context: ActorContext,
    paymentId: string,
    snapshot: z.infer<typeof multiChargePaymentPreviewResponseSchema>['data'],
  ) {
    const payment = this.#collections.attempt(context, paymentId)!
    const charges = this.#multiPaymentCharges(context, snapshot)
    return multiChargePaymentResponseSchema.shape.data.parse({
      kind: 'multi-charge',
      paymentId,
      version: payment.version,
      caseId: snapshot.caseId,
      patientId: payment.patientId,
      encounterId: payment.encounterId,
      amountFen: payment.amountFen,
      outcome: payment.outcome,
      tenders: this.#collections.tenders(context, paymentId),
      allocations: charges.map((charge, index) => ({
        chargeItemId: charge.charge_item_id,
        amountFen: snapshot.charges[index]!.collectionAmountFen,
        chargeVersion: charge.version,
        remainingFen: this.#remainingPaymentFen(context, charge),
        status: charge.status,
      })),
    })
  }

  confirmMultiChargePayment(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    previewId: string
    commitToken: string
  }): CommandResponse<z.infer<typeof multiChargePaymentResponseSchema.shape.data>> {
    return this.#commands.execute({
      context: input.context,
      dataSchema: multiChargePaymentResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { previewId: input.previewId, commitToken: input.commitToken },
      operation: 'payment.multi-charge.confirm',
      authorize: () => {
        this.#assertCashier(input.context)
        const previewScope = this.#repository.findMultiChargePaymentPreviewScope(input.context, input.previewId)
        if (previewScope !== undefined) {
          this.#contextPort.assertSubjectAccess?.(
            input.context,
            { subjectKind: 'outpatient', subjectId: previewScope.caseId, patientId: previewScope.patientId },
            'write',
          )
        }
      },
    }, transaction => {
      this.#assertCashier(input.context)
      const preview = this.#readMultiChargePreview(input.context, input.previewId)
      if (preview === undefined || preview.consumed_at !== null || preview.token_hash !== this.#hashToken(input.commitToken)
        || preview.actor_context_json !== JSON.stringify(input.context) || Date.parse(preview.expires_at) <= this.#now().getTime()) {
        throw new BillingError('WORKFLOW_CONFLICT', '合并收款预览失效，请重新预览')
      }
      const { snapshot } = preview
      this.#exactPaymentVersions(input.expectedVersions, snapshot.charges.map(charge => charge.chargeItemId))
      const charges = this.#multiPaymentCharges(input.context, snapshot)
      const insurance = this.#getInsurance()
      charges.forEach((charge, index) => {
        const frozen = snapshot.charges[index]!
        const balance = this.#ledger.balance(input.context, charge.charge_item_id)
        const insuranceFen = insurance.coverage(input.context, `ChargeItem/${charge.charge_item_id}`)
        if (!['billable', 'declined'].includes(charge.status) || balance.unresolved > 0
          || input.expectedVersions[`ChargeItem/${charge.charge_item_id}`] !== String(frozen.chargeVersion)
          || charge.version !== frozen.chargeVersion || charge.total_fen !== frozen.amountFen || balance.paidFen !== frozen.paidFen
          || insuranceFen !== frozen.insuranceFen || charge.total_fen - balance.paidFen - insuranceFen !== frozen.collectionAmountFen) {
          throw new BillingError('WORKFLOW_CONFLICT', '逐项费用、资金或医保已变化，请重新预览合并收款')
        }
        this.#assertCollectionWorkflow(input.context, charge.category, charge)
      })
      if (snapshot.charges.reduce((sum, item) => sum + item.collectionAmountFen, 0) !== snapshot.amountFen) {
        throw new BillingError('WORKFLOW_CONFLICT', '分配金额与整笔收款不一致')
      }
      const now = this.#contextPort.virtualTime(input.context)
      const payment = this.#collections.create(input.context, {
        owner: { kind: 'outpatient', id: snapshot.caseId },
        purpose: 'outpatient-charge',
        previewId: input.previewId,
        amountFen: snapshot.amountFen,
        tenders: snapshot.tenders,
        simulatorRule: preview.simulator_rule,
        createdAt: now,
      })
      snapshot.charges.forEach((charge, position) => this.#ledger.allocate(
        input.context,
        payment.paymentId,
        snapshot.caseId,
        charge.chargeItemId,
        charge.collectionAmountFen,
        position,
      ))
      this.#repository.consumeMultiChargePaymentPreview(input.context, input.previewId, now)
      const effects: CommandEffect[] = [{ kind: 'created', reference: `PaymentTransaction/${payment.paymentId}`, versionId: '1' }]
      for (const charge of charges) this.#applyPaymentOutcome(transaction, input.context, charge, payment.outcome, effects)
      return { data: this.#multiPaymentData(input.context, payment.paymentId, snapshot), effects }
    })
  }

  recoverMultiChargePayment(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    paymentId: string
    expectedPaymentVersion: number
  }): CommandResponse<z.infer<typeof multiChargePaymentResponseSchema.shape.data>> {
    return this.#commands.execute({
      context: input.context,
      dataSchema: multiChargePaymentResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { paymentId: input.paymentId, expectedPaymentVersion: input.expectedPaymentVersion },
      operation: 'payment.multi-charge.recover',
      authorize: () => {
        this.#assertCashier(input.context)
        const txScope = this.#repository.findCollectionTransactionScope(input.context, input.paymentId)
        if (txScope !== undefined) {
          const subjectKind = 'ownerKind' in txScope && txScope.ownerKind === 'inpatient' ? 'inpatient' : 'outpatient'
          const subjectId = 'ownerId' in txScope ? txScope.ownerId : txScope.allocatedCaseId
          const patientId = 'patientId' in txScope ? txScope.patientId : undefined
          this.#contextPort.assertSubjectAccess?.(
            input.context,
            { subjectKind, subjectId, ...(patientId === undefined ? {} : { patientId }) },
            'write',
          )
        }
      },
    }, transaction => {
      this.#assertCashier(input.context)
      const attempt = this.#ledger.attempt(input.context, input.paymentId)
      if (attempt === undefined || attempt.allocations.length < 2) {
        throw new BillingError('WORKFLOW_CONFLICT', '原合并收款不存在')
      }
      const preview = this.#readMultiChargePreview(input.context, attempt.previewId)
      if (preview === undefined) throw new BillingError('WORKFLOW_CONFLICT', '原合并收款分配不可用')
      this.#exactPaymentVersions(input.expectedVersions, attempt.allocations.map(item => item.chargeItemId))
      const charges = this.#multiPaymentCharges(input.context, preview.snapshot)
      if (attempt.outcome === 'ambiguous') {
        for (const charge of charges) {
          if (charge.status !== 'ambiguous') throw new BillingError('WORKFLOW_CONFLICT', '原合并收款费用已变化')
          this.#assertCollectionWorkflow(input.context, charge.category, charge)
        }
      }
      const recovered = this.#collections.recover(
        input.context,
        input.paymentId,
        input.expectedPaymentVersion,
        this.#contextPort.virtualTime(input.context),
      )
      const effects: CommandEffect[] = []
      if (recovered.changed) {
        effects.push({ kind: 'created', reference: `PaymentResolution/${input.paymentId}`, versionId: '1' })
        for (const charge of charges) this.#applyPaymentOutcome(transaction, input.context, charge, recovered.payment.outcome, effects)
      }
      return { data: this.#multiPaymentData(input.context, input.paymentId, preview.snapshot), effects }
    })
  }

  #readPaymentCharge(
    context: ActorContext,
    caseId: string,
    category: PaymentCategory,
    chargeItemId: string,
  ): ResolvedPaymentCharge | undefined {
    const charge = this.#repository.findOutpatientPaymentCharge(context, caseId, category, chargeItemId)
    if (charge === undefined) return undefined
    const owner = this.#outpatientContext.readCaseBinding(context, caseId)
    if (owner === undefined) return undefined
    const prescriptionId = prescriptionIdFromChargeReference(charge.source_reference, owner.prescriptionId)
    const prescription = prescriptionId !== null && this.#outpatientContext.readPrescriptionPaymentState !== undefined
      ? this.#outpatientContext.readPrescriptionPaymentState(context, prescriptionId)
      : undefined
    return {
      charge_id: charge.charge_id,
      charge_item_id: charge.charge_item_id,
      source_reference: charge.source_reference,
      total_fen: charge.total_fen,
      version: charge.version,
      status: charge.status,
      case_status: owner.status,
      encounter_id: owner.encounterId,
      prescription_id: prescriptionId,
      prescription_status: prescription?.status ?? null,
      withdrawn: prescription?.withdrawn ?? false,
    }
  }

  previewPayment(input: {
    category: PaymentCategory
    chargeItemId?: string | undefined
    caseId: string
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    simulatorRule: z.infer<typeof paymentSimulatorRuleSchema>
    tenders?: z.infer<typeof paymentTendersSchema> | undefined
  }): CommandResponse<z.infer<typeof paymentPreviewResponseSchema.shape.data>> {
    return this.#commands.execute({
      context: input.context,
      dataSchema: paymentPreviewResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        caseId: input.caseId,
        category: input.category,
        ...(input.chargeItemId === undefined ? {} : { chargeItemId: input.chargeItemId }),
        simulatorRule: input.simulatorRule,
        tenders: input.tenders,
      },
      operation: input.context.actorKind === 'system' ? 'simulation.investigation-payment.preview' : 'payment.preview',
      authorize: () => {
        this.#assertCashier(input.context)
        if (input.context.actorKind === 'system' && (input.context.systemScope?.subjectId !== input.caseId
          || !input.chargeItemId || input.tenders || !['laboratory', 'examination', 'imaging', 'pathology'].includes(input.category))) {
          throw new BillingError('ROLE_NOT_ALLOWED', 'Simulation is limited to this encounter’s investigation charge', 403)
        }
        const binding = this.#outpatientContext.readCaseBinding(input.context, input.caseId)
        if (binding !== undefined) {
          this.#contextPort.assertSubjectAccess?.(
            input.context,
            { subjectKind: 'outpatient', subjectId: input.caseId, patientId: binding.patientId },
            'write',
          )
        }
      },
    }, () => {
      this.#assertCashier(input.context)
      const binding = this.#outpatientContext.readCaseBinding(input.context, input.caseId)
      if (binding !== undefined) {
        this.#contextPort.assertSubjectAccess?.(
          input.context,
          { subjectKind: 'outpatient', subjectId: input.caseId, patientId: binding.patientId },
          'write',
        )
      }
      const targets = Object.keys(input.expectedVersions).filter(reference => reference.startsWith('ChargeItem/'))
      const chargeItemId = input.chargeItemId ?? targets[0]?.slice('ChargeItem/'.length)
      if (targets.length !== 1 || chargeItemId === undefined || targets[0] !== `ChargeItem/${chargeItemId}`) {
        throw new BillingError('WORKFLOW_CONFLICT', '必须指定与预期版本一致的原费用')
      }
      const charge = this.#readPaymentCharge(input.context, input.caseId, input.category, chargeItemId)
      if (charge === undefined || !['billable', 'declined'].includes(charge.status)) {
        throw new BillingError('WORKFLOW_CONFLICT', 'The charge is not available for payment')
      }
      this.#assertExpectedVersions(input.expectedVersions, [`ChargeItem/${charge.charge_item_id}`])
      this.#assertCollectionWorkflow(input.context, input.category, charge)
      const balance = this.#ledger.balance(input.context, charge.charge_item_id)
      if (balance.unresolved > 0) {
        throw new BillingError('WORKFLOW_CONFLICT', 'Resolve the original unknown collection or refund before collecting again')
      }
      const remainingFen = charge.total_fen - balance.paidFen - this.#getInsurance().coverage(input.context, `ChargeItem/${charge.charge_item_id}`)
      const tenders = paymentRecordedTendersSchema.parse(input.tenders ?? [{ method: 'cash', amountFen: remainingFen }])
      const amountFen = tenders.reduce((sum, tender) => sum + tender.amountFen, 0)
      if (amountFen > remainingFen) {
        throw new BillingError('WORKFLOW_CONFLICT', 'Payment exceeds the remaining receivable')
      }
      const rule = resolvePaymentChannel(this.#simulator, input.context, input.simulatorRule)
      const previewId = uuidv7()
      const commitToken = `${previewId}.${this.#hashToken(previewId)}`
      const expiresAt = new Date(this.#now().getTime() + 5 * 60_000).toISOString()
      this.#repository.insertPaymentPreview(input.context, {
        previewId,
        caseId: input.caseId,
        category: input.category,
        amountFen,
        expectedChargeVersion: charge.version,
        simulatorRule: input.simulatorRule,
        tokenHash: this.#hashToken(commitToken),
        expiresAt,
        tendersJson: JSON.stringify(tenders),
        actorContextHash: this.#actorContextHash(input.context),
        chargeItemId: charge.charge_item_id,
      })
      return {
        data: {
          allocations: [{
            amountFen,
            chargeItemId: charge.charge_item_id,
          }],
          amountFen,
          tenders,
          paidFen: balance.paidFen,
          remainingFen,
          channel: 'synthetic-payment',
          chargeItemId: charge.charge_item_id,
          chargeVersion: charge.version,
          commitToken,
          expectedOutcome: rule.outcome,
          expiresAt,
          previewId,
        },
        effects: [{
          kind: 'created',
          reference: `PaymentPreview/${previewId}`,
          versionId: '1',
        }],
      }
    })
  }

  #readPaymentPreview(context: ActorContext, previewId: string) {
    const preview = this.#repository.findPaymentPreviewWithCharge(context, previewId)
    if (preview === undefined) return undefined
    const owner = this.#outpatientContext.readCaseBinding(context, preview.case_id)
    if (owner === undefined) return undefined
    const prescriptionId = prescriptionIdFromChargeReference(preview.source_reference, owner.prescriptionId)
    const prescription = prescriptionId !== null && this.#outpatientContext.readPrescriptionPaymentState !== undefined
      ? this.#outpatientContext.readPrescriptionPaymentState(context, prescriptionId)
      : undefined
    return {
      ...preview,
      patient_id: owner.patientId,
      encounter_id: owner.encounterId,
      account_id: owner.accountId,
      service_request_id: owner.serviceRequestId ?? null,
      prescription_id: prescriptionId,
      case_status: owner.status,
      prescription_status: prescription?.status ?? null,
      withdrawn: prescription?.withdrawn ?? false,
    }
  }

  confirmPayment(input: {
    commitToken: string
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    previewId: string
  }): CommandResponse<z.infer<typeof paymentResponseSchema.shape.data>> {
    return this.#commands.execute({
      context: input.context,
      dataSchema: paymentResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { commitToken: input.commitToken, previewId: input.previewId },
      operation: input.context.actorKind === 'system' ? 'simulation.investigation-payment.confirm' : 'payment.confirm',
      authorize: () => {
        this.#assertCashier(input.context)
        const caseId = this.#repository.findPaymentPreviewCaseId(input.context, input.previewId)
        if (input.context.actorKind === 'system' && (!caseId || caseId !== input.context.systemScope?.subjectId)) {
          throw new BillingError('ROLE_NOT_ALLOWED', 'Mismatched simulation payment', 403)
        }
        if (caseId !== undefined) {
          this.#contextPort.assertSubjectAccess?.(
            input.context,
            { subjectKind: 'outpatient', subjectId: caseId },
            'write',
          )
        }
      },
    }, transaction => {
      this.#assertCashier(input.context)
      const preview = this.#readPaymentPreview(input.context, input.previewId)
      if (preview === undefined || preview.consumed_at !== null) {
        throw new BillingError('WORKFLOW_CONFLICT', 'The payment preview is unavailable')
      }
      this.#contextPort.assertSubjectAccess?.(
        input.context,
        { subjectKind: 'outpatient', subjectId: preview.case_id, patientId: preview.patient_id },
        'write',
      )
      this.#assertExpectedVersions(input.expectedVersions, [`ChargeItem/${preview.charge_item_id}`])
      if (preview.token_hash !== this.#hashToken(input.commitToken)
        || preview.actor_context_hash !== this.#actorContextHash(input.context)) {
        throw new BillingError('WORKFLOW_CONFLICT', 'The payment commit token is invalid')
      }
      if (Date.parse(preview.expires_at) <= this.#now().getTime()) {
        throw new BillingError('WORKFLOW_CONFLICT', 'The payment preview has expired')
      }
      if (!['billable', 'declined'].includes(preview.charge_status)) {
        throw new BillingError('WORKFLOW_CONFLICT', 'The charge is no longer payable')
      }
      const balance = this.#ledger.balance(input.context, preview.charge_item_id)
      if (
        preview.charge_version !== preview.expected_charge_version
        || preview.amount_fen > preview.current_amount_fen - balance.paidFen - this.#getInsurance().coverage(input.context, `ChargeItem/${preview.charge_item_id}`)
      ) {
        throw new BillingError('WORKFLOW_CONFLICT', 'The payment preview no longer matches the charge')
      }
      this.#assertCollectionWorkflow(input.context, preview.category, preview)
      if (balance.unresolved > 0) {
        throw new BillingError('WORKFLOW_CONFLICT', 'Resolve the original unknown collection or refund before collecting again')
      }
      const tenders = paymentRecordedTendersSchema.parse(
        preview.tenders_json === null
          ? [{ method: 'cash', amountFen: preview.amount_fen }]
          : JSON.parse(preview.tenders_json),
      )
      if (tenders.reduce((sum, tender) => sum + tender.amountFen, 0) !== preview.amount_fen) {
        throw new BillingError('WORKFLOW_CONFLICT', 'Payment methods do not match the reviewed amount')
      }
      const now = this.#contextPort.virtualTime(input.context)
      const payment = this.#collections.create(input.context, {
        owner: { kind: 'outpatient', id: preview.case_id },
        purpose: 'outpatient-charge',
        previewId: input.previewId,
        amountFen: preview.amount_fen,
        tenders,
        simulatorRule: paymentSimulatorRuleSchema.parse(preview.simulator_rule),
        createdAt: now,
      })
      const { paymentId, outcome } = payment
      this.#ledger.allocate(input.context, paymentId, preview.case_id, preview.charge_item_id, preview.amount_fen)
      this.#repository.consumePaymentPreview(input.context, input.previewId, now)
      const effects: CommandEffect[] = [{
        kind: 'created' as const,
        reference: `PaymentTransaction/${paymentId}`,
        versionId: '1',
      }]
      const status = this.#applyPaymentOutcome(transaction, input.context, preview, outcome, effects)
      return {
        data: {
          amountFen: preview.amount_fen,
          outcome,
          paymentId,
          remainingFen: this.#remainingPaymentFen(input.context, preview),
          status,
        },
        effects,
      }
    })
  }

  recoverPayment(input: {
    context: ActorContext
    expectedPaymentVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    paymentId: string
  }): CommandResponse<z.infer<typeof paymentResponseSchema.shape.data>> {
    return this.#commands.execute({
      context: input.context,
      dataSchema: paymentResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { paymentId: input.paymentId, expectedPaymentVersion: input.expectedPaymentVersion },
      operation: 'payment.recover',
      authorize: () => {
        this.#assertCashier(input.context)
        const txScope = this.#repository.findCollectionTransactionScope(input.context, input.paymentId)
        if (txScope !== undefined) {
          const subjectKind = 'ownerKind' in txScope && txScope.ownerKind === 'inpatient' ? 'inpatient' : 'outpatient'
          const subjectId = 'ownerId' in txScope ? txScope.ownerId : txScope.allocatedCaseId
          const patientId = 'patientId' in txScope ? txScope.patientId : undefined
          this.#contextPort.assertSubjectAccess?.(
            input.context,
            { subjectKind, subjectId, ...(patientId === undefined ? {} : { patientId }) },
            'write',
          )
        }
      },
    }, transaction => {
      this.#assertCashier(input.context)
      const attempt = this.#ledger.attempt(input.context, input.paymentId)
      if (attempt === undefined || attempt.allocations.length !== 1) {
        throw new BillingError('WORKFLOW_CONFLICT', '请使用合并收款恢复入口查询原多费用交易')
      }
      const chargeItemId = attempt.allocations[0]!.chargeItemId
      const preview = this.#readPaymentPreview(input.context, attempt.previewId)
      if (preview === undefined || attempt.version !== input.expectedPaymentVersion) {
        throw new BillingError('WORKFLOW_CONFLICT', 'The original payment version has changed; refresh the bill')
      }
      this.#contextPort.assertSubjectAccess?.(
        input.context,
        { subjectKind: 'outpatient', subjectId: preview.case_id, patientId: preview.patient_id },
        'write',
      )
      this.#assertExpectedVersions(input.expectedVersions, [`ChargeItem/${chargeItemId}`])
      if (attempt.outcome === 'ambiguous' && preview.charge_status !== 'ambiguous') {
        throw new BillingError('WORKFLOW_CONFLICT', 'The original receivable is no longer recoverable')
      }
      if (attempt.outcome === 'ambiguous') this.#assertCollectionWorkflow(input.context, preview.category, preview)
      const recovered = this.#collections.recover(
        input.context,
        input.paymentId,
        input.expectedPaymentVersion,
        this.#contextPort.virtualTime(input.context),
      )
      if (!recovered.changed) {
        return {
          data: {
            amountFen: attempt.amountFen,
            outcome: recovered.payment.outcome,
            paymentId: input.paymentId,
            remainingFen: this.#remainingPaymentFen(input.context, preview),
            status: preview.case_status,
          },
          effects: [],
        }
      }
      const effects: CommandEffect[] = [{ kind: 'created', reference: `PaymentResolution/${input.paymentId}`, versionId: '1' }]
      const status = this.#applyPaymentOutcome(transaction, input.context, preview, recovered.payment.outcome, effects)
      return {
        data: {
          amountFen: attempt.amountFen,
          outcome: recovered.payment.outcome,
          paymentId: input.paymentId,
          remainingFen: this.#remainingPaymentFen(input.context, preview),
          status,
        },
        effects,
      }
    })
  }

  #remainingPaymentFen(context: ActorContext, charge: { charge_item_id: string; current_amount_fen: number }): number {
    return Math.max(
      0,
      charge.current_amount_fen
        - this.#ledger.balance(context, charge.charge_item_id).paidFen
        - this.#getInsurance().coverage(context, `ChargeItem/${charge.charge_item_id}`),
    )
  }

  #assertCollectionWorkflow(
    context: ActorContext,
    category: PaymentCategory,
    charge: {
      readonly charge_item_id: string
      readonly case_status: string
      readonly encounter_id: string
      readonly prescription_status: string | null
      readonly withdrawn: boolean
    },
  ): void {
    const investigation = this.#outpatientBilling.readByCharge(context, charge.charge_item_id)
    if (investigation !== undefined) {
      if (investigation.billing.status === 'cancelled') {
        throw new BillingError('WORKFLOW_CONFLICT', '原检查已取消，不能再次收款')
      }
      return
    }
    const compensated = this.#getInsurance().hadCompensation(context, `ChargeItem/${charge.charge_item_id}`)
    if ((category === 'laboratory' && charge.case_status !== 'awaiting-lab-payment' && !compensated)
      || (category === 'medication' && ((charge.prescription_status !== 'signed' && !compensated) || charge.withdrawn))
      || category === 'imaging' || category === 'pathology' || category === 'examination') {
      throw new BillingError('WORKFLOW_CONFLICT', 'The clinical workflow is not ready for this payment')
    }
  }

  #applyPaymentOutcome(
    transaction: CommandTransaction,
    context: ActorContext,
    charge: ResolvedPaymentOutcomeTarget,
    outcome: 'ambiguous' | 'declined' | 'success',
    effects: CommandEffect[],
  ): string {
    const balance = this.#ledger.balance(context, charge.charge_item_id)
    const fullyPaid = outcome === 'success' && balance.unresolved === 0
      && balance.paidFen + this.#getInsurance().coverage(context, `ChargeItem/${charge.charge_item_id}`) === charge.current_amount_fen
    const chargeItem = transaction.fhir.read(context, 'ChargeItem', charge.charge_item_id)
    const updated = transaction.fhir.update(
      context,
      { ...chargeItem, status: fullyPaid ? 'billed' : 'billable' },
      chargeItem.meta?.versionId ?? '1',
    )
    effects.push({
      kind: 'updated',
      reference: `ChargeItem/${charge.charge_item_id}`,
      versionId: updated.meta?.versionId ?? String(charge.charge_version + 1),
    })
    this.#repository.updateChargeRecordStatusAndBumpVersion(
      context,
      charge.charge_id,
      fullyPaid ? 'paid' : outcome === 'success' ? 'billable' : outcome,
    )
    if (this.#outpatientBilling.enqueueIfPaid(transaction, context, charge.charge_item_id)) {
      return charge.case_status
    }
    if (!fullyPaid) return charge.case_status
    if (charge.category === 'laboratory' && charge.case_status !== 'awaiting-lab-payment') return charge.case_status
    const medicationEncounterCompleted = charge.category === 'medication'
      ? this.#fhir.read(context, 'Encounter', charge.encounter_id).status === 'completed'
      : true
    if (
      charge.category === 'medication'
      && (charge.prescription_status === 'paid' || charge.prescription_status === 'dispensed')
    ) {
      return medicationEncounterCompleted ? 'awaiting-dispense' : charge.case_status
    }
    const hookNextStatus = charge.category === 'laboratory' ? 'awaiting-lis' : 'awaiting-dispense'
    const returnedStatus = charge.category === 'laboratory'
      ? 'awaiting-lis'
      : medicationEncounterCompleted
        ? 'awaiting-dispense'
        : charge.case_status
    const now = this.#contextPort.virtualTime(context)
    transaction.publishHook(BILLING_OUTPATIENT_PAYMENT_SETTLED_HOOK, {
      context,
      caseId: charge.case_id,
      category: charge.category === 'laboratory' ? 'laboratory' : 'medication',
      nextStatus: hookNextStatus,
      updatedAt: now,
      prescriptionId: charge.category === 'medication' ? charge.prescription_id : null,
      chargeItemId: charge.charge_item_id,
    })
    if (charge.category === 'laboratory') {
      transaction.enqueue({
        dedupKey: `lis:${charge.service_request_id}`,
        kind: 'lis.process-order',
        payload: {
          caseId: charge.case_id,
          encounterId: charge.encounter_id,
          patientId: charge.patient_id,
          serviceRequestId: charge.service_request_id,
        },
      })
    } else {
      transaction.enqueue({
        dedupKey: `pharmacy:${charge.prescription_id}`,
        kind: 'pharmacy.ready',
        payload: {
          caseId: charge.case_id,
          prescriptionId: charge.prescription_id,
        },
      })
    }
    return returnedStatus
  }
}
