import { strictOutputSchema } from '../../../infrastructure/ai/strict-output.ts'
import { actorKindSchema } from '@clinmesh/contracts/his'
import {
  inpatientDrgExplainInputSchema,
  inpatientDrgExplanationGenerationSchema,
  inpatientDrgExplanationResultSchema,
  inpatientDrgExplanationSchema,
  inpatientDrgExplanationVerificationSchema,
} from '@clinmesh/contracts/inpatient-drg-explanation'
import { inpatientDrgRecordChecksSchema } from '@clinmesh/contracts/inpatient-drg-review'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  WorkspaceContextError,
  type ActorContext,
  type CommandExecutor,
  type CommandTransaction,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
} from '../../../kernel/index.ts'
import { isDomainCodedError, type BillingPort } from '../../billing/ports.ts'
import type { DrgExplanationRow, DrgRepository } from '../infra/drg-repository.ts'
import {
  DrgCnError,
  type DrgInpatientContextPort,
  type DrgModelExecutionOptions,
  type DrgRuntimeContextPort,
} from '../ports.ts'
import type { InpatientDrgReview } from './inpatient-drg-review.ts'

const contextSchema = z.object({
  workspaceId: z.string(),
  epoch: z.string(),
  scenarioRunId: z.string(),
  actorId: z.string(),
  actorKind: actorKindSchema.optional(),
  practitionerId: z.string(),
  practitionerRoleId: z.string(),
  roleCode: z.literal('inpatient-doctor'),
  organizationId: z.string(),
  locationId: z.string(),
  agentGrantId: z.string().optional(),
  agentGrantPurpose: z.enum(['assist', 'evaluation']).optional(),
  autoProposalId: z.string().optional(),
  delegatingActorId: z.string().nullable().optional(),
  delegatedSessionId: z.string().nullable().optional(),
}).strict()
  .transform(({ actorKind, agentGrantId, agentGrantPurpose, autoProposalId, delegatedSessionId, delegatingActorId, ...context }) => ({
    ...context,
    ...(actorKind === undefined ? {} : { actorKind }),
    ...(agentGrantId === undefined ? {} : { agentGrantId }),
    ...(agentGrantPurpose === undefined ? {} : { agentGrantPurpose }),
    ...(autoProposalId === undefined ? {} : { autoProposalId }),
    ...(delegatedSessionId === undefined ? {} : { delegatedSessionId }),
    ...(delegatingActorId === undefined ? {} : { delegatingActorId }),
  }))

const executionInputSchema = z.object({
  recordChecks: inpatientDrgRecordChecksSchema.omit({ simulation: true, frozenGrouping: true }),
  attemptVersion: z.number().int().positive().optional(),
}).strict()

export interface InpatientDrgExplanationDeps {
  readonly repository: DrgRepository
  readonly commands: CommandExecutor
  readonly inpatientContext: DrgInpatientContextPort
  readonly runtimeContext: DrgRuntimeContextPort
  readonly billing: BillingPort
  readonly drgReview: InpatientDrgReview
  readonly contextStatus: (context: ActorContext, operations: readonly string[]) => 'active' | 'inactive' | 'superseded'
}

/** 按需解释只拥有单次意图；分析、计量和未知结果恢复继续由住院执行器和通用模型边界负责。 */
export class InpatientDrgExplanation {
  constructor(private readonly deps: InpatientDrgExplanationDeps) {}

  #row(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, admissionId: string): DrgExplanationRow | undefined {
    return this.deps.repository.findExplanationByAdmission(context, admissionId)
  }

  owns(workspaceId: string, epoch: string, taskId: string): boolean {
    return this.deps.repository.ownsExplanationTask(workspaceId, epoch, taskId)
  }

  #authorize(context: ActorContext, admissionId: string): void {
    this.deps.inpatientContext.assertRole(context, ['inpatient-doctor'])
    this.deps.inpatientContext.admissionBinding(context, admissionId)
    if (this.deps.contextStatus(context, ['inpatient.drg.record-checks.explain']) !== 'active') {
      throw new DrgCnError('INPATIENT_DRG_EXPLANATION_STALE', '原解释岗位授权已失效，请由当前主管医生重新展开解释', 403)
    }
  }

  #current(row: DrgExplanationRow) {
    const context = contextSchema.parse(JSON.parse(row.context_json))
    try {
      this.#authorize(context, row.admission_id)
    } catch (error) {
      if (error instanceof WorkspaceContextError) {
        throw new DrgCnError('INPATIENT_DRG_EXPLANATION_STALE', '原解释所属 Workspace/Epoch 已失效')
      }
      throw error
    }
    const recordChecks = this.deps.drgReview.recordChecks(context, row.admission_id)
    if (recordChecks.fingerprint !== row.basis_fingerprint || recordChecks.status === 'frozen') {
      throw new DrgCnError('INPATIENT_DRG_EXPLANATION_STALE', '分组核对依据已变化，原解释不能继续应用')
    }
    return { context, recordChecks }
  }

  state(context: ActorContext, admissionId: string) {
    const checks = this.deps.drgReview.recordChecks(context, admissionId)
    const row = this.#row(context, admissionId)
    const analysis = row
      ? this.deps.repository.listAgentAnalyses(context.workspaceId, context.epoch, row.task_id)
          .find((item) => item.task_version === row.version)
      : undefined
    let authorized = true
    if (row) {
      try {
        this.#current(row)
      } catch (error) {
        if (isDomainCodedError(error)) authorized = false
        else throw error
      }
    }
    const current = authorized && row?.basis_fingerprint === checks.fingerprint && analysis?.basis_fingerprint === checks.fingerprint
    const status = checks.status === 'frozen'
      ? 'frozen'
      : analysis?.status === 'unknown'
        ? 'unknown'
        : !row
          ? 'idle'
          : !current
            ? 'stale'
            : analysis?.status ?? 'queued'
    return inpatientDrgExplanationSchema.parse({
      admissionId,
      taskId: row?.task_id ?? null,
      version: row?.version ?? 0,
      fingerprint: checks.fingerprint,
      status,
      failureCode: status === 'stale' ? 'INPATIENT_DRG_EXPLANATION_STALE' : analysis?.error_code ?? null,
      result: current && analysis?.status === 'succeeded' && analysis.result_json
        ? inpatientDrgExplanationResultSchema.parse(JSON.parse(analysis.result_json))
        : null,
    })
  }

  read(context: ActorContext, admissionId: string) {
    try {
      const result = this.state(context, admissionId)
      this.deps.commands.auditRead(context, 'inpatient.drg.record-checks.explanation.read', { admissionId }, 'success')
      return result
    } catch (error) {
      try {
        this.deps.commands.auditRead(context, 'inpatient.drg.record-checks.explanation.read', { admissionId }, 'failed')
      } catch {
        /* Preserve the original error. */
      }
      throw error
    }
  }

  request(context: ActorContext, raw: unknown, key: string) {
    const input = inpatientDrgExplainInputSchema.parse(raw)
    return this.deps.commands.execute({
      context,
      input,
      idempotencyKey: key,
      operation: 'inpatient.drg.record-checks.explain',
      expectedVersions: {},
      dataSchema: inpatientDrgExplanationSchema,
      authorize: () => {
        this.#authorize(context, input.admissionId)
        this.deps.inpatientContext.assertNotArchived(context, input.admissionId)
      },
    }, (transaction) => {
      const state = this.state(context, input.admissionId)
      const checks = this.deps.drgReview.recordChecks(context, input.admissionId)
      if (state.version !== input.expectedVersion || checks.fingerprint !== input.expectedFingerprint) {
        throw new DrgCnError('INPATIENT_DRG_EXPLANATION_CONFLICT', '核对依据或解释版本已变化，请刷新核实')
      }
      const row = this.#row(context, input.admissionId)
      const unresolved = row !== undefined
        && this.deps.runtimeContext.hasPendingModelTaskStep(context.workspaceId, context.epoch, row.task_id)
      if (unresolved || state.status === 'unknown') {
        throw new DrgCnError('MODEL_OUTCOME_UNKNOWN', '原解释请求结果未知，请先核查原尝试；不会重新派发')
      }
      if (['succeeded', 'queued', 'running', 'blocked'].includes(state.status)) return { data: state, effects: [] }
      const taskId = row?.task_id ?? uuidv7()
      const version = state.version + 1
      this.deps.repository.upsertExplanation({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        taskId,
        admissionId: input.admissionId,
        version,
        contextJson: JSON.stringify(contextSchema.parse(context)),
        basisFingerprint: checks.fingerprint,
        createdAt: this.deps.inpatientContext.virtualTime(context),
      })
      this.#enqueue(context, taskId, input.admissionId, version, checks, transaction)
      return {
        data: this.state(context, input.admissionId),
        effects: [{
          kind: 'updated' as const,
          reference: `InpatientDrgExplanation/${taskId}`,
          versionId: String(version),
        }],
      }
    })
  }

  #enqueue(
    context: ActorContext,
    taskId: string,
    admissionId: string,
    version: number,
    checks: z.infer<typeof inpatientDrgRecordChecksSchema>,
    transaction: CommandTransaction,
  ): void {
    const analyses = this.deps.repository.listAgentAnalyses(context.workspaceId, context.epoch, taskId)
    const analysisId = uuidv7()
    const { simulation: _simulation, frozenGrouping: _frozenGrouping, ...recordChecks } = checks
    this.deps.repository.insertAgentAnalysis({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      analysisId,
      taskId,
      admissionId,
      revision: (analyses[0]?.revision ?? 0) + 1,
      taskVersion: version,
      basisFingerprint: checks.fingerprint,
      stage: 'postoperative',
      inputJson: JSON.stringify(executionInputSchema.parse({ recordChecks, attemptVersion: version })),
      createdAt: this.deps.inpatientContext.virtualTime(context),
    })
    transaction.enqueue({
      kind: 'inpatient.drg.agent.analyze',
      dedupKey: `${taskId}:${version}:${checks.fingerprint}`,
      payload: { taskId, analysisId },
    })
  }

  async process(
    event: OutboxHandlerInput,
    options: DrgModelExecutionOptions,
  ): Promise<OutboxHandlerResult> {
    const payload = z.object({ taskId: z.string(), analysisId: z.string() }).strict().parse(event.payload)
    const row = this.deps.repository.findExplanationByTaskId(event.workspaceId, event.epoch, payload.taskId)
    const analysis = this.deps.repository.listAgentAnalyses(event.workspaceId, event.epoch, payload.taskId)
      .find((item) => item.analysis_id === payload.analysisId)
    if (!row || !analysis || ['succeeded', 'unknown', 'stale'].includes(analysis.status)) {
      return { status: 'completed' }
    }
    const update = (status: typeof analysis.status, code: string | null, result: string | null = null) => {
      this.deps.repository.updateAgentAnalysisStatus({
        workspaceId: event.workspaceId,
        epoch: event.epoch,
        analysisId: analysis.analysis_id,
        taskVersion: analysis.task_version,
        status,
        errorCode: code,
        resultJson: result,
      })
    }
    const assertCurrent = () => {
      if (options.signal.aborted) throw options.signal.reason
      const latest = this.#row({ workspaceId: event.workspaceId, epoch: event.epoch }, row.admission_id)
      if (!latest || latest.version !== analysis.task_version || latest.basis_fingerprint !== analysis.basis_fingerprint) {
        throw new DrgCnError('INPATIENT_DRG_EXPLANATION_STALE', '解释意图或依据已变化')
      }
      return this.#current(latest)
    }
    let waitUntil: 'runtime-restart' | undefined
    try {
      const { context } = assertCurrent()
      if (!options.provider || !options.model || options.provider.supportsUsageAccounting !== true) {
        waitUntil = 'runtime-restart'
        throw options.createMeteringUnavailableError()
      }
      update('running', null)
      const { attemptVersion, ...input } = executionInputSchema.parse(JSON.parse(analysis.input_json))
      const issues = input.recordChecks.issues
      // 旧意图沿原步骤恢复；显式新意图按版本隔离步骤与格式修复预算。
      const stage = attemptVersion === undefined ? 'record-check' : `record-check-${attemptVersion}`
      const model = await options.bindModel(event.workspaceId, row.task_id, options.model, options.signal)
      const usageContext = {
        workspaceId: event.workspaceId,
        epoch: event.epoch,
        taskId: row.task_id,
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId!,
        caseId: row.admission_id,
        encounterId: row.admission_id,
        trigger: 'manual' as const,
        sources: [
          { kind: 'job' as const, id: event.eventId, relationship: 'trigger' as const },
          ...input.recordChecks.sources.slice(0, 255).map((source) => ({
            kind: 'document' as const,
            id: source.reference,
            relationship: 'evidence' as const,
          })),
        ],
      }
      const normalize = (raw: unknown) => {
        const result = inpatientDrgExplanationGenerationSchema.parse(raw)
        this.deps.billing.assertInpatientCostExplanation(
          result.costExplanation,
          input.recordChecks.costs,
          input.recordChecks.usage,
        )
        if (result.observations.length !== issues.length || result.observations.some((item) => {
          const issue = issues.find((candidate) => candidate.key === item.key)
          return !issue
            || item.evidenceIds.length !== issue.evidence.length
            || new Set(item.evidenceIds).size !== issue.evidence.length
            || item.evidenceIds.some((reference) => !issue.evidence.includes(reference))
        })) {
          throw new DrgCnError('INPATIENT_DRG_EXPLANATION_INVALID', '解释未完整引用原核对项目及来源')
        }
        return result
      }
      const generated = await options.provider.completeJson({
        model,
        schemaName: 'inpatient_drg_recommendation',
        jsonSchema: strictOutputSchema(inpatientDrgExplanationGenerationSchema),
        systemPrompt: '只解释 recordChecks 中的确定性分组记录核对，逐项保留 issues.key 并完整引用其 evidence。实际操作、首页主操作、计划推演各有原依据，差异须回原记录核实；不直接判错或代选主操作。分组与金额缺参分别说明，不推断未提供的诊断、病组目标或患者事实，不改变诊断、报告已阅、费用、首页或分组。无差异时 observations 为空。同时用 costExplanation 解释 recordChecks.costs 与 usage 中本台已用、剩余及超计划费用，只引用确定性金额（整数分或元），不反推临床选择、不显示阈值距离；没有可解释费用时为 null。',
        userPayload: input,
        usageContext: { ...usageContext, stage: `${stage}-generation` },
        signal: options.signal,
        maxAttempts: 2,
        onBeforeRequest: assertCurrent,
        validate: (raw) => {
          normalize(raw)
          return true
        },
      })
      const result = normalize(JSON.parse(generated.content))
      assertCurrent()
      const verified = await options.provider.completeJson({
        model,
        schemaName: 'inpatient_drg_verification',
        jsonSchema: strictOutputSchema(inpatientDrgExplanationVerificationSchema),
        systemPrompt: '独立核验 proposed.observations 的每一项是否受 recordChecks 的同 key 问题及原来源支持。不得增加事实、代判主操作或把模型说明视为业务更正。逐项返回原 key、supported 和理由，资料未知不能视为支持。同时独立核验 proposed.costExplanation 的金额、单位及解释只来自同一 costs/usage，返回 costExplanationSupported；无费用文字时为 null。',
        userPayload: { ...input, proposed: result },
        usageContext: { ...usageContext, stage: `${stage}-verification` },
        signal: options.signal,
        maxAttempts: 2,
        onBeforeRequest: assertCurrent,
        validate: (raw) => {
          const checked = inpatientDrgExplanationVerificationSchema.parse(raw)
          return checked.observations.length === issues.length
            && issues.every((issue) => checked.observations.some((item) => item.key === issue.key))
        },
      })
      const checked = inpatientDrgExplanationVerificationSchema.parse(JSON.parse(verified.content))
      if (checked.observations.some((item) => !item.supported) || (result.costExplanation !== null && checked.costExplanationSupported !== true)) {
        throw new DrgCnError('INPATIENT_DRG_EXPLANATION_INVALID', '解释未通过独立来源核验')
      }
      this.deps.runtimeContext.transaction(() => {
        assertCurrent()
        update('succeeded', null, JSON.stringify(inpatientDrgExplanationResultSchema.parse({
          id: analysis.analysis_id,
          fingerprint: analysis.basis_fingerprint,
          model,
          createdAt: analysis.created_at,
          observations: result.observations,
          costExplanation: result.costExplanation,
        })))
      })
      return { status: 'completed' }
    } catch (error) {
      if (isDomainCodedError(error) || error instanceof WorkspaceContextError) {
        if (!isDomainCodedError(error) || !['INPATIENT_DRG_EXPLANATION_INVALID', 'INPATIENT_DRG_COST_EXPLANATION_INVALID'].includes(error.code)) {
          update('stale', 'INPATIENT_DRG_EXPLANATION_STALE')
          return { status: 'completed' }
        }
      }
      const unknown = options.isOutcomeUnknown(error)
      const failure = options.usageControlFailure(error)
      update(
        unknown ? 'unknown' : failure ? 'blocked' : 'failed',
        unknown ? 'MODEL_OUTCOME_UNKNOWN' : failure?.code ?? 'INPATIENT_DRG_EXPLANATION_FAILED',
      )
      return options.deferOnError(event, error, waitUntil) ?? { status: 'completed' }
    }
  }
}
