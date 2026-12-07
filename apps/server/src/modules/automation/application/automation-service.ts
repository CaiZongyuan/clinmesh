import { randomUUID } from 'node:crypto'
import type {
  ActorInboxItem,
  ActorInboxState,
  AutomationSchedule,
  CoordinatedTask,
  CoordinatedTaskBlockKind,
  CreateAutomationScheduleRequest,
  CreateWebhookChannelRequest,
  WebhookChannel,
} from '@clinmesh/contracts/automation'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import type { DataGovernancePort } from '../../data-governance/ports.ts'
import {
  computeInitialNextRunAt,
  computeNextRunAfterExecution,
  formatWebhookPayload,
  maskWebhookUrl,
} from '../domain/schedule-cadence.ts'
import { AutomationRepository } from '../infra/automation-repository.ts'
import {
  assertSafeWebhookUrl,
  createWebhookSecretsStore,
  type WebhookSecretsStore,
} from '../infra/webhook-secrets-store.ts'
import {
  AutomationError,
  type AutomationActorContext,
  type AutomationAgentTurnRunner,
  type AutomationPort,
  type AutomationScheduleHandler,
  type CreateCoordinatedTaskInput,
  type PostInboxInput,
  type TickSchedulesResult,
} from '../ports.ts'

export type WebhookFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

export interface AutomationServiceOptions {
  readonly database: ClinMeshDatabase
  readonly dataGovernance: DataGovernancePort
  readonly now?: (() => Date) | undefined
  readonly fetchImpl?: WebhookFetchLike | undefined
  readonly allowLoopbackWebhooks?: boolean | undefined
  readonly permissionChecker?: ((schedule: AutomationSchedule) => boolean | Promise<boolean>) | undefined
}

export class AutomationService implements AutomationPort {
  readonly #repo: AutomationRepository
  readonly #secrets: WebhookSecretsStore
  readonly #now: () => Date
  readonly #fetchImpl: WebhookFetchLike
  readonly #allowLoopbackWebhooks: boolean
  readonly #permissionChecker: ((schedule: AutomationSchedule) => boolean | Promise<boolean>) | undefined
  readonly #handlers = new Map<string, AutomationScheduleHandler>()
  #agentTurnRunner: AutomationAgentTurnRunner | undefined

  constructor(options: AutomationServiceOptions) {
    this.#repo = new AutomationRepository(options.database)
    this.#secrets = createWebhookSecretsStore(options.dataGovernance.runtimeDataDir)
    this.#now = options.now ?? (() => new Date())
    this.#fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.#allowLoopbackWebhooks = options.allowLoopbackWebhooks === true
    this.#permissionChecker = options.permissionChecker

    // Built-in default doctor reminder handler
    this.registerHandler('reminder.notify', async (ctx) => {
      const body = typeof ctx.schedule.payload.body === 'string' && ctx.schedule.payload.body.length > 0
        ? ctx.schedule.payload.body
        : (ctx.schedule.description || `定时提醒已触发：${ctx.schedule.title}`)
      const targetSpace = typeof ctx.schedule.payload.targetSpace === 'string'
        ? ctx.schedule.payload.targetSpace
        : 'research'
      await this.postInboxItem({
        workspaceId: ctx.schedule.workspaceId,
        actorId: ctx.schedule.createdByActorId,
        kind: 'reminder',
        title: ctx.schedule.title,
        body,
        reason: `来自定时提醒（${ctx.schedule.attribution}）`,
        targetSpace,
        dedupKey: ctx.idempotencyKey,
        notifyWebhooks: ctx.schedule.channelTargets.length > 0,
        channelTargets: ctx.schedule.channelTargets,
      })
      return { summary: `已向 ${ctx.schedule.createdByActorId} 投递提醒：${ctx.schedule.title}` }
    })
  }

  registerHandler(handlerKey: string, handler: AutomationScheduleHandler): void {
    this.#handlers.set(handlerKey, handler)
  }

  attachAgentTurnRunner(runner: AutomationAgentTurnRunner | undefined): void {
    this.#agentTurnRunner = runner
  }

  /* ========================= Schedules ========================= */
  createSchedule(actor: AutomationActorContext, input: CreateAutomationScheduleRequest): AutomationSchedule {
    const now = this.#now()
    const nowIso = now.toISOString()

    let resolvedRunAt = input.runAt ?? null
    if (input.cadenceKind === 'once' && !resolvedRunAt && input.inMinutes !== undefined) {
      resolvedRunAt = new Date(now.getTime() + input.inMinutes * 60_000).toISOString()
    }

    let nextRunAt: string | null
    try {
      nextRunAt = computeInitialNextRunAt({
        cadenceKind: input.cadenceKind,
        runAt: resolvedRunAt,
        intervalMinutes: input.intervalMinutes ?? null,
        cronExpr: input.cronExpr ?? null,
        untilAt: input.untilAt ?? null,
        maxRuns: input.maxRuns ?? null,
        missPolicy: input.missPolicy ?? 'catch-up-once',
      }, now)
    } catch (error) {
      throw new AutomationError(
        'INVALID_SCHEDULE_CADENCE',
        error instanceof Error ? error.message : '定时规则配置无效。',
        400,
      )
    }

    const schedule: AutomationSchedule = {
      id: `asch_${randomUUID().slice(0, 12)}`,
      workspaceId: actor.workspaceId,
      title: input.title,
      description: input.description ?? '',
      targetKind: input.targetKind,
      handlerKey: input.handlerKey,
      payload: input.payload ?? {},
      cadenceKind: input.cadenceKind,
      runAt: resolvedRunAt,
      intervalMinutes: input.intervalMinutes ?? null,
      cronExpr: input.cronExpr ?? null,
      untilAt: input.untilAt ?? null,
      maxRuns: input.maxRuns ?? null,
      missPolicy: input.missPolicy ?? 'catch-up-once',
      status: nextRunAt ? 'active' : 'completed',
      revokeReason: null,
      runIndex: 0,
      nextRunAt,
      lastRunAt: null,
      createdByActorId: actor.actorId,
      attribution: actor.displayName ? `${actor.displayName} (${actor.roleCode})` : `${actor.actorId} (${actor.roleCode})`,
      requiredRoleCode: actor.roleCode,
      channelTargets: input.channelTargets ?? [],
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    return this.#repo.insertSchedule(schedule)
  }

  listSchedules(workspaceId: string, options: { readonly actorId?: string | undefined } = {}): readonly AutomationSchedule[] {
    return this.#repo.listSchedules(workspaceId, options.actorId)
  }

  getSchedule(workspaceId: string, scheduleId: string): AutomationSchedule | undefined {
    return this.#repo.getSchedule(workspaceId, scheduleId)
  }

  pauseSchedule(actor: AutomationActorContext, scheduleId: string): AutomationSchedule {
    const existing = this.#repo.getSchedule(actor.workspaceId, scheduleId)
    if (!existing) throw new AutomationError('SCHEDULE_NOT_FOUND', '未找到指定定时任务。', 404)
    return this.#repo.updateScheduleState(actor.workspaceId, scheduleId, {
      status: 'paused',
      updatedAt: this.#now().toISOString(),
    })
  }

  resumeSchedule(actor: AutomationActorContext, scheduleId: string): AutomationSchedule {
    const existing = this.#repo.getSchedule(actor.workspaceId, scheduleId)
    if (!existing) throw new AutomationError('SCHEDULE_NOT_FOUND', '未找到指定定时任务。', 404)
    if (existing.status === 'revoked') {
      throw new AutomationError('SCHEDULE_REVOKED', '该定时任务因权限失效已吊销，请重新创建。', 409)
    }
    const now = this.#now()
    const nextRunAt = computeInitialNextRunAt({
      cadenceKind: existing.cadenceKind,
      runAt: existing.runAt,
      intervalMinutes: existing.intervalMinutes,
      cronExpr: existing.cronExpr,
      untilAt: existing.untilAt,
      maxRuns: existing.maxRuns,
      missPolicy: existing.missPolicy,
    }, now)
    return this.#repo.updateScheduleState(actor.workspaceId, scheduleId, {
      status: nextRunAt ? 'active' : 'completed',
      nextRunAt,
      updatedAt: now.toISOString(),
    })
  }

  deleteSchedule(actor: AutomationActorContext, scheduleId: string): { readonly deleted: boolean; readonly scheduleId: string } {
    const deleted = this.#repo.deleteSchedule(actor.workspaceId, scheduleId)
    return { deleted, scheduleId }
  }

  async runScheduleNow(
    actor: AutomationActorContext,
    scheduleId: string,
  ): Promise<{ readonly runId: string; readonly summary: string; readonly status: 'completed' | 'failed' | 'revoked' }> {
    const schedule = this.#repo.getSchedule(actor.workspaceId, scheduleId)
    if (!schedule) throw new AutomationError('SCHEDULE_NOT_FOUND', '未找到指定定时任务。', 404)
    return this.#executeScheduleOnce(schedule, this.#now())
  }

  async tickDueSchedules(): Promise<TickSchedulesResult> {
    const now = this.#now()
    const nowIso = now.toISOString()
    const resurfacedInboxCount = this.#repo.resurfaceSnoozedInbox(nowIso)
    const due = this.#repo.listDueSchedules(nowIso)

    let executedCount = 0
    let revokedCount = 0
    let skippedCount = 0
    const runIds: string[] = []

    for (const schedule of due) {
      // Honor `missPolicy === 'skip'` when missed window exceeds 1 full cadence interval
      if (schedule.missPolicy === 'skip' && schedule.nextRunAt && schedule.cadenceKind !== 'once') {
        const scheduledMs = new Date(schedule.nextRunAt).getTime()
        const windowMs = (schedule.intervalMinutes ?? 60) * 60_000
        if (now.getTime() - scheduledMs > windowMs) {
          const next = computeNextRunAfterExecution(schedule, schedule.runIndex, now)
          this.#repo.updateScheduleState(schedule.workspaceId, schedule.id, {
            status: next ? 'active' : 'completed',
            nextRunAt: next,
            updatedAt: nowIso,
          })
          skippedCount += 1
          continue
        }
      }

      const outcome = await this.#executeScheduleOnce(schedule, now)
      runIds.push(outcome.runId)
      if (outcome.status === 'revoked') {
        revokedCount += 1
      } else {
        executedCount += 1
      }
    }

    return {
      checkedCount: due.length,
      executedCount,
      revokedCount,
      skippedCount,
      resurfacedInboxCount,
      runIds,
    }
  }

  async #executeScheduleOnce(
    schedule: AutomationSchedule,
    now: Date,
  ): Promise<{ readonly runId: string; readonly summary: string; readonly status: 'completed' | 'failed' | 'revoked' }> {
    const nowIso = now.toISOString()
    const nextRunIndex = schedule.runIndex + 1
    const idempotencyKey = `sched:${schedule.id}:run:${nextRunIndex}`

    // Re-check actor permission BEFORE executing scheduled work
    if (this.#permissionChecker) {
      const permitted = await Promise.resolve(this.#permissionChecker(schedule))
      if (!permitted) {
        const reason = `创建者（${schedule.createdByActorId}）角色或工作区权限已变更，自动取消后续执行。`
        const runId = this.#repo.tryClaimScheduleRun({
          workspaceId: schedule.workspaceId,
          scheduleId: schedule.id,
          runIndex: nextRunIndex,
          idempotencyKey,
          startedAt: nowIso,
        }) ?? `revoked_${schedule.id}_${nextRunIndex}`
        this.#repo.finishScheduleRun(runId, {
          status: 'revoked',
          finishedAt: nowIso,
          summary: reason,
          errorMessage: reason,
        })
        this.#repo.updateScheduleState(schedule.workspaceId, schedule.id, {
          status: 'revoked',
          nextRunAt: null,
          lastError: reason,
          updatedAt: nowIso,
        })
        await this.postInboxItem({
          workspaceId: schedule.workspaceId,
          actorId: schedule.createdByActorId,
          kind: 'system',
          title: `定时任务已自动停用：${schedule.title}`,
          body: reason,
          reason: '权限重校验提醒',
          targetSpace: 'reminders',
          dedupKey: `${idempotencyKey}:revoked`,
        })
        return { runId, summary: reason, status: 'revoked' }
      }
    }

    const runId = this.#repo.tryClaimScheduleRun({
      workspaceId: schedule.workspaceId,
      scheduleId: schedule.id,
      runIndex: nextRunIndex,
      idempotencyKey,
      startedAt: nowIso,
    })
    if (!runId) {
      // Idempotency guard: already executed for (scheduleId, runIndex)
      return {
        runId: `dedup_${schedule.id}_${nextRunIndex}`,
        summary: '该次计划执行已由幂等键去重跳过。',
        status: 'completed',
      }
    }

    const ctx = { schedule, runIndex: nextRunIndex, idempotencyKey, now }
    let status: 'completed' | 'failed' = 'completed'
    let summary = ''
    let errorMessage: string | null = null
    let resultData: Record<string, unknown> = {}

    try {
      if (schedule.targetKind === 'agent-turn') {
        if (!this.#agentTurnRunner) {
          // Graceful park: create a pending approval / inbox reminder when no agent runner is attached
          summary = `计划任务「${schedule.title}」已生成待处理事项，等待助手或医生确认。`
          const task = this.createTask({
            workspaceId: schedule.workspaceId,
            title: schedule.title,
            detail: schedule.description || '定时触发的受控助手任务，涉及写入或更新需人工确认。',
            ownerActorId: schedule.createdByActorId,
            scheduleId: schedule.id,
            scheduleRunIndex: nextRunIndex,
            payload: schedule.payload,
            initialBlock: {
              kind: 'awaiting_approval',
              reason: '高影响或知识库写操作须经医生确认后方可落库。',
            },
          })
          await this.postInboxItem({
            workspaceId: schedule.workspaceId,
            actorId: schedule.createdByActorId,
            kind: 'approval',
            title: `待确认：${schedule.title}`,
            body: task.detail,
            reason: `来自定时任务（${schedule.attribution}）`,
            targetSpace: 'reminders',
            targetEntityId: task.id,
            relatedTaskId: task.id,
            dedupKey: `${idempotencyKey}:approval`,
            notifyWebhooks: true,
          })
          resultData = { taskId: task.id }
        } else {
          const outcome = await this.#agentTurnRunner(ctx)
          summary = outcome.summary
          resultData = outcome.data ?? {}
          if (outcome.requiresApproval) {
            const task = this.createTask({
              workspaceId: schedule.workspaceId,
              title: outcome.approvalTitle ?? schedule.title,
              detail: outcome.summary,
              ownerActorId: schedule.createdByActorId,
              scheduleId: schedule.id,
              scheduleRunIndex: nextRunIndex,
              payload: outcome.approvalPayload ?? schedule.payload,
              initialBlock: {
                kind: 'awaiting_approval',
                reason: outcome.approvalReason ?? '定时助手巡检生成待审批变更，需您确认。',
              },
            })
            await this.postInboxItem({
              workspaceId: schedule.workspaceId,
              actorId: schedule.createdByActorId,
              kind: 'approval',
              title: `待您确认：${task.title}`,
              body: outcome.summary,
              reason: `助手定时巡检（${schedule.attribution}）`,
              targetSpace: 'reminders',
              targetEntityId: task.id,
              relatedTaskId: task.id,
              dedupKey: `${idempotencyKey}:approval`,
              notifyWebhooks: true,
            })
            resultData = { ...resultData, taskId: task.id }
          } else if (outcome.notifyInbox !== false) {
            await this.postInboxItem({
              workspaceId: schedule.workspaceId,
              actorId: schedule.createdByActorId,
              kind: 'digest',
              title: schedule.title,
              body: outcome.summary,
              reason: `助手定时简报（${schedule.attribution}）`,
              targetSpace: 'research',
              dedupKey: `${idempotencyKey}:inbox`,
              notifyWebhooks: schedule.channelTargets.length > 0,
            })
          }
        }
      } else {
        const handler = this.#handlers.get(schedule.handlerKey)
        if (!handler) {
          throw new Error(`No automation handler registered for "${schedule.handlerKey}"`)
        }
        const out = await handler(ctx)
        summary = out.summary
        resultData = out.data ?? {}
      }
    } catch (error) {
      status = 'failed'
      errorMessage = error instanceof Error ? error.message : String(error)
      summary = `执行失败：${errorMessage}`
    }

    const finishedAt = this.#now().toISOString()
    this.#repo.finishScheduleRun(runId, {
      status,
      finishedAt,
      summary,
      errorMessage,
      result: resultData,
    })

    const nextRunAt = computeNextRunAfterExecution(schedule, nextRunIndex, now)
    this.#repo.updateScheduleState(schedule.workspaceId, schedule.id, {
      status: nextRunAt ? 'active' : 'completed',
      runIndex: nextRunIndex,
      nextRunAt,
      lastRunAt: finishedAt,
      lastError: errorMessage,
      updatedAt: finishedAt,
    })

    return { runId, summary, status }
  }

  /* ========================= Coordinated Tasks ========================= */
  createTask(input: CreateCoordinatedTaskInput): CoordinatedTask {
    const nowIso = this.#now().toISOString()
    const deps = [...(input.dependsOnTaskIds ?? [])]
    const hasUnfinishedDeps = deps.some((depId) => {
      const dep = this.#repo.getTask(input.workspaceId, depId)
      return !dep || dep.status !== 'completed'
    })

    const initialStatus = input.initialBlock
      ? 'blocked'
      : (hasUnfinishedDeps ? 'waiting' : 'ready')

    const task: CoordinatedTask = {
      id: `atsk_${randomUUID().slice(0, 12)}`,
      workspaceId: input.workspaceId,
      title: input.title,
      detail: input.detail ?? '',
      status: initialStatus,
      blockKind: input.initialBlock?.kind ?? null,
      blockReason: input.initialBlock?.reason ?? null,
      ownerActorId: input.ownerActorId,
      assignedRole: input.assignedRole ?? null,
      claimedBy: null,
      leaseEpoch: 0,
      leaseExpiresAt: null,
      dependsOnTaskIds: deps,
      scheduleId: input.scheduleId ?? null,
      scheduleRunIndex: input.scheduleRunIndex ?? null,
      payload: input.payload ?? {},
      result: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    return this.#repo.insertTask(task)
  }

  listTasks(
    workspaceId: string,
    options: { readonly actorId?: string | undefined; readonly status?: CoordinatedTask['status'] | undefined } = {},
  ): readonly CoordinatedTask[] {
    return this.#repo.listTasks(workspaceId, options)
  }

  claimTask(workspaceId: string, taskId: string, workerId: string, leaseMs = 60_000): CoordinatedTask {
    const existing = this.#repo.getTask(workspaceId, taskId)
    if (!existing) throw new AutomationError('TASK_NOT_FOUND', '未找到指定协作任务。', 404)
    const now = this.#now()
    const leaseExpired = existing.leaseExpiresAt ? new Date(existing.leaseExpiresAt).getTime() <= now.getTime() : true
    if (existing.status !== 'ready' && !(existing.status === 'claimed' && leaseExpired)) {
      throw new AutomationError('TASK_NOT_CLAIMABLE', `任务当前状态为 ${existing.status}，暂不可认领。`, 409)
    }
    return this.#repo.updateTask(workspaceId, taskId, {
      status: 'claimed',
      claimedBy: workerId,
      leaseEpoch: existing.leaseEpoch + 1,
      leaseExpiresAt: new Date(now.getTime() + leaseMs).toISOString(),
      updatedAt: now.toISOString(),
    })
  }

  blockTask(workspaceId: string, taskId: string, blockKind: CoordinatedTaskBlockKind, reason: string): CoordinatedTask {
    const existing = this.#repo.getTask(workspaceId, taskId)
    if (!existing) throw new AutomationError('TASK_NOT_FOUND', '未找到指定协作任务。', 404)
    return this.#repo.updateTask(workspaceId, taskId, {
      status: 'blocked',
      blockKind,
      blockReason: reason,
      claimedBy: null,
      leaseExpiresAt: null,
      updatedAt: this.#now().toISOString(),
    })
  }

  resolveTaskApproval(
    actor: AutomationActorContext,
    taskId: string,
    decision: 'approve' | 'reject',
    note?: string,
  ): CoordinatedTask {
    const existing = this.#repo.getTask(actor.workspaceId, taskId)
    if (!existing) throw new AutomationError('TASK_NOT_FOUND', '未找到待确认事项。', 404)
    if (existing.status !== 'blocked') {
      throw new AutomationError('TASK_NOT_BLOCKED', '该事项当前不处于待确认状态。', 409)
    }
    const nowIso = this.#now().toISOString()
    const nextStatus = decision === 'approve' ? 'completed' : 'canceled'
    const updated = this.#repo.updateTask(actor.workspaceId, taskId, {
      status: nextStatus,
      blockKind: null,
      approvalDecidedBy: actor.actorId,
      approvalDecidedAt: nowIso,
      result: {
        decision,
        decidedBy: actor.actorId,
        decidedAt: nowIso,
        ...(note ? { note } : {}),
      },
      updatedAt: nowIso,
    })

    if (decision === 'approve') {
      this.#unblockDependentTasks(actor.workspaceId, taskId, nowIso)
    }
    return updated
  }

  completeTask(workspaceId: string, taskId: string, result?: Record<string, unknown>): CoordinatedTask {
    const existing = this.#repo.getTask(workspaceId, taskId)
    if (!existing) throw new AutomationError('TASK_NOT_FOUND', '未找到指定协作任务。', 404)
    const nowIso = this.#now().toISOString()
    const updated = this.#repo.updateTask(workspaceId, taskId, {
      status: 'completed',
      blockKind: null,
      claimedBy: null,
      leaseExpiresAt: null,
      result: result ?? { ok: true },
      updatedAt: nowIso,
    })
    this.#unblockDependentTasks(workspaceId, taskId, nowIso)
    return updated
  }

  failTask(workspaceId: string, taskId: string, errorMessage: string): CoordinatedTask {
    const existing = this.#repo.getTask(workspaceId, taskId)
    if (!existing) throw new AutomationError('TASK_NOT_FOUND', '未找到指定协作任务。', 404)
    return this.#repo.updateTask(workspaceId, taskId, {
      status: 'failed',
      claimedBy: null,
      leaseExpiresAt: null,
      result: { error: errorMessage },
      updatedAt: this.#now().toISOString(),
    })
  }

  #unblockDependentTasks(workspaceId: string, completedTaskId: string, nowIso: string): void {
    const waiting = this.#repo.listTasks(workspaceId, { status: 'waiting' })
    for (const candidate of waiting) {
      if (!candidate.dependsOnTaskIds.includes(completedTaskId)) continue
      const allDone = candidate.dependsOnTaskIds.every((depId) => {
        const dep = this.#repo.getTask(workspaceId, depId)
        return dep?.status === 'completed'
      })
      if (allDone) {
        this.#repo.updateTask(workspaceId, candidate.id, {
          status: 'ready',
          updatedAt: nowIso,
        })
      }
    }
  }

  /* ========================= Per-Actor Inbox ========================= */
  async postInboxItem(input: PostInboxInput): Promise<ActorInboxItem> {
    const nowIso = this.#now().toISOString()
    const item: ActorInboxItem = {
      id: `ainb_${randomUUID().slice(0, 12)}`,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      kind: input.kind,
      title: input.title,
      body: input.body,
      reason: input.reason,
      state: 'unread',
      snoozedUntil: null,
      targetSpace: input.targetSpace ?? 'research',
      targetEntityId: input.targetEntityId ?? null,
      dedupKey: input.dedupKey ?? null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    const persisted = this.#repo.upsertInboxItem(item, input.relatedTaskId)

    if (input.notifyWebhooks || (input.channelTargets && input.channelTargets.length > 0)) {
      await this.#dispatchMatchingWebhooks(input.workspaceId, {
        eventType: input.kind,
        title: input.title,
        body: input.body,
        reason: input.reason,
        timestamp: nowIso,
        targetSpace: persisted.targetSpace,
        targetEntityId: persisted.targetEntityId,
        idempotencySeed: input.dedupKey ?? persisted.id,
        channelTargets: input.channelTargets,
      })
    }

    return persisted
  }

  listInbox(
    workspaceId: string,
    actorId: string,
    options: { readonly state?: ActorInboxState | 'all' | undefined; readonly limit?: number | undefined } = {},
  ): readonly ActorInboxItem[] {
    // Auto-resurface due snoozed items on read so doctors see timely reminders immediately
    this.#repo.resurfaceSnoozedInbox(this.#now().toISOString())
    return this.#repo.listInbox(workspaceId, actorId, options)
  }

  unreadInboxCount(workspaceId: string, actorId: string): number {
    this.#repo.resurfaceSnoozedInbox(this.#now().toISOString())
    return this.#repo.unreadInboxCount(workspaceId, actorId)
  }

  markInboxState(actor: AutomationActorContext, inboxItemId: string, state: ActorInboxState): ActorInboxItem {
    const updated = this.#repo.updateInboxItemState(
      actor.workspaceId,
      actor.actorId,
      inboxItemId,
      state,
      null,
      this.#now().toISOString(),
    )
    if (!updated) throw new AutomationError('INBOX_ITEM_NOT_FOUND', '未找到指定提醒记录。', 404)
    return updated
  }

  snoozeInboxItem(actor: AutomationActorContext, inboxItemId: string, minutes: number): ActorInboxItem {
    const clamped = Math.min(Math.max(Math.round(minutes), 5), 7 * 24 * 60)
    const now = this.#now()
    const snoozedUntil = new Date(now.getTime() + clamped * 60_000).toISOString()
    const updated = this.#repo.updateInboxItemState(
      actor.workspaceId,
      actor.actorId,
      inboxItemId,
      'snoozed',
      snoozedUntil,
      now.toISOString(),
    )
    if (!updated) throw new AutomationError('INBOX_ITEM_NOT_FOUND', '未找到指定提醒记录。', 404)
    return updated
  }

  /* ========================= External Webhook Channels ========================= */
  listWebhooks(workspaceId: string): readonly WebhookChannel[] {
    return this.#repo.listWebhooks(workspaceId)
  }

  createWebhook(actor: AutomationActorContext, input: CreateWebhookChannelRequest): WebhookChannel {
    try {
      assertSafeWebhookUrl(input.url, this.#allowLoopbackWebhooks)
    } catch (error) {
      throw new AutomationError(
        'UNSAFE_WEBHOOK_URL',
        error instanceof Error ? error.message : 'Webhook 地址不合规。',
        400,
      )
    }

    const nowIso = this.#now().toISOString()
    const channelId = `awhk_${randomUUID().slice(0, 12)}`
    this.#secrets.setUrl(channelId, input.url)

    const channel: WebhookChannel = {
      id: channelId,
      workspaceId: actor.workspaceId,
      name: input.name,
      template: input.template,
      urlMasked: maskWebhookUrl(input.url),
      enabled: input.enabled,
      eventKinds: input.eventKinds ?? ['digest', 'alert', 'approval'],
      lastDeliveryStatus: 'idle',
      lastDeliveryAt: null,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    return this.#repo.insertWebhook(channel, actor.actorId)
  }

  deleteWebhook(actor: AutomationActorContext, channelId: string): { readonly deleted: boolean; readonly channelId: string } {
    this.#secrets.deleteUrl(channelId)
    return { deleted: this.#repo.deleteWebhook(actor.workspaceId, channelId), channelId }
  }

  async testWebhook(
    actor: AutomationActorContext,
    channelId: string,
  ): Promise<{ readonly ok: boolean; readonly status: number; readonly message: string }> {
    const channel = this.#repo.getWebhook(actor.workspaceId, channelId)
    if (!channel) throw new AutomationError('WEBHOOK_NOT_FOUND', '未找到指定推送通道。', 404)
    const nowIso = this.#now().toISOString()
    return this.#deliverToChannel(channel, {
      eventType: 'test',
      title: 'ClinMesh 推送通道测试',
      body: '您好，这是来自 ClinMesh 的测试推送消息，当前 Webhook 配置正常。',
      reason: `测试发起人：${actor.actorId}`,
      timestamp: nowIso,
      idempotencyKey: `test:${channelId}:${randomUUID()}`,
    })
  }

  async #dispatchMatchingWebhooks(
    workspaceId: string,
    input: {
      readonly eventType: ActorInboxItem['kind']
      readonly title: string
      readonly body: string
      readonly reason: string
      readonly timestamp: string
      readonly targetSpace?: string | undefined
      readonly targetEntityId?: string | null | undefined
      readonly idempotencySeed: string
      readonly channelTargets?: readonly string[] | undefined
    },
  ): Promise<void> {
    const channels = this.#repo.listWebhooks(workspaceId)
    const explicitTargets = input.channelTargets && input.channelTargets.length > 0
      ? new Set(input.channelTargets)
      : null
    for (const channel of channels) {
      if (!channel.enabled) continue
      const matchesTarget = explicitTargets ? explicitTargets.has(channel.id) : channel.eventKinds.includes(input.eventType)
      if (!matchesTarget) continue
      const idempotencyKey = `whk:${channel.id}:${input.idempotencySeed}`
      if (this.#repo.hasDelivery(idempotencyKey)) continue
      await this.#deliverToChannel(channel, {
        eventType: input.eventType,
        title: input.title,
        body: input.body,
        reason: input.reason,
        timestamp: input.timestamp,
        targetSpace: input.targetSpace,
        targetEntityId: input.targetEntityId,
        idempotencyKey,
      }).catch(() => undefined)
    }
  }

  async #deliverToChannel(
    channel: WebhookChannel,
    payload: {
      readonly eventType: ActorInboxItem['kind'] | 'test'
      readonly title: string
      readonly body: string
      readonly reason: string
      readonly timestamp: string
      readonly targetSpace?: string | undefined
      readonly targetEntityId?: string | null | undefined
      readonly idempotencyKey: string
    },
  ): Promise<{ readonly ok: boolean; readonly status: number; readonly message: string }> {
    const url = this.#secrets.getUrl(channel.id)
    if (!url) {
      return { ok: false, status: 0, message: '未找到本地安全存储的 Webhook URL。' }
    }

    let safeUrl: URL
    try {
      safeUrl = assertSafeWebhookUrl(url, this.#allowLoopbackWebhooks)
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Webhook URL 被安全策略拦截。'
      this.#repo.recordWebhookDelivery({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        idempotencyKey: payload.idempotencyKey,
        eventType: payload.eventType,
        ok: false,
        httpStatus: null,
        errorMessage: msg,
        atIso: this.#now().toISOString(),
      })
      return { ok: false, status: 0, message: msg }
    }

    const formatted = formatWebhookPayload(channel.template, payload)
    try {
      const res = await this.#fetchImpl(safeUrl, {
        method: 'POST',
        headers: {
          ...formatted.headers,
          'X-ClinMesh-Idempotency-Key': payload.idempotencyKey,
        },
        body: formatted.body,
      })
      const ok = res.ok
      const msg = ok ? `推送成功（HTTP ${res.status}）` : `推送失败（HTTP ${res.status}）`
      this.#repo.recordWebhookDelivery({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        idempotencyKey: payload.idempotencyKey,
        eventType: payload.eventType,
        ok,
        httpStatus: res.status,
        errorMessage: ok ? null : msg,
        atIso: this.#now().toISOString(),
      })
      return { ok, status: res.status, message: msg }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.#repo.recordWebhookDelivery({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        idempotencyKey: payload.idempotencyKey,
        eventType: payload.eventType,
        ok: false,
        httpStatus: null,
        errorMessage: msg,
        atIso: this.#now().toISOString(),
      })
      return { ok: false, status: 0, message: msg }
    }
  }
}
