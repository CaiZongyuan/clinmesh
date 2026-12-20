import { actorKindSchema } from '@clinmesh/contracts/his'
import { inpatientDrgAgentAnalysisSchema } from '@clinmesh/contracts/inpatient-drg-agent'
import {
  inpatientMaterialEstimateConfirmInputSchema,
  inpatientMaterialEstimateDraftSchema,
  inpatientMaterialEstimateRequestInputSchema,
  inpatientMaterialEstimateSaveInputSchema,
  inpatientMaterialEstimateSchema,
  inpatientMaterialEstimatesSchema,
} from '@clinmesh/contracts/inpatient-material-estimate'
import { inpatientAdHocPciConversionSchema, type SurgeryExecutionStage } from '@clinmesh/contracts/inpatient-surgery'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  WorkspaceContextError,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
  type CommandTransaction,
} from '../../../kernel/index.ts'
import {
  materialEstimateBasisSchema,
  PCI_EQUIVALENT_GROUPS,
  supportsMaterialEstimate,
} from '../domain/inpatient-cost-helpers.ts'
import type { InpatientBillingRepository, MaterialEstimateDbRow } from '../infra/inpatient-billing-repository.ts'
import {
  BillingError,
  isDomainCodedError,
  type BillingInpatientContextPort,
  type BillingMaterialEstimateBasisResult,
  type BillingMaterialEstimateCurrent,
  type BillingModelTaskPort,
  type DrgMaterialEstimateReadPort,
  type InpatientDrgAgentAnalysis,
} from '../ports.ts'
import { readInpatientCostsFromDeps } from './inpatient-costs.ts'
import { readMaterialEstimateBasisFromDeps } from './inpatient-material-estimate-basis.ts'
import type { InpatientMaterialPlans } from './inpatient-material-plans.ts'
import type { InpatientMaterialReservations } from './inpatient-material-reservations.ts'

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
}).strict().transform(({ actorKind, agentGrantId, agentGrantPurpose, autoProposalId, delegatedSessionId, delegatingActorId, ...context }) => ({
  ...context,
  ...(actorKind === undefined ? {} : { actorKind }),
  ...(agentGrantId === undefined ? {} : { agentGrantId }),
  ...(agentGrantPurpose === undefined ? {} : { agentGrantPurpose }),
  ...(autoProposalId === undefined ? {} : { autoProposalId }),
  ...(delegatedSessionId === undefined ? {} : { delegatedSessionId }),
  ...(delegatingActorId === undefined ? {} : { delegatingActorId }),
}))

const estimateReaderOperations = [
  'inpatient.surgery.request',
  'inpatient.surgery.convert-to-pci',
  'inpatient.material-estimate.read',
  'inpatient.material-estimate.request',
  'inpatient.material-estimate.save',
  'inpatient.material-estimate.confirm',
  'inpatient.material-estimate.cancel',
]

function stoppedPlanReason(status: string | undefined, started = false): string {
  const reason = status === 'cancelled'
    ? '计划已取消'
    : status === 'completed'
      ? '手术已完成'
      : started
        ? '手术已开始'
        : '手术计划已不可用'
  return `${reason}，原预计不能继续应用`
}

export interface InpatientMaterialEstimateOptions {
  readonly repository: InpatientBillingRepository
  readonly inpatientContext: BillingInpatientContextPort
  readonly modelTasks: BillingModelTaskPort
  readonly commands: CommandExecutor
  readonly reservations: InpatientMaterialReservations
  readonly materialPlans: InpatientMaterialPlans
  readonly getDrgReadPort: () => DrgMaterialEstimateReadPort | undefined
  readonly contextStatus: (context: ActorContext, operations: readonly string[]) => 'active' | 'inactive' | 'superseded'
}

/** 单次预计拥有意图和工作稿，生成/核验/计量/未知恢复沿用住院分析执行器。 */
export class InpatientMaterialEstimate {
  readonly #repository: InpatientBillingRepository
  readonly #inpatientContext: BillingInpatientContextPort
  readonly #modelTasks: BillingModelTaskPort
  readonly #commands: CommandExecutor
  readonly #reservations: InpatientMaterialReservations
  readonly #materialPlans: InpatientMaterialPlans
  readonly #getDrgReadPort: () => DrgMaterialEstimateReadPort | undefined
  readonly #contextStatus: (context: ActorContext, operations: readonly string[]) => 'active' | 'inactive' | 'superseded'
  readonly #unsubscribe: () => void

  constructor(options: InpatientMaterialEstimateOptions) {
    this.#repository = options.repository
    this.#inpatientContext = options.inpatientContext
    this.#modelTasks = options.modelTasks
    this.#commands = options.commands
    this.#reservations = options.reservations
    this.#materialPlans = options.materialPlans
    this.#getDrgReadPort = options.getDrgReadPort
    this.#contextStatus = options.contextStatus
    this.#unsubscribe = options.commands.subscribe((context, effects) => {
      if (effects.length > 0) this.refreshPending(context.workspaceId, context.epoch)
    })
  }

  close(): void {
    this.#unsubscribe()
  }

  #basisDeps() {
    return {
      repository: this.#repository,
      inpatientContext: this.#inpatientContext,
      reservations: this.#reservations,
      materialPlans: this.#materialPlans,
      getDrgReadPort: this.#getDrgReadPort,
    }
  }

  #rows(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, admissionId?: string): MaterialEstimateDbRow[] {
    return this.#repository.listMaterialEstimates(context, admissionId)
  }

  #row(context: ActorContext, admissionId: string, requestId: string, stage: SurgeryExecutionStage = 'primary') {
    return this.#rows(context, admissionId).find(row => row.request_id === requestId && row.surgery_stage === stage)
  }

  #activeStageForRequest(context: ActorContext, admissionId: string, requestId: string): SurgeryExecutionStage {
    const request = this.#inpatientContext.readSurgery(context, admissionId).requests.find(item => item.id === requestId)
    return request?.status === 'standby-pci' && request.adHocPci?.status === 'converted' ? 'ad-hoc-pci' : 'primary'
  }

  #authorize(context: ActorContext, admissionId: string, operation: string): void {
    this.#inpatientContext.assertRole(context, ['inpatient-doctor'])
    this.#inpatientContext.assertNotArchived(context, admissionId)
    this.#inpatientContext.assertAdmitted(context, admissionId)
    if (this.#contextStatus(context, [operation]) !== 'active') {
      throw new BillingError('INPATIENT_ESTIMATE_FORBIDDEN', '当前岗位不能准备本次预计', 403)
    }
  }

  current(taskId: string): BillingMaterialEstimateCurrent | undefined {
    const row = this.#repository.findMaterialEstimateByTaskId(taskId)
    if (row === undefined) return undefined
    const context = contextSchema.parse(JSON.parse(row.context_json))
    try {
      this.#authorize(context, row.admission_id, row.authorization_operation)
    } catch (error) {
      if (error instanceof WorkspaceContextError) {
        throw new BillingError('INPATIENT_DRG_AGENT_STALE', '原预计所属 Workspace/Epoch 已失效')
      }
      throw error
    }
    if (row.status !== 'active') {
      throw new BillingError('INPATIENT_DRG_AGENT_STALE', '本次预计已取消')
    }
    // 终态先退出；后面的完整复查仍防止其他连接在装配期间改变状态。
    const request = this.#inpatientContext.readSurgeryRequest(context, row.admission_id, row.request_id)
    const started = this.#inpatientContext.hasSurgeryExecutionForStage(context, row.admission_id, row.request_id, row.surgery_stage)
    const stageActive = row.surgery_stage === 'ad-hoc-pci'
      ? request?.status === 'standby-pci' && request.adHocPciJson !== null
        && inpatientAdHocPciConversionSchema.parse(JSON.parse(request.adHocPciJson)).status === 'converted'
      : request !== undefined && ['requested', 'ready'].includes(request.status)
    if (request === undefined || !stageActive || started) {
      throw new BillingError('INPATIENT_DRG_AGENT_STALE', stoppedPlanReason(request?.status, started))
    }
    const basis = readMaterialEstimateBasisFromDeps(this.#basisDeps(), context, row.admission_id, row.request_id, row.surgery_stage)
    const basisActive = row.surgery_stage === 'ad-hoc-pci'
      ? basis.request.status === 'standby-pci' && basis.request.adHocPci?.status === 'converted'
      : ['requested', 'ready'].includes(basis.request.status)
    if (!basisActive) {
      throw new BillingError('INPATIENT_DRG_AGENT_STALE', stoppedPlanReason(basis.request.status))
    }
    if (this.#inpatientContext.readSurgery(context, row.admission_id).inProgress.some(
      item => item.requestId === row.request_id && (item.executionStage ?? 'primary') === row.surgery_stage,
    )) {
      throw new BillingError('INPATIENT_DRG_AGENT_STALE', stoppedPlanReason(basis.request.status, true))
    }
    return { ...basis, context, task: { id: row.task_id, admissionId: row.admission_id, version: row.version }, errorCode: null }
  }

  #dto(context: ActorContext, row: MaterialEstimateDbRow, currentBasis?: BillingMaterialEstimateBasisResult) {
    let original: BillingMaterialEstimateCurrent | undefined
    let stoppedReason = '原预计记录已不可用；保留快照只读'
    try {
      original = this.current(row.task_id)
    } catch (error) {
      if (!isDomainCodedError(error)) throw error
      stoppedReason = error.code === 'INPATIENT_ESTIMATE_FORBIDDEN'
        ? '原预计岗位授权已失效，保留快照只读；请由当前主管医生重新预计'
        : error.code === 'INPATIENT_SCOPE_FORBIDDEN' || error.code === 'ROLE_NOT_ALLOWED'
          ? '原预计岗位已不负责本次住院，保留快照只读；请由当前主管医生重新预计'
          : `${error.message}；保留快照只读`
    }
    const canContinue = original !== undefined
    const snapshot = materialEstimateBasisSchema.parse(JSON.parse(row.basis_json))
    const basis = context.roleCode === 'inpatient-doctor' && (canContinue || this.#contextStatus(context, estimateReaderOperations) === 'active')
      ? currentBasis ?? original ?? readMaterialEstimateBasisFromDeps(this.#basisDeps(), context, row.admission_id, row.request_id, row.surgery_stage)
      : {
          request: snapshot.request,
          fingerprint: original?.fingerprint ?? '',
          missing: original?.missing ?? [stoppedReason],
          candidates: snapshot.candidates,
        }
    const liveInput = 'input' in basis ? basis.input : undefined
    const drgReadPort = this.#getDrgReadPort()
    const rows = drgReadPort === undefined ? [] : drgReadPort.readAnalyses(row.workspace_id, row.epoch, row.task_id)
    const latest = rows.find(item => item.task_version === row.version)
    const unresolved = rows.find(item => item.status === 'unknown')
    const published = rows.find(item => item.result_json !== null)
    const analysis = published?.result_json ? inpatientDrgAgentAnalysisSchema.parse(JSON.parse(published.result_json)) : null
    const draft = row.draft_json ? inpatientMaterialEstimateDraftSchema.parse(JSON.parse(row.draft_json)) : null
    const fingerprint = basis.fingerprint || row.basis_fingerprint
    const changed = latest !== undefined && latest.basis_fingerprint !== fingerprint
    let status: z.infer<typeof inpatientMaterialEstimateSchema>['status'] = latest?.status ?? 'queued'
    if (basis.missing.length > 0) status = 'incomplete'
    if (changed) status = draft?.basisFingerprint === fingerprint ? 'blocked' : 'stale'
    if (!canContinue) status = 'stale'
    if (unresolved !== undefined) status = 'unknown'
    if (row.status === 'cancelled') status = 'cancelled'
    return inpatientMaterialEstimateSchema.parse({
      id: row.task_id,
      admissionId: row.admission_id,
      requestId: row.request_id,
      ...(row.surgery_stage === 'ad-hoc-pci' ? { surgeryStage: 'ad-hoc-pci' as const } : {}),
      version: row.version,
      requestVersion: basis.request.version,
      status,
      basisFingerprint: fingerprint,
      failureCode: unresolved !== undefined ? 'MODEL_OUTCOME_UNKNOWN' : changed ? 'INPATIENT_ESTIMATE_ANALYSIS_STALE' : latest?.error_code ?? null,
      missing: basis.missing,
      candidates: basis.candidates,
      analysis,
      draft,
      candidateItems: analysis !== null && analysis.basisFingerprint === fingerprint && analysis.id !== draft?.analysisId ? analysis.items : [],
      planBasis: this.#materialPlans.forRequest(context, row.admission_id, row.request_id, row.surgery_stage),
      equivalentSuggestions: liveInput?.equivalentSuggestions ?? [],
      materialDraftDeltaFen: draft !== null && draft.confirmedRevision === draft.revision
        ? null
        : 'materialDraftDeltaFen' in basis ? basis.materialDraftDeltaFen : null,
      materialDraftReservationBasis: 'materialDraftReservationBasis' in basis ? basis.materialDraftReservationBasis : null,
      costs: liveInput?.costs ?? readInpatientCostsFromDeps(this.#basisDeps(), context, row.admission_id),
    })
  }

  list(context: ActorContext, admissionId: string) {
    this.#inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.#inpatientContext.readAdmissionBinding(context, admissionId)
    const rows = this.#rows(context, admissionId)
    // 使用当前读者的受信权限；非医生读取持久快照，不借用原医生装配权限。
    const estimates = rows.map(row => this.#dto(context, row))
    const canInspectUnprepared = context.roleCode === 'inpatient-doctor' && this.#contextStatus(context, estimateReaderOperations) === 'active'
    const unprepared = !canInspectUnprepared
      ? []
      : this.#inpatientContext.readSurgery(context, admissionId).requests.flatMap(request => {
          const items: Array<{ requestId: string; surgeryStage?: 'ad-hoc-pci'; requestVersion: number; basisFingerprint: string }> = []
          if (
            supportsMaterialEstimate(request.plannedProcedure.coding.code)
            && ['requested', 'ready'].includes(request.status)
            && !rows.some(row => row.request_id === request.id && row.surgery_stage === 'primary')
          ) {
            items.push({
              requestId: request.id,
              requestVersion: request.version,
              basisFingerprint: readMaterialEstimateBasisFromDeps(this.#basisDeps(), context, admissionId, request.id, 'primary').fingerprint,
            })
          }
          if (
            request.status === 'standby-pci'
            && request.adHocPci?.status === 'converted'
            && supportsMaterialEstimate(request.adHocPci.procedure.coding.code)
            && !rows.some(row => row.request_id === request.id && row.surgery_stage === 'ad-hoc-pci')
          ) {
            items.push({
              requestId: request.id,
              surgeryStage: 'ad-hoc-pci',
              requestVersion: request.version,
              basisFingerprint: readMaterialEstimateBasisFromDeps(this.#basisDeps(), context, admissionId, request.id, 'ad-hoc-pci').fingerprint,
            })
          }
          return items
        })
    return inpatientMaterialEstimatesSchema.parse({ admissionId, estimates, unprepared })
  }

  #create(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    operation: MaterialEstimateDbRow['authorization_operation'],
    stage: SurgeryExecutionStage = 'primary',
  ): MaterialEstimateDbRow {
    const id = uuidv7()
    const basis = readMaterialEstimateBasisFromDeps(this.#basisDeps(), context, admissionId, requestId, stage)
    this.#repository.insertMaterialEstimate(context, {
      taskId: id,
      admissionId,
      requestId,
      surgeryStage: stage,
      contextJson: JSON.stringify(contextSchema.parse(context)),
      authorizationOperation: operation,
      basisJson: JSON.stringify(basis.input.estimate),
      basisFingerprint: basis.fingerprint,
      createdAt: this.#inpatientContext.virtualTime(context),
    })
    return this.#row(context, admissionId, requestId, stage)!
  }

  automatic(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    transaction: CommandTransaction,
    stage: SurgeryExecutionStage = 'primary',
  ): void {
    const request = this.#inpatientContext.readSurgery(context, admissionId).requests.find(item => item.id === requestId)!
    const code = stage === 'ad-hoc-pci' ? request.adHocPci?.procedure.coding.code : request.plannedProcedure.coding.code
    if (code === undefined || !supportsMaterialEstimate(code)) return
    const operation = stage === 'ad-hoc-pci' ? 'inpatient.surgery.convert-to-pci' : 'inpatient.surgery.request'
    const row = this.#create(context, admissionId, requestId, operation, stage)
    try {
      this.#queue(row, transaction)
    } catch (error) {
      if (!isDomainCodedError(error)) throw error
    }
  }

  #queue(row: MaterialEstimateDbRow, transaction?: CommandTransaction): void {
    const basis = this.current(row.task_id)
    if (basis === undefined || basis.missing.length > 0) return
    const drgReadPort = this.#getDrgReadPort()
    if (drgReadPort !== undefined) {
      drgReadPort.enqueueEstimate(basis, transaction)
    }
    this.#repository.markMaterialEstimateQueued(
      { workspaceId: row.workspace_id, epoch: row.epoch },
      row.task_id,
      row.version,
      JSON.stringify(basis.input.estimate),
      basis.fingerprint,
    )
  }

  /** 在调用方事务内取消指定手术阶段的活动耗材预计（例如放弃已转换的同台 PCI 计划）。 */
  cancelStageInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
    effects: CommandEffect[],
  ): void {
    const estimateRow = this.#repository.findActiveMaterialEstimateIdForStage(context, admissionId, requestId, stage)
    if (estimateRow === undefined) return
    this.#repository.cancelMaterialEstimateVersioned(context, estimateRow.task_id, estimateRow.version)
    effects.push({
      kind: 'updated',
      reference: `InpatientMaterialEstimate/${estimateRow.task_id}`,
      versionId: String(estimateRow.version + 1),
    })
  }

  refreshPending(workspaceId?: string, epoch?: string): void {
    const rows = this.#repository.listPendingAutomaticMaterialEstimates(workspaceId, epoch)
    for (const row of rows) {
      try {
        this.#repository.runTransaction(() => this.#queue(row))
      } catch (error) {
        if (!isDomainCodedError(error)) throw error
      }
    }
  }

  request(context: ActorContext, raw: unknown, key: string, cancel = false) {
    const input = inpatientMaterialEstimateRequestInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey: key,
      operation: `inpatient.material-estimate.${cancel ? 'cancel' : 'request'}`,
      expectedVersions: {},
      dataSchema: inpatientMaterialEstimateSchema,
      authorize: () => this.#authorize(context, input.admissionId, `inpatient.material-estimate.${cancel ? 'cancel' : 'request'}`),
    }, transaction => {
      const stage = this.#activeStageForRequest(context, input.admissionId, input.requestId)
      let row = this.#row(context, input.admissionId, input.requestId, stage)
      const basis = readMaterialEstimateBasisFromDeps(this.#basisDeps(), context, input.admissionId, input.requestId, stage)
      if ((row?.version ?? 0) !== input.expectedVersion || basis.request.version !== input.expectedRequestVersion || basis.fingerprint !== input.expectedBasisFingerprint) {
        throw new BillingError('INPATIENT_ESTIMATE_CONFLICT', '计划、预计或正式依据已变化，请刷新核对')
      }
      const procedureCode = stage === 'ad-hoc-pci' ? basis.request.adHocPci?.procedure.coding.code : basis.request.plannedProcedure.coding.code
      const stageActive = stage === 'ad-hoc-pci'
        ? (basis.request.status === 'standby-pci' && basis.request.adHocPci?.status === 'converted')
        : ['requested', 'ready'].includes(basis.request.status)
      if (procedureCode === undefined || !supportsMaterialEstimate(procedureCode) || !stageActive) {
        throw new BillingError('INPATIENT_DRG_AGENT_STALE', '该计划不支持本次预计')
      }
      if (row === undefined && cancel) {
        throw new BillingError('INPATIENT_ESTIMATE_CONFLICT', '本计划尚无预计意图，无需取消')
      }
      if (row !== undefined && !cancel) {
        const drgReadPort = this.#getDrgReadPort()
        const rows = drgReadPort === undefined ? [] : drgReadPort.readAnalyses(context.workspaceId, context.epoch, row.task_id)
        const unknown = this.#modelTasks.hasPendingModelTaskStep(context.workspaceId, row.task_id)
        if (unknown || rows.some(item => item.status === 'unknown' || item.status === 'running')) {
          throw new BillingError('MODEL_OUTCOME_UNKNOWN', '原请求仍在执行或结果未知，请先核查原尝试；不会重新派发')
        }
      }
      if (row === undefined) {
        row = this.#create(context, input.admissionId, input.requestId, 'inpatient.material-estimate.request', stage)
      } else {
        this.#repository.updateMaterialEstimateRequest(context, {
          taskId: row.task_id,
          version: row.version,
          contextJson: cancel ? row.context_json : JSON.stringify(contextSchema.parse(context)),
          authorizationOperation: cancel ? row.authorization_operation : 'inpatient.material-estimate.request',
          basisJson: JSON.stringify(basis.input.estimate),
          basisFingerprint: basis.fingerprint,
          status: cancel ? 'cancelled' : 'active',
          automaticPending: cancel ? 0 : 1,
        })
      }
      row = this.#row(context, input.admissionId, input.requestId, stage)!
      if (!cancel) this.#queue(row, transaction)
      return {
        data: this.#dto(context, row),
        effects: [{ kind: 'updated' as const, reference: `InpatientMaterialEstimate/${row.task_id}`, versionId: String(row.version) }],
      }
    })
  }

  save(context: ActorContext, raw: unknown, key: string) {
    const input = inpatientMaterialEstimateSaveInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey: key,
      operation: 'inpatient.material-estimate.save',
      expectedVersions: {},
      dataSchema: inpatientMaterialEstimateSchema,
      authorize: () => this.#authorize(context, input.admissionId, 'inpatient.material-estimate.save'),
    }, () => {
      const stage = this.#activeStageForRequest(context, input.admissionId, input.requestId)
      const row = this.#row(context, input.admissionId, input.requestId, stage)
      if (row === undefined || row.version !== input.expectedVersion) {
        throw new BillingError('INPATIENT_ESTIMATE_CONFLICT', '预计版本已变化')
      }
      const state = this.#dto(context, row)
      const previous = state.draft
      if (
        state.status === 'cancelled'
        || state.basisFingerprint !== input.expectedBasisFingerprint
        || (previous?.revision ?? 0) !== input.expectedDraftRevision
      ) {
        throw new BillingError('INPATIENT_ESTIMATE_CONFLICT', '工作稿或依据已变化，请审阅最新差异')
      }
      if (input.analysisId !== null && (state.analysis === null || state.analysis.id !== input.analysisId || state.analysis.basisFingerprint !== state.basisFingerprint)) {
        throw new BillingError('INPATIENT_DRG_AGENT_STALE', '不能采用旧生成结果')
      }
      const draft = inpatientMaterialEstimateDraftSchema.parse({
        items: input.items,
        note: input.note,
        analysisId: input.analysisId,
        revision: input.expectedDraftRevision + 1,
        basisFingerprint: state.basisFingerprint,
        edited: true,
        updatedAt: this.#inpatientContext.virtualTime(context),
        updatedBy: context.actorId,
        confirmedRevision: previous?.confirmedRevision ?? null,
        reservationIds: previous?.reservationIds ?? [],
      })
      this.#storeDraft(row, draft)
      const currentBasis = readMaterialEstimateBasisFromDeps(this.#basisDeps(), context, input.admissionId, input.requestId, stage)
      if (currentBasis.fingerprint !== draft.basisFingerprint) {
        this.#storeDraft(row, { ...draft, basisFingerprint: currentBasis.fingerprint, analysisId: null })
      }
      return {
        data: this.#dto(context, row, currentBasis),
        effects: [{ kind: 'updated' as const, reference: `InpatientMaterialDraft/${row.task_id}`, versionId: String(draft.revision) }],
      }
    })
  }

  #storeDraft(row: MaterialEstimateDbRow, draft: z.infer<typeof inpatientMaterialEstimateDraftSchema>): void {
    const serialized = JSON.stringify(draft)
    this.#repository.updateMaterialEstimateDraft({ workspaceId: row.workspace_id, epoch: row.epoch }, row.task_id, serialized)
    row.draft_json = serialized
  }

  publish(taskId: string, analysis: InpatientDrgAgentAnalysis, version: number): void {
    const row = this.#repository.findMaterialEstimateByTaskId(taskId)
    if (row === undefined) throw new BillingError('INPATIENT_ESTIMATE_NOT_FOUND', '未找到耗材预计任务', 404)
    if (row.version !== version || row.status !== 'active') return
    const previous = row.draft_json ? inpatientMaterialEstimateDraftSchema.parse(JSON.parse(row.draft_json)) : null
    if (previous !== null) return
    this.#storeDraft(row, inpatientMaterialEstimateDraftSchema.parse({
      revision: 1,
      basisFingerprint: analysis.basisFingerprint,
      analysisId: analysis.id,
      items: analysis.items.map(({ materialId, catalogVersion, quantity, reason }) => ({ materialId, catalogVersion, quantity, reason })),
      note: '',
      edited: false,
      updatedAt: analysis.createdAt,
      updatedBy: 'system',
      confirmedRevision: null,
      reservationIds: [],
    }))
  }

  confirm(context: ActorContext, raw: unknown, key: string) {
    const input = inpatientMaterialEstimateConfirmInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey: key,
      operation: 'inpatient.material-estimate.confirm',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientMaterialEstimateSchema,
      authorize: () => this.#authorize(context, input.admissionId, 'inpatient.material-estimate.confirm'),
    }, () => {
      const stage = this.#activeStageForRequest(context, input.admissionId, input.requestId)
      const row = this.#row(context, input.admissionId, input.requestId, stage)
      if (row === undefined || row.version !== input.expectedVersion) {
        throw new BillingError('INPATIENT_ESTIMATE_CONFLICT', '预计版本已变化')
      }
      const basis = readMaterialEstimateBasisFromDeps(this.#basisDeps(), context, input.admissionId, input.requestId, stage)
      const state = this.#dto(context, row, basis)
      const draft = state.draft
      const drgEnabled = this.#getDrgReadPort() !== undefined
      const blockedStatuses = drgEnabled
        ? ['stale', 'cancelled', 'unknown', 'queued', 'running']
        : ['stale', 'cancelled', 'unknown', 'running']
      if (
        draft === null
        || draft.revision !== input.expectedDraftRevision
        || state.basisFingerprint !== input.expectedBasisFingerprint
        || draft.basisFingerprint !== state.basisFingerprint
        || blockedStatuses.includes(state.status)
      ) {
        throw new BillingError('INPATIENT_ESTIMATE_CONFLICT', '工作稿或依据已变化，请核对后确认')
      }
      if (draft.confirmedRevision === draft.revision) {
        throw new BillingError('INPATIENT_ESTIMATE_ALREADY_CONFIRMED', '此工作稿已确认，请查看原预留或修改后重新审阅')
      }
      if (
        draft.items.length === 0
        || draft.items.some(item => !state.candidates.some(
          candidate => candidate.eligibility === 'valid'
            && candidate.materialId === item.materialId
            && candidate.catalogVersion === item.catalogVersion
            && candidate.expectedQuantity === item.quantity,
        ))
      ) {
        throw new BillingError('INPATIENT_DRG_PLAN_UNSUPPORTED', '清单含未经适用、兼容或数量依据核验的材料，请先核实')
      }
      if (PCI_EQUIVALENT_GROUPS.some(group => draft.items.filter(item => group.members.some(member => member.materialId === item.materialId)).length > 1)) {
        throw new BillingError('INPATIENT_DRG_PLAN_UNSUPPORTED', '同一合成等效组只能选择一种产品，不能增加该类计划数量')
      }
      const effects: CommandEffect[] = []
      const selectionConfirmation = this.#inpatientContext.confirmPciSelectionDraftInTransaction(
        context,
        input.admissionId,
        input.requestId,
        draft.items.map(item => item.materialId),
        effects,
      )
      const reservations = this.#reservations.replaceReservationsInTransaction(context, {
        admissionId: input.admissionId,
        requestId: input.requestId,
        expectedRequestVersion: input.expectedRequestVersion,
        encounterVersion: input.encounterVersion,
        items: draft.items,
        expectedReservationFingerprint: input.expectedReservationFingerprint,
        reason: input.reason,
      }, effects)
      const reservationIds = reservations.reservations
        .filter(item => item.requestId === input.requestId && (item.surgeryStage ?? 'primary') === stage && item.status === 'reserved')
        .map(item => item.id)
      this.#materialPlans.confirmEstimate(context, input.admissionId, {
        taskId: row.task_id,
        requestId: input.requestId,
        surgeryStage: stage,
        draft,
        basis: {
          ...basis,
          input: { ...basis.input, selection: { ...basis.input.selection, confirmation: selectionConfirmation } },
        },
        reservationIds,
      }, effects)
      this.#storeDraft(row, {
        ...draft,
        confirmedRevision: draft.revision,
        reservationIds,
      })
      effects.push({ kind: 'updated', reference: `InpatientMaterialDraft/${row.task_id}`, versionId: String(draft.revision) })
      return { data: this.#dto(context, row, basis), effects }
    })
  }
}
