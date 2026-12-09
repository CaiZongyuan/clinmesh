import { createHash, randomUUID } from 'node:crypto'
import {
  insuranceBalanceSchema,
  insuranceCancelInputSchema,
  insuranceConfirmInputSchema,
  insurancePlans,
  insurancePreviewInputSchema,
  insurancePreviewSchema,
  insuranceResponseSchema,
  insuranceSettlementSchema,
  insuranceSourceSchema,
  insuranceStateSchema,
  type InsuranceSource,
  type InsuranceTarget,
} from '@clinmesh/contracts/insurance'
import { allocateInsuranceBenefits, InsuranceItemSumMismatchError } from '@clinmesh/core/insurance'
import type { z } from 'zod'
import {
  WorkspaceRepository,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
  type CommandTransaction,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import type { BillingRepository } from '../infra/billing-repository.ts'
import { InsuranceError, type BillingContextPort } from '../ports.ts'

export { InsuranceError }
export type { InsuranceSource, InsuranceTarget } from '@clinmesh/contracts/insurance'

export interface InsuranceOptions {
  readSource: (context: ActorContext, target: InsuranceTarget) => InsuranceSource
  assertChangeAllowed?: (context: ActorContext, source: InsuranceSource, action: 'settle' | 'cancel') => void
  onAllocationChanged?: (context: ActorContext, source: InsuranceSource, transaction: CommandTransaction, effects: CommandEffect[]) => void
  now?: () => Date
}

export interface InsuranceServiceDependencies {
  readonly repository: BillingRepository
  readonly contextPort: BillingContextPort
  readonly commands: CommandExecutor
  readonly options: InsuranceOptions
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type Settlement = z.infer<typeof insuranceSettlementSchema>

function activeFromHistory(history: Settlement[]) {
  const reversed = new Set(history.flatMap(row => (row.reversesId === undefined ? [] : [row.reversesId])))
  return history.filter(row => row.reversesId === undefined && !reversed.has(row.id))
}

export function readInsuranceCoverageFromRepository(
  repository: BillingRepository,
  context: RepositoryContext,
  reference: string,
): number {
  return repository.listActiveInsuranceEventJsons(context).reduce(
    (sum, dataJson) => sum + insuranceSettlementSchema.parse(JSON.parse(dataJson))
      .allocations.filter(item => item.reference === reference)
      .reduce((subtotal, item) => subtotal + item.fundFen + item.accountFen, 0),
    0,
  )
}

export class InsuranceService {
  readonly repository: BillingRepository
  readonly contextPort: BillingContextPort
  readonly commands: CommandExecutor
  readonly options: InsuranceOptions
  readonly #workspaces: WorkspaceRepository

  constructor(deps: InsuranceServiceDependencies) {
    this.repository = deps.repository
    this.contextPort = deps.contextPort
    this.commands = deps.commands
    this.options = deps.options
    this.#workspaces = new WorkspaceRepository(deps.repository.database)
  }

  #authorize(context: ActorContext): void {
    if (context.roleCode !== 'cashier') {
      throw new InsuranceError('INSURANCE_ROLE_FORBIDDEN', '仅收费员可办理患者医保', 403)
    }
    this.#workspaces.assertCurrent(context, context.scenarioRunId)
  }

  #year(context: ActorContext): string {
    const virtualTime = this.contextPort.virtualTime(context)
    return new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date(virtualTime))
  }

  #actor(context: ActorContext): string {
    return hash([context.actorId, context.practitionerRoleId, context.workspaceId, context.epoch, context.scenarioRunId])
  }

  #history(context: ActorContext, target: InsuranceTarget): Settlement[] {
    return this.repository.listInsuranceHistoryJsons(context, target)
      .map(dataJson => insuranceSettlementSchema.parse(JSON.parse(dataJson)))
  }

  balance(context: ActorContext, patientId: string, year = this.#year(context)) {
    const rows = this.repository.listInsuranceBalanceEvents(context, patientId, year)
    const planCode = rows[0]?.plan_code
    const total = (field: 'eligible_delta' | 'fund_delta' | 'account_delta', kind?: InsuranceTarget['kind']) => (
      rows.reduce((sum, row) => sum + (kind === undefined || row.target_kind === kind ? row[field] : 0), 0)
    )
    return insuranceBalanceSchema.parse({
      patientId,
      year,
      version: rows.length,
      ...(planCode === undefined ? {} : { planCode }),
      accountFen: (planCode === undefined ? 0 : insurancePlans[planCode].initialAccountFen) + total('account_delta'),
      eligibleFen: total('eligible_delta'),
      fundFen: total('fund_delta'),
      outpatientEligibleFen: total('eligible_delta', 'outpatient'),
      outpatientFundFen: total('fund_delta', 'outpatient'),
      inpatientEligibleFen: total('eligible_delta', 'inpatient'),
      inpatientFundFen: total('fund_delta', 'inpatient'),
    })
  }

  activeSettlements(context: ActorContext, target: InsuranceTarget): Settlement[] {
    return activeFromHistory(this.#history(context, target))
  }

  hadCompensation(context: ActorContext, reference: string): boolean {
    return this.repository.listCompensationInsuranceEventJsons(context)
      .some(dataJson => insuranceSettlementSchema.parse(JSON.parse(dataJson)).allocations.some(item => item.reference === reference))
  }

  validAllocation(context: ActorContext, target: InsuranceTarget): Settlement | undefined {
    return this.activeSettlements(context, target).at(-1)
  }

  coverage(context: ActorContext, reference: string): number {
    return readInsuranceCoverageFromRepository(this.repository, context, reference)
  }

  state(context: ActorContext, target: InsuranceTarget) {
    // Commands already own their transaction and audit for the returned projection.
    if (this.repository.inTransaction) return this.#state(context, target)
    let result: z.infer<typeof insuranceStateSchema>
    try {
      result = this.#state(context, target)
    } catch (error) {
      try { this.commands.auditRead(context, 'insurance.get', target, 'failed') }
      catch { /* Keep the original rejection when audit storage is unavailable. */ }
      throw error
    }
    this.commands.auditRead(context, 'insurance.get', target, 'success')
    return result
  }

  #state(context: ActorContext, target: InsuranceTarget) {
    this.#authorize(context)
    this.contextPort.assertSubjectAccess?.(
      context,
      { subjectKind: target.kind, subjectId: target.id },
      'read',
    )
    const source = insuranceSourceSchema.parse(this.options.readSource(context, target))
    const history = this.#history(context, target)
    const activeSettlements = activeFromHistory(history)
    const active = activeSettlements.at(-1)
    const balance = this.balance(context, source.patientId)
    const years = [...new Set([...history.map(row => row.year), balance.year])].toSorted()
    const annualBalances = years.map(year => (year === balance.year ? balance : this.balance(context, source.patientId, year)))
    return insuranceStateSchema.parse({
      target,
      balance,
      annualBalances,
      history,
      activeSettlements,
      ...(active === undefined ? {} : { active }),
    })
  }

  preview(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = insurancePreviewInputSchema.parse(raw)
    return this.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'insurance.preview',
      expectedVersions: {},
      dataSchema: insurancePreviewSchema,
      authorize: () => {
        this.#authorize(context)
        this.contextPort.assertSubjectAccess?.(
          context,
          { subjectKind: input.target.kind, subjectId: input.target.id },
          'write',
        )
      },
    }, () => {
      this.contextPort.assertSubjectAccess?.(
        context,
        { subjectKind: input.target.kind, subjectId: input.target.id },
        'write',
      )
      const source = insuranceSourceSchema.parse(this.options.readSource(context, input.target))
      const balance = this.balance(context, source.patientId)
      if (source.charges.length === 0) {
        throw new InsuranceError('INSURANCE_NO_CHARGES', '当前没有可结算费用')
      }
      if (this.activeSettlements(context, input.target).some(row => row.allocations.some(item => source.charges.some(charge => charge.reference === item.reference)))) {
        throw new InsuranceError('INSURANCE_ALREADY_SETTLED', '请先撤销原待遇后重新结算')
      }
      if (balance.planCode !== undefined && balance.planCode !== input.planCode) {
        throw new InsuranceError('INSURANCE_PLAN_CONFLICT', '本年度已固定合成方案，不可切换待遇账户')
      }
      this.options.assertChangeAllowed?.(context, source, 'settle')
      const data = this.previewForSource(context, source, input.planCode, balance.year)
      return { data, effects: [{ kind: 'created' as const, reference: `InsurancePreview/${data.previewId}`, versionId: '1' }] }
    })
  }

  /** Trusted callers compose this primitive inside their authorized Command transaction. */
  previewForSource(context: ActorContext, source: InsuranceSource, planCode: Settlement['planCode'], year: string) {
    if (!this.repository.inTransaction) {
      throw new InsuranceError('INSURANCE_TRANSACTION_REQUIRED', '待遇预览必须处于 Command 事务')
    }
    const balance = this.balance(context, source.patientId, year)
    if (balance.planCode !== undefined && balance.planCode !== planCode) {
      throw new InsuranceError('INSURANCE_PLAN_CONFLICT', '原年度合成方案不可切换')
    }
    let allocations
    try {
      allocations = allocateInsuranceBenefits({ source, planCode, balance })
    } catch (error) {
      if (error instanceof InsuranceItemSumMismatchError) {
        throw new InsuranceError('INSURANCE_SOURCE_INVALID', '费用明细合计与原费用不一致', 409)
      }
      throw error
    }
    const sum = (field: 'amountFen' | 'fundFen' | 'accountFen' | 'patientFen' | 'eligibleFen' | 'deductibleFen') => (
      allocations.reduce((value, row) => value + row[field], 0)
    )
    const previewId = randomUUID()
    const commitToken = randomUUID() + randomUUID()
    const now = this.options.now?.() ?? new Date()
    const settlement = insuranceSettlementSchema.parse({
      id: randomUUID(),
      target: source.target,
      planCode,
      year: balance.year,
      source,
      sourceFingerprint: hash(source),
      allocations,
      totalFen: sum('amountFen'),
      fundFen: sum('fundFen'),
      accountFen: sum('accountFen'),
      patientFen: sum('patientFen'),
      eligibleFen: sum('eligibleFen'),
      deductibleFen: sum('deductibleFen'),
      balanceVersion: balance.version,
      createdAt: now.toISOString(),
    })
    const data = {
      previewId,
      commitToken,
      expiresAt: new Date(now.getTime() + 300_000).toISOString(),
      settlement,
      balance,
    }
    this.repository.insertInsurancePreview(context, {
      previewId,
      actorHash: this.#actor(context),
      tokenHash: hash(commitToken),
      expiresAt: data.expiresAt,
      dataJson: JSON.stringify(data),
    })
    return insurancePreviewSchema.parse(data)
  }

  reviewedPreview(context: ActorContext, previewId: string, commitToken: string) {
    const row = this.repository.findInsurancePreview(context, previewId)
    if (
      row === undefined
      || row.actor_hash !== this.#actor(context)
      || row.token_hash !== hash(commitToken)
      || Date.parse(row.expires_at) <= (this.options.now?.() ?? new Date()).getTime()
    ) {
      throw new InsuranceError('INSURANCE_PREVIEW_INVALID', '预览已失效，请重新预览并审阅')
    }
    return insurancePreviewSchema.parse(JSON.parse(row.data_json))
  }

  recordSettlement(context: ActorContext, settlement: Settlement, effects: CommandEffect[]): void {
    if (!this.repository.inTransaction) {
      throw new InsuranceError('INSURANCE_TRANSACTION_REQUIRED', '待遇确认必须处于 Command 事务')
    }
    this.#append(context, settlement, 1, effects)
  }

  #append(context: ActorContext, settlement: Settlement, sign: 1 | -1, effects: CommandEffect[]): void {
    this.repository.insertInsuranceEvent(context, {
      eventId: settlement.id,
      patientId: settlement.source.patientId,
      year: settlement.year,
      planCode: settlement.planCode,
      targetKind: settlement.target.kind,
      targetId: settlement.target.id,
      eligibleDelta: sign * settlement.eligibleFen,
      fundDelta: sign * settlement.fundFen,
      accountDelta: -sign * settlement.accountFen,
      reversesId: settlement.reversesId ?? null,
      dataJson: JSON.stringify(settlement),
    })
    effects.push({ kind: 'created', reference: `InsuranceSettlement/${settlement.id}`, versionId: '1' })
  }

  confirm(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = insuranceConfirmInputSchema.parse(raw)
    return this.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'insurance.confirm',
      expectedVersions: {},
      dataSchema: insuranceResponseSchema.shape.data,
      authorize: () => {
        this.#authorize(context)
        this.contextPort.assertSubjectAccess?.(
          context,
          { subjectKind: input.target.kind, subjectId: input.target.id },
          'write',
        )
      },
    }, transaction => {
      this.contextPort.assertSubjectAccess?.(
        context,
        { subjectKind: input.target.kind, subjectId: input.target.id },
        'write',
      )
      const preview = this.reviewedPreview(context, input.previewId, input.commitToken)
      const settlement = preview.settlement
      const source = insuranceSourceSchema.parse(this.options.readSource(context, input.target))
      const balance = this.balance(context, source.patientId)
      if (
        hash(input.target) !== hash(settlement.target)
        || hash(source) !== settlement.sourceFingerprint
        || balance.year !== settlement.year
        || balance.version !== settlement.balanceVersion
        || this.activeSettlements(context, input.target).some(row => row.allocations.some(item => source.charges.some(charge => charge.reference === item.reference)))
      ) {
        throw new InsuranceError('INSURANCE_PREVIEW_STALE', '费用或患者年度余额已变化，请重新预览')
      }
      this.options.assertChangeAllowed?.(context, source, 'settle')
      const effects: CommandEffect[] = []
      this.#append(context, settlement, 1, effects)
      this.options.onAllocationChanged?.(context, source, transaction, effects)
      return { data: this.state(context, input.target), effects }
    })
  }

  /** 调用方持有授权财务更正 Command 事务；只追加原影响的逆向事件。 */
  compensate(context: ActorContext, settlementId: string, effects: CommandEffect[]): Settlement {
    if (!this.repository.inTransaction) {
      throw new InsuranceError('INSURANCE_TRANSACTION_REQUIRED', '待遇补偿必须处于财务 Command 事务')
    }
    const rawJson = this.repository.findOriginalInsuranceEventJson(context, settlementId)
    if (rawJson === undefined) {
      throw new InsuranceError('INSURANCE_SETTLEMENT_MISSING', '原待遇不存在', 404)
    }
    const original = insuranceSettlementSchema.parse(JSON.parse(rawJson))
    const existing = this.#history(context, original.target).find(item => item.reversesId === settlementId)
    if (existing !== undefined) return existing
    const compensation = {
      ...original,
      id: randomUUID(),
      reversesId: settlementId,
      createdAt: (this.options.now?.() ?? new Date()).toISOString(),
    }
    this.#append(context, compensation, -1, effects)
    return compensation
  }

  cancel(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = insuranceCancelInputSchema.parse(raw)
    return this.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'insurance.cancel',
      expectedVersions: {},
      dataSchema: insuranceResponseSchema.shape.data,
      authorize: () => {
        this.#authorize(context)
        this.contextPort.assertSubjectAccess?.(
          context,
          { subjectKind: input.target.kind, subjectId: input.target.id },
          'write',
        )
      },
    }, transaction => {
      this.contextPort.assertSubjectAccess?.(
        context,
        { subjectKind: input.target.kind, subjectId: input.target.id },
        'write',
      )
      const liveSource = insuranceSourceSchema.parse(this.options.readSource(context, input.target))
      const active = this.activeSettlements(context, input.target).find(item => item.id === input.settlementId)
      const source = active?.source ?? liveSource
      if (active?.id !== input.settlementId || this.balance(context, source.patientId, active.year).version !== input.expectedBalanceVersion) {
        throw new InsuranceError('INSURANCE_BALANCE_CONFLICT', '待遇或原年度余额已变化，请刷新后办理撤销')
      }
      this.options.assertChangeAllowed?.(context, source, 'cancel')
      const effects: CommandEffect[] = []
      this.compensate(context, active.id, effects)
      this.options.onAllocationChanged?.(context, source, transaction, effects)
      return { data: this.state(context, input.target), effects }
    })
  }
}
