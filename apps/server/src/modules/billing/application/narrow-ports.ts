import {
  chargeCaptureSubmitInputSchema,
  outboundWriteReceiptLookupInputSchema,
  outboundWriteReceiptLookupResultSchema,
  outboundWriteSubmitResultSchema,
  paymentGatePolicyQueryInputSchema,
  paymentGatePolicyQueryResultSchema,
  type ChargeCapturePort,
  type ChargeCaptureSubmitInput,
  type OutboundWriteReceiptLookupInput,
  type OutboundWriteReceiptLookupResult,
  type OutboundWriteSubmitResult,
  type PaymentGatePolicy,
  type PaymentGatePolicyPort,
  type PaymentGatePolicyQueryInput,
  type PaymentGatePolicyQueryResult,
} from '@clinmesh/contracts/narrow-ports'
import { z } from 'zod'
import { canonicalJsonHash, type RepositoryContext } from '../../../kernel/index.ts'
import type { BillingRepository } from '../infra/billing-repository.ts'

const releasePayloadSchema = z.object({
  chargeItemId: z.string(),
  paidFen: z.number().int().nonnegative().optional(),
}).passthrough()

export interface InternalPaymentGatePolicyProviderOptions {
  readonly isReturnRegistration?: (scope: RepositoryContext, patientId: string, caseId: string, encounterId: string) => boolean
  readonly defaultPolicy?: PaymentGatePolicy | undefined
  readonly billingRepository?: BillingRepository | undefined
  readonly readInvestigationRequestState?: (
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    requestId: string,
  ) => { readonly status: string } | undefined
  readonly now?: (() => Date) | undefined
}

/**
 * Built-in `internal` provider for `payment-gate-policy`.
 * - `external`: hospital billing gates payment externally; passes locally with no local payment status.
 * - `waived`: fee-waived policy; passes locally as exempted.
 * - `required`: checks local billing state fail-closed (never treats missing records as waived;
 *   returns `unconnected` when local billing repository is unavailable).
 */
export function createInternalPaymentGatePolicyProvider(
  options: InternalPaymentGatePolicyProviderOptions = {},
): PaymentGatePolicyPort {
  const defaultPolicy: PaymentGatePolicy = options.defaultPolicy ?? 'required'
  const now = options.now ?? (() => new Date())

  return {
    portKey: 'payment-gate-policy',
    provider: 'internal',
    async evaluatePaymentGate(
      rawInput: PaymentGatePolicyQueryInput,
    ): Promise<PaymentGatePolicyQueryResult> {
      const input = paymentGatePolicyQueryInputSchema.parse(rawInput)
      const retrievedAt = now().toISOString()

      if (input.requestKind === 'registration' && !input.requestId && input.caseId && input.encounterId
        && options.isReturnRegistration?.(input, input.patientId, input.caseId, input.encounterId)) {
        return paymentGatePolicyQueryResultSchema.parse({
          status: 'ready', provider: 'internal', retrievedAt, sourceSystem: 'clinmesh-outpatient',
          data: { policy: 'waived', gateDecision: 'pass', paymentStatus: 'exempted', requiresLocalPayment: false,
            reasonZh: '闭环回诊免收本次挂号费' },
        })
      }

      if (defaultPolicy === 'external') {
        return paymentGatePolicyQueryResultSchema.parse({
          status: 'ready',
          provider: 'internal',
          retrievedAt,
          sourceSystem: 'clinmesh-assembly-policy',
          data: {
            policy: 'external',
            gateDecision: 'pass',
            paymentStatus: 'not-applicable',
            requiresLocalPayment: false,
            reasonZh: '收费门禁策略为 external，由医院外部收费系统把关，本系统直接放行',
          },
        })
      }

      if (defaultPolicy === 'waived') {
        return paymentGatePolicyQueryResultSchema.parse({
          status: 'ready',
          provider: 'internal',
          retrievedAt,
          sourceSystem: 'clinmesh-assembly-policy',
          data: {
            policy: 'waived',
            gateDecision: 'pass',
            paymentStatus: 'exempted',
            requiresLocalPayment: false,
            reasonZh: '收费门禁策略为 waived（免收），直接放行',
          },
        })
      }

      if (options.billingRepository === undefined) {
        return paymentGatePolicyQueryResultSchema.parse({
          status: 'unconnected',
          provider: 'unconnected',
          reason: '收费门禁策略为 required，但内置收费模块未启用且未接入外部收费门禁提供方',
        })
      }

      const scope = { workspaceId: input.workspaceId, epoch: input.epoch }
      if (input.requestId !== undefined) {
        const requestState = options.readInvestigationRequestState?.(scope, input.requestId)
        const investigationRow = options.billingRepository.findInvestigationBilling(scope, input.requestId)
        if (investigationRow !== undefined) {
          const chargeRow = investigationRow.charge_item_id === null
            ? undefined
            : options.billingRepository.findChargeRecordByItemId(scope, investigationRow.charge_item_id)
          const chargeBalance = chargeRow === undefined
            ? undefined
            : options.billingRepository.readOutpatientChargeBalance(scope, chargeRow.charge_item_id)
          const chargeAdjustedOut = chargeRow !== undefined && chargeRow.total_fen > 0 && chargeRow.amount_fen <= 0
          const chargeRefundedOrVoid = chargeRow !== undefined && (
            chargeRow.status === 'refunded'
            || chargeRow.status === 'aborted'
            || chargeAdjustedOut
          )
          if (requestState?.status === 'cancelled' || chargeRefundedOrVoid) {
            const wasPaidOrReleased = investigationRow.released_at !== null
              || chargeRow?.status === 'paid'
              || chargeRow?.status === 'refunded'
              || chargeRefundedOrVoid
            return paymentGatePolicyQueryResultSchema.parse({
              status: 'ready',
              provider: 'internal',
              retrievedAt,
              sourceSystem: 'clinmesh-billing',
              data: {
                policy: 'required',
                gateDecision: 'block',
                paymentStatus: wasPaidOrReleased ? 'refunded' : 'unpaid',
                requiresLocalPayment: true,
                ...(chargeRow !== undefined
                  ? { chargeVersion: String(chargeRow.version) }
                  : investigationRow.charge_version === null
                    ? {}
                    : { chargeVersion: String(investigationRow.charge_version) }),
                reasonZh: requestState?.status === 'cancelled'
                  ? '关联检查申请已取消，历史放行许可失效，拒绝放行'
                  : '关联费用已冲减、退费或作废，拒绝放行',
              },
            })
          }

          if (chargeRow !== undefined && (chargeRow.status === 'ambiguous' || chargeRow.status === 'declined' || (chargeBalance?.unresolved ?? 0) > 0)) {
            return paymentGatePolicyQueryResultSchema.parse({
              status: 'ready',
              provider: 'internal',
              retrievedAt,
              sourceSystem: 'clinmesh-billing',
              data: {
                policy: 'required',
                gateDecision: 'block',
                paymentStatus: 'unpaid',
                requiresLocalPayment: true,
                chargeVersion: String(chargeRow.version),
                reasonZh: '关联费用处于未明或拒付状态，拒绝放行',
              },
            })
          }

          if (investigationRow.payment_policy === 'external-v1') {
            return paymentGatePolicyQueryResultSchema.parse({
              status: 'ready',
              provider: 'internal',
              retrievedAt,
              sourceSystem: 'clinmesh-billing',
              data: {
                policy: 'external',
                gateDecision: 'pass',
                paymentStatus: 'not-applicable',
                requiresLocalPayment: false,
                reasonZh: '门诊检查按 external-v1 策略由院外把关，本系统直接放行',
              },
            })
          }

          if (investigationRow.payment_policy === 'waived-v1') {
            return paymentGatePolicyQueryResultSchema.parse({
              status: 'ready',
              provider: 'internal',
              retrievedAt,
              sourceSystem: 'clinmesh-billing',
              data: {
                policy: 'waived',
                gateDecision: 'pass',
                paymentStatus: 'exempted',
                requiresLocalPayment: false,
                reasonZh: '门诊检查按 waived-v1 策略免收放行',
              },
            })
          }

          if (investigationRow.payment_policy === 'legacy-unbilled') {
            return paymentGatePolicyQueryResultSchema.parse({
              status: 'ready',
              provider: 'internal',
              retrievedAt,
              sourceSystem: 'clinmesh-billing',
              data: {
                policy: 'required',
                gateDecision: 'pass',
                paymentStatus: 'exempted',
                requiresLocalPayment: false,
                reasonZh: '历史免计费检查策略，允许放行',
              },
            })
          }

          if (investigationRow.released_at !== null && investigationRow.release_json !== null) {
            let releaseValid = false
            let releaseRefunded = false
            try {
              const parsedRelease = releasePayloadSchema.safeParse(JSON.parse(investigationRow.release_json))
              if (parsedRelease.success && parsedRelease.data.chargeItemId === investigationRow.charge_item_id) {
                if (
                  parsedRelease.data.paidFen !== undefined
                  && parsedRelease.data.paidFen > 0
                  && chargeBalance !== undefined
                  && chargeBalance.paidFen < parsedRelease.data.paidFen
                ) {
                  releaseRefunded = true
                } else {
                  releaseValid = true
                }
              }
            } catch {
              releaseValid = false
            }
            if (releaseRefunded) {
              return paymentGatePolicyQueryResultSchema.parse({
                status: 'ready',
                provider: 'internal',
                retrievedAt,
                sourceSystem: 'clinmesh-billing',
                data: {
                  policy: 'required',
                  gateDecision: 'block',
                  paymentStatus: 'refunded',
                  requiresLocalPayment: true,
                  ...(chargeRow !== undefined
                    ? { chargeVersion: String(chargeRow.version) }
                    : investigationRow.charge_version === null
                      ? {}
                      : { chargeVersion: String(investigationRow.charge_version) }),
                  reasonZh: '关联费用放行后已发生退费，原放行许可失效，拒绝放行',
                },
              })
            }
            if (releaseValid) {
              return paymentGatePolicyQueryResultSchema.parse({
                status: 'ready',
                provider: 'internal',
                retrievedAt,
                sourceSystem: 'clinmesh-billing',
                data: {
                  policy: 'required',
                  gateDecision: 'pass',
                  paymentStatus: 'paid',
                  requiresLocalPayment: true,
                  ...(chargeRow !== undefined
                    ? { chargeVersion: String(chargeRow.version) }
                    : investigationRow.charge_version === null
                      ? {}
                      : { chargeVersion: String(investigationRow.charge_version) }),
                  reasonZh: '内置收费已完成结算放行',
                },
              })
            }
          }

          if (chargeRow !== undefined && (chargeRow.status === 'paid' || chargeRow.status === 'billed')) {
            return paymentGatePolicyQueryResultSchema.parse({
              status: 'ready',
              provider: 'internal',
              retrievedAt,
              sourceSystem: 'clinmesh-billing',
              data: {
                policy: 'required',
                gateDecision: 'pass',
                paymentStatus: 'paid',
                requiresLocalPayment: true,
                chargeVersion: String(chargeRow.version),
                reasonZh: '关联费用记录已缴费，允许放行',
              },
            })
          }
        }
      }

      return paymentGatePolicyQueryResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        retrievedAt,
        sourceSystem: 'clinmesh-billing',
        data: {
          policy: 'required',
          gateDecision: 'block',
          paymentStatus: 'unpaid',
          requiresLocalPayment: true,
          reasonZh: '收费门禁策略为 required，尚未核验到已缴费记录（fail-closed 拦截）',
        },
      })
    },
  }
}

export interface InternalChargeCaptureProviderOptions {
  /**
   * Default `false`: `charge-capture` MUST send nothing by default unless
   * explicitly enabled by deployment configuration.
   */
  readonly enabled?: boolean | undefined
  readonly now?: (() => Date) | undefined
}

interface StoredInternalChargeReceipt {
  readonly payloadHash: string
  readonly externalReceiptId: string
  readonly recordedAt: string
}

/**
 * Built-in `internal` provider for `charge-capture`.
 * Sends NOTHING by default (`enabled = false`); when explicitly enabled, tracks
 * submissions idempotently by deterministic `idempotencyKey` and supports
 * receipt lookup by the original key.
 */
export function createInternalChargeCaptureProvider(
  options: InternalChargeCaptureProviderOptions = {},
): ChargeCapturePort {
  const enabled = options.enabled === true
  const now = options.now ?? (() => new Date())
  const receipts = new Map<string, StoredInternalChargeReceipt>()
  let sequence = 0

  return {
    portKey: 'charge-capture',
    provider: 'internal',
    isEmissionEnabled(): boolean {
      return enabled
    },
    async submitCharge(rawInput: ChargeCaptureSubmitInput): Promise<OutboundWriteSubmitResult> {
      const input = chargeCaptureSubmitInputSchema.parse(rawInput)
      if (!enabled) {
        return outboundWriteSubmitResultSchema.parse({
          status: 'unsupported',
          provider: 'internal',
          idempotencyKey: input.idempotencyKey,
          reason: 'charge-capture 默认不发送计费事件，需显式开启后方可执行出站计费',
          reconciliationState: 'none',
        })
      }

      const payloadHash = canonicalJsonHash({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        patientId: input.patientId,
        encounterId: input.encounterId,
        action: input.action,
        originalChargeId: input.originalChargeId ?? null,
        items: input.items,
      })
      const existing = receipts.get(input.idempotencyKey)
      if (existing !== undefined) {
        if (existing.payloadHash !== payloadHash) {
          return outboundWriteSubmitResultSchema.parse({
            status: 'rejected',
            provider: 'internal',
            idempotencyKey: input.idempotencyKey,
            rejectionCode: 'IDEMPOTENCY_KEY_CONFLICT',
            reason: '同一幂等键已绑定不同的计费载荷，禁止覆盖重发',
            retryable: false,
            reconciliationState: 'none',
          })
        }
        return outboundWriteSubmitResultSchema.parse({
          status: 'submitted',
          provider: 'internal',
          idempotencyKey: input.idempotencyKey,
          externalReceiptId: existing.externalReceiptId,
          acceptedAt: existing.recordedAt,
          externalStatus: 'recorded-internal',
          reconciliationState: 'none',
          replayed: true,
        })
      }

      sequence += 1
      const recordedAt = now().toISOString()
      const externalReceiptId = `internal-charge-receipt-${sequence}`
      receipts.set(input.idempotencyKey, {
        payloadHash,
        externalReceiptId,
        recordedAt,
      })
      return outboundWriteSubmitResultSchema.parse({
        status: 'submitted',
        provider: 'internal',
        idempotencyKey: input.idempotencyKey,
        externalReceiptId,
        acceptedAt: recordedAt,
        externalStatus: 'recorded-internal',
        reconciliationState: 'none',
      })
    },
    async lookupReceipt(
      rawInput: OutboundWriteReceiptLookupInput,
    ): Promise<OutboundWriteReceiptLookupResult> {
      const input = outboundWriteReceiptLookupInputSchema.parse(rawInput)
      if (!enabled) {
        return outboundWriteReceiptLookupResultSchema.parse({
          status: 'not-found',
          provider: 'internal',
          idempotencyKey: input.idempotencyKey,
          reason: 'charge-capture 默认未启用发送，无计费回执',
        })
      }
      const existing = receipts.get(input.idempotencyKey)
      if (existing === undefined) {
        return outboundWriteReceiptLookupResultSchema.parse({
          status: 'not-found',
          provider: 'internal',
          idempotencyKey: input.idempotencyKey,
        })
      }
      return outboundWriteReceiptLookupResultSchema.parse({
        status: 'found',
        provider: 'internal',
        idempotencyKey: input.idempotencyKey,
        submitStatus: 'submitted',
        externalReceiptId: existing.externalReceiptId,
        recordedAt: existing.recordedAt,
        reconciliationState: 'reconciled',
      })
    },
  }
}
