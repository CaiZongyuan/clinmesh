import type {
  ActorInboxItem,
  ActorInboxKind,
  ActorInboxState,
  AutomationSchedule,
  CoordinatedTask,
  CoordinatedTaskBlockKind,
  CreateAutomationScheduleRequest,
  CreateWebhookChannelRequest,
  WebhookChannel,
} from '@clinmesh/contracts/automation'
import { createPortToken } from '../../kernel/index.ts'

export class AutomationError extends Error {
  readonly code: string
  readonly status: 400 | 401 | 403 | 404 | 409 | 500

  constructor(code: string, message: string, status: 400 | 401 | 403 | 404 | 409 | 500 = 400) {
    super(message)
    this.name = 'AutomationError'
    this.code = code
    this.status = status
  }
}

export interface AutomationActorContext {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly displayName?: string | undefined
}

export interface ScheduleExecutionContext {
  readonly schedule: AutomationSchedule
  readonly runIndex: number
  readonly idempotencyKey: string
  readonly now: Date
}

export interface ScheduleHandlerResult {
  readonly summary: string
  readonly data?: Record<string, unknown> | undefined
}

export type AutomationScheduleHandler = (ctx: ScheduleExecutionContext) => Promise<ScheduleHandlerResult>

export type AutomationAgentTurnRunner = (ctx: ScheduleExecutionContext) => Promise<{
  readonly summary: string
  readonly requiresApproval?: boolean | undefined
  readonly approvalTitle?: string | undefined
  readonly approvalReason?: string | undefined
  readonly approvalPayload?: Record<string, unknown> | undefined
  readonly notifyInbox?: boolean | undefined
  readonly data?: Record<string, unknown> | undefined
}>

export interface PostInboxInput {
  readonly workspaceId: string
  readonly actorId: string
  readonly kind: ActorInboxKind
  readonly title: string
  readonly body: string
  readonly reason: string
  readonly targetSpace?: string | undefined
  readonly targetEntityId?: string | null | undefined
  readonly relatedTaskId?: string | null | undefined
  readonly dedupKey?: string | null | undefined
  readonly notifyWebhooks?: boolean | undefined
  readonly channelTargets?: readonly string[] | undefined
}

export interface CreateCoordinatedTaskInput {
  readonly workspaceId: string
  readonly title: string
  readonly detail?: string | undefined
  readonly ownerActorId: string
  readonly assignedRole?: string | null | undefined
  readonly dependsOnTaskIds?: readonly string[] | undefined
  readonly scheduleId?: string | null | undefined
  readonly scheduleRunIndex?: number | null | undefined
  readonly payload?: Record<string, unknown> | undefined
  readonly initialBlock?: {
    readonly kind: CoordinatedTaskBlockKind
    readonly reason: string
  } | undefined
}

export interface TickSchedulesResult {
  readonly checkedCount: number
  readonly executedCount: number
  readonly revokedCount: number
  readonly skippedCount: number
  readonly resurfacedInboxCount: number
  readonly runIds: readonly string[]
}

export interface AutomationPort {
  registerHandler(handlerKey: string, handler: AutomationScheduleHandler): void
  attachAgentTurnRunner(runner: AutomationAgentTurnRunner | undefined): void

  // Schedules
  createSchedule(actor: AutomationActorContext, input: CreateAutomationScheduleRequest): AutomationSchedule
  listSchedules(workspaceId: string, options?: { readonly actorId?: string | undefined }): readonly AutomationSchedule[]
  getSchedule(workspaceId: string, scheduleId: string): AutomationSchedule | undefined
  pauseSchedule(actor: AutomationActorContext, scheduleId: string): AutomationSchedule
  resumeSchedule(actor: AutomationActorContext, scheduleId: string): AutomationSchedule
  deleteSchedule(actor: AutomationActorContext, scheduleId: string): { readonly deleted: boolean; readonly scheduleId: string }
  runScheduleNow(actor: AutomationActorContext, scheduleId: string): Promise<{ readonly runId: string; readonly summary: string; readonly status: 'completed' | 'failed' | 'revoked' }>
  tickDueSchedules(): Promise<TickSchedulesResult>

  // Coordinated Tasks (with human approval gates & DAG dependencies)
  createTask(input: CreateCoordinatedTaskInput): CoordinatedTask
  listTasks(workspaceId: string, options?: { readonly actorId?: string | undefined; readonly status?: CoordinatedTask['status'] | undefined }): readonly CoordinatedTask[]
  claimTask(workspaceId: string, taskId: string, workerId: string, leaseMs?: number): CoordinatedTask
  blockTask(workspaceId: string, taskId: string, blockKind: CoordinatedTaskBlockKind, reason: string): CoordinatedTask
  resolveTaskApproval(actor: AutomationActorContext, taskId: string, decision: 'approve' | 'reject', note?: string): CoordinatedTask
  completeTask(workspaceId: string, taskId: string, result?: Record<string, unknown>): CoordinatedTask
  failTask(workspaceId: string, taskId: string, errorMessage: string): CoordinatedTask

  // Per-Actor Inbox (aligned with feat/im communication inbox)
  postInboxItem(input: PostInboxInput): Promise<ActorInboxItem>
  listInbox(workspaceId: string, actorId: string, options?: { readonly state?: ActorInboxState | 'all' | undefined; readonly limit?: number | undefined }): readonly ActorInboxItem[]
  unreadInboxCount(workspaceId: string, actorId: string): number
  markInboxState(actor: AutomationActorContext, inboxItemId: string, state: ActorInboxState): ActorInboxItem
  snoozeInboxItem(actor: AutomationActorContext, inboxItemId: string, minutes: number): ActorInboxItem

  // External Webhook Channels
  listWebhooks(workspaceId: string): readonly WebhookChannel[]
  createWebhook(actor: AutomationActorContext, input: CreateWebhookChannelRequest): WebhookChannel
  deleteWebhook(actor: AutomationActorContext, channelId: string): { readonly deleted: boolean; readonly channelId: string }
  testWebhook(actor: AutomationActorContext, channelId: string): Promise<{ readonly ok: boolean; readonly status: number; readonly message: string }>
}

export const AUTOMATION_PORT = createPortToken<AutomationPort>('automation.service', {
  owner: 'automation',
  description: 'Unified durable schedules, coordinated approval tasks, per-actor inbox & external webhook push dispatcher',
})
