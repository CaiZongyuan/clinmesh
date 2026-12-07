import { z } from 'zod'

export const AUTOMATION_TARGET_KINDS = ['deterministic', 'agent-turn'] as const
export const automationTargetKindSchema = z.enum(AUTOMATION_TARGET_KINDS)
export type AutomationTargetKind = z.infer<typeof automationTargetKindSchema>

export const AUTOMATION_CADENCE_KINDS = ['once', 'interval', 'cron'] as const
export const automationCadenceKindSchema = z.enum(AUTOMATION_CADENCE_KINDS)
export type AutomationCadenceKind = z.infer<typeof automationCadenceKindSchema>

export const AUTOMATION_MISS_POLICIES = ['skip', 'catch-up-once'] as const
export const automationMissPolicySchema = z.enum(AUTOMATION_MISS_POLICIES)
export type AutomationMissPolicy = z.infer<typeof automationMissPolicySchema>

export const AUTOMATION_SCHEDULE_STATUSES = ['active', 'paused', 'completed', 'revoked'] as const
export const automationScheduleStatusSchema = z.enum(AUTOMATION_SCHEDULE_STATUSES)
export type AutomationScheduleStatus = z.infer<typeof automationScheduleStatusSchema>

export const automationScheduleSchema = z.object({
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(256),
  description: z.string().trim().max(2_000).default(''),
  targetKind: automationTargetKindSchema,
  handlerKey: z.string().trim().min(1).max(128),
  payload: z.record(z.string(), z.unknown()).default({}),
  cadenceKind: automationCadenceKindSchema,
  runAt: z.string().max(64).nullable().default(null),
  intervalMinutes: z.number().int().min(1).max(525_600).nullable().default(null),
  cronExpr: z.string().max(128).nullable().default(null),
  untilAt: z.string().max(64).nullable().default(null),
  maxRuns: z.number().int().min(1).max(10_000).nullable().default(null),
  missPolicy: automationMissPolicySchema.default('catch-up-once'),
  status: automationScheduleStatusSchema.default('active'),
  revokeReason: z.string().max(512).nullable().default(null),
  runIndex: z.number().int().nonnegative().default(0),
  nextRunAt: z.string().max(64).nullable().default(null),
  lastRunAt: z.string().max(64).nullable().default(null),
  createdByActorId: z.string().trim().min(1).max(128),
  attribution: z.string().trim().min(1).max(256),
  requiredRoleCode: z.string().trim().max(64).nullable().default(null),
  channelTargets: z.array(z.string().trim().min(1).max(128)).max(16).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict()
export type AutomationSchedule = z.infer<typeof automationScheduleSchema>

export const createAutomationScheduleRequestSchema = z.object({
  title: z.string().trim().min(1).max(256),
  description: z.string().trim().max(2_000).optional(),
  targetKind: automationTargetKindSchema.default('deterministic'),
  handlerKey: z.string().trim().min(1).max(128),
  payload: z.record(z.string(), z.unknown()).optional(),
  cadenceKind: automationCadenceKindSchema,
  runAt: z.string().max(64).optional(),
  inMinutes: z.number().int().min(1).max(525_600).optional(),
  intervalMinutes: z.number().int().min(1).max(525_600).optional(),
  cronExpr: z.string().max(128).optional(),
  untilAt: z.string().max(64).optional(),
  maxRuns: z.number().int().min(1).max(10_000).optional(),
  missPolicy: automationMissPolicySchema.optional(),
  channelTargets: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
}).strict()
export type CreateAutomationScheduleRequest = z.infer<typeof createAutomationScheduleRequestSchema>

export const COORDINATED_TASK_STATUSES = [
  'waiting',
  'ready',
  'claimed',
  'blocked',
  'completed',
  'failed',
  'canceled',
] as const
export const coordinatedTaskStatusSchema = z.enum(COORDINATED_TASK_STATUSES)
export type CoordinatedTaskStatus = z.infer<typeof coordinatedTaskStatusSchema>

export const COORDINATED_TASK_BLOCK_KINDS = ['awaiting_approval', 'needs_input'] as const
export const coordinatedTaskBlockKindSchema = z.enum(COORDINATED_TASK_BLOCK_KINDS)
export type CoordinatedTaskBlockKind = z.infer<typeof coordinatedTaskBlockKindSchema>

export const coordinatedTaskSchema = z.object({
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(256),
  detail: z.string().max(4_000).default(''),
  status: coordinatedTaskStatusSchema.default('ready'),
  blockKind: coordinatedTaskBlockKindSchema.nullable().default(null),
  blockReason: z.string().max(1_000).nullable().default(null),
  ownerActorId: z.string().trim().min(1).max(128),
  assignedRole: z.string().trim().max(64).nullable().default(null),
  claimedBy: z.string().trim().max(128).nullable().default(null),
  leaseEpoch: z.number().int().nonnegative().default(0),
  leaseExpiresAt: z.string().max(64).nullable().default(null),
  dependsOnTaskIds: z.array(z.string().trim().min(1).max(128)).max(32).default([]),
  scheduleId: z.string().trim().max(128).nullable().default(null),
  scheduleRunIndex: z.number().int().nonnegative().nullable().default(null),
  payload: z.record(z.string(), z.unknown()).default({}),
  result: z.record(z.string(), z.unknown()).nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict()
export type CoordinatedTask = z.infer<typeof coordinatedTaskSchema>

export const ACTOR_INBOX_KINDS = [
  'digest',
  'approval',
  'alert',
  'clinical-update',
  'reminder',
  'system',
] as const
export const actorInboxKindSchema = z.enum(ACTOR_INBOX_KINDS)
export type ActorInboxKind = z.infer<typeof actorInboxKindSchema>

export const ACTOR_INBOX_STATES = ['unread', 'read', 'snoozed', 'archived'] as const
export const actorInboxStateSchema = z.enum(ACTOR_INBOX_STATES)
export type ActorInboxState = z.infer<typeof actorInboxStateSchema>

export const actorInboxItemSchema = z.object({
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  actorId: z.string().trim().min(1).max(128),
  kind: actorInboxKindSchema,
  title: z.string().trim().min(1).max(256),
  body: z.string().max(4_000).default(''),
  reason: z.string().trim().min(1).max(128),
  state: actorInboxStateSchema.default('unread'),
  snoozedUntil: z.string().max(64).nullable().default(null),
  targetSpace: z.string().trim().min(1).max(64).default('research'),
  targetEntityId: z.string().trim().max(256).nullable().default(null),
  dedupKey: z.string().trim().max(256).nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict()
export type ActorInboxItem = z.infer<typeof actorInboxItemSchema>

export const WEBHOOK_TEMPLATES = ['generic-json', 'feishu', 'wecom', 'ntfy'] as const
export const webhookTemplateSchema = z.enum(WEBHOOK_TEMPLATES)
export type WebhookTemplate = z.infer<typeof webhookTemplateSchema>

export const webhookChannelSchema = z.object({
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(128),
  template: webhookTemplateSchema,
  urlMasked: z.string().trim().min(1).max(512),
  enabled: z.boolean().default(true),
  eventKinds: z.array(actorInboxKindSchema).default(['digest', 'alert', 'approval']),
  lastDeliveryStatus: z.enum(['idle', 'ok', 'error']).default('idle'),
  lastDeliveryAt: z.string().max(64).nullable().default(null),
  lastError: z.string().max(512).nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict()
export type WebhookChannel = z.infer<typeof webhookChannelSchema>

export const createWebhookChannelRequestSchema = z.object({
  name: z.string().trim().min(1).max(128),
  template: webhookTemplateSchema,
  url: z.string().trim().url().max(2_048),
  enabled: z.boolean().default(true),
  eventKinds: z.array(actorInboxKindSchema).optional(),
}).strict()
export type CreateWebhookChannelRequest = z.infer<typeof createWebhookChannelRequestSchema>
