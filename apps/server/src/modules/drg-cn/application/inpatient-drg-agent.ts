import { strictOutputSchema } from '../../../infrastructure/ai/strict-output.ts'
import {
  inpatientDrgAgentAnalysisSchema,
  inpatientDrgAgentConfirmInputSchema,
  inpatientDrgAgentGenerationSchema,
  inpatientDrgAgentPlanSchema,
  inpatientDrgAgentPostGenerationSchema,
  inpatientDrgAgentPostVerificationSchema,
  inpatientDrgAgentSchema,
  inpatientDrgAgentStageSchema,
  inpatientDrgAgentVerificationSchema,
} from '@clinmesh/contracts/inpatient-drg-agent'
import { inpatientDrgReviewBasisSchema } from '@clinmesh/contracts/inpatient-drg-review'
import { inpatientCostsSchema } from '@clinmesh/contracts/inpatient-drg-simulation'
import {
  inpatientEquivalentMaterialSuggestionSchema,
  inpatientPciSelectionSchema,
} from '@clinmesh/contracts/inpatient-pci-selection'
import {
  inpatientSurgeryRequestSchema,
  inpatientSurgerySchema,
  preopOrderPolicySchema,
} from '@clinmesh/contracts/inpatient-surgery'
import type { ModelUsageContext } from '@clinmesh/contracts/model-usage'
import { equivalentMaterialSuggestions } from '@clinmesh/core/inpatient-equivalent-materials'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type {
  ActorContext,
  CommandExecutor,
  CommandTransaction,
  OutboxHandlerInput,
  OutboxHandlerResult,
  RepositoryContext,
} from '../../../kernel/index.ts'
import {
  isDomainCodedError,
  materialEstimateBasisSchema,
  type BillingMaterialEstimateCurrent,
  type BillingPort,
  type DrgAgentAnalysisRow,
} from '../../billing/ports.ts'
import type { DrgRepository } from '../infra/drg-repository.ts'
import {
  DrgCnError,
  type DrgAuxiliaryTaskPort,
  type DrgInpatientContextPort,
  type DrgModelExecutionOptions,
  type DrgRuntimeContextPort,
  type InpatientDrgAgentPlan,
} from '../ports.ts'
import { canonicalJsonHash } from './canonical-json.ts'
import type { InpatientDrgExplanation } from './inpatient-drg-explanation.ts'
import type { InpatientDrgFollowup } from './inpatient-drg-followup.ts'
import type { InpatientDrgReview } from './inpatient-drg-review.ts'

const drgAgentSurgeryRequestSchema = inpatientSurgeryRequestSchema
  .omit({ preopOrderPolicy: true })
  .extend({ preopOrderPolicy: preopOrderPolicySchema.optional() })
  .strict()

const inputSchema = z.object({
  selection: inpatientPciSelectionSchema.omit({ history: true }),
  surgery: inpatientSurgerySchema.omit({ virtualTime: true, encounterVersion: true }).extend({
    requests: z.array(drgAgentSurgeryRequestSchema),
  }).strict(),
  rulesFingerprint: z.string(),
  stage: inpatientDrgAgentStageSchema,
  review: inpatientDrgReviewBasisSchema.optional(),
  remaining: z.array(z.object({ materialId: z.string(), quantity: z.number().int().nonnegative() }).strict()),
  estimate: materialEstimateBasisSchema.optional(),
  costs: inpatientCostsSchema.optional(),
  equivalentSuggestions: z.array(inpatientEquivalentMaterialSuggestionSchema).max(20).default([]),
}).strict()

const eventSchema = z.object({ analysisId: z.string(), taskId: z.string() }).strict()

const generationPrompt = '你是住院 PCI 耗材建议助手，只消费本次医生确认的参数、具体产品版本及合成依据。仅在给定 valid 候选内选择，不改变治疗方向；每项引用其 evidence.id，数量严格使用 remaining 中尚待使用的数量，完整覆盖正余量候选，零余量不再建议；全部已用时 items 为空。已发生事实保留在 surgery 中，不再计入后续用量或费用。费用说明只可列出 equivalentSuggestions 中程序已筛出的同类别同规格兼容等效候选，不自动改选 items；不得减少必要耗材、更换尺寸或修改诊断、术式和主操作。不从目录或费用反推患者信息，不把合成协议称为真实临床金标准。返回 items 和 costExplanation，不提交任何正式业务。'
const verificationPrompt = '独立逐项核对建议与给定本次住院参数、具体产品版本、数量来源和兼容依据。核验全部建议且不增项；适用、兼容、数量及引用任一不成立即返回 false。未知不视为通过，合成依据仅适用于明确的合成范围。'
const costPrompt = '同时在 costExplanation 中用自然语言说明 costs 的费用组成、当前和计划实施后的医院支付参考及差额；数值只能逐字引用给定的分或换算为元，金额使用阿拉伯数字，不计算新金额或阈值距离。DRG 不可用时照常起草耗材，仅说明 costs.paymentMessage；资料不足时 costExplanation 为 null。costs.projectionComplete=false 时只说明 projectionMissing 或 paymentMessage，不引用预计总额或预计余额。不得建议减少必要耗材、改变尺寸、诊断、术式或主操作，不把支付参考称为患者报销或利润。费用接近参考时可说明 equivalentSuggestions 的严格等效替换、给定单价差及换后总额，不自行判定等效，不改变用量或 items，由医生决定采用。'

export interface InpatientDrgAgentDeps {
  readonly repository: DrgRepository
  readonly commands: CommandExecutor
  readonly inpatientContext: DrgInpatientContextPort
  readonly runtimeContext: DrgRuntimeContextPort
  readonly billing: BillingPort
  readonly followup: InpatientDrgFollowup
  readonly drgReview: InpatientDrgReview
  readonly drgExplanations: InpatientDrgExplanation
  readonly auxiliaryTasks?: DrgAuxiliaryTaskPort
  readonly subscribeToCommands?: boolean
}

export class InpatientDrgAgent {
  readonly #unsubscribe: () => void

  constructor(private readonly deps: InpatientDrgAgentDeps) {
    this.#unsubscribe = deps.subscribeToCommands === false
      ? () => undefined
      : deps.commands.subscribe((context, effects) => {
          if (effects.length > 0) this.refreshPending(context.workspaceId, context.epoch)
        })
  }

  close(): void {
    this.#unsubscribe()
  }

  plans(context: ActorContext, admissionId: string): InpatientDrgAgentPlan[] {
    this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.deps.inpatientContext.readAdmissionBinding(context, admissionId)
    return this.deps.repository.listAgentPlanJsons(context, admissionId)
      .map((raw) => inpatientDrgAgentPlanSchema.parse(JSON.parse(raw)))
  }

  prePlanForRequest(context: ActorContext, admissionId: string, requestId: string): InpatientDrgAgentPlan | undefined {
    return this.prePlansForRequest(context, admissionId, requestId)[0]
  }

  prePlansForRequest(context: ActorContext, admissionId: string, requestId: string): InpatientDrgAgentPlan[] {
    this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.deps.inpatientContext.readAdmissionBinding(context, admissionId)
    return this.prePlansForRequestFacts(context, admissionId, requestId)
  }

  prePlansForRequestFacts(context: RepositoryContext, admissionId: string, requestId: string): InpatientDrgAgentPlan[] {
    return this.deps.repository.listAgentPlanJsons(context, admissionId)
      .map((raw) => inpatientDrgAgentPlanSchema.parse(JSON.parse(raw)))
      .filter((plan) => {
        if (plan.stage !== 'preoperative') return false
        const selectionId = plan.sources.selectionConfirmationId
        const selectionVersion = plan.sources.selectionVersion
        if (selectionId === undefined || selectionVersion === undefined) return false
        return this.deps.inpatientContext.readPciSelectionRequestId(context, admissionId, selectionId, selectionVersion) === requestId
      })
  }

  confirm(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientDrgAgentConfirmInputSchema.parse(raw)
    return this.deps.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.drg.agent.confirm',
      expectedVersions: {},
      dataSchema: inpatientDrgAgentSchema,
      authorize: () => {
        this.deps.inpatientContext.assertRole(context, ['inpatient-doctor'])
        this.deps.inpatientContext.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.deps.inpatientContext.assertNotArchived(context, input.admissionId)
      this.deps.inpatientContext.assertAdmitted(context, input.admissionId)
      const state = this.read(context, input.admissionId)
      const analysis = state.analysis
      if (
        state.status !== 'succeeded'
        || !analysis
        || analysis.id !== input.analysisId
        || state.basisFingerprint !== input.expectedBasisFingerprint
        || analysis.basisFingerprint !== state.basisFingerprint
      ) {
        throw new DrgCnError('INPATIENT_DRG_AGENT_STALE', '建议或依据已变化，请核对最新参数与建议')
      }
      if ((state.confirmedPlan?.revision ?? 0) !== input.expectedRevision) {
        throw new DrgCnError('INPATIENT_DRG_PLAN_CONFLICT', '已确认计划版本发生变化，请刷新后审阅')
      }
      const selection = this.deps.inpatientContext.readPciSelection(context, input.admissionId)
      const items = input.items.map((item) => {
        const candidate = selection.candidates.find(
          (entry) => entry.materialId === item.materialId && entry.materialVersion === item.catalogVersion,
        )
        if (!candidate?.item || candidate.eligibility !== 'valid' || candidate.expectedQuantity !== item.quantity) {
          throw new DrgCnError('INPATIENT_DRG_PLAN_UNSUPPORTED', '修改后的产品或数量缺少适用依据；请先更新并确认选型参数')
        }
        return {
          ...item,
          display: candidate.item.display,
          unit: candidate.item.chargeDefinition.unit,
          unitPriceFen: candidate.item.chargeDefinition.priceFen,
          estimatedFen: candidate.expectedAmountFen!,
          evidenceIds: [candidate.evidence.id],
          quantityBasis: selection.confirmation!.parameters.plannedQuantities.find(
            (plan) => plan.category === candidate.category,
          )!.basis,
        }
      })
      const plan = inpatientDrgAgentPlanSchema.parse({
        revision: input.expectedRevision + 1,
        analysisId: input.analysisId,
        basisFingerprint: input.expectedBasisFingerprint,
        stage: analysis.stage,
        sources: analysis.sources,
        items,
        confirmedBy: context.actorId,
        confirmedAt: this.deps.inpatientContext.virtualTime(context),
        note: input.note,
      })
      this.deps.repository.insertAgentPlan({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        admissionId: input.admissionId,
        revision: plan.revision,
        planJson: JSON.stringify(plan),
      })
      return {
        data: this.read(context, input.admissionId),
        effects: [{
          kind: 'created' as const,
          reference: `InpatientDrgPlan/${input.admissionId}`,
          versionId: String(plan.revision),
        }],
      }
    })
  }

  private basis(taskId: string) {
    const single = this.deps.billing.currentMaterialEstimate(taskId)
    if (single) return single
    const current = this.deps.followup.current(taskId)
    const selected = this.deps.inpatientContext.readPciSelection(current.context, current.task.admissionId)
    const surgery = this.deps.inpatientContext.readSurgery(current.context, current.task.admissionId)
    const { history: _history, ...selection } = selected
    if (selection.drafts) {
      selection.drafts = selection.drafts.filter((draft) => draft.requestId === selection.confirmation?.parameters.requestId)
    }
    const approvedMaterialIds = selection.confirmation?.parameters.approvedMaterialIds ?? []
    const candidates = selection.candidates.filter((candidate) => approvedMaterialIds.includes(candidate.materialId))
    const { virtualTime: _time, encounterVersion: _version, ...facts } = surgery
    const requestId = selection.confirmation?.parameters.requestId
    const boundRequest = requestId === undefined ? undefined : facts.requests.find((item) => item.id === requestId)
    const targetStage: 'primary' | 'ad-hoc-pci' = boundRequest?.standbyAdHocPci ? 'ad-hoc-pci' : 'primary'
    const completed = facts.executions.find(
      (item) => item.requestId === requestId && (item.executionStage ?? 'primary') === targetStage,
    )
    const ongoing = facts.inProgress.find(
      (item) => item.requestId === requestId && (item.executionStage ?? 'primary') === targetStage,
    )
    const stage = completed ? 'postoperative' : ongoing ? 'intraoperative' : 'preoperative'
    const frozenPlan = requestId === undefined ? undefined : this.prePlanForRequest(current.context, current.task.admissionId, requestId)
    const plan = frozenPlan?.sources.selectionConfirmationId === selection.confirmation?.id
      && frozenPlan?.sources.selectionVersion === selection.confirmation?.version
      ? frozenPlan
      : undefined
    const remaining = candidates.map((candidate) => {
      const planned = plan
        ? plan.items.find((item) => item.materialId === candidate.materialId)?.quantity ?? 0
        : candidate.expectedQuantity ?? 0
      const used = (completed ?? ongoing)?.materials
        .filter((item) => item.item.id === candidate.materialId)
        .reduce((sum, item) => sum + item.quantity, 0) ?? 0
      return { materialId: candidate.materialId, quantity: completed ? 0 : Math.max(0, planned - used) }
    })
    const review = stage === 'postoperative'
      ? this.deps.drgReview.modelBasis(current.context, current.task.admissionId)
      : undefined
    const pendingDraft = this.deps.billing.readPendingMaterialDrafts(current.context, current.task.admissionId)
      .find((item) => item.request.id === requestId && item.stage === targetStage)?.draft
    const suggestedItems = pendingDraft?.items ?? remaining.flatMap((item) => {
      const candidate = candidates.find((entry) => entry.materialId === item.materialId)
      return candidate && item.quantity > 0
        ? [{ materialId: item.materialId, catalogVersion: candidate.materialVersion, quantity: item.quantity }]
        : []
    })
    const ownReservations = requestId === undefined || pendingDraft
      ? []
      : this.deps.billing.reservations(current.context, current.task.admissionId).reservations
          .filter((item) => (
            item.requestId === requestId
            && (item.surgeryStage ?? 'primary') === targetStage
            && item.status === 'reserved'
            && (item.remainingQuantity ?? item.quantity - item.consumedQuantity) > 0
          ))
    const unreserved = suggestedItems.flatMap((item) => {
      const candidate = candidates.find(
        (entry) => entry.materialId === item.materialId && entry.materialVersion === item.catalogVersion,
      )
      const covered = ownReservations
        .filter((reservation) => reservation.materialId === item.materialId && reservation.catalogVersion === item.catalogVersion)
        .reduce((sum, reservation) => sum + (reservation.remainingQuantity ?? reservation.quantity - reservation.consumedQuantity), 0)
      const quantity = Math.max(0, item.quantity - covered)
      return quantity > 0 ? [{ ...item, quantity, candidate }] : []
    })
    // 明确工作稿优先；其余只补本计划未被同版本预留覆盖的余量，保留原预留的冻结价格及额外数量。
    const forecast = !pendingDraft && requestId !== undefined && stage !== 'postoperative'
      ? {
          requestId,
          surgeryStage: targetStage,
          incomplete: unreserved.some(
            (item) => !item.candidate?.item || item.candidate.eligibility !== 'valid' || item.candidate.item.chargeDefinition.priceFen <= 0,
          ),
          items: [
            ...ownReservations.map((item) => ({
              materialId: item.materialId,
              catalogVersion: item.catalogVersion!,
              quantity: item.remainingQuantity ?? item.quantity - item.consumedQuantity,
              unitPriceFen: item.priceFen,
              display: item.materialDisplay,
            })),
            ...unreserved.flatMap(({ candidate, ...item }) => (
              candidate?.item && candidate.eligibility === 'valid' && candidate.item.chargeDefinition.priceFen > 0
                ? [{ ...item, unitPriceFen: candidate.item.chargeDefinition.priceFen, display: candidate.item.display }]
                : []
            )),
          ],
        }
      : undefined
    const costs = this.deps.billing.readInpatientCosts(current.context, current.task.admissionId, forecast, current.simulation)
    const equivalentSuggestions = stage === 'postoperative'
      ? []
      : equivalentMaterialSuggestions(selection, suggestedItems, costs)
    const input = inputSchema.parse({
      selection,
      surgery: facts,
      rulesFingerprint: current.fingerprint,
      stage,
      remaining,
      equivalentSuggestions,
      costs,
      ...(review === undefined ? {} : { review }),
    })
    const missing: string[] = []
    if (selection.confirmation === null) missing.push('尚无医生确认的选型参数')
    if (approvedMaterialIds.length === 0) missing.push('尚无医生认可的具体耗材候选')
    for (const materialId of approvedMaterialIds) {
      if (!selection.candidates.some((candidate) => candidate.materialId === materialId)) {
        missing.push(`${materialId}: 不在已发布的 PCI 候选中`)
      }
    }
    if (
      requestId === undefined
      || !facts.requests.some((item) => item.id === requestId && item.status !== 'cancelled' && item.adHocPci?.status !== 'cancelled')
    ) {
      missing.push('尚无关联的有效 PCI 手术计划')
    }
    if (
      current.errorCode !== null
      && !['DRG_RULES_NOT_CONFIGURED', 'DRG_GROUPING_INCOMPLETE', 'DRG_PAYMENT_REFERENCE_MISSING'].includes(current.errorCode)
    ) {
      missing.push(current.errorCode)
    }
    for (const candidate of candidates) {
      if (candidate.eligibility !== 'valid') {
        missing.push(...candidate.missing.map((reason) => `${candidate.materialId}: ${reason}`))
      }
    }
    return { ...current, input, missing, fingerprint: canonicalJsonHash(input) }
  }

  analyses(workspaceId: string, epoch: string, taskId: string): DrgAgentAnalysisRow[] {
    return this.deps.repository.listAgentAnalyses(workspaceId, epoch, taskId)
  }

  read(context: ActorContext, admissionId: string) {
    this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.deps.inpatientContext.readAdmissionBinding(context, admissionId)
    const task = this.deps.followup.state(context, admissionId).task
    const rows = task === null ? [] : this.analyses(context.workspaceId, context.epoch, task.id)
    let basis: ReturnType<InpatientDrgAgent['basis']> | undefined
    if (task?.status === 'active') {
      try {
        basis = this.basis(task.id)
      } catch (error) {
        if (!isDomainCodedError(error)) throw error
      }
    }
    const current = rows.find((row) => row.basis_fingerprint === basis?.fingerprint)
    const latest = current ?? rows[0]
    const unresolved = rows.find((row) => row.status === 'unknown')
    const analysis = !unresolved && latest?.result_json
      ? inpatientDrgAgentAnalysisSchema.parse(JSON.parse(latest.result_json))
      : null
    const lastPublished = rows.find((row) => row.result_json !== null)
    const lastAnalysis = lastPublished?.result_json
      ? inpatientDrgAgentAnalysisSchema.parse(JSON.parse(lastPublished.result_json))
      : null
    const planHistory = this.plans(context, admissionId)
    const intraoperative = this.deps.auxiliaryTasks?.readIntraoperativeReview(context, admissionId)
      ?? { intraoperativePlans: [], intraoperativeReviews: [] }
    return inpatientDrgAgentSchema.parse({
      admissionId,
      taskId: task?.id ?? null,
      status: basis === undefined
        ? 'inactive'
        : unresolved
          ? 'unknown'
          : basis.missing.length > 0
            ? 'incomplete'
            : current?.status ?? (latest ? 'stale' : 'queued'),
      basisFingerprint: basis?.fingerprint ?? null,
      stage: basis?.input.stage ?? latest?.stage ?? null,
      missing: basis?.missing ?? [],
      failureCode: unresolved ? 'MODEL_OUTCOME_UNKNOWN' : (current ?? latest)?.error_code ?? null,
      costs: basis?.input.costs ?? this.deps.billing.readInpatientCosts(context, admissionId),
      equivalentSuggestions: basis?.input.equivalentSuggestions ?? [],
      usage: this.deps.billing.readInpatientSurgeryUsage(context, admissionId),
      ...intraoperative,
      analysis,
      lastAnalysis,
      lastStatus: latest?.status ?? null,
      confirmedPlan: planHistory[0] ?? null,
      planHistory,
    })
  }

  refreshPending(workspaceId?: string, epoch?: string, preloadedTaskIds?: readonly string[]): void {
    const taskIds = preloadedTaskIds ?? this.deps.repository.listActiveFollowupTaskIds(workspaceId, epoch)
    if (taskIds.length === 0) return
    this.deps.auxiliaryTasks?.refreshIntraoperativeReviews(workspaceId, epoch, taskIds)
    for (const taskId of taskIds) {
      let basis: ReturnType<InpatientDrgAgent['basis']>
      try {
        basis = this.basis(taskId)
      } catch (error) {
        if (isDomainCodedError(error)) continue
        throw error
      }
      if (basis.missing.length > 0 || basis.input.stage === 'intraoperative') continue
      const rows = this.analyses(basis.context.workspaceId, basis.context.epoch, taskId)
      if (rows.some((row) => row.status === 'unknown')) continue
      const existing = rows.find((row) => row.basis_fingerprint === basis.fingerprint)
      if (existing) {
        // 在途终态由原 worker 写入，提前换授权版本会吞掉 unknown；成功步骤随后安全接续。
        if (existing.status === 'succeeded' || existing.status === 'unknown' || existing.status === 'running') continue
        const renewed = existing.task_version !== basis.task.version
        if (renewed || existing.status === 'queued') {
          this.deps.runtimeContext.transaction(() => {
            if (renewed) {
              this.deps.repository.renewAgentAnalysisTaskVersion({
                workspaceId: basis.context.workspaceId,
                epoch: basis.context.epoch,
                analysisId: existing.analysis_id,
                previousTaskVersion: existing.task_version,
                nextTaskVersion: basis.task.version,
              })
            }
            this.deps.runtimeContext.requeueOutboxIfTerminal({
              workspaceId: basis.context.workspaceId,
              epoch: basis.context.epoch,
              kind: 'inpatient.drg.agent.analyze',
              dedupKey: `${taskId}:${basis.fingerprint}`,
            })
          })
        }
        continue
      }
      this.deps.runtimeContext.transaction(() => {
        const analysisId = uuidv7()
        const revision = (rows[0]?.revision ?? 0) + 1
        const createdAt = this.deps.inpatientContext.virtualTime(basis.context)
        this.deps.repository.insertAgentAnalysis({
          workspaceId: basis.context.workspaceId,
          epoch: basis.context.epoch,
          analysisId,
          taskId,
          admissionId: basis.task.admissionId,
          revision,
          taskVersion: basis.task.version,
          basisFingerprint: basis.fingerprint,
          stage: basis.input.stage,
          inputJson: JSON.stringify(basis.input),
          createdAt,
        })
        this.deps.runtimeContext.requeueOrEnqueueOutbox({
          context: basis.context,
          kind: 'inpatient.drg.agent.analyze',
          dedupKey: `${taskId}:${basis.fingerprint}`,
          payload: { taskId, analysisId },
        })
      })
    }
  }

  enqueueEstimate(basis: BillingMaterialEstimateCurrent, transaction?: CommandTransaction): void {
    const { context, task } = basis
    const rows = this.analyses(context.workspaceId, context.epoch, task.id)
    if (rows.some((row) => row.task_version === task.version)) return
    const analysisId = uuidv7()
    const revision = (rows[0]?.revision ?? 0) + 1
    this.deps.repository.insertAgentAnalysis({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      analysisId,
      taskId: task.id,
      admissionId: task.admissionId,
      revision,
      taskVersion: task.version,
      basisFingerprint: basis.fingerprint,
      stage: 'preoperative',
      inputJson: JSON.stringify(inputSchema.parse(basis.input)),
      createdAt: this.deps.inpatientContext.virtualTime(context),
    })
    this.deps.runtimeContext.requeueOrEnqueueOutbox({
      context,
      kind: 'inpatient.drg.agent.analyze',
      dedupKey: `${task.id}:${task.version}:${basis.fingerprint}`,
      payload: { taskId: task.id, analysisId },
      ...(transaction === undefined ? {} : { transaction }),
    })
  }

  async process(
    event: OutboxHandlerInput,
    options: DrgModelExecutionOptions,
  ): Promise<OutboxHandlerResult> {
    const payload = eventSchema.parse(event.payload)
    const delegated = await this.deps.auxiliaryTasks?.tryProcessDelegatedEvent(event, options)
    if (delegated !== undefined) return delegated
    if (this.deps.drgExplanations.owns(event.workspaceId, event.epoch, payload.taskId)) {
      return this.deps.drgExplanations.process(event, options)
    }
    const row = this.deps.repository.findAgentAnalysis(event.workspaceId, event.epoch, payload.analysisId, payload.taskId)
    if (!row || row.status === 'succeeded' || row.status === 'unknown' || row.status === 'stale') {
      return { status: 'completed' }
    }
    const update = (status: DrgAgentAnalysisRow['status'], errorCode: string | null) => {
      this.deps.repository.updateAgentAnalysisStatus({
        workspaceId: event.workspaceId,
        epoch: event.epoch,
        analysisId: row.analysis_id,
        taskVersion: row.task_version,
        status,
        errorCode,
      })
    }
    const assertCurrent = () => {
      if (options.signal.aborted) throw options.signal.reason
      const basis = this.basis(row.task_id)
      if (basis.task.version !== row.task_version || basis.fingerprint !== row.basis_fingerprint || basis.missing.length > 0) {
        throw new DrgCnError('INPATIENT_DRG_AGENT_STALE', '建议依据或后台授权已变化')
      }
      return basis
    }
    let waitUntil: 'runtime-restart' | undefined
    let invalidEstimate = false
    try {
      const basis = assertCurrent()
      if (row.stage === 'intraoperative') {
        update('stale', 'INPATIENT_DRG_INTRAOPERATIVE_ON_DEMAND')
        return { status: 'completed' }
      }
      if (!options.provider || !options.model || options.provider.supportsUsageAccounting !== true) {
        waitUntil = 'runtime-restart'
        throw options.createMeteringUnavailableError()
      }
      update('running', null)
      const input = inputSchema.parse(JSON.parse(row.input_json))
      const model = await options.bindModel(event.workspaceId, row.task_id, options.model, options.signal)
      const previous = this.analyses(event.workspaceId, event.epoch, row.task_id).find((item) => item.revision < row.revision)
      const before = previous ? inputSchema.parse(JSON.parse(previous.input_json)) : undefined
      const sources: ModelUsageContext['sources'] = [
        { kind: 'job', id: event.eventId, relationship: before ? 'evidence' : 'trigger' },
      ]
      if (input.selection.confirmation) {
        sources.push({
          kind: 'document',
          id: `InpatientPciSelection/${input.selection.confirmation.id}/version/${input.selection.confirmation.version}`,
          relationship: before && canonicalJsonHash(before.selection.confirmation) !== canonicalJsonHash(input.selection.confirmation)
            ? 'trigger'
            : 'evidence',
        })
      }
      if (input.estimate) sources.push({ kind: 'document', id: `ServiceRequest/${input.estimate.request.id}`, relationship: 'trigger' })
      const previousExecutions = [...(before?.surgery.executions ?? []), ...(before?.surgery.inProgress ?? [])]
      for (const execution of [...input.surgery.executions, ...input.surgery.inProgress]) {
        const old = previousExecutions.find((item) => item.id === execution.id)
        sources.push({
          kind: 'document',
          id: `Procedure/${execution.id}`,
          relationship: before && (!old || canonicalJsonHash(old) !== canonicalJsonHash(execution)) ? 'trigger' : 'evidence',
        })
        for (const use of execution.materialHistory) {
          const oldUse = old?.materialHistory.find((item) => item.id === use.id)
          sources.push({
            kind: 'document',
            id: `InpatientSurgeryMaterial/${use.id}`,
            relationship: before && !oldUse ? 'trigger' : 'evidence',
          })
          if (use.correction) {
            sources.push({
              kind: 'document',
              id: `InpatientSurgeryMaterialCorrection/${use.correction.id}`,
              relationship: before && !oldUse?.correction ? 'trigger' : 'evidence',
            })
          }
        }
      }
      sources.push({
        kind: 'document',
        id: `DrgBasis/${input.rulesFingerprint}`,
        relationship: before && before.rulesFingerprint !== input.rulesFingerprint ? 'trigger' : 'evidence',
      })
      if (
        before
        && input.review
        && before.review?.fingerprint !== input.review.fingerprint
        && !sources.some((source) => source.relationship === 'trigger')
      ) {
        sources.push({ kind: 'document', id: `InpatientDrgReview/${input.review.fingerprint}`, relationship: 'trigger' })
      }
      const usageContext = {
        workspaceId: event.workspaceId,
        epoch: event.epoch,
        taskId: row.task_id,
        actorId: basis.context.actorId,
        ...(basis.context.practitionerRoleId === undefined ? {} : { practitionerRoleId: basis.context.practitionerRoleId }),
        caseId: row.admission_id,
        encounterId: row.admission_id,
        trigger: 'automatic' as const,
        sources,
      }
      const postoperative = row.stage === 'postoperative'
      const generationSchema = postoperative ? inpatientDrgAgentPostGenerationSchema : inpatientDrgAgentGenerationSchema
      const verificationSchema = postoperative ? inpatientDrgAgentPostVerificationSchema : inpatientDrgAgentVerificationSchema
      const parseGeneration = (raw: unknown) => (
        postoperative
          ? inpatientDrgAgentPostGenerationSchema.parse(raw)
          : { ...inpatientDrgAgentGenerationSchema.parse(raw), observations: [] }
      )
      const parseVerification = (raw: unknown) => (
        postoperative
          ? inpatientDrgAgentPostVerificationSchema.parse(raw)
          : { ...inpatientDrgAgentVerificationSchema.parse(raw), observations: [] }
      )
      const normalize = (raw: unknown) => {
        const generated = parseGeneration(raw)
        const { observations, costExplanation } = generated
        this.deps.billing.assertInpatientCostExplanation(
          costExplanation,
          input.costs,
          [],
          input.equivalentSuggestions.flatMap((item) => [
            item.from.chargeDefinition.priceFen,
            item.to.chargeDefinition.priceFen,
            item.unitSavingsFen,
            item.totalSavingsFen,
            item.beforeTotalFen,
            item.afterTotalFen,
          ]),
        )
        if (postoperative && (observations.length !== (input.review?.issues.length ?? 0) || observations.some((observation) => {
          const issue = input.review?.issues.find((item) => item.key === observation.key)
          return !issue
            || observation.evidenceIds.length !== issue.evidence.length
            || new Set(observation.evidenceIds).size !== issue.evidence.length
            || observation.evidenceIds.some((id) => !issue.evidence.includes(id))
        }))) {
          throw new DrgCnError('INPATIENT_DRG_AGENT_INVALID', '术后解释缺少逐项问题或来源引用')
        }
        const candidates = input.estimate
          ? input.estimate.candidates
              .filter((candidate) => candidate.eligibility === 'valid')
              .map((candidate) => ({ ...candidate, materialVersion: candidate.catalogVersion, quantityBasis: candidate.quantityBasis }))
          : input.selection.candidates
              .filter((candidate) => candidate.eligibility === 'valid')
              .map((candidate) => ({
                ...candidate,
                quantityBasis: input.selection.confirmation!.parameters.plannedQuantities.find(
                  (plan) => plan.category === candidate.category,
                )!.basis,
              }))
        const remaining = input.remaining.filter((item) => item.quantity > 0)
        if (generated.items.length !== remaining.length) {
          invalidEstimate = input.estimate !== undefined
          throw new DrgCnError('INPATIENT_DRG_AGENT_INVALID', '模型未完整核对剩余耗材候选')
        }
        const items = generated.items.map((item) => {
          const candidate = candidates.find(
            (entry) => entry.materialId === item.materialId && entry.materialVersion === item.catalogVersion,
          )
          if (
            !candidate?.item
            || remaining.find((value) => value.materialId === item.materialId)?.quantity !== item.quantity
            || item.evidenceIds.length !== 1
            || item.evidenceIds[0] !== candidate.evidence.id
          ) {
            invalidEstimate = input.estimate !== undefined
            throw new DrgCnError('INPATIENT_DRG_AGENT_INVALID', '模型候选、数量或引用超出已核验的本次依据')
          }
          return {
            ...item,
            display: candidate.item.display,
            unit: candidate.item.chargeDefinition.unit,
            unitPriceFen: candidate.item.chargeDefinition.priceFen,
            estimatedFen: candidate.item.chargeDefinition.priceFen * item.quantity,
            quantityBasis: candidate.quantityBasis,
          }
        }).sort((a, b) => a.estimatedFen - b.estimatedFen || a.materialId.localeCompare(b.materialId))
        return { items, observations, costExplanation }
      }
      const generated = await options.provider.completeJson({
        model,
        schemaName: 'inpatient_drg_recommendation',
        jsonSchema: strictOutputSchema(generationSchema),
        systemPrompt: costPrompt + (
          input.estimate
            ? '你是冠脉造影/PCI耗材预计助手。只按 estimate 中当前正式计划、诊断、报告及明确的有限合成院内方案，只选择 remaining 列出的当前清单候选并提出有依据的数量和理由，未选中的等效候选只供说明，不另加到 items。逐项引用 evidence.id；remaining 是本方案核验的数量范围，不得从价格、目录规格、病组目标或隐藏信息推断患者事实。不得将造影与PCI方案混用，不能增加未经核对器械。返回 items 和 costExplanation；身份、单位与金额由业务规则解析，生成不创建预留或收费。'
            : postoperative
              ? `${generationPrompt.replace('返回 items 和 costExplanation', '返回 items、observations 和 costExplanation')} 术后另外逐项解释 review.issues，observations 每项保留原 key，evidenceIds 必须完整引用该问题给出的 evidence。说明额外、未使用、替换或记录计费疑点；无依据的用途保留待核实，不自行关闭待办，不改变诊断、治疗或病组。`
              : generationPrompt
        ),
        userPayload: input,
        usageContext: {
          ...usageContext,
          stage: input.estimate ? `estimate-${row.task_version}-generation` : `${row.stage}-generation`,
        },
        signal: options.signal,
        maxAttempts: 2,
        onBeforeRequest: () => {
          assertCurrent()
        },
        validate: (value) => {
          normalize(value)
          return true
        },
      })
      const { items, observations, costExplanation } = normalize(JSON.parse(generated.content))
      invalidEstimate = false
      assertCurrent()
      const completeVerification = (result: ReturnType<typeof parseVerification>) => {
        const checks = result.observations
        return result.items.length === items.length
          && items.every((item) => result.items.some((check) => check.materialId === item.materialId))
          && (!postoperative || (checks.length === observations.length && observations.every((item) => checks.some((check) => check.key === item.key))))
      }
      const verificationShape = (raw: unknown) => completeVerification(parseVerification(raw))
      const validateVerification = (raw: unknown) => {
        const result = parseVerification(raw)
        return completeVerification(result)
          && result.items.every((check) => check.applicable && check.compatible && check.quantitySupported && check.evidenceSupported)
          && result.observations.every((check) => check.supported)
          && (costExplanation === null || result.costExplanationSupported === true)
      }
      const verified = await options.provider.completeJson({
        model,
        schemaName: 'inpatient_drg_verification',
        jsonSchema: strictOutputSchema(verificationSchema),
        systemPrompt: `${postoperative ? `${verificationPrompt} 同时核验 observations 的每个原问题 key、差异解释和引用是否由 review 的正式事实支持；不能把关闭提示或模型自述当作业务已解决。` : verificationPrompt} 独立核验 costExplanation 仅引用 costs 的确定性金额、分组和缺项，projectionComplete=false时没有将缺价格当零或引用部分预计总额；只允许说明 equivalentSuggestions 中预筛的同组等效替换，不按费用减少用量或更换规格和术式，返回 costExplanationSupported；未提供费用说明时返回 null。`,
        userPayload: { ...input, proposed: items, costExplanation, ...(postoperative ? { observations } : {}) },
        usageContext: {
          ...usageContext,
          stage: input.estimate ? `estimate-${row.task_version}-verification` : `${row.stage}-verification`,
        },
        signal: options.signal,
        maxAttempts: 2,
        onBeforeRequest: () => {
          assertCurrent()
        },
        validate: verificationShape,
      })
      if (!validateVerification(JSON.parse(verified.content))) {
        invalidEstimate = input.estimate !== undefined
        throw new DrgCnError('INPATIENT_DRG_AGENT_INVALID', '独立核验未通过')
      }
      assertCurrent()
      const result = inpatientDrgAgentAnalysisSchema.parse({
        id: row.analysis_id,
        revision: row.revision,
        basisFingerprint: row.basis_fingerprint,
        stage: row.stage,
        createdAt: row.created_at,
        model,
        items,
        observations,
        costExplanation,
        sources: {
          ...(input.selection.confirmation
            ? {
                selectionConfirmationId: input.selection.confirmation.id,
                selectionVersion: input.selection.confirmation.version,
              }
            : {}),
          ...(input.estimate ? { requestId: input.estimate.request.id } : {}),
          evidencePackageId: input.estimate?.evidencePackage.id ?? input.selection.evidencePackage.id,
          evidencePackageVersion: input.estimate?.evidencePackage.version ?? input.selection.evidencePackage.version,
          materialEvidence: (input.estimate?.candidates ?? input.selection.candidates).map((candidate) => candidate.evidence),
        },
      })
      this.deps.runtimeContext.transaction(() => {
        assertCurrent()
        this.deps.repository.markAgentAnalysisSucceeded({
          workspaceId: event.workspaceId,
          epoch: event.epoch,
          analysisId: row.analysis_id,
          taskVersion: row.task_version,
          resultJson: JSON.stringify(result),
        })
        if (input.estimate) {
          this.deps.billing.publishMaterialEstimateAnalysis(row.task_id, result, row.task_version)
        }
      })
      return { status: 'completed' }
    } catch (error) {
      if (
        isDomainCodedError(error)
        && [
          'INPATIENT_DRG_AGENT_STALE',
          'INPATIENT_DRG_FOLLOWUP_INACTIVE',
          'INPATIENT_ESTIMATE_FORBIDDEN',
          'INPATIENT_SCOPE_FORBIDDEN',
          'ROLE_NOT_ALLOWED',
          'INPATIENT_RECORD_ARCHIVED',
          'INPATIENT_ROLE_FORBIDDEN',
        ].includes(error.code)
      ) {
        update('stale', error.code)
        return { status: 'completed' }
      }
      const failure = options.usageControlFailure(error)
      const unknown = options.isOutcomeUnknown(error)
      update(
        unknown ? 'unknown' : failure ? 'blocked' : 'failed',
        unknown ? 'MODEL_OUTCOME_UNKNOWN' : failure?.code ?? (invalidEstimate ? 'INPATIENT_DRG_AGENT_INVALID' : 'INPATIENT_DRG_AGENT_FAILED'),
      )
      return options.deferOnError(event, error, waitUntil) ?? { status: 'completed' }
    }
  }
}
