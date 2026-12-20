import { strictOutputSchema } from '../../../infrastructure/ai/strict-output.ts'
import {
  inpatientIntraoperativeGenerationSchema,
  inpatientIntraoperativeReviewSchema,
  inpatientIntraoperativeVerificationSchema,
} from '@clinmesh/contracts/inpatient-drg-agent'
import { inpatientCostsSchema } from '@clinmesh/contracts/inpatient-drg-simulation'
import { inpatientMaterialPlanSchema } from '@clinmesh/contracts/inpatient-material-plan'
import { inpatientPciSelectionSchema, pciSelectionProcedureCodes } from '@clinmesh/contracts/inpatient-pci-selection'
import { inpatientSurgeryMaterialHistorySchema } from '@clinmesh/contracts/inpatient-surgery'
import { z } from 'zod'
import type { ActorContext, OutboxHandlerInput, OutboxHandlerResult } from '../../../kernel/index.ts'
import {
  BillingError,
  isDomainCodedError,
  validateInpatientCostExplanation,
} from '../../billing/ports.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import { legacyPciQuantityBasis, pciPlanQuantityBasis } from '../domain/inpatient-pci-plan-basis.ts'
import { assertIntraoperativeExplanationHasNoAmounts } from '../domain/inpatient-rules.ts'
import type { InpatientModelExecutionOptions } from '../ports.ts'
import type { InpatientPciSelectionService } from './inpatient-pci-selection.ts'
import type { InpatientSurgeryService } from './inpatient-surgery.ts'
import type { InpatientUnitContext } from './inpatient-unit-context.ts'

const inputSchema = z.object({
  kind: z.literal('intraoperative-review'),
  followupTaskId: z.string(),
  followupVersion: z.number().int().positive(),
  requestId: z.string(),
  executionId: z.string(),
  plan: inpatientMaterialPlanSchema,
  selection: inpatientPciSelectionSchema.omit({ history: true }),
  deviation: z.object({
    use: inpatientSurgeryMaterialHistorySchema,
    reasons: inpatientIntraoperativeReviewSchema.shape.reasons,
    plannedQuantity: z.number().int().nonnegative(),
    usedBeforeQuantity: z.number().int().nonnegative(),
    remaining: z.array(z.object({ materialId: z.string(), quantity: z.number().int().nonnegative() }).strict()),
  }).strict(),
  costs: inpatientCostsSchema,
}).strict()

type Input = z.infer<typeof inputSchema>

/** 每笔偏离拥有稳定任务；普通登记和费用刷新不产生新的模型意图。 */
export class InpatientIntraoperativeReviewService {
  readonly #unit: InpatientUnitContext
  readonly #surgery: InpatientSurgeryService
  readonly #pciSelection: InpatientPciSelectionService

  constructor(
    unit: InpatientUnitContext,
    surgery: InpatientSurgeryService,
    pciSelection: InpatientPciSelectionService,
  ) {
    this.#unit = unit
    this.#surgery = surgery
    this.#pciSelection = pciSelection
  }

  #rows(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, admissionId: string) {
    const bridge = this.#unit.drgBridge
    if (bridge === undefined) return []
    return bridge.listAuxiliaryAnalysesByKind(context, admissionId, 'intraoperative-review')
  }

  owns(workspaceId: string, epoch: string, taskId: string): boolean {
    const bridge = this.#unit.drgBridge
    if (bridge === undefined) return false
    return bridge.ownsAuxiliaryAnalysisTask(workspaceId, epoch, taskId, 'intraoperative-review')
  }

  #facts(context: ActorContext, admissionId: string) {
    const surgery = this.#surgery.read(context, admissionId)
    return surgery.inProgress.flatMap((execution) => {
      if (!pciSelectionProcedureCodes.includes(execution.actualProcedure.coding.code)) return []
      const basis = this.#unit.billing.materialPlansForRequest(
        context,
        admissionId,
        execution.requestId,
        execution.executionStage ?? 'primary',
      )
      const plan = basis.history.find(item => item.reference === basis.effectiveReference)
      const selection = this.#pciSelection.read(context, admissionId, execution.requestId, 'confirmation')
      if (!plan || selection.candidates.length === 0) return []
      const parameters = selection.history.find(
        item => item.id === plan.sources.selectionConfirmationId
          && item.version === plan.sources.selectionVersion
          && item.parameters.requestId === execution.requestId,
      )?.parameters
      const { history: _history, ...selected } = selection
      const active = execution.materialHistory.filter(
        use => !use.correction && execution.materials.some(item => item.id === use.id),
      )
      return [{
        execution,
        plan,
        parameters,
        selection: selected,
        deviations: active.flatMap((use, index) => {
          if (execution.materialHistory.some(original => original.correction?.replacementMaterialUseId === use.id)) {
            return []
          }
          const item = plan.items.find(candidate => candidate.materialId === use.item.id && candidate.catalogVersion === use.item.version)
          const before = active.slice(0, index)
            .filter(candidate => candidate.item.id === use.item.id && candidate.item.version === use.item.version)
            .reduce((sum, candidate) => sum + candidate.quantity, 0)
          const reasons: Input['deviation']['reasons'] = []
          if (!item) reasons.push('unplanned')
          else if (before + use.quantity > item.quantity) reasons.push('excess')
          const candidate = [...selected.candidates, ...selected.alternatives]
            .find(entry => entry.materialId === use.item.id && entry.materialVersion === use.item.version)
          if (candidate?.measurementCompatible === false) reasons.push('measurement-mismatch')
          if (reasons.length === 0) return []
          return [{
            use,
            reasons,
            plannedQuantity: item?.quantity ?? 0,
            usedBeforeQuantity: before,
            remaining: plan.items.map(planItem => ({
              materialId: planItem.materialId,
              quantity: Math.max(
                0,
                planItem.quantity - active.slice(0, index + 1)
                  .filter(entry => entry.item.id === planItem.materialId && entry.item.version === planItem.catalogVersion)
                  .reduce((sum, entry) => sum + entry.quantity, 0),
              ),
            })),
          }]
        }),
      }]
    })
  }

  read(context: ActorContext, admissionId: string) {
    const facts = this.#facts(context, admissionId)
    const rows = this.#rows(context, admissionId)
    const bridge = this.#unit.drgBridge
    const task = bridge !== undefined ? bridge.readFollowupState(context, admissionId).task : null
    // 已发布说明校验当前费用；未知结果保留原状态，费用刷新不恢复派发。
    const costs = rows.some(row => row.status === 'succeeded')
      ? this.#unit.billing.readInpatientCosts(context, admissionId)
      : null
    return {
      intraoperativePlans: facts.map(({ plan, parameters, selection }) => ({
        requestId: plan.requestId,
        reference: plan.reference,
        items: plan.items.map(({ specification: _specification, ...item }) => {
          if (item.quantityBasis !== legacyPciQuantityBasis) return item
          const candidate = [...selection.candidates, ...selection.alternatives].find(
            entry => entry.materialId === item.materialId && entry.materialVersion === item.catalogVersion,
          )
          const evidence = candidate
            ? plan.sources.materialEvidence.find(
                ev => item.evidenceIds.includes(ev.id)
                  && ev.id === candidate.evidence.id
                  && ev.version === candidate.evidence.version,
              )
            : undefined
          return {
            ...item,
            quantityBasis: parameters && candidate && evidence
              ? pciPlanQuantityBasis(candidate.category, parameters, item.quantity, evidence)
              : `已确认计划${item.quantity}${item.unit}`,
          }
        }),
        candidates: selection.candidates,
        alternatives: selection.alternatives,
      })),
      intraoperativeReviews: facts.flatMap(fact => fact.deviations.map((deviation) => {
        const row = rows.find(item => inputSchema.parse(JSON.parse(item.input_json)).deviation.use.id === deviation.use.id)
        const input = row ? inputSchema.parse(JSON.parse(row.input_json)) : undefined
        const current = task?.status === 'active'
          && input?.followupTaskId === task.id
          && input.followupVersion === task.version
          && input.plan.reference === fact.plan.reference
          && canonicalJsonHash(input.selection) === canonicalJsonHash(fact.selection)
          && (row?.status !== 'succeeded'
            || (input.costs.fingerprint === costs?.fingerprint && canonicalJsonHash(input.deviation) === canonicalJsonHash(deviation)))
        const result = current && row?.status === 'succeeded' && row.result_json
          ? inpatientIntraoperativeGenerationSchema.parse(JSON.parse(row.result_json))
          : null
        return inpatientIntraoperativeReviewSchema.parse({
          materialUseId: deviation.use.id,
          executionId: fact.execution.id,
          requestId: fact.plan.requestId,
          taskId: row?.task_id ?? null,
          reasons: deviation.reasons,
          status: !row ? 'unavailable' : !current ? 'stale' : row.status,
          explanation: result?.explanation ?? null,
          costExplanation: result?.costExplanation ?? null,
          failureCode: row?.error_code ?? null,
        })
      })),
    }
  }

  refreshPending(workspaceId?: string, epoch?: string, preloadedTaskIds?: readonly string[]): void {
    const bridge = this.#unit.drgBridge
    if (bridge === undefined) return
    const taskIds = preloadedTaskIds ?? bridge.listActiveFollowupTaskIds(workspaceId, epoch)
    for (const taskId of taskIds) {
      try {
        const current = bridge.currentFollowup(taskId)
        const { context, task } = current
        const rows = this.#rows(context, task.admissionId)
        for (const fact of this.#facts(context, task.admissionId)) {
          for (const deviation of fact.deviations) {
            if (rows.some(row => inputSchema.parse(JSON.parse(row.input_json)).deviation.use.id === deviation.use.id)) {
              continue
            }
            this.#unit.external.runImmediateTransaction(() => {
              // 原随机任务也按本笔身份复用；跨runtime的旧读取不能创建第二份意图。
              if (bridge.hasIntraoperativeReviewForMaterialUse(context, task.admissionId, deviation.use.id)) return
              const input = inputSchema.parse({
                kind: 'intraoperative-review',
                followupTaskId: taskId,
                followupVersion: task.version,
                requestId: fact.plan.requestId,
                executionId: fact.execution.id,
                plan: fact.plan,
                selection: fact.selection,
                deviation,
                costs: this.#unit.billing.readInpatientCosts(context, task.admissionId),
              })
              const id = `intra-${deviation.use.id}`
              const createdAt = this.#unit.virtualTime(context)
              bridge.insertAuxiliaryAnalysis({
                workspaceId: context.workspaceId,
                epoch: context.epoch,
                analysisId: id,
                taskId: id,
                admissionId: task.admissionId,
                revision: 1,
                taskVersion: 1,
                basisFingerprint: canonicalJsonHash(input),
                stage: 'intraoperative',
                inputJson: JSON.stringify(input),
                createdAt,
              })
              this.#unit.external.enqueueOutboxInCurrentTransaction(context, {
                kind: 'inpatient.drg.agent.analyze',
                dedupKey: `${id}:1`,
                payload: { taskId: id, analysisId: id },
              })
            })
          }
        }
      } catch (error) {
        if (!isDomainCodedError(error)) throw error
      }
    }
  }

  async process(
    event: OutboxHandlerInput,
    options: InpatientModelExecutionOptions,
  ): Promise<OutboxHandlerResult> {
    const payload = z.object({ taskId: z.string(), analysisId: z.string() }).strict().parse(event.payload)
    const bridge = this.#unit.drgBridge
    if (bridge === undefined) return { status: 'completed' }
    const row = bridge.findAuxiliaryAnalysis(event.workspaceId, event.epoch, payload.taskId, payload.analysisId)
    if (!row || ['succeeded', 'unknown', 'stale', 'failed'].includes(row.status)) {
      return { status: 'completed' }
    }
    const input = inputSchema.parse(JSON.parse(row.input_json))
    const update = (status: typeof row.status, code: string | null, result: string | null = null) => {
      bridge.updateAuxiliaryAnalysis({
        workspaceId: event.workspaceId,
        epoch: event.epoch,
        analysisId: row.analysis_id,
        status,
        errorCode: code,
        resultJson: result,
      })
    }
    const assertCurrent = () => {
      if (options.signal.aborted) throw options.signal.reason
      const current = bridge.currentFollowup(input.followupTaskId)
      if (
        current.context.workspaceId !== event.workspaceId
        || current.context.epoch !== event.epoch
        || current.task.version !== input.followupVersion
      ) {
        throw new InpatientError('INPATIENT_DRG_AGENT_STALE', '术中核对授权已变化')
      }
      const fact = this.#facts(current.context, row.admission_id).find(item => item.execution.id === input.executionId)
      const deviation = fact?.deviations.find(item => item.use.id === input.deviation.use.id)
      if (
        !fact
        || !deviation
        || canonicalJsonHash(deviation) !== canonicalJsonHash(input.deviation)
        || fact.plan.reference !== input.plan.reference
        || canonicalJsonHash(fact.selection) !== canonicalJsonHash(input.selection)
      ) {
        throw new InpatientError('INPATIENT_DRG_AGENT_STALE', '原登记、选型或确认计划已变化')
      }
      if (
        this.#unit.billing.readInpatientCosts(current.context, row.admission_id, undefined, current.simulation).fingerprint
        !== input.costs.fingerprint
      ) {
        throw new InpatientError('INPATIENT_DRG_AGENT_STALE', '术中核对费用依据已变化')
      }
      return current.context
    }
    let waitUntil: 'runtime-restart' | undefined
    try {
      const context = assertCurrent()
      if (!options.provider || !options.model || options.provider.supportsUsageAccounting !== true) {
        waitUntil = 'runtime-restart'
        throw options.createMeteringUnavailableError()
      }
      update('running', null)
      const model = await options.bindModel(event.workspaceId, row.task_id, options.model, options.signal)
      const usageContext = {
        workspaceId: event.workspaceId,
        epoch: event.epoch,
        taskId: row.task_id,
        actorId: context.actorId,
        ...(context.practitionerRoleId === undefined ? {} : { practitionerRoleId: context.practitionerRoleId }),
        caseId: row.admission_id,
        encounterId: row.admission_id,
        trigger: 'automatic' as const,
        sources: [
          { kind: 'document' as const, id: `InpatientSurgeryMaterial/${input.deviation.use.id}`, relationship: 'trigger' as const },
          { kind: 'document' as const, id: input.plan.reference, relationship: 'evidence' as const },
        ],
      }
      const { kind: _kind, followupTaskId: _taskId, followupVersion: _version, ...modelInput } = input
      const validate = (raw: unknown) => {
        const result = inpatientIntraoperativeGenerationSchema.parse(raw)
        assertIntraoperativeExplanationHasNoAmounts(result.explanation)
        const checked = validateInpatientCostExplanation(
          result.costExplanation,
          input.costs,
          [{ usedFen: input.deviation.use.amountFen, additionalFen: 0 }],
        )
        if (!checked.ok) {
          throw new BillingError('INPATIENT_DRG_COST_EXPLANATION_INVALID', checked.message)
        }
        return true
      }
      const generated = await options.provider.completeJson({
        model,
        schemaName: 'inpatient_drg_recommendation',
        jsonSchema: strictOutputSchema(inpatientIntraoperativeGenerationSchema) as Record<string, unknown>,
        systemPrompt: '你是术中耗材核对助手。只按 deviation 的本笔实际使用、登记原因、冻结 plan、已确认 selection 及合成兼容依据说明：是否与本次选型和测量相符，以及对后续计划余量的影响。未知保持待核实；不改变医生计划或必要用量，不修改诊断、术式、主操作，不自动建议换规格。explanation 不写任何金额。costExplanation 可为空，或只逐字引用 costs 和本笔 amountFen 的金额（分或换算为元）；不得计算新金额。costs.projectionComplete=false时只说明projectionMissing，不引用部分预计总额或预计余额。只解释，不提交正式业务。',
        userPayload: modelInput,
        usageContext: { ...usageContext, stage: 'intraoperative-generation' },
        signal: options.signal,
        maxAttempts: 2,
        onBeforeRequest: () => { assertCurrent() },
        validate,
      })
      const result = inpatientIntraoperativeGenerationSchema.parse(JSON.parse(generated.content))
      validate(result)
      assertCurrent()
      const verified = await options.provider.completeJson({
        model,
        schemaName: 'inpatient_drg_verification',
        jsonSchema: strictOutputSchema(inpatientIntraoperativeVerificationSchema) as Record<string, unknown>,
        systemPrompt: '独立核验 proposed 说明是否仅由本笔登记、原确认计划、已确认测量和给定合成兼容依据支持，是否解释后续余量而未改变计划；未知不能当作相符。金额只能引用给定 costs 和本笔 amountFen，不得计算或改变临床选择；projectionComplete=false时没有引用部分预计总额或预计余额。supported 为整体临床说明是否有据；costExplanationSupported 在未写费用说明时为null。',
        userPayload: { ...modelInput, proposed: result },
        usageContext: { ...usageContext, stage: 'intraoperative-verification' },
        signal: options.signal,
        maxAttempts: 2,
        onBeforeRequest: () => { assertCurrent() },
        validate: (raw) => {
          inpatientIntraoperativeVerificationSchema.parse(raw)
          return true
        },
      })
      const checked = inpatientIntraoperativeVerificationSchema.parse(JSON.parse(verified.content))
      if (!checked.supported || (result.costExplanation !== null && checked.costExplanationSupported !== true)) {
        throw new InpatientError('INPATIENT_DRG_AGENT_INVALID', '术中核对说明未通过独立核验')
      }
      assertCurrent()
      update('succeeded', null, JSON.stringify(result))
      return { status: 'completed' }
    } catch (error) {
      if (isDomainCodedError(error) && [
        'INPATIENT_DRG_AGENT_STALE',
        'INPATIENT_DRG_FOLLOWUP_INACTIVE',
        'INPATIENT_SCOPE_FORBIDDEN',
        'ROLE_NOT_ALLOWED',
        'INPATIENT_RECORD_ARCHIVED',
        'INPATIENT_ROLE_FORBIDDEN',
        'MODULE_DISABLED',
      ].includes(error.code)) {
        update('stale', error.code)
        return { status: 'completed' }
      }
      const failure = options.usageControlFailure(error)
      const unknown = options.isOutcomeUnknown(error)
      update(
        unknown ? 'unknown' : failure ? 'blocked' : 'failed',
        unknown ? 'MODEL_OUTCOME_UNKNOWN' : failure?.code ?? 'INPATIENT_DRG_AGENT_FAILED',
      )
      return options.deferOnError(event, error, waitUntil) ?? { status: 'completed' }
    }
  }
}
