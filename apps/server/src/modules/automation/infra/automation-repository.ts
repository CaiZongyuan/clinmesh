import { randomUUID } from 'node:crypto'
import type {
  ActorInboxItem,
  ActorInboxKind,
  ActorInboxState,
  AutomationCadenceKind,
  AutomationMissPolicy,
  AutomationSchedule,
  AutomationScheduleStatus,
  AutomationTargetKind,
  CoordinatedTask,
  CoordinatedTaskBlockKind,
  CoordinatedTaskStatus,
  WebhookChannel,
  WebhookTemplate,
} from '@clinmesh/contracts/automation'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

interface RawScheduleRow {
  schedule_id: string
  workspace_id: string
  created_by_actor_id: string
  created_by_role_code: string
  title: string
  description: string | null
  category: string
  cadence_json: string
  action_json: string
  miss_policy: AutomationMissPolicy
  until_at: string | null
  max_runs: number | null
  run_count: number
  status: AutomationScheduleStatus
  next_run_at: string | null
  last_run_at: string | null
  last_error: string | null
  created_at: string
  updated_at: string
}

interface RawTaskRow {
  task_id: string
  workspace_id: string
  title: string
  description: string | null
  kind: string
  state: CoordinatedTaskStatus
  created_by_actor_id: string
  assigned_actor_id: string | null
  depends_on_task_ids_json: string
  lease_owner: string | null
  lease_epoch: number
  lease_expires_at: string | null
  approval_summary: string | null
  approval_decision: string | null
  approval_decided_by: string | null
  approval_decided_at: string | null
  payload_json: string
  result_json: string
  created_at: string
  updated_at: string
}

interface RawInboxRow {
  inbox_item_id: string
  workspace_id: string
  actor_id: string
  category: ActorInboxKind
  priority: string
  title: string
  summary: string
  state: ActorInboxState
  snooze_until: string | null
  target_route: string | null
  target_entity_type: string | null
  target_entity_id: string | null
  related_task_id: string | null
  dedupe_key: string | null
  created_at: string
  updated_at: string
}

interface RawWebhookRow {
  channel_id: string
  workspace_id: string
  created_by_actor_id: string
  name: string
  template: WebhookTemplate
  endpoint_host: string
  enabled: number
  subscribed_categories_json: string
  last_delivered_at: string | null
  last_error: string | null
  created_at: string
  updated_at: string
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function mapScheduleRow(row: RawScheduleRow): AutomationSchedule {
  const cadence = parseJson<{
    cadenceKind?: AutomationCadenceKind
    runAt?: string | null
    intervalMinutes?: number | null
    cronExpr?: string | null
  }>(row.cadence_json, {})
  const action = parseJson<{
    targetKind?: AutomationTargetKind
    handlerKey?: string
    payload?: Record<string, unknown>
    attribution?: string
    channelTargets?: string[]
  }>(row.action_json, {})

  return {
    id: row.schedule_id,
    workspaceId: row.workspace_id,
    title: row.title,
    description: row.description ?? '',
    targetKind: action.targetKind ?? 'deterministic',
    handlerKey: action.handlerKey ?? 'reminder.notify',
    payload: action.payload ?? {},
    cadenceKind: cadence.cadenceKind ?? 'interval',
    runAt: cadence.runAt ?? null,
    intervalMinutes: cadence.intervalMinutes ?? null,
    cronExpr: cadence.cronExpr ?? null,
    untilAt: row.until_at,
    maxRuns: row.max_runs,
    missPolicy: row.miss_policy,
    status: row.status,
    revokeReason: row.status === 'revoked' ? row.last_error : null,
    runIndex: row.run_count,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    createdByActorId: row.created_by_actor_id,
    attribution: action.attribution ?? row.created_by_actor_id,
    requiredRoleCode: row.created_by_role_code || null,
    channelTargets: action.channelTargets ?? [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapTaskRow(row: RawTaskRow): CoordinatedTask {
  const payload = parseJson<Record<string, unknown>>(row.payload_json, {})
  const result = parseJson<Record<string, unknown>>(row.result_json, {})
  const blockKind = row.state === 'blocked'
    ? ((row.approval_decision === 'needs_input' ? 'needs_input' : 'awaiting_approval') as CoordinatedTaskBlockKind)
    : null
  return {
    id: row.task_id,
    workspaceId: row.workspace_id,
    title: row.title,
    detail: row.description ?? '',
    status: row.state,
    blockKind,
    blockReason: row.approval_summary,
    ownerActorId: row.created_by_actor_id,
    assignedRole: row.assigned_actor_id,
    claimedBy: row.lease_owner,
    leaseEpoch: row.lease_epoch,
    leaseExpiresAt: row.lease_expires_at,
    dependsOnTaskIds: parseJson<string[]>(row.depends_on_task_ids_json, []),
    scheduleId: typeof payload._scheduleId === 'string' ? payload._scheduleId : null,
    scheduleRunIndex: typeof payload._scheduleRunIndex === 'number' ? payload._scheduleRunIndex : null,
    payload,
    result: Object.keys(result).length > 0 ? result : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapInboxRow(row: RawInboxRow): ActorInboxItem {
  return {
    id: row.inbox_item_id,
    workspaceId: row.workspace_id,
    actorId: row.actor_id,
    kind: row.category,
    title: row.title,
    body: row.summary,
    reason: row.target_entity_type ?? '系统提醒',
    state: row.state,
    snoozedUntil: row.snooze_until,
    targetSpace: row.target_route ?? 'research',
    targetEntityId: row.target_entity_id,
    dedupKey: row.dedupe_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapWebhookRow(row: RawWebhookRow): WebhookChannel {
  return {
    id: row.channel_id,
    workspaceId: row.workspace_id,
    name: row.name,
    template: row.template,
    urlMasked: row.endpoint_host,
    enabled: row.enabled === 1,
    eventKinds: parseJson<ActorInboxKind[]>(row.subscribed_categories_json, ['digest', 'alert', 'approval']),
    lastDeliveryStatus: row.last_error ? 'error' : (row.last_delivered_at ? 'ok' : 'idle'),
    lastDeliveryAt: row.last_delivered_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export class AutomationRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  /* ========================= Schedules ========================= */
  insertSchedule(schedule: AutomationSchedule): AutomationSchedule {
    this.#database.driver.prepare(`
      INSERT INTO automation_schedule (
        schedule_id, workspace_id, created_by_actor_id, created_by_role_code,
        title, description, category, cadence_json, action_json,
        miss_policy, until_at, max_runs, run_count, status,
        next_run_at, last_run_at, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      schedule.id,
      schedule.workspaceId,
      schedule.createdByActorId,
      schedule.requiredRoleCode ?? '',
      schedule.title,
      schedule.description,
      schedule.targetKind,
      JSON.stringify({
        cadenceKind: schedule.cadenceKind,
        runAt: schedule.runAt,
        intervalMinutes: schedule.intervalMinutes,
        cronExpr: schedule.cronExpr,
      }),
      JSON.stringify({
        targetKind: schedule.targetKind,
        handlerKey: schedule.handlerKey,
        payload: schedule.payload,
        attribution: schedule.attribution,
        channelTargets: schedule.channelTargets,
      }),
      schedule.missPolicy,
      schedule.untilAt,
      schedule.maxRuns,
      schedule.runIndex,
      schedule.status,
      schedule.nextRunAt,
      schedule.lastRunAt,
      schedule.revokeReason,
      schedule.createdAt,
      schedule.updatedAt,
    )
    return schedule
  }

  getSchedule(workspaceId: string, scheduleId: string): AutomationSchedule | undefined {
    const row = this.#database.driver
      .prepare('SELECT * FROM automation_schedule WHERE workspace_id = ? AND schedule_id = ?')
      .get(workspaceId, scheduleId) as RawScheduleRow | undefined
    return row ? mapScheduleRow(row) : undefined
  }

  listSchedules(workspaceId: string, actorId?: string): readonly AutomationSchedule[] {
    const rows = actorId
      ? (this.#database.driver
          .prepare('SELECT * FROM automation_schedule WHERE workspace_id = ? AND created_by_actor_id = ? ORDER BY created_at DESC')
          .all(workspaceId, actorId) as RawScheduleRow[])
      : (this.#database.driver
          .prepare('SELECT * FROM automation_schedule WHERE workspace_id = ? ORDER BY created_at DESC')
          .all(workspaceId) as RawScheduleRow[])
    return rows.map(mapScheduleRow)
  }

  listDueSchedules(nowIso: string): readonly AutomationSchedule[] {
    const rows = this.#database.driver
      .prepare(`
        SELECT * FROM automation_schedule
        WHERE status = 'active'
          AND next_run_at IS NOT NULL
          AND next_run_at <= ?
        ORDER BY next_run_at ASC
      `)
      .all(nowIso) as RawScheduleRow[]
    return rows.map(mapScheduleRow)
  }

  updateScheduleState(
    workspaceId: string,
    scheduleId: string,
    patch: {
      readonly status?: AutomationScheduleStatus | undefined
      readonly runIndex?: number | undefined
      readonly nextRunAt?: string | null | undefined
      readonly lastRunAt?: string | null | undefined
      readonly lastError?: string | null | undefined
      readonly updatedAt: string
    },
  ): AutomationSchedule {
    const current = this.getSchedule(workspaceId, scheduleId)
    if (!current) throw new Error(`Schedule "${scheduleId}" not found`)
    this.#database.driver.prepare(`
      UPDATE automation_schedule SET
        status = ?,
        run_count = ?,
        next_run_at = ?,
        last_run_at = ?,
        last_error = ?,
        updated_at = ?
      WHERE workspace_id = ? AND schedule_id = ?
    `).run(
      patch.status ?? current.status,
      patch.runIndex ?? current.runIndex,
      patch.nextRunAt !== undefined ? patch.nextRunAt : current.nextRunAt,
      patch.lastRunAt !== undefined ? patch.lastRunAt : current.lastRunAt,
      patch.lastError !== undefined ? patch.lastError : current.revokeReason,
      patch.updatedAt,
      workspaceId,
      scheduleId,
    )
    return this.getSchedule(workspaceId, scheduleId)!
  }

  deleteSchedule(workspaceId: string, scheduleId: string): boolean {
    const res = this.#database.driver
      .prepare('DELETE FROM automation_schedule WHERE workspace_id = ? AND schedule_id = ?')
      .run(workspaceId, scheduleId)
    return res.changes > 0
  }

  /**
   * Claims an idempotent `(scheduleId, runIndex)` run row. Returns `null` if already executed/claimed.
   */
  tryClaimScheduleRun(input: {
    readonly workspaceId: string
    readonly scheduleId: string
    readonly runIndex: number
    readonly idempotencyKey: string
    readonly startedAt: string
  }): string | null {
    const runId = `arun_${randomUUID().slice(0, 12)}`
    try {
      this.#database.driver.prepare(`
        INSERT INTO automation_schedule_run (
          run_id, schedule_id, workspace_id, run_index, idempotency_key,
          status, started_at, result_json
        ) VALUES (?, ?, ?, ?, ?, 'running', ?, '{}')
      `).run(
        runId,
        input.scheduleId,
        input.workspaceId,
        input.runIndex,
        input.idempotencyKey,
        input.startedAt,
      )
      return runId
    } catch {
      return null
    }
  }

  finishScheduleRun(
    runId: string,
    patch: {
      readonly status: 'completed' | 'failed' | 'revoked'
      readonly finishedAt: string
      readonly summary: string
      readonly errorMessage?: string | null | undefined
      readonly result?: Record<string, unknown> | undefined
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE automation_schedule_run SET
        status = ?,
        finished_at = ?,
        summary = ?,
        error_message = ?,
        result_json = ?
      WHERE run_id = ?
    `).run(
      patch.status,
      patch.finishedAt,
      patch.summary,
      patch.errorMessage ?? null,
      JSON.stringify(patch.result ?? {}),
      runId,
    )
  }

  /* ========================= Coordinated Tasks ========================= */
  insertTask(task: CoordinatedTask): CoordinatedTask {
    const storedPayload = {
      ...task.payload,
      ...(task.scheduleId ? { _scheduleId: task.scheduleId } : {}),
      ...(task.scheduleRunIndex !== null ? { _scheduleRunIndex: task.scheduleRunIndex } : {}),
    }
    this.#database.driver.prepare(`
      INSERT INTO automation_task (
        task_id, workspace_id, title, description, kind, state,
        created_by_actor_id, assigned_actor_id, depends_on_task_ids_json,
        lease_owner, lease_epoch, lease_expires_at,
        approval_summary, approval_decision,
        payload_json, result_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'coordinated', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.id,
      task.workspaceId,
      task.title,
      task.detail,
      task.status,
      task.ownerActorId,
      task.assignedRole,
      JSON.stringify(task.dependsOnTaskIds),
      task.claimedBy,
      task.leaseEpoch,
      task.leaseExpiresAt,
      task.blockReason,
      task.blockKind,
      JSON.stringify(storedPayload),
      JSON.stringify(task.result ?? {}),
      task.createdAt,
      task.updatedAt,
    )
    return task
  }

  getTask(workspaceId: string, taskId: string): CoordinatedTask | undefined {
    const row = this.#database.driver
      .prepare('SELECT * FROM automation_task WHERE workspace_id = ? AND task_id = ?')
      .get(workspaceId, taskId) as RawTaskRow | undefined
    return row ? mapTaskRow(row) : undefined
  }

  listTasks(
    workspaceId: string,
    options: { readonly actorId?: string | undefined; readonly status?: CoordinatedTaskStatus | undefined } = {},
  ): readonly CoordinatedTask[] {
    const clauses = ['workspace_id = ?']
    const params: unknown[] = [workspaceId]
    if (options.actorId) {
      clauses.push('(created_by_actor_id = ? OR assigned_actor_id = ?)')
      params.push(options.actorId, options.actorId)
    }
    if (options.status) {
      clauses.push('state = ?')
      params.push(options.status)
    }
    const rows = this.#database.driver
      .prepare(`SELECT * FROM automation_task WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`)
      .all(...params) as RawTaskRow[]
    return rows.map(mapTaskRow)
  }

  updateTask(
    workspaceId: string,
    taskId: string,
    patch: {
      readonly status?: CoordinatedTaskStatus | undefined
      readonly blockKind?: CoordinatedTaskBlockKind | null | undefined
      readonly blockReason?: string | null | undefined
      readonly claimedBy?: string | null | undefined
      readonly leaseEpoch?: number | undefined
      readonly leaseExpiresAt?: string | null | undefined
      readonly approvalDecidedBy?: string | null | undefined
      readonly approvalDecidedAt?: string | null | undefined
      readonly result?: Record<string, unknown> | null | undefined
      readonly updatedAt: string
    },
  ): CoordinatedTask {
    const current = this.getTask(workspaceId, taskId)
    if (!current) throw new Error(`Task "${taskId}" not found`)
    this.#database.driver.prepare(`
      UPDATE automation_task SET
        state = ?,
        approval_decision = ?,
        approval_summary = ?,
        lease_owner = ?,
        lease_epoch = ?,
        lease_expires_at = ?,
        approval_decided_by = COALESCE(?, approval_decided_by),
        approval_decided_at = COALESCE(?, approval_decided_at),
        result_json = ?,
        updated_at = ?
      WHERE workspace_id = ? AND task_id = ?
    `).run(
      patch.status ?? current.status,
      patch.blockKind !== undefined ? patch.blockKind : current.blockKind,
      patch.blockReason !== undefined ? patch.blockReason : current.blockReason,
      patch.claimedBy !== undefined ? patch.claimedBy : current.claimedBy,
      patch.leaseEpoch ?? current.leaseEpoch,
      patch.leaseExpiresAt !== undefined ? patch.leaseExpiresAt : current.leaseExpiresAt,
      patch.approvalDecidedBy ?? null,
      patch.approvalDecidedAt ?? null,
      JSON.stringify(patch.result !== undefined ? (patch.result ?? {}) : (current.result ?? {})),
      patch.updatedAt,
      workspaceId,
      taskId,
    )
    return this.getTask(workspaceId, taskId)!
  }

  /* ========================= Actor Inbox ========================= */
  upsertInboxItem(item: ActorInboxItem, relatedTaskId?: string | null): ActorInboxItem {
    if (item.dedupKey) {
      const existing = this.#database.driver
        .prepare('SELECT * FROM automation_inbox_item WHERE workspace_id = ? AND actor_id = ? AND dedupe_key = ?')
        .get(item.workspaceId, item.actorId, item.dedupKey) as RawInboxRow | undefined
      if (existing) return mapInboxRow(existing)
    }

    this.#database.driver.prepare(`
      INSERT INTO automation_inbox_item (
        inbox_item_id, workspace_id, actor_id, category, priority,
        title, summary, state, snooze_until,
        target_route, target_entity_type, target_entity_id, related_task_id, dedupe_key,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item.id,
      item.workspaceId,
      item.actorId,
      item.kind,
      item.kind === 'alert' || item.kind === 'approval' ? 'high' : 'normal',
      item.title,
      item.body,
      item.state,
      item.snoozedUntil,
      item.targetSpace,
      item.reason,
      item.targetEntityId,
      relatedTaskId ?? null,
      item.dedupKey,
      item.createdAt,
      item.updatedAt,
    )
    return item
  }

  listInbox(
    workspaceId: string,
    actorId: string,
    options: { readonly state?: ActorInboxState | 'all' | undefined; readonly limit?: number | undefined } = {},
  ): readonly ActorInboxItem[] {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200)
    const rows = (!options.state || options.state === 'all')
      ? (this.#database.driver
          .prepare('SELECT * FROM automation_inbox_item WHERE workspace_id = ? AND actor_id = ? AND state != \'archived\' ORDER BY created_at DESC LIMIT ?')
          .all(workspaceId, actorId, limit) as RawInboxRow[])
      : (this.#database.driver
          .prepare('SELECT * FROM automation_inbox_item WHERE workspace_id = ? AND actor_id = ? AND state = ? ORDER BY created_at DESC LIMIT ?')
          .all(workspaceId, actorId, options.state, limit) as RawInboxRow[])
    return rows.map(mapInboxRow)
  }

  unreadInboxCount(workspaceId: string, actorId: string): number {
    const row = this.#database.driver
      .prepare('SELECT COUNT(*) AS cnt FROM automation_inbox_item WHERE workspace_id = ? AND actor_id = ? AND state = \'unread\'')
      .get(workspaceId, actorId) as { cnt: number }
    return row.cnt
  }

  updateInboxItemState(
    workspaceId: string,
    actorId: string,
    inboxItemId: string,
    state: ActorInboxState,
    snoozedUntil: string | null,
    updatedAt: string,
  ): ActorInboxItem | undefined {
    const res = this.#database.driver.prepare(`
      UPDATE automation_inbox_item
      SET state = ?, snooze_until = ?, updated_at = ?
      WHERE workspace_id = ? AND actor_id = ? AND inbox_item_id = ?
    `).run(state, snoozedUntil, updatedAt, workspaceId, actorId, inboxItemId)
    if (res.changes === 0) return undefined
    const row = this.#database.driver
      .prepare('SELECT * FROM automation_inbox_item WHERE workspace_id = ? AND inbox_item_id = ?')
      .get(workspaceId, inboxItemId) as RawInboxRow | undefined
    return row ? mapInboxRow(row) : undefined
  }

  resurfaceSnoozedInbox(nowIso: string): number {
    const res = this.#database.driver.prepare(`
      UPDATE automation_inbox_item
      SET state = 'unread', snooze_until = NULL, updated_at = ?
      WHERE state = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?
    `).run(nowIso, nowIso)
    return res.changes
  }

  /* ========================= Webhooks & Deliveries ========================= */
  insertWebhook(channel: WebhookChannel, createdByActorId: string): WebhookChannel {
    this.#database.driver.prepare(`
      INSERT INTO automation_webhook_channel (
        channel_id, workspace_id, created_by_actor_id, name, template,
        endpoint_host, enabled, subscribed_categories_json,
        last_delivered_at, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      channel.id,
      channel.workspaceId,
      createdByActorId,
      channel.name,
      channel.template,
      channel.urlMasked,
      channel.enabled ? 1 : 0,
      JSON.stringify(channel.eventKinds),
      channel.lastDeliveryAt,
      channel.lastError,
      channel.createdAt,
      channel.updatedAt,
    )
    return channel
  }

  listWebhooks(workspaceId: string): readonly WebhookChannel[] {
    const rows = this.#database.driver
      .prepare('SELECT * FROM automation_webhook_channel WHERE workspace_id = ? ORDER BY created_at DESC')
      .all(workspaceId) as RawWebhookRow[]
    return rows.map(mapWebhookRow)
  }

  getWebhook(workspaceId: string, channelId: string): WebhookChannel | undefined {
    const row = this.#database.driver
      .prepare('SELECT * FROM automation_webhook_channel WHERE workspace_id = ? AND channel_id = ?')
      .get(workspaceId, channelId) as RawWebhookRow | undefined
    return row ? mapWebhookRow(row) : undefined
  }

  deleteWebhook(workspaceId: string, channelId: string): boolean {
    const res = this.#database.driver
      .prepare('DELETE FROM automation_webhook_channel WHERE workspace_id = ? AND channel_id = ?')
      .run(workspaceId, channelId)
    return res.changes > 0
  }

  recordWebhookDelivery(input: {
    readonly workspaceId: string
    readonly channelId: string
    readonly idempotencyKey: string
    readonly eventType: string
    readonly ok: boolean
    readonly httpStatus: number | null
    readonly errorMessage: string | null
    readonly atIso: string
  }): boolean {
    const deliveryId = `adel_${randomUUID().slice(0, 12)}`
    try {
      this.#database.driver.prepare(`
        INSERT INTO automation_notification_delivery (
          delivery_id, workspace_id, channel_id, idempotency_key, event_type,
          status, attempt_count, http_status, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
      `).run(
        deliveryId,
        input.workspaceId,
        input.channelId,
        input.idempotencyKey,
        input.eventType,
        input.ok ? 'delivered' : 'failed',
        input.httpStatus,
        input.errorMessage,
        input.atIso,
        input.atIso,
      )
    } catch {
      return false
    }

    this.#database.driver.prepare(`
      UPDATE automation_webhook_channel SET
        last_delivered_at = CASE WHEN ? = 1 THEN ? ELSE last_delivered_at END,
        last_error = ?,
        updated_at = ?
      WHERE workspace_id = ? AND channel_id = ?
    `).run(
      input.ok ? 1 : 0,
      input.atIso,
      input.ok ? null : (input.errorMessage ?? 'Delivery failed'),
      input.atIso,
      input.workspaceId,
      input.channelId,
    )
    return true
  }

  hasDelivery(idempotencyKey: string): boolean {
    const row = this.#database.driver
      .prepare('SELECT 1 AS ok FROM automation_notification_delivery WHERE idempotency_key = ? LIMIT 1')
      .get(idempotencyKey) as { ok: number } | undefined
    return Boolean(row)
  }
}
