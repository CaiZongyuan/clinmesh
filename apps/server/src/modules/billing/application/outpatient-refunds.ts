import { createHmac } from 'node:crypto'
import { paymentTendersSchema } from '@clinmesh/contracts/his'
import {
  chargeAdjustmentInputSchema,
  chargeAdjustmentResponseSchema,
  refundAllocationPreviewInputSchema,
  refundCaseSchema,
  refundConfirmInputSchema,
  refundPreviewInputSchema,
  refundPreviewResponseSchema,
  refundRecoverInputSchema,
  refundResponseSchema,
} from '@clinmesh/contracts/refunds'
import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'
import {
  WorkspaceContextError,
  WorkspaceRepository,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
  type FhirRepository,
} from '../../../kernel/index.ts'
import type { BillingRepository } from '../infra/billing-repository.ts'
import {
  BillingError,
  type BillingContextPort,
  type BillingOutpatientContextPort,
} from '../ports.ts'
import { readOutpatientInsuranceAllocationsFromRepository } from './outpatient-insurance.ts'
import type { OutpatientInvestigationBilling } from './outpatient-investigation-billing.ts'
import type { PaymentCollection } from './payment-collection.ts'
import type { PaymentLedger } from './payment-ledger.ts'
import type { RefundLedger } from './refund-ledger.ts'

export interface OutpatientRefundsOptions {
  readonly repository: BillingRepository
  readonly contextPort: BillingContextPort
  readonly outpatientContext: BillingOutpatientContextPort
  readonly fhir: FhirRepository
  readonly commands: CommandExecutor
  readonly ledger: RefundLedger
  readonly payments: PaymentLedger
  readonly collections: PaymentCollection
  readonly investigationBilling: OutpatientInvestigationBilling
  readonly now: () => Date
  readonly virtualTime: (context: ActorContext) => string
  readonly tokenSecret: string
  readonly onFundsChanged?: (context: ActorContext) => CommandEffect[]
}

export class OutpatientRefunds {
  readonly ledger: RefundLedger
  readonly #repository: BillingRepository
  readonly #contextPort: BillingContextPort
  readonly #outpatientContext: BillingOutpatientContextPort
  readonly #fhir: FhirRepository
  readonly #commands: CommandExecutor
  readonly #payments: PaymentLedger
  readonly #collections: PaymentCollection
  readonly #investigationBilling: OutpatientInvestigationBilling
  readonly #workspaces: WorkspaceRepository
  readonly #now: () => Date
  readonly #virtualTime: (context: ActorContext) => string
  readonly #tokenSecret: string
  readonly #onFundsChanged: ((context: ActorContext) => CommandEffect[]) | undefined

  constructor(options: OutpatientRefundsOptions) {
    this.ledger = options.ledger
    this.#repository = options.repository
    this.#contextPort = options.contextPort
    this.#outpatientContext = options.outpatientContext
    this.#fhir = options.fhir
    this.#commands = options.commands
    this.#payments = options.payments
    this.#collections = options.collections
    this.#investigationBilling = options.investigationBilling
    this.#workspaces = new WorkspaceRepository(options.repository.database)
    this.#now = options.now
    this.#virtualTime = options.virtualTime
    this.#tokenSecret = options.tokenSecret
    this.#onFundsChanged = options.onFundsChanged
  }

  #authorize(context: ActorContext): void {
    if (context.roleCode !== 'cashier') {
      throw new BillingError('ROLE_NOT_ALLOWED', '仅收费员可办理费用更正和退款', 403)
    }
  }

  #authorizeRecovery(context: ActorContext): void {
    this.#authorize(context)
    const runStatus = this.#contextPort.readScenarioRunStatus(context)
    if (runStatus === 'closed' || (runStatus === 'completed' && context.agentGrantId !== undefined)) {
      throw new WorkspaceContextError('The Scenario Run does not permit recovery of the original refund')
    }
  }

  #charge(context: ActorContext, chargeItemId: string, caseId?: string) {
    const row = this.#repository.findChargeRecordByItemId(context, chargeItemId)
    if (row === undefined) {
      throw new BillingError('WORKFLOW_CONFLICT', '原费用不可办理此退款')
    }
    const caseBinding = this.#outpatientContext.readCaseBinding(context, row.case_id)
    if (caseBinding === undefined || (caseId !== undefined && row.case_id !== caseId) || row.category === 'registration') {
      throw new BillingError('WORKFLOW_CONFLICT', '原费用不可办理此退款')
    }
    return { ...row, case_status: caseBinding.status, patient_id: caseBinding.patientId }
  }

  #resolvePaymentCaseId(context: ActorContext, paymentId: string, chargeItemId?: string): string | undefined {
    const targetChargeItemId = chargeItemId ?? this.#payments.attempt(context, paymentId)?.allocations[0]?.chargeItemId
    if (targetChargeItemId === undefined) return undefined
    return this.#repository.findChargeRecordByItemId(context, targetChargeItemId)?.case_id
  }

  adjustmentFen(context: ActorContext, chargeItemId: string): number {
    return this.#repository.sumFinancialChargeAdjustments(context, chargeItemId)
  }

  #source(context: ActorContext, paymentId: string) {
    const attempt = this.#payments.attempt(context, paymentId)
    if (attempt === undefined || attempt.outcome !== 'success' || attempt.amountFen === 0) {
      throw new BillingError('WORKFLOW_CONFLICT', '退款必须关联已确定成功且有余额的原交易')
    }
    const tenders = paymentTendersSchema.parse(this.#collections.tenders(context, paymentId))
    return {
      attempt,
      source: { kind: 'outpatient-payment' as const, id: paymentId, amountFen: attempt.amountFen, tenders },
    }
  }

  #allowance(context: ActorContext, chargeItemId: string): number {
    const basis = this.ledger.basisBalance(context, `outpatient-charge:${chargeItemId}`)
    return Math.max(0, this.adjustmentFen(context, chargeItemId) - basis.refundedFen - basis.reservedFen)
  }

  read(context: ActorContext, caseId: string) {
    let result: z.infer<typeof refundCaseSchema>
    try {
      result = this.#statement(context, caseId)
    } catch (error) {
      try { this.#commands.auditRead(context, 'billing.refunds.get', { caseId }, 'failed') }
      catch { /* Preserve the original read rejection if its audit cannot be stored. */ }
      throw error
    }
    this.#commands.auditRead(context, 'billing.refunds.get', { caseId }, 'success')
    return result
  }

  #statement(context: ActorContext, caseId: string) {
    this.#authorize(context)
    this.#workspaces.assertCurrent(context, context.scenarioRunId)
    const caseBinding = this.#outpatientContext.readCaseBinding(context, caseId)
    if (caseBinding === undefined) {
      throw new BillingError('WORKFLOW_CONFLICT', '收费病例不存在')
    }
    this.#contextPort.assertSubjectAccess?.(
      context,
      { subjectKind: 'outpatient', subjectId: caseId, patientId: caseBinding.patientId },
      'read',
    )
    const adjustments = this.#repository.listFinancialChargeAdjustmentsForCase(context, caseId)
    const sources = this.#repository.listSuccessfulOutpatientPaymentIds(context, caseId).map(paymentId => {
      const { source, attempt } = this.#source(context, paymentId)
      const balance = this.ledger.balance(context, source)
      const allocations = attempt.allocations.map(allocation => {
        const used = this.ledger.sourceBasisBalance(context, source, `outpatient-charge:${allocation.chargeItemId}`)
        return {
          ...allocation,
          ...used,
          refundableFen: Math.min(
            balance.refundableFen,
            Math.max(0, allocation.amountFen - used.refundedFen - used.reservedFen),
            this.#allowance(context, allocation.chargeItemId),
          ),
        }
      })
      const refundableFen = Math.min(balance.refundableFen, allocations.reduce((sum, item) => sum + item.refundableFen, 0))
      return allocations.length === 1
        ? { sourceId: paymentId, ...allocations[0]!, ...balance, refundableFen }
        : { kind: 'multi-charge' as const, sourceId: paymentId, amountFen: source.amountFen, ...balance, refundableFen, allocations }
    })
    const refunds = this.ledger.attempts(context, 'outpatient', caseId)
    return refundCaseSchema.parse({
      caseId,
      adjustments,
      sources,
      refunds,
      adjustedFen: adjustments.reduce((sum, item) => sum + item.amountFen, 0),
      refundedFen: sources.reduce((sum, item) => sum + item.refundedFen, 0),
      reservedFen: sources.reduce((sum, item) => sum + item.reservedFen, 0),
    })
  }

  adjust(
    context: ActorContext,
    caseId: string,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ) {
    const input = chargeAdjustmentInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input: { caseId, ...input },
      expectedVersions,
      idempotencyKey,
      operation: 'billing.charge.adjust',
      dataSchema: chargeAdjustmentResponseSchema.shape.data,
      authorize: () => {
        this.#authorize(context)
        const caseBinding = this.#outpatientContext.readCaseBinding(context, caseId)
        if (caseBinding !== undefined) {
          this.#contextPort.assertSubjectAccess?.(
            context,
            { subjectKind: 'outpatient', subjectId: caseId, patientId: caseBinding.patientId },
            'write',
          )
        }
      },
    }, () => {
      const charge = this.#charge(context, input.chargeItemId, caseId)
      this.#contextPort.assertSubjectAccess?.(
        context,
        { subjectKind: 'outpatient', subjectId: charge.case_id, patientId: charge.patient_id },
        'write',
      )
      this.#expectedCharge(expectedVersions, input.chargeItemId)
      const investigation = this.#investigationBilling.readByCharge(context, input.chargeItemId)
      if (investigation !== undefined && investigation.billing.releasedAt === undefined && investigation.billing.status !== 'cancelled') {
        throw new BillingError('WORKFLOW_CONFLICT', '首次放行前不能冲减原检查费用，请负责医生取消后按正确价格重新开立')
      }
      if (readOutpatientInsuranceAllocationsFromRepository(this.#repository, context, caseId).has(`ChargeItem/${input.chargeItemId}`)) {
        throw new BillingError('WORKFLOW_CONFLICT', '请先撤销本费用的有效医保待遇，再办理费用冲减')
      }
      if (input.amountFen > charge.total_fen - this.adjustmentFen(context, input.chargeItemId)) {
        throw new BillingError('WORKFLOW_CONFLICT', '冲减超过原费用剩余金额')
      }
      if (this.#payments.balance(context, input.chargeItemId).unresolved > 0) {
        throw new BillingError('WORKFLOW_CONFLICT', '请先查明原收款或退款结果')
      }
      const id = uuidv7()
      const now = this.#virtualTime(context)
      this.#repository.insertFinancialChargeAdjustment(context, {
        adjustmentId: id,
        chargeItemId: input.chargeItemId,
        amountFen: input.amountFen,
        reason: input.reason,
        metadataJson: JSON.stringify({
          sourceReference: charge.source_reference,
          caseStatus: charge.case_status,
          chargeStatus: charge.status,
        }),
        createdAt: now,
      })
      const item = this.#fhir.read(context, 'ChargeItem', input.chargeItemId)
      const updated = this.#fhir.update(context, {
        ...item,
        note: [
          ...(Array.isArray(item.note) ? item.note : []),
          { text: `Financial adjustment ${id}: -${input.amountFen} fen; ${input.reason}` },
        ],
      }, String(charge.version))
      this.#repository.incrementChargeRecordVersion(context, input.chargeItemId)
      return {
        data: { adjustmentId: id, chargeItemId: input.chargeItemId, adjustedFen: input.amountFen, chargeVersion: charge.version + 1 },
        effects: [
          { kind: 'created' as const, reference: `ChargeAdjustment/${id}`, versionId: '1' },
          { kind: 'updated' as const, reference: `ChargeItem/${input.chargeItemId}`, versionId: updated.meta!.versionId! },
        ],
      }
    })
  }

  #expectedCharge(expectedVersions: Record<string, string>, chargeItemId: string): void {
    if (Object.keys(expectedVersions).length !== 1 || expectedVersions[`ChargeItem/${chargeItemId}`] === undefined) {
      throw new BillingError('WORKFLOW_CONFLICT', '必须仅提供所选原费用版本')
    }
  }

  #hash(value: string): string {
    return createHmac('sha256', this.#tokenSecret).update(value).digest('hex')
  }

  #contextHash(context: ActorContext): string {
    return this.#hash(JSON.stringify(context))
  }

  #validate(
    context: ActorContext,
    paymentId: string,
    chargeItemId: string,
    amountFen: number,
    version: number,
    expectedVersions: Record<string, string>,
  ) {
    const value = this.#source(context, paymentId)
    const allocation = value.attempt.allocations.find(item => item.chargeItemId === chargeItemId)
    if (allocation === undefined) {
      throw new BillingError('WORKFLOW_CONFLICT', '所选费用不属于原款分配')
    }
    const charge = this.#charge(context, chargeItemId)
    this.#contextPort.assertSubjectAccess?.(
      context,
      { subjectKind: 'outpatient', subjectId: charge.case_id, patientId: charge.patient_id },
      'write',
    )
    this.#expectedCharge(expectedVersions, chargeItemId)
    if (this.#payments.balance(context, chargeItemId).unresolved > 0) {
      throw new BillingError('WORKFLOW_CONFLICT', '请先查明该费用的原收款或退款结果')
    }
    const balance = this.ledger.balance(context, value.source)
    const used = this.ledger.sourceBasisBalance(context, value.source, `outpatient-charge:${chargeItemId}`)
    const refundableFen = Math.min(
      balance.refundableFen,
      allocation.amountFen - used.refundedFen - used.reservedFen,
      this.#allowance(context, chargeItemId),
    )
    if (balance.version !== version || balance.reservedFen > 0 || amountFen > refundableFen) {
      throw new BillingError('WORKFLOW_CONFLICT', '原交易余额或费用更正依据已变化，请重新预览')
    }
    return { ...value, charge, chargeItemId, balance, refundableFen }
  }

  preview(context: ActorContext, raw: unknown, expectedVersions: Record<string, string>, idempotencyKey: string) {
    const input = refundPreviewInputSchema.parse(raw)
    return this.#preview(context, input, expectedVersions, idempotencyKey, 'refund.preview')
  }

  previewAllocation(context: ActorContext, raw: unknown, expectedVersions: Record<string, string>, idempotencyKey: string) {
    const input = refundAllocationPreviewInputSchema.parse(raw)
    return this.#preview(context, input, expectedVersions, idempotencyKey, 'refund.allocation.preview')
  }

  #preview(
    context: ActorContext,
    input: z.infer<typeof refundPreviewInputSchema> & { chargeItemId?: string },
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
    operation: 'refund.preview' | 'refund.allocation.preview',
  ) {
    return this.#commands.execute({
      context,
      input,
      expectedVersions,
      idempotencyKey,
      operation,
      dataSchema: refundPreviewResponseSchema.shape.data,
      authorize: () => {
        this.#authorize(context)
        const resolvedCaseId = this.#resolvePaymentCaseId(context, input.paymentId, input.chargeItemId)
        if (resolvedCaseId !== undefined) {
          this.#contextPort.assertSubjectAccess?.(
            context,
            { subjectKind: 'outpatient', subjectId: resolvedCaseId },
            'write',
          )
        }
      },
    }, () => {
      const original = this.#source(context, input.paymentId)
      if (input.chargeItemId === undefined && original.attempt.allocations.length !== 1) {
        throw new BillingError('WORKFLOW_CONFLICT', '多费用原款必须明确选择原收款项目')
      }
      const chargeItemId = input.chargeItemId ?? original.attempt.allocations[0]!.chargeItemId
      const value = this.#validate(context, input.paymentId, chargeItemId, input.amountFen, input.expectedSourceVersion, expectedVersions)
      const previewId = uuidv7()
      const commitToken = `${previewId}.${this.#hash(previewId)}`
      const expiresAt = new Date(this.#now().getTime() + 300_000).toISOString()
      this.#repository.insertOutpatientRefundPreview(context, {
        previewId,
        paymentId: input.paymentId,
        chargeItemId,
        amountFen: input.amountFen,
        sourceVersion: input.expectedSourceVersion,
        chargeVersion: value.charge.version,
        simulatorRule: input.simulatorRule,
        actorContextHash: this.#contextHash(context),
        tokenHash: this.#hash(commitToken),
        expiresAt,
      })
      return {
        data: {
          previewId,
          commitToken,
          sourceId: input.paymentId,
          chargeItemId,
          amountFen: input.amountFen,
          refundableFen: value.refundableFen,
          expectedSourceVersion: input.expectedSourceVersion,
          expectedOutcome: input.simulatorRule.startsWith('ambiguous')
            ? 'ambiguous' as const
            : input.simulatorRule === 'decline'
              ? 'declined' as const
              : 'success' as const,
          expiresAt,
        },
        effects: [{ kind: 'created' as const, reference: `RefundPreview/${previewId}`, versionId: '1' }],
      }
    })
  }

  confirm(
    context: ActorContext,
    previewId: string,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ) {
    const input = refundConfirmInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input: { previewId, ...input },
      expectedVersions,
      idempotencyKey,
      operation: 'refund.confirm',
      dataSchema: refundResponseSchema.shape.data,
      authorize: () => {
        this.#authorize(context)
        const preview = this.#repository.findOutpatientRefundPreview(context, previewId)
        if (preview !== undefined) {
          const resolvedCaseId = this.#resolvePaymentCaseId(context, preview.payment_id, preview.charge_item_id)
          if (resolvedCaseId !== undefined) {
            this.#contextPort.assertSubjectAccess?.(
              context,
              { subjectKind: 'outpatient', subjectId: resolvedCaseId },
              'write',
            )
          }
        }
      },
    }, () => {
      const preview = this.#repository.findOutpatientRefundPreview(context, previewId)
      if (
        preview === undefined
        || preview.consumed_at !== null
        || preview.actor_context_hash !== this.#contextHash(context)
        || preview.token_hash !== this.#hash(input.commitToken)
        || Date.parse(preview.expires_at) <= this.#now().getTime()
      ) {
        throw new BillingError('WORKFLOW_CONFLICT', '退款预览失效，请重新预览')
      }
      const value = this.#validate(context, preview.payment_id, preview.charge_item_id, preview.amount_fen, preview.source_version, expectedVersions)
      if (value.charge.version !== preview.charge_version) {
        throw new BillingError('WORKFLOW_CONFLICT', '原费用已变化，请重新预览')
      }
      const now = this.#virtualTime(context)
      const refund = this.ledger.create(context, {
        source: value.source,
        basisId: `outpatient-charge:${value.chargeItemId}`,
        ownerKind: 'outpatient',
        ownerId: value.charge.case_id,
        amountFen: preview.amount_fen,
        simulatorRule: preview.simulator_rule,
        createdAt: now,
      })
      this.#repository.markOutpatientRefundPreviewConsumed(context, previewId, now)
      return {
        data: refund,
        effects: [
          { kind: 'created' as const, reference: `RefundTransaction/${refund.refundId}`, versionId: '1' },
          ...(this.#onFundsChanged?.(context) ?? []),
        ],
      }
    })
  }

  recover(
    context: ActorContext,
    refundId: string,
    raw: unknown,
    expectedVersions: Record<string, string>,
    idempotencyKey: string,
  ) {
    const input = refundRecoverInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      input: { refundId, ...input },
      expectedVersions,
      idempotencyKey,
      operation: 'refund.recover',
      dataSchema: refundResponseSchema.shape.data,
      authorize: () => {
        this.#authorizeRecovery(context)
        const attempt = this.ledger.attempt(context, refundId)
        if (attempt !== undefined && attempt.ownerKind === 'outpatient') {
          this.#contextPort.assertSubjectAccess?.(
            context,
            { subjectKind: 'outpatient', subjectId: attempt.ownerId },
            'write',
          )
        }
      },
    }, () => {
      const attempt = this.ledger.attempt(context, refundId)
      if (attempt === undefined || attempt.ownerKind !== 'outpatient') {
        throw new BillingError('WORKFLOW_CONFLICT', '原退款不存在')
      }
      this.#contextPort.assertSubjectAccess?.(
        context,
        { subjectKind: 'outpatient', subjectId: attempt.ownerId },
        'write',
      )
      const value = this.#source(context, attempt.sourceId)
      const chargeItemId = attempt.basisId.startsWith('outpatient-charge:') ? attempt.basisId.slice('outpatient-charge:'.length) : ''
      if (!value.attempt.allocations.some(item => item.chargeItemId === chargeItemId)) {
        throw new BillingError('WORKFLOW_CONFLICT', '原退款费用不属于原款分配')
      }
      this.#charge(context, chargeItemId, attempt.ownerId)
      this.#expectedCharge(expectedVersions, chargeItemId)
      const refund = this.ledger.recover(context, refundId, input.expectedRefundVersion, this.#virtualTime(context))
      return {
        data: refund,
        effects: [
          ...(refund.version === attempt.version ? [] : [{ kind: 'created' as const, reference: `RefundResolution/${refundId}`, versionId: '1' }]),
          ...(this.#onFundsChanged?.(context) ?? []),
        ],
      }
    })
  }
}
