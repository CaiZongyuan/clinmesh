import { actorKindSchema } from '@clinmesh/contracts/his'
import {
  inpatientDrgFollowupSchema,
  inpatientDrgFollowupStartInputSchema,
  inpatientDrgFollowupStopInputSchema,
  inpatientDrgFollowupTaskSchema,
  type InpatientDrgFollowupTask,
} from '@clinmesh/contracts/inpatient-drg-followup'
import { inpatientDrgSimulationSchema, type InpatientDrgSimulation } from '@clinmesh/contracts/inpatient-drg-simulation'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext, CommandExecutor, OutboxHandlerInput } from '../../../kernel/index.ts'
import { isDomainCodedError } from '../../billing/ports.ts'
import type { DrgFollowupRow, DrgRepository } from '../infra/drg-repository.ts'
import {
  DrgCnError,
  type DrgInpatientContextPort,
  type DrgRuntimeContextPort,
} from '../ports.ts'
import { canonicalJsonHash } from './canonical-json.ts'
import type { InpatientDrg } from './inpatient-drg.ts'

const actorSchema = z.object({
  workspaceId: z.string(),
  epoch: z.string(),
  scenarioRunId: z.string(),
  actorId: z.string(),
  actorKind: actorKindSchema.optional(),
  practitionerId: z.string(),
  practitionerRoleId: z.string(),
  roleCode: z.string(),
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

const eventSchema = z.object({
  taskId: z.string(),
  fingerprint: z.string(),
  version: z.number().int().positive(),
}).strict()

export interface InpatientDrgFollowupDeps {
  readonly repository: DrgRepository
  readonly commands: CommandExecutor
  readonly inpatientContext: DrgInpatientContextPort
  readonly runtimeContext: DrgRuntimeContextPort
  readonly drg: InpatientDrg
  readonly contextStatus: (context: ActorContext) => 'active' | 'inactive' | 'superseded'
  readonly subscribeToCommands?: boolean
}

/** 病例跟进拥有授权与规则结果；病历、收费、分组和模型用量保留各自 owner。 */
export class InpatientDrgFollowup {
  readonly #unsubscribe: () => void

  constructor(private readonly deps: InpatientDrgFollowupDeps) {
    this.#unsubscribe = deps.subscribeToCommands === false
      ? () => undefined
      : deps.commands.subscribe((context, effects) => {
          if (effects.length > 0) this.refreshPending(context.workspaceId, context.epoch)
        })
  }

  close(): void {
    this.#unsubscribe()
  }

  #row(workspaceId: string, epoch: string, admissionId: string): DrgFollowupRow | undefined {
    return this.deps.repository.findFollowupByAdmission(workspaceId, epoch, admissionId)
  }

  #dto(row: DrgFollowupRow): InpatientDrgFollowupTask {
    const simulation = row.result_json === null ? null : inpatientDrgSimulationSchema.parse(JSON.parse(row.result_json))
    const reference = simulation?.paymentReference
    const current = row.status === 'active' && (row.rule_status === 'complete' || row.rule_status === 'incomplete')
    const exceptionAlert = !current || !reference || reference.referenceFen <= 0
      ? 'unknown'
      : BigInt(simulation!.formal.chargesFen) > 3n * BigInt(reference.referenceFen)
        ? 'triggered'
        : 'below-threshold'
    return inpatientDrgFollowupTaskSchema.parse({
      id: row.task_id,
      admissionId: row.admission_id,
      status: row.status,
      version: row.version,
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      reason: row.reason,
      ruleStatus: row.rule_status,
      fingerprint: row.target_fingerprint,
      simulation,
      errorCode: row.error_code,
      exceptionAlert,
      modelRequests: 0,
    })
  }

  #finish(row: DrgFollowupRow, status: 'authorization-lost' | 'archived', reason: string): void {
    this.deps.repository.finishFollowup({
      workspaceId: row.workspace_id,
      epoch: row.epoch,
      taskId: row.task_id,
      status,
      reason,
      now: new Date().toISOString(),
    })
  }

  #binding(row: DrgFollowupRow): ActorContext | undefined {
    if (row.status !== 'active') return undefined
    const context = actorSchema.parse(JSON.parse(row.context_json))
    const recordStatus = this.deps.inpatientContext.readAdmissionRecordStatus(
      { workspaceId: row.workspace_id, epoch: row.epoch },
      row.admission_id,
    )
    if (recordStatus === 'archived') {
      this.#finish(row, 'archived', '病案已归档，停止新的临床分析；结果与待办保留供交接。')
      return undefined
    }
    if (this.deps.contextStatus(context) !== 'active') {
      this.#finish(row, 'authorization-lost', '启动跟进的病例岗位授权已失效，停止新分析并保留待交接结果。')
      return undefined
    }
    try {
      this.deps.inpatientContext.admissionBinding(context, row.admission_id)
    } catch (error) {
      if (!isDomainCodedError(error)) throw error
      this.#finish(row, 'authorization-lost', '病例责任或所属病区已变化，停止原任务的新分析并保留待交接结果。')
      return undefined
    }
    return context
  }

  #evaluate(context: ActorContext, admissionId: string) {
    let simulation: InpatientDrgSimulation | null = null
    let errorCode: string | null = null
    try {
      simulation = this.deps.drg.simulate(context, admissionId, undefined)
      if (simulation.grouping.formal.status !== 'grouped') errorCode = 'DRG_GROUPING_INCOMPLETE'
      else if (!simulation.paymentReference || simulation.paymentReference.referenceFen <= 0) {
        errorCode = 'DRG_PAYMENT_REFERENCE_MISSING'
      }
    } catch (error) {
      if (!isDomainCodedError(error)) throw error
      errorCode = error.code
    }
    const fingerprint = simulation?.fingerprint ?? canonicalJsonHash({
      admissionId,
      errorCode,
      encounterVersion: this.deps.inpatientContext.readEncounterVersion(context, admissionId),
    })
    return { simulation, errorCode, fingerprint }
  }

  /** T3 在每次派发与发布前调用；失权、停止或归档不会返回可继续分析的绑定。 */
  current(taskId: string) {
    const row = this.deps.repository.findFollowupByTaskId(taskId)
    if (row === undefined) throw new DrgCnError('INPATIENT_DRG_FOLLOWUP_NOT_FOUND', '未找到住院跟进任务', 404)
    const context = this.#binding(row)
    if (context === undefined) {
      throw new DrgCnError('INPATIENT_DRG_FOLLOWUP_INACTIVE', '跟进已停止、失权或归档，不能发起分析')
    }
    const evaluation = this.#evaluate(context, row.admission_id)
    return { task: this.#dto(row), context, ...evaluation }
  }

  #snapshot(context: ActorContext, admissionId: string) {
    const row = this.#row(context.workspaceId, context.epoch, admissionId)
    return inpatientDrgFollowupSchema.parse({
      admissionId,
      encounterVersion: this.deps.inpatientContext.readEncounterVersion(context, admissionId),
      task: row ? this.#dto(row) : null,
    })
  }

  state(context: ActorContext, admissionId: string) {
    this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.deps.inpatientContext.readAdmissionBinding(context, admissionId)
    this.refreshPending(context.workspaceId, context.epoch)
    return this.#snapshot(context, admissionId)
  }

  read(context: ActorContext, admissionId: string) {
    try {
      const result = this.state(context, admissionId)
      this.deps.commands.auditRead(context, 'inpatient.drg.followup.read', { admissionId }, 'success')
      return result
    } catch (error) {
      try {
        this.deps.commands.auditRead(context, 'inpatient.drg.followup.read', { admissionId }, 'failed')
      } catch {
        /* Preserve the original rejection. */
      }
      throw error
    }
  }

  start(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientDrgFollowupStartInputSchema.parse(raw)
    return this.deps.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.drg.followup.start',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientDrgFollowupSchema,
      authorize: () => {
        this.deps.inpatientContext.assertRole(context, ['inpatient-doctor'])
        this.deps.inpatientContext.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.deps.inpatientContext.assertNotArchived(context, input.admissionId)
      this.deps.inpatientContext.assertAdmitted(context, input.admissionId)
      if (this.deps.contextStatus(context) !== 'active') {
        throw new DrgCnError('INPATIENT_DRG_FOLLOWUP_FORBIDDEN', '当前岗位授权不能开启病例跟进', 403)
      }
      const existing = this.#row(context.workspaceId, context.epoch, input.admissionId)
      if (existing?.status === 'active') return { data: this.#snapshot(context, input.admissionId), effects: [] }
      if (input.expectedTaskVersion !== (existing?.version ?? 0)) {
        throw new DrgCnError('INPATIENT_DRG_FOLLOWUP_CONFLICT', '跟进版本已变化，请刷新后重试')
      }
      const id = existing?.task_id ?? uuidv7()
      const now = new Date().toISOString()
      this.deps.repository.upsertActiveFollowup({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        taskId: id,
        admissionId: input.admissionId,
        contextJson: JSON.stringify(actorSchema.parse(context)),
        now,
      })
      const row = this.#row(context.workspaceId, context.epoch, input.admissionId)!
      return {
        data: this.#snapshot(context, input.admissionId),
        effects: [{
          kind: existing ? ('updated' as const) : ('created' as const),
          reference: `InpatientDrgFollowup/${id}`,
          versionId: String(row.version),
        }],
      }
    })
  }

  stop(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientDrgFollowupStopInputSchema.parse(raw)
    return this.deps.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.drg.followup.stop',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientDrgFollowupSchema,
      authorize: () => {
        this.deps.inpatientContext.assertRole(context, ['inpatient-doctor'])
        this.deps.inpatientContext.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.deps.inpatientContext.admissionBinding(context, input.admissionId)
      const row = this.#row(context.workspaceId, context.epoch, input.admissionId)
      if (!row) throw new DrgCnError('INPATIENT_DRG_FOLLOWUP_NOT_FOUND', '未找到住院跟进任务', 404)
      if (row.version !== input.expectedTaskVersion) {
        throw new DrgCnError('INPATIENT_DRG_FOLLOWUP_CONFLICT', '跟进版本已变化，请刷新后重试')
      }
      if (row.status !== 'active') throw new DrgCnError('INPATIENT_DRG_FOLLOWUP_INACTIVE', '跟进已停止、失权或归档')
      this.deps.repository.stopFollowup({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        taskId: row.task_id,
        reason: input.reason,
        now: new Date().toISOString(),
      })
      return {
        data: this.#snapshot(context, input.admissionId),
        effects: [{
          kind: 'updated' as const,
          reference: `InpatientDrgFollowup/${row.task_id}`,
          versionId: String(row.version + 1),
        }],
      }
    })
  }

  /** 现有 pump 与公开读取恢复丢失通知；不依赖页面存在，也不新建调度器。 */
  refreshPending(workspaceId?: string, epoch?: string, preloadedRows?: readonly DrgFollowupRow[]): void {
    const rows = preloadedRows ?? this.deps.repository.listActiveFollowups(workspaceId, epoch)
    for (const row of rows) {
      const context = this.#binding(row)
      if (!context) continue
      const evaluation = this.#evaluate(context, row.admission_id)
      if (row.target_fingerprint === evaluation.fingerprint) continue
      this.deps.runtimeContext.transaction(() => {
        this.deps.repository.markFollowupTargetFingerprint({
          workspaceId: row.workspace_id,
          epoch: row.epoch,
          taskId: row.task_id,
          fingerprint: evaluation.fingerprint,
          ruleStatus: row.result_json === null ? 'pending' : 'stale',
          now: new Date().toISOString(),
        })
        const dedupKey = `${row.task_id}:${row.version}:${evaluation.fingerprint}`
        this.deps.runtimeContext.requeueOrEnqueueOutbox({
          context,
          kind: 'inpatient.drg.followup',
          dedupKey,
          payload: { taskId: row.task_id, fingerprint: evaluation.fingerprint, version: row.version },
        })
      })
    }
  }

  async process(event: OutboxHandlerInput) {
    return this.deps.runtimeContext.transaction(() => {
      const input = eventSchema.parse(event.payload)
      const row = this.deps.repository.findFollowupByWorkspaceTaskId(event.workspaceId, event.epoch, input.taskId)
      if (!row || row.status !== 'active' || row.version !== input.version || row.target_fingerprint !== input.fingerprint) {
        return { status: 'completed' as const }
      }
      const context = this.#binding(row)
      if (!context) return { status: 'completed' as const }
      const evaluation = this.#evaluate(context, row.admission_id)
      if (evaluation.fingerprint !== input.fingerprint) {
        this.refreshPending(row.workspace_id, row.epoch)
        return { status: 'completed' as const }
      }
      this.deps.repository.saveFollowupEvaluationResult({
        workspaceId: row.workspace_id,
        epoch: row.epoch,
        taskId: row.task_id,
        version: input.version,
        fingerprint: input.fingerprint,
        resultJson: evaluation.simulation === null ? null : JSON.stringify(evaluation.simulation),
        errorCode: evaluation.errorCode,
        ruleStatus: evaluation.errorCode === null ? 'complete' : 'incomplete',
        now: new Date().toISOString(),
      })
      return { status: 'completed' as const }
    })
  }
}
