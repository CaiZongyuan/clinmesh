import {
  modelPricingConfigSchema,
  modelPricingDecimalMicro,
  type ModelPricingConfig,
  type ModelUsageCost,
} from '@clinmesh/contracts/model-pricing'
import {
  hostDoctorRecognitionTimeoutMs,
  mergeModelTokenUsage,
  modelTokenUsageSchema,
  modelUsageAttemptSchema,
  modelUsageConfigurationSchema,
  modelUsageContextSchema,
  modelUsageFeatureSchema,
  modelUsageListSchema,
  modelUsageOutcomeSchema,
  modelUsageOverviewSchema,
  modelUsageReconcileSchema,
  modelUsageRepriceSchema,
  modelUsageReservationBoundarySchema,
  unknownModelTokenUsage,
  type ModelTokenUsage,
  type ModelUsageAttempt,
  type ModelUsageConfiguration,
  type ModelUsageControlUpdate,
  type ModelUsageFeature,
  type ModelUsageFeatureQuotaUpdateInput,
  type ModelUsageFeatureQuotaUpdateResponse,
  type ModelUsageFeatureQuotasResponse,
  type ModelUsageFilter,
  type ModelUsageOutcome,
  type ModelUsagePolicyConfig,
  type ModelUsageRetentionUpdate,
  type ModelUsageUrgency,
} from '@clinmesh/contracts/model-usage'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type {
  ActorContext,
  ClinMeshDatabase,
  CommandExecutor,
} from '../../../kernel/index.ts'
import {
  freezeModelPrice,
  priceModelReservation,
  priceModelUsage,
} from '../domain/model-usage-pricing.ts'
import { ModelUsageRepository, type ModelUsageWhereClause } from '../infra/model-usage-repository.ts'
import {
  ModelUsageControlError,
  ModelUsagePolicyError,
  type ModelUsageMeterPort,
  type ModelUsageRecorder,
  type ModelUsageRouterPort,
  type ModelUsageScopeReadPort,
} from '../ports.ts'
import { ModelUsageControl } from './model-usage-control.ts'
import { ModelUsageRetention } from './model-usage-retention.ts'

function preservesKnownNumbers(previous: object, next: object): boolean {
  const counters = new Map(Object.entries(next))
  return Object.entries(previous).every(([key, value]) => typeof value !== 'number' || counters.get(key) === value)
}

const emptyScopeReader: ModelUsageScopeReadPort = {
  findActiveAdmissionScope: () => undefined,
  listResponsibleOutpatientCaseIds: () => [],
  listVisibleInpatientAdmissionIds: () => [],
}

/** One writer owns attempts, task admission and settlement. Queries never expose clinical content. */
export class ModelUsageService implements ModelUsageMeterPort, ModelUsageRouterPort {
  readonly #repo: ModelUsageRepository
  readonly #commands: CommandExecutor
  readonly #control: ModelUsageControl
  readonly #pricing: ModelPricingConfig
  readonly #retention: ModelUsageRetention
  readonly #scopeReader: ModelUsageScopeReadPort

  constructor(
    database: ClinMeshDatabase,
    commands: CommandExecutor,
    deployment?: ModelUsagePolicyConfig,
    pricing: ModelPricingConfig = { prices: [], exchangeRates: [] },
    scopeReader?: ModelUsageScopeReadPort,
  ) {
    this.#repo = new ModelUsageRepository(database)
    this.#commands = commands
    this.#pricing = modelPricingConfigSchema.parse(pricing)
    this.#control = new ModelUsageControl(database, commands, deployment)
    this.#retention = new ModelUsageRetention(database, commands)
    this.#scopeReader = scopeReader ?? emptyScopeReader
    this.#recoverPendingAttempts()
    this.compactUsage()
  }

  control(workspaceId: string) {
    return this.#control.read(workspaceId)
  }

  controlFor(context: ActorContext) {
    const state = this.control(context.workspaceId)
    if (context.roleCode === 'administrator') return state
    return {
      ...state,
      deployment: null,
      lastRejection: state.lastRejection?.scope === 'deployment'
        ? { ...state.lastRejection, remaining: null, required: null }
        : state.lastRejection,
    }
  }

  updateControl(context: ActorContext, input: ModelUsageControlUpdate, key: string) {
    return this.#control.update(context, input, key)
  }

  featureQuotas(context: ActorContext): ModelUsageFeatureQuotasResponse {
    return this.#control.readFeatureQuotas(context)
  }

  updateFeatureQuota(
    context: ActorContext,
    input: ModelUsageFeatureQuotaUpdateInput,
    key: string,
  ): ModelUsageFeatureQuotaUpdateResponse {
    return this.#control.updateFeatureQuota(context, input, key)
  }

  pricing() {
    return this.#pricing
  }

  retention(workspaceId: string) {
    return this.#retention.read(workspaceId)
  }

  updateRetention(context: ActorContext, input: ModelUsageRetentionUpdate, key: string) {
    return this.#retention.update(context, input, key)
  }

  compactUsage() {
    this.#retention.compactAll()
  }

  canDispatch(workspaceId: string) {
    return this.#control.canDispatch(workspaceId)
  }

  recoveryState(workspaceId: string) {
    return this.#control.recoveryState(workspaceId)
  }

  automaticRetries(workspaceId: string) {
    return this.#control.automaticRetries(workspaceId)
  }

  subscribe(listener: () => void) {
    return this.#control.subscribe(listener)
  }

  setWaitingCount(read: (workspaceId: string) => number) {
    this.#control.setWaitingCount(read)
  }

  run<T>(workspaceId: string, signal: AbortSignal | undefined, invoke: (signal: AbortSignal) => Promise<T>) {
    return this.#control.run(workspaceId, signal, invoke)
  }

  assertAdmissible(input: {
    workspaceId: string
    kind: 'initial' | 'format-repair' | 'rate-limit-retry'
    provider: string
    model: string
    feature?: ModelUsageFeature
    urgency?: ModelUsageUrgency
    reservationBoundary?: Parameters<ModelUsageRecorder['begin']>[0]['reservationBoundary']
  }): void {
    const priceSnapshot = freezeModelPrice(this.#pricing, input.provider, input.model)
    const boundary = input.reservationBoundary === undefined ? null : modelUsageReservationBoundarySchema.parse(input.reservationBoundary)
    const bounds = boundary ?? { inputTokens: null, outputTokens: null }
    const reservation = priceModelReservation(priceSnapshot, bounds)
    const tokenBound = bounds.inputTokens === null || bounds.outputTokens === null ? null : bounds.inputTokens + bounds.outputTokens
    try {
      if (tokenBound !== null && !Number.isSafeInteger(tokenBound)) {
        throw new ModelUsageControlError('MODEL_METERING_UNAVAILABLE', 'workspace', {
          dimension: 'tokens',
          recoveryState: this.recoveryState(input.workspaceId),
          feature: input.feature ?? null,
        })
      }
      this.#control.assertAdmissible(
        input.workspaceId,
        input.kind,
        { tokens: tokenBound, cny: reservation.cnyMicro },
        false,
        {
          ...(input.feature === undefined ? {} : { feature: input.feature }),
          ...(input.urgency === undefined ? {} : { urgency: input.urgency }),
        },
      )
    } catch (error) {
      if (error instanceof ModelUsageControlError) {
        this.#control.reject(input.workspaceId, error, input.feature ?? null)
      }
      throw error
    }
  }

  begin(input: Parameters<ModelUsageRecorder['begin']>[0], reserve?: () => void): string {
    const context = modelUsageContextSchema.parse(input.context)
    const feature = modelUsageFeatureSchema.parse(input.feature)
    const priceSnapshot = freezeModelPrice(this.#pricing, input.provider, input.model)
    const boundary = input.reservationBoundary === undefined ? null : modelUsageReservationBoundarySchema.parse(input.reservationBoundary)
    const bounds = boundary ?? { inputTokens: null, outputTokens: null }
    const reservation = priceModelReservation(priceSnapshot, bounds)
    const tokenBound = bounds.inputTokens === null || bounds.outputTokens === null ? null : bounds.inputTokens + bounds.outputTokens
    if (tokenBound !== null && !Number.isSafeInteger(tokenBound)) {
      throw new ModelUsageControlError('MODEL_METERING_UNAVAILABLE', 'workspace', {
        dimension: 'tokens',
        recoveryState: this.recoveryState(context.workspaceId),
        feature,
      })
    }
    const record = modelUsageAttemptSchema.parse({
      id: uuidv7(),
      context,
      feature,
      provider: input.provider,
      requestedModel: input.model,
      actualModel: null,
      reasoningEffort: input.reasoningEffort ?? null,
      outputLimit: input.outputLimit,
      kind: input.kind,
      status: 'in-flight',
      startedAt: new Date().toISOString(),
      endedAt: null,
      providerRequestId: null,
      httpStatus: null,
      usage: unknownModelTokenUsage,
      priceSnapshot,
      reservationBoundary: boundary,
      cost: priceModelUsage(priceSnapshot, unknownModelTokenUsage, 'unknown'),
    })
    try {
      return this.#repo.runTransaction(() => {
        this.#repo.insertAttempt(record)
        this.#control.reserve(
          context.workspaceId,
          record.id,
          record.kind,
          { tokens: tokenBound, cny: reservation.cnyMicro },
          input.hasManualRetryAuthorization?.() === true,
          {
            feature: record.feature,
            ...(input.urgency === undefined ? {} : { urgency: input.urgency }),
          },
        )
        reserve?.()
        return record.id
      })
    } catch (cause) {
      const sqlite = z.object({ code: z.string().startsWith('SQLITE_') }).safeParse(cause)
      const error = sqlite.success
        ? new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', 'workspace', { feature: record.feature })
        : cause
      if (error instanceof ModelUsageControlError) {
        this.#control.reject(context.workspaceId, error, record.feature)
      }
      throw error
    }
  }

  checkpoint(attemptId: string, usage: ModelTokenUsage, configuration?: ModelUsageConfiguration): void {
    this.#update(attemptId, {
      dispatch: 'dispatched',
      usage: modelTokenUsageSchema.parse(usage),
      ...(configuration === undefined ? {} : modelUsageConfigurationSchema.parse(configuration)),
    })
  }

  settle(attemptId: string, input: ModelUsageOutcome): void {
    this.#update(attemptId, modelUsageOutcomeSchema.parse(input))
  }

  #update(attemptId: string, outcome: Pick<ModelUsageOutcome, 'usage'> & Partial<ModelUsageOutcome>): void {
    this.#repo.runTransaction(() => {
      const previous = modelUsageAttemptSchema.parse(JSON.parse(this.#repo.getAttemptJson(attemptId)))
      const terminal = previous.status !== 'in-flight' && previous.status !== 'unknown'
      if (terminal && previous.dispatch === 'not-dispatched') return
      const usage = mergeModelTokenUsage(previous.usage, outcome.usage)
      // Late evidence may fill unknown consumption, but cannot revise completed evidence.
      if (
        terminal
        && (
          !preservesKnownNumbers(previous.usage, usage)
          || (previous.usage.mapping !== 'unknown' && previous.usage.mapping !== usage.mapping)
          || (
            previous.usage.raw !== undefined
            && (
              usage.raw === undefined
              || previous.usage.raw.format !== usage.raw.format
              || !preservesKnownNumbers(previous.usage.raw, usage.raw)
            )
          )
        )
      ) {
        return
      }
      const dispatch = terminal
        ? previous.dispatch === 'unknown' && outcome.dispatch === 'dispatched' ? 'dispatched' : previous.dispatch
        : previous.dispatch === 'dispatched' ? 'dispatched' : outcome.dispatch ?? previous.dispatch
      const priceSnapshot = previous.priceSnapshot ?? freezeModelPrice({ prices: [], exchangeRates: [] }, previous.provider, previous.requestedModel)
      const cost = priceModelUsage(priceSnapshot, usage, dispatch)
      if (terminal && (!preservesKnownNumbers(previous.cost, cost) || (previous.cost.currency != null && previous.cost.currency !== cost.currency))) {
        return
      }
      const updated = terminal
        ? previous
        : {
            ...previous,
            ...outcome,
            actualModel: outcome.actualModel ?? previous.actualModel,
            providerRequestId: outcome.providerRequestId ?? previous.providerRequestId,
            httpStatus: outcome.httpStatus ?? previous.httpStatus,
            endedAt: outcome.status === undefined ? previous.endedAt : new Date().toISOString(),
          }
      const record = modelUsageAttemptSchema.parse({ ...updated, usage, dispatch, cost, priceSnapshot })
      this.#repo.saveAttempt(this.#account(record, previous.status === 'unknown'))
    })
  }

  overview(context: ActorContext, filter: ModelUsageFilter) {
    this.#expireHostAttempts()
    this.#retention.compact(context.workspaceId)
    const query = this.#where(context, filter, false)
    const { totals, trend, features, stages } = this.#repo.queryOverview(query, filter.taskId !== undefined)
    const control = this.control(context.workspaceId)
    const { cnyMicro, ...visibleTotals } = totals
    return modelUsageOverviewSchema.parse({
      totals: {
        ...visibleTotals,
        cny: cnyMicro === null ? null : cnyMicro / 1_000_000,
        reservedTokens: control.workspace.tokensReserved,
        reservedCny: control.workspace.cnyReserved,
        tokensUnknownReservations: control.workspace.tokensUnknownReservations,
        cnyUnknownReservations: control.workspace.cnyUnknownReservations,
      },
      trend,
      features,
      ...(stages === undefined ? {} : { stages }),
      coverage: 'server-direct-bridge-and-host',
      policy: {
        enabled: control.effective.enabled,
        requests: control.workspace.requests,
        tokens: control.workspace.tokens,
        cny: control.workspace.cny,
      },
    })
  }

  list(context: ActorContext, filter: ModelUsageFilter) {
    this.#expireHostAttempts()
    this.#retention.compact(context.workspaceId)
    const query = this.#where(context, filter, true)
    const page = this.#repo.listAttemptsPage(query, filter.limit, filter.offset)
    return modelUsageListSchema.parse(page)
  }

  detail(context: ActorContext, attemptId: string): ModelUsageAttempt | undefined {
    this.#expireHostAttempts()
    this.#retention.compact(context.workspaceId)
    const query = this.#where(context, { offset: 0, limit: 1 }, true)
    const recordJson = this.#repo.findAttemptJson(query, attemptId)
    return recordJson === undefined ? undefined : modelUsageAttemptSchema.parse(JSON.parse(recordJson))
  }

  admitHost(input: Parameters<ModelUsageRecorder['begin']>[0]): string | undefined {
    this.#expireHostAttempts()
    try {
      return this.#repo.runTransaction(() => {
        if (this.#repo.hasHostDelegationAttempt(input.context.workspaceId, input.context.epoch, input.context.taskId)) {
          return undefined
        }
        return this.begin(input)
      })
    } catch (error) {
      // begin() runs in a nested transaction here; persist the rejection after
      // the outer admission transaction has also rolled back.
      if (error instanceof ModelUsageControlError) {
        const parsedFeature = modelUsageFeatureSchema.safeParse(input.feature)
        this.#control.reject(input.context.workspaceId, error, parsedFeature.success ? parsedFeature.data : null)
      }
      throw error
    }
  }

  observeHost(attemptId: string, outcome: ModelUsageOutcome, progress: boolean): void {
    this.#expireHostAttempts()
    if (!this.#repo.hasHostDelegationAttemptById(attemptId)) throw new Error('Host attempt unavailable')
    const parsed = modelUsageOutcomeSchema.parse(outcome)
    const { status: _status, ...observation } = parsed
    this.#update(attemptId, progress ? observation : parsed)
  }

  hostShouldAbort(attemptId: string): boolean {
    this.#expireHostAttempts()
    const attempt = modelUsageAttemptSchema.parse(JSON.parse(this.#repo.getHostDelegationAttemptJson(attemptId)))
    return attempt.status !== 'in-flight' || !this.control(attempt.context.workspaceId).effective.enabled
  }

  // Trusted adapters can prove administrator membership while preserving the selected clinical role.
  reconcile(
    context: ActorContext,
    attemptId: string,
    input: z.infer<typeof modelUsageReconcileSchema>,
    key: string,
    administratorAuthorized = context.roleCode === 'administrator',
  ) {
    return this.#correct(context, attemptId, modelUsageReconcileSchema.parse(input), key, false, administratorAuthorized)
  }

  reprice(
    context: ActorContext,
    attemptId: string,
    input: z.infer<typeof modelUsageRepriceSchema>,
    key: string,
    administratorAuthorized = context.roleCode === 'administrator',
  ) {
    return this.#correct(context, attemptId, modelUsageRepriceSchema.parse(input), key, true, administratorAuthorized)
  }

  #correct(
    context: ActorContext,
    attemptId: string,
    input: z.infer<typeof modelUsageReconcileSchema> | z.infer<typeof modelUsageRepriceSchema>,
    key: string,
    reprice: boolean,
    administratorAuthorized: boolean,
  ) {
    if (!administratorAuthorized) throw new ModelUsagePolicyError('ROLE_NOT_ALLOWED', 403)
    // Check before Command replay as its retained receipt no longer contains expired detail.
    if (this.detail(context, attemptId) === undefined) throw new ModelUsagePolicyError('NOT_FOUND', 404)
    return this.#commands.execute({
      context,
      contextRequirement: 'current',
      idempotencyScope: 'workspace',
      dataSchema: modelUsageAttemptSchema,
      expectedVersions: {},
      idempotencyKey: key,
      input: { attemptId, ...input },
      operation: reprice ? 'model-usage.reprice' : 'model-usage.reconcile',
    }, () => {
      const previous = this.detail(context, attemptId)
      if (previous === undefined) throw new ModelUsagePolicyError('NOT_FOUND', 404)
      if (previous.corrections.length !== input.expectedRevision) {
        throw new ModelUsagePolicyError('EXPECTED_VERSION_CONFLICT', 409)
      }
      if (previous.status === 'in-flight' || previous.dispatch === 'not-dispatched') {
        throw new ModelUsagePolicyError('MODEL_USAGE_CORRECTION_INVALID', 409)
      }
      const current = this.#account(previous)
      let totalTokens: number | null = null
      let cny: number | null = null
      let priceSnapshot = null
      let cost: ModelUsageCost | null = null
      if (reprice) {
        if (!['price-not-configured', 'exchange-rate-not-configured'].includes(previous.cost.status) || current.effectiveCost?.cny != null) {
          throw new ModelUsagePolicyError('MODEL_USAGE_CORRECTION_INVALID', 409)
        }
        const configured = freezeModelPrice(this.#pricing, previous.provider, previous.requestedModel)
        // A missing FX rate does not authorize changing the invocation's original unit prices.
        priceSnapshot = configured
        if (previous.priceSnapshot?.price != null) {
          const rate = this.#pricing.exchangeRates.find(item => item.currency === previous.priceSnapshot!.price!.currency)
          priceSnapshot = {
            ...previous.priceSnapshot,
            exchangeRate: rate === undefined ? null : { version: rate.version, cnyPerUnit: rate.cnyPerUnit },
          }
        }
        cost = priceModelUsage(priceSnapshot, previous.usage, previous.dispatch)
        if (cost.cny === null) throw new ModelUsagePolicyError('MODEL_USAGE_CORRECTION_INVALID', 409)
        cny = cost.cny
      } else {
        if (
          !('totalTokens' in input && input.totalTokens !== undefined)
          && !('cny' in input && input.cny !== undefined)
          && (
            previous.dispatch !== 'unknown'
            || current.accounting?.totalTokens == null
            || current.accounting.cny === null
            || previous.corrections.some(correction => correction.kind === 'reconcile')
          )
        ) {
          throw new ModelUsagePolicyError('MODEL_USAGE_CORRECTION_INVALID', 409)
        }
        if ('totalTokens' in input && input.totalTokens !== undefined) {
          if (current.accounting?.totalTokens !== null) throw new ModelUsagePolicyError('MODEL_USAGE_CORRECTION_INVALID', 409)
          totalTokens = input.totalTokens
        }
        if ('cny' in input && input.cny !== undefined) {
          if (current.accounting?.cny !== null) throw new ModelUsagePolicyError('MODEL_USAGE_CORRECTION_INVALID', 409)
          cny = input.cny
        }
      }
      const record = modelUsageAttemptSchema.parse({
        ...current,
        corrections: [
          ...previous.corrections,
          {
            revision: previous.corrections.length + 1,
            at: new Date().toISOString(),
            actorId: context.actorId,
            evidence: input.evidence,
            kind: reprice ? 'reprice' : 'reconcile',
            totalTokens,
            cny,
            priceSnapshot,
            cost,
          },
        ],
      })
      const saved = this.#account(record)
      this.#repo.saveAttempt(saved)
      return { data: saved, effects: [] }
    }).data
  }

  #account(record: ModelUsageAttempt, replaceKnown = false): ModelUsageAttempt {
    let effectiveCost = record.cost
    let totalTokens = record.dispatch === 'not-dispatched' ? 0 : record.usage.totalTokens
    for (const correction of record.corrections) {
      if (correction.totalTokens !== null) totalTokens = correction.totalTokens
      if (correction.cost !== null) effectiveCost = correction.cost
      if (correction.cny !== null) {
        effectiveCost = {
          ...effectiveCost,
          status: 'priced',
          cny: correction.cny,
          cnyMicro: Number(modelPricingDecimalMicro(correction.cny)),
        }
      }
    }
    const reconciled = record.status !== 'in-flight'
      && totalTokens !== null
      && effectiveCost.cnyMicro !== null
      && record.corrections.some(correction => correction.kind === 'reconcile')
    // Full consumption reconciliation consumes one request without rewriting dispatch evidence.
    this.#control.settle(record.id, record.dispatch === 'unknown' && reconciled ? 'dispatched' : record.dispatch)
    if (record.status !== 'in-flight') {
      this.#control.settleDimensions(
        record.id,
        { tokens: totalTokens, cny: effectiveCost.cnyMicro },
        record.dispatch === 'not-dispatched',
        replaceKnown,
      )
    }
    return { ...record, effectiveCost, accounting: { totalTokens, cny: effectiveCost.cny } }
  }

  #recoverRows(rawJsons: readonly string[]): void {
    const now = new Date().toISOString()
    for (const rawJson of rawJsons) {
      const previous = modelUsageAttemptSchema.parse(JSON.parse(rawJson))
      // Unknown business results do not erase trustworthy consumption or authorize a resend.
      const recovered: ModelUsageAttempt = previous.status === 'in-flight'
        ? { ...previous, status: 'unknown', endedAt: now }
        : previous
      this.#repo.saveAttempt(this.#account(recovered))
    }
  }

  #recoverPendingAttempts(): void {
    this.#repo.runTransaction(() => {
      this.#recoverRows(this.#repo.listAttemptsPendingRecovery())
    })
  }

  #expireHostAttempts(): void {
    const cutoffIso = new Date(Date.now() - hostDoctorRecognitionTimeoutMs).toISOString()
    this.#repo.runTransaction(() => {
      this.#recoverRows(this.#repo.listExpiredHostDelegationAttempts(cutoffIso))
    })
  }

  #canReadInpatientDrgCase(context: ActorContext, caseId: string): boolean {
    if (!['inpatient-doctor', 'ward-nurse', 'medical-records'].includes(context.roleCode)) return false
    const admission = this.#scopeReader.findActiveAdmissionScope(context.workspaceId, context.epoch, caseId)
    return admission !== undefined && (
      context.roleCode === 'medical-records'
      || (admission.organizationId === context.organizationId && admission.wardId === context.locationId)
    )
  }

  #where(context: ActorContext, filter: ModelUsageFilter, details: boolean): ModelUsageWhereClause {
    const clauses = ['a.workspace_id = ?']
    const args: Array<string | number> = [context.workspaceId]
    const taskScoped = filter.taskId !== undefined || filter.stage !== undefined
    if (taskScoped) {
      if (filter.caseId === undefined || !this.#canReadInpatientDrgCase(context, filter.caseId)) {
        throw new ModelUsagePolicyError('NOT_FOUND', 404)
      }
      clauses.push('a.epoch = ?', "a.feature IN ('inpatient_drg_recommendation', 'inpatient_drg_verification')")
      args.push(context.epoch)
    } else if (details && context.roleCode !== 'administrator') {
      clauses.push('a.epoch = ?')
      args.push(context.epoch)
      const ownAssistantCondition =
        "(a.feature IN ('clinician_assistant', 'clinician_assistant_compaction', 'clinician_assistant_side_chat', 'provider_connection_test') AND json_extract(a.record_json, '$.context.actorId') = ?)"
      if (context.roleCode === 'outpatient-doctor' && context.practitionerRoleId !== undefined) {
        const caseIds = this.#scopeReader.listResponsibleOutpatientCaseIds(context, context.practitionerRoleId)
        if (caseIds.length === 0) {
          clauses.push(ownAssistantCondition)
          args.push(context.actorId)
        } else {
          clauses.push(
            `((a.feature NOT IN ('patient_persona', 'laboratory_service_enrichment', 'clinician_assistant', 'clinician_assistant_compaction', 'clinician_assistant_side_chat', 'provider_connection_test') AND a.case_id IN (${caseIds.map(() => '?').join(', ')})) OR ${ownAssistantCondition})`,
          )
          args.push(...caseIds, context.actorId)
        }
      } else if (
        (context.roleCode === 'inpatient-doctor' || context.roleCode === 'ward-nurse')
        && context.organizationId !== undefined
        && context.locationId !== undefined
      ) {
        const admissionIds = this.#scopeReader.listVisibleInpatientAdmissionIds(context, {
          organizationId: context.organizationId,
          wardId: context.locationId,
        })
        if (admissionIds.length === 0) {
          clauses.push(ownAssistantCondition)
          args.push(context.actorId)
        } else {
          clauses.push(
            `((a.feature IN ('investigation_result', 'investigation_service_result', 'inpatient_drg_recommendation', 'inpatient_drg_verification') AND a.case_id IN (${admissionIds.map(() => '?').join(', ')})) OR ${ownAssistantCondition})`,
          )
          args.push(...admissionIds, context.actorId)
        }
      } else if (context.roleCode === 'medical-records') {
        const admissionIds = this.#scopeReader.listVisibleInpatientAdmissionIds(context)
        if (admissionIds.length === 0) {
          clauses.push(ownAssistantCondition)
          args.push(context.actorId)
        } else {
          clauses.push(
            `((a.feature IN ('inpatient_drg_recommendation', 'inpatient_drg_verification') AND a.case_id IN (${admissionIds.map(() => '?').join(', ')})) OR ${ownAssistantCondition})`,
          )
          args.push(...admissionIds, context.actorId)
        }
      } else {
        clauses.push(ownAssistantCondition)
        args.push(context.actorId)
      }
    }
    if (details && !['inpatient-doctor', 'ward-nurse', 'medical-records'].includes(context.roleCode)) {
      clauses.push("a.feature NOT IN ('inpatient_drg_recommendation', 'inpatient_drg_verification')")
    }
    if (
      !details
      && !taskScoped
      && filter.caseId !== undefined
      && (
        filter.feature === undefined
        || filter.feature === 'inpatient_drg_recommendation'
        || filter.feature === 'inpatient_drg_verification'
      )
    ) {
      const allowed = this.#canReadInpatientDrgCase(context, filter.caseId)
      if (!allowed && filter.feature !== undefined) throw new ModelUsagePolicyError('NOT_FOUND', 404)
      if (allowed) {
        clauses.push("(a.feature NOT IN ('inpatient_drg_recommendation', 'inpatient_drg_verification') OR a.epoch = ?)")
        args.push(context.epoch)
      } else {
        clauses.push("a.feature NOT IN ('inpatient_drg_recommendation', 'inpatient_drg_verification')")
      }
    }
    if (filter.from !== undefined) {
      clauses.push('a.started_at >= ?')
      args.push(new Date(`${filter.from}T00:00:00.000+08:00`).toISOString())
    }
    if (filter.to !== undefined) {
      clauses.push('a.started_at <= ?')
      args.push(new Date(`${filter.to}T23:59:59.999+08:00`).toISOString())
    }
    for (const [key, column] of [['feature', 'feature'], ['provider', 'provider'], ['status', 'status'], ['caseId', 'case_id']] as const) {
      if (filter[key] !== undefined) {
        clauses.push(`a.${column} = ?`)
        args.push(filter[key])
      }
    }
    for (const [key, column] of [['taskId', 'task_id'], ['stage', 'stage']] as const) {
      if (filter[key] !== undefined) {
        clauses.push(`${details ? `json_extract(a.record_json, '$.context.${key}')` : `a.${column}`} = ?`)
        args.push(filter[key])
      }
    }
    if (filter.model !== undefined) {
      clauses.push('(a.actual_model = ? OR a.requested_model = ?)')
      args.push(filter.model, filter.model)
    }
    return { sql: clauses.join(' AND '), args }
  }
}
