import { AsyncLocalStorage } from 'node:async_hooks'
import type {
  LaboratoryServiceSnapshot,
  OutpatientInvestigationPrice,
} from '@clinmesh/contracts/his'
import type {
  PaymentGatePolicy,
  PaymentGatePolicyPort,
} from '@clinmesh/contracts/narrow-ports'
import type {
  ActorContext,
  CapabilityScope,
  ClinicalRequestContextRepository,
  CommandEffect,
  CommandTransaction,
  RepositoryContext,
} from '../../../kernel/index.ts'
import type {
  BillingInvestigationPort,
  InvestigationCategory,
  OutpatientInvestigationBillingView,
} from '../../billing/ports.ts'
import type { DiagnosticsRepository } from '../infra/diagnostics-repository.ts'
import { DiagnosticsError } from '../ports.ts'

interface EvaluatedPaymentGateDecision {
  readonly allowed: boolean
  readonly policy: PaymentGatePolicy
  readonly reasonZh: string
}

export interface DiagnosticsPaymentGateRunTarget {
  readonly workspaceId: string
  readonly epoch: string
  readonly requestKind: InvestigationCategory
  readonly encounterId?: string | undefined
  readonly requestId?: string | undefined
}

export type DiagnosticsPaymentGateRunner = <T>(
  target: DiagnosticsPaymentGateRunTarget,
  fn: () => T | Promise<T>,
) => Promise<T>

export interface DiagnosticsPaymentGateOptions {
  readonly capabilityScope?: CapabilityScope | undefined
  readonly effectivePaymentGatePolicy: PaymentGatePolicy
  readonly getBilling: () => BillingInvestigationPort | undefined
  readonly getPaymentGatePolicyPort: () => PaymentGatePolicyPort | undefined
  readonly repository: DiagnosticsRepository
  readonly requestContexts: ClinicalRequestContextRepository
}

/**
 * 医技模块收费门禁桥接器：
 * - `billing` 启用时委托给 `BillingInvestigationPort`（`required` 走本地预付费，
 *   `external`/`waived` 由 `billing` 写无收费项放行记录并直接入队受理）；
 * - `billing` 关闭时绝不写收费表，不要求本院门诊价目，也不向 DTO 输出内置缴费状态；
 *   当 `capabilityScope === 'specialist-lite'` 或 `effectivePaymentGatePolicy === 'waived'` 时直接短路放行，
 *   绝不调用外部 `payment-gate-policy` 端口；其余场景经 `payment-gate-policy` 窄端口或装配策略判定放行或 fail-closed 拦截。
 */
export class DiagnosticsPaymentGate implements BillingInvestigationPort {
  readonly #capabilityScope: CapabilityScope
  readonly #effectivePaymentGatePolicy: PaymentGatePolicy
  readonly #getBilling: () => BillingInvestigationPort | undefined
  readonly #getPaymentGatePolicyPort: () => PaymentGatePolicyPort | undefined
  readonly #repository: DiagnosticsRepository
  readonly #requestContexts: ClinicalRequestContextRepository
  readonly #decisionStorage = new AsyncLocalStorage<EvaluatedPaymentGateDecision>()

  constructor(options: DiagnosticsPaymentGateOptions) {
    this.#capabilityScope = options.capabilityScope ?? 'full-hospital'
    this.#effectivePaymentGatePolicy = options.effectivePaymentGatePolicy
    this.#getBilling = options.getBilling
    this.#getPaymentGatePolicyPort = options.getPaymentGatePolicyPort
    this.#repository = options.repository
    this.#requestContexts = options.requestContexts
  }

  get requiresLocalPayment(): boolean {
    return this.#getBilling() !== undefined && this.#effectivePaymentGatePolicy === 'required'
  }

  async runWithEvaluatedGate<T>(
    target: DiagnosticsPaymentGateRunTarget,
    fn: () => T | Promise<T>,
  ): Promise<T> {
    if (this.#getBilling() !== undefined) {
      return await fn()
    }
    const decision = await this.#evaluateAsyncDecision(target)
    return await this.#decisionStorage.run(decision, fn)
  }

  priceForLaboratory(service: LaboratoryServiceSnapshot): OutpatientInvestigationPrice | undefined {
    if (!this.requiresLocalPayment) return undefined
    return this.#getBilling()?.priceForLaboratory(service)
  }

  priceForPublishedLaboratory(item: {
    id: string
    version: number
    priceFen: number
  }): OutpatientInvestigationPrice | undefined {
    if (!this.requiresLocalPayment) return undefined
    return this.#getBilling()?.priceForPublishedLaboratory(item)
  }

  priceForService(
    category: 'imaging' | 'pathology' | 'examination',
    serviceId: string,
  ): OutpatientInvestigationPrice | undefined {
    if (!this.requiresLocalPayment) return undefined
    return this.#getBilling()?.priceForService(category, serviceId)
  }

  issueOutpatientInvestigation(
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
    billing: OutpatientInvestigationBillingView | undefined
    effects: CommandEffect[]
  } {
    const billing = this.#getBilling()
    if (billing !== undefined) {
      return billing.issueOutpatientInvestigation(transaction, context, input)
    }
    const decision = this.#resolveSyncDecision()
    if (decision.allowed) {
      transaction.enqueue({
        dedupKey: `outpatient-investigation:${input.requestId}:accept:${decision.policy}`,
        kind: `${input.category}.accept-request`,
        payload: { requestId: input.requestId },
      })
    }
    return {
      billing: undefined,
      effects: [],
    }
  }

  readOutpatientInvestigation(
    context: ActorContext,
    requestId: string,
  ): OutpatientInvestigationBillingView | undefined {
    return this.#getBilling()?.readOutpatientInvestigation(context, requestId)
  }

  assertAndReleaseOutpatientInvestigation(
    context: ActorContext,
    requestId: string,
    now: string,
  ): void {
    const billing = this.#getBilling()
    if (billing !== undefined) {
      billing.assertAndReleaseOutpatientInvestigation(context, requestId, now)
      return
    }
    if (this.#isInpatientRequest(context, requestId)) return
    const decision = this.#resolveSyncDecision()
    if (!decision.allowed) {
      throw new DiagnosticsError('WORKFLOW_CONFLICT', decision.reasonZh, 409)
    }
  }

  assertReleasedOutpatientInvestigation(context: ActorContext, requestId: string): void {
    const billing = this.#getBilling()
    if (billing !== undefined) {
      billing.assertReleasedOutpatientInvestigation(context, requestId)
      return
    }
    if (this.#isInpatientRequest(context, requestId)) return
    const decision = this.#resolveSyncDecision()
    if (!decision.allowed) {
      throw new DiagnosticsError('WORKFLOW_CONFLICT', decision.reasonZh, 409)
    }
  }

  assertLegacyOutpatientDirectPass(): void {
    if (this.requiresLocalPayment) return
    if (this.#getBilling() !== undefined) return
    const decision = this.#resolveSyncDecision()
    if (!decision.allowed) {
      throw new DiagnosticsError('WORKFLOW_CONFLICT', decision.reasonZh, 409)
    }
  }

  cancelOutpatientInvestigation(
    transaction: CommandTransaction,
    context: ActorContext,
    requestId: string,
    now: string,
    reasonCode: string,
  ): CommandEffect[] {
    return this.#getBilling()?.cancelOutpatientInvestigation(transaction, context, requestId, now, reasonCode) ?? []
  }

  recordLegacyOutpatientLaboratoryCharge(
    context: ActorContext,
    input: {
      chargeId: string
      caseId: string
      accountId: string
      chargeItemId: string
      sourceReference: string
      descriptionZh: string
      descriptionEn: string
      unitPriceFen: number
      totalFen: number
      createdAt: string
      coverageJson: string | null
    },
  ): void {
    this.#getBilling()?.recordLegacyOutpatientLaboratoryCharge(context, input)
  }

  recordInpatientInvestigationCharge(
    transaction: CommandTransaction,
    context: ActorContext,
    input: {
      admissionId: string
      organizationId: string
      kind: 'laboratory' | 'imaging' | 'examination'
      sourceId: string
      serviceDate: string
      amountFen: number
      virtualTime: string
      label: string
      coverageJson?: string | null | undefined
    },
    effects: CommandEffect[],
  ): boolean {
    return this.#getBilling()?.recordInpatientInvestigationCharge(transaction, context, input, effects) ?? false
  }

  #isInpatientRequest(context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>, requestId: string): boolean {
    const admissionId = this.#repository.readInvestigationRequestAdmissionId(context, requestId)
    return admissionId !== undefined && admissionId !== null
  }

  #shouldShortCircuitExternalPaymentGate(): boolean {
    return this.#capabilityScope === 'specialist-lite'
      || this.#effectivePaymentGatePolicy === 'waived'
  }

  #shortCircuitDecision(): EvaluatedPaymentGateDecision {
    if (this.#effectivePaymentGatePolicy === 'waived') {
      return {
        allowed: true,
        policy: 'waived',
        reasonZh: '收费门禁策略为 waived（免收），直接放行',
      }
    }
    return {
      allowed: true,
      policy: 'external',
      reasonZh: '专科轻切面（specialist-lite）不查询外部收费门禁，直接放行',
    }
  }

  #evaluateAssemblyPolicy(): EvaluatedPaymentGateDecision {
    if (this.#effectivePaymentGatePolicy === 'external') {
      return {
        allowed: true,
        policy: 'external',
        reasonZh: '收费门禁策略为 external，由医院外部收费系统把关，本系统直接放行',
      }
    }
    if (this.#effectivePaymentGatePolicy === 'waived') {
      return {
        allowed: true,
        policy: 'waived',
        reasonZh: '收费门禁策略为 waived（免收），直接放行',
      }
    }
    return {
      allowed: false,
      policy: 'required',
      reasonZh: '收费门禁策略为 required，但收费模块未启用且未接入外部收费门禁，拒绝放行',
    }
  }

  #resolveSyncDecision(): EvaluatedPaymentGateDecision {
    const stored = this.#decisionStorage.getStore()
    if (stored !== undefined) return stored
    if (this.#shouldShortCircuitExternalPaymentGate()) {
      return this.#shortCircuitDecision()
    }
    const port = this.#getPaymentGatePolicyPort()
    if (port === undefined || port.provider === 'unconnected') {
      return this.#evaluateAssemblyPolicy()
    }
    return {
      allowed: false,
      policy: 'required',
      reasonZh: '已接入外部收费门禁提供方，但尚未完成门禁评估，按默认拒绝放行',
    }
  }

  async #evaluateAsyncDecision(
    target: DiagnosticsPaymentGateRunTarget,
  ): Promise<EvaluatedPaymentGateDecision> {
    if (this.#shouldShortCircuitExternalPaymentGate()) {
      return this.#shortCircuitDecision()
    }
    const port = this.#getPaymentGatePolicyPort()
    if (port === undefined || port.provider === 'unconnected') {
      return this.#evaluateAssemblyPolicy()
    }
    const scope = { workspaceId: target.workspaceId, epoch: target.epoch }
    let caseId: string | undefined
    let patientId: string | undefined
    let encounterId = target.encounterId

    if (target.requestId !== undefined) {
      if (this.#isInpatientRequest(scope, target.requestId)) {
        return { allowed: true, policy: 'external', reasonZh: '住院医技不走门诊收费门禁' }
      }
      const reqScope = this.#repository.findRequestScopeByRequestId(scope, target.requestId)
      if (reqScope !== undefined) {
        caseId = reqScope.caseId
        const owner = this.#requestContexts.findByCaseId(scope, reqScope.caseId)
        if (owner !== undefined) {
          patientId = owner.patient_id
          encounterId = owner.encounter_id
        }
      }
    } else if (encounterId !== undefined) {
      const owner = this.#requestContexts.findByEncounterId(scope, encounterId)
      if (owner !== undefined) {
        caseId = owner.case_id
        patientId = owner.patient_id
      }
    }

    if (patientId === undefined) {
      return this.#evaluateAssemblyPolicy()
    }

    const result = await port.evaluatePaymentGate({
      workspaceId: target.workspaceId,
      epoch: target.epoch,
      patientId,
      ...(caseId === undefined ? {} : { caseId }),
      ...(encounterId === undefined ? {} : { encounterId }),
      ...(target.requestId === undefined ? {} : { requestId: target.requestId }),
      requestKind: target.requestKind,
    })

    if (result.status === 'ready') {
      return {
        allowed: result.data.gateDecision === 'pass',
        policy: result.data.policy,
        reasonZh: result.data.reasonZh,
      }
    }
    if (result.status === 'unconnected') {
      return this.#evaluateAssemblyPolicy()
    }
    return {
      allowed: false,
      policy: 'required',
      reasonZh: result.reason,
    }
  }
}
