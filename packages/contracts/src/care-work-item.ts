import { z } from 'zod'
import { clinicalFactPresenceSchema } from './clinical-fact-ledger.ts'
import { followUpAbnormalitySeveritySchema, followUpCollectionItemSchema } from './disease-pack-declarations.ts'
import { commandResponseSchema } from './his.ts'

const id = z.string().trim().min(1).max(128)
const isoDatetime = z.iso.datetime({ offset: true })

export const careWorkItemKindSchema = z.enum([
  'symptom-check',
  'medication-adherence',
  'recheck-reminder',
  'education',
  'abnormal-triage',
  'cross-pack-conflict',
  'amendment-recall',
  'in-person-followup',
  'downstream-return',
  'deceased-manual-review',
])
export type CareWorkItemKind = z.infer<typeof careWorkItemKindSchema>

export const careWorkItemTierSchema = z.enum([
  'urgent-red-flag',
  'conflict-and-recall',
  'unreachable-overdue',
  'same-day-manual',
  'routine',
  'scheduled',
])
export type CareWorkItemTier = z.infer<typeof careWorkItemTierSchema>

export const careWorkItemStatusSchema = z.enum([
  'scheduled',
  'pending-contact',
  'dispatched',
  'awaiting-patient',
  'auto-completed',
  'pending-escalation',
  'in-progress',
  'resolved',
  'cancelled-opt-out',
  'superseded-by-revision',
  'cancelled',
])
export type CareWorkItemStatus = z.infer<typeof careWorkItemStatusSchema>

export const careWorkItemDeliveryChannelSchema = z.enum([
  'manual-phone',
  'manual-in-person',
  'manual-other',
  'external-port',
])
export type CareWorkItemDeliveryChannel = z.infer<typeof careWorkItemDeliveryChannelSchema>

export const careWorkItemManualDeliveryChannelSchema = z.enum([
  'manual-phone',
  'manual-in-person',
  'manual-other',
])
export type CareWorkItemManualDeliveryChannel = z.infer<typeof careWorkItemManualDeliveryChannelSchema>

export const careWorkItemContactOutcomeSchema = z.enum([
  'unreachable',
  'notified-not-delivered',
  'entry-delivered',
  'phone-verified',
])
export type CareWorkItemContactOutcome = z.infer<typeof careWorkItemContactOutcomeSchema>

export const careWorkItemResolutionKindSchema = z.enum([
  'manual-resolved',
  'in-person-completed',
  'phone-verified',
  'transferred',
  'patient-declined',
  'deceased',
])
export type CareWorkItemResolutionKind = z.infer<typeof careWorkItemResolutionKindSchema>

export const followupCardEducationItemSchema = z.strictObject({
  id: id,
  topicCode: id,
  titleZh: z.string().trim().min(1).max(200),
  summaryZh: z.string().trim().min(1).max(1000),
})

export const followupCardSchema = z.strictObject({
  protocolId: id,
  protocolVersion: id,
  protocolTitleZh: z.string().trim().min(1).max(200),
  timepointId: id,
  timepointLabelZh: z.string().trim().min(1).max(200),
  offsetDays: z.number().int().min(0).max(3650),
  windowBeforeDays: z.number().int().min(0).max(180),
  windowAfterDays: z.number().int().min(0).max(180),
  mandatoryInPerson: z.boolean(),
  goals: z.array(z.string().trim().min(1).max(500)).min(1).max(32),
  generationMode: z.literal('deterministic-structured-card'),
  collectionItems: z.array(followUpCollectionItemSchema).min(1).max(32),
  educationNodes: z.array(followupCardEducationItemSchema).max(32).default([]),
})
export type FollowupCard = z.infer<typeof followupCardSchema>

export const workItemContactRecordSchema = z.strictObject({
  contactId: id,
  recordedAt: isoDatetime,
  recordedByRoleId: id,
  recordedByActorId: id,
  connected: z.boolean(),
  notified: z.boolean(),
  entryDelivered: z.boolean(),
  deliveryChannel: careWorkItemManualDeliveryChannelSchema.optional(),
  deliveryBasis: z.string().trim().min(1).max(500).optional(),
  phoneVerificationSummary: z.string().trim().min(1).max(1000).optional(),
  outcome: careWorkItemContactOutcomeSchema,
})
export type WorkItemContactRecord = z.infer<typeof workItemContactRecordSchema>

export const workItemReplyItemSchema = z.strictObject({
  collectionItemId: id,
  conceptCode: id.optional(),
  presence: clinicalFactPresenceSchema,
  numericValue: z.number().finite().optional(),
  textValue: z.string().trim().min(1).max(1000).optional(),
  booleanValue: z.boolean().optional(),
  adherenceStatus: z.enum(['adherent', 'non-adherent', 'discontinuation-inquiry']).optional(),
  unit: z.string().trim().min(1).max(64).optional(),
  originalNumericValue: z.number().finite().optional(),
  originalUnit: z.string().trim().min(1).max(64).optional(),
  rawAnswerText: z.string().trim().min(1).max(2000),
  reportedFactId: id.optional(),
})
export type WorkItemReplyItem = z.infer<typeof workItemReplyItemSchema>

export const workItemReplyPayloadSchema = z.strictObject({
  replyId: id,
  repliedAt: isoDatetime,
  sourceReference: z.string().trim().min(1).max(512),
  sourceVersion: z.string().trim().min(1).max(64),
  items: z.array(workItemReplyItemSchema).min(1).max(64),
})
export type WorkItemReplyPayload = z.infer<typeof workItemReplyPayloadSchema>

export const workItemTriageResultSchema = z.strictObject({
  severity: followUpAbnormalitySeveritySchema,
  matchedRuleIds: z.array(id),
  rationalesZh: z.array(z.string().trim().min(1).max(500)),
  medicalGuidanceZh: z.string().trim().min(1).max(1000).optional(),
  urgentBypassQuietHours: z.boolean(),
  evaluatedAt: isoDatetime,
})
export type WorkItemTriageResult = z.infer<typeof workItemTriageResultSchema>

export const careWorkItemSchema = z.strictObject({
  workItemId: id,
  patientId: id,
  patientName: z.string().trim().min(1).max(200).optional(),
  organizationId: id,
  carePlanId: id.nullable(),
  carePlanVersion: z.number().int().positive().nullable(),
  mergedPlanIds: z.array(id),
  closureId: id.nullable(),
  timepointId: id.nullable(),
  targetDecisionKey: id.nullable(),
  stableKey: z.string().trim().min(1).max(256),
  kind: careWorkItemKindSchema,
  tier: careWorkItemTierSchema,
  status: careWorkItemStatusSchema,
  qaAuditStatus: z.enum(['sampled', 'passed', 'corrected']).nullable(),
  assignedRoleId: id.nullable(),
  claimedByRoleId: id.nullable(),
  claimedAt: isoDatetime.nullable(),
  dueAt: isoDatetime,
  deliveredAt: isoDatetime.nullable(),
  deliveryChannel: careWorkItemDeliveryChannelSchema.nullable(),
  deliveryBasis: z.string().nullable(),
  deliveryRecordedByRoleId: id.nullable(),
  replyDeadlineAt: isoDatetime.nullable(),
  repliedAt: isoDatetime.nullable(),
  escalationDeadlineAt: isoDatetime.nullable(),
  escalatedAt: isoDatetime.nullable(),
  escalatedToRoleId: id.nullable(),
  escalationReason: z.string().nullable(),
  followupCard: followupCardSchema,
  contactRecords: z.array(workItemContactRecordSchema),
  replyPayload: workItemReplyPayloadSchema.nullable(),
  triageResult: workItemTriageResultSchema.nullable(),
  resolutionKind: careWorkItemResolutionKindSchema.nullable(),
  resolutionNote: z.string().nullable(),
  resolvedByRoleId: id.nullable(),
  resolvedAt: isoDatetime.nullable(),
  revision: z.number().int().positive(),
  createdAt: isoDatetime,
  updatedAt: isoDatetime,
})
export type CareWorkItem = z.infer<typeof careWorkItemSchema>

export const workItemListInput = z.strictObject({
  patientId: id.optional(),
  carePlanId: id.optional(),
  status: careWorkItemStatusSchema.optional(),
  tier: careWorkItemTierSchema.optional(),
})
export type WorkItemListInput = z.infer<typeof workItemListInput>

export const workItemListOutput = z.strictObject({
  workItems: z.array(careWorkItemSchema),
})
export type WorkItemListOutput = z.infer<typeof workItemListOutput>

export const workItemReadInput = z.strictObject({
  workItemId: id,
})
export type WorkItemReadInput = z.infer<typeof workItemReadInput>

export const workItemReadOutput = z.strictObject({
  workItem: careWorkItemSchema,
})
export type WorkItemReadOutput = z.infer<typeof workItemReadOutput>

export const workItemClaimBodySchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
})
export const workItemClaimInput = workItemClaimBodySchema.extend({
  workItemId: id,
})
export type WorkItemClaimInput = z.infer<typeof workItemClaimInput>

export const workItemRecordContactBodySchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  connected: z.boolean(),
  notified: z.boolean(),
  entryDelivered: z.boolean(),
  deliveryChannel: careWorkItemManualDeliveryChannelSchema.optional(),
  deliveryBasis: z.string().trim().min(1).max(500).optional(),
  phoneVerificationSummary: z.string().trim().min(1).max(1000).optional(),
  outcome: careWorkItemContactOutcomeSchema,
}).superRefine((value, ctx) => {
  if (!value.connected && (value.notified || value.entryDelivered || value.outcome !== 'unreachable')) {
    ctx.addIssue({ code: 'custom', path: ['connected'], message: '未接通时不可登记已通知、已交付或核实结果' })
  }
  if (value.entryDelivered) {
    if (!value.connected || !value.notified) {
      ctx.addIssue({ code: 'custom', path: ['entryDelivered'], message: '仅接通且实际通知后可登记入口已交付' })
    }
    if (!value.deliveryChannel || !value.deliveryBasis) {
      ctx.addIssue({ code: 'custom', path: ['deliveryBasis'], message: '入口已交付必须提供交付渠道与依据' })
    }
    if (value.outcome !== 'entry-delivered' && value.outcome !== 'phone-verified') {
      ctx.addIssue({ code: 'custom', path: ['outcome'], message: '入口已交付时结果须为 entry-delivered 或 phone-verified' })
    }
  }
  if (value.outcome === 'entry-delivered' && !value.entryDelivered) {
    ctx.addIssue({ code: 'custom', path: ['entryDelivered'], message: '结果为 entry-delivered 时须标记 entryDelivered=true' })
  }
  if (value.outcome === 'notified-not-delivered' && (!value.connected || !value.notified || value.entryDelivered)) {
    ctx.addIssue({ code: 'custom', path: ['outcome'], message: 'notified-not-delivered 须满足已接通、已通知且未交付入口' })
  }
  if (value.outcome === 'phone-verified' && (!value.connected || !value.phoneVerificationSummary)) {
    ctx.addIssue({ code: 'custom', path: ['phoneVerificationSummary'], message: '电话核实结果必须填写电话核实摘要' })
  }
})
export const workItemRecordContactInput = workItemRecordContactBodySchema.safeExtend({
  workItemId: id,
})
export type WorkItemRecordContactInput = z.infer<typeof workItemRecordContactInput>

export const workItemEscalateBodySchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  reason: z.string().trim().min(1).max(500),
  targetRoleId: id.optional(),
})
export const workItemEscalateInput = workItemEscalateBodySchema.extend({
  workItemId: id,
})
export type WorkItemEscalateInput = z.infer<typeof workItemEscalateInput>

export const workItemResolveBodySchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  mode: z.enum(['manual', 'auto-complete']).default('manual'),
  resolutionKind: careWorkItemResolutionKindSchema.optional(),
  resolutionNote: z.string().trim().min(1).max(1000).optional(),
}).superRefine((value, ctx) => {
  if (value.mode === 'manual') {
    if (!value.resolutionKind) {
      ctx.addIssue({ code: 'custom', path: ['resolutionKind'], message: '人工结案须提供结案类型' })
    }
    if (!value.resolutionNote) {
      ctx.addIssue({ code: 'custom', path: ['resolutionNote'], message: '人工结案须填写结案说明' })
    }
  }
})
export const workItemResolveInput = workItemResolveBodySchema.safeExtend({
  workItemId: id,
})
export type WorkItemResolveInput = z.infer<typeof workItemResolveInput>

export const workItemMutationDataSchema = z.strictObject({
  workItem: careWorkItemSchema,
})
export const workItemMutationOutput = commandResponseSchema(workItemMutationDataSchema)

export const workItemPatientReplyInputSchema = z.strictObject({
  workItemId: id,
  replyId: id,
  sourceReference: z.string().trim().min(1).max(512),
  sourceVersion: z.string().trim().min(1).max(64),
  items: z.array(workItemReplyItemSchema)
    .min(1)
    .max(64)
    .refine(
      items => new Set(items.map(item => item.collectionItemId)).size === items.length,
      '同一随访回复中禁止重复提交相同采集项',
    ),
})
export type WorkItemPatientReplyInput = z.infer<typeof workItemPatientReplyInputSchema>

export const careOutreachKindSchema = z.enum(['message', 'phone-call'])
export type CareOutreachKind = z.infer<typeof careOutreachKindSchema>

export const careOutreachChannelSchema = z.enum([
  'patient-inbox',
  'manual-phone',
  'manual-in-person',
  'manual-other',
  'external-port',
])
export type CareOutreachChannel = z.infer<typeof careOutreachChannelSchema>

export const careOutreachTriggerSourceSchema = z.enum([
  'manual-contact',
  'patient-channel-reply',
  'patient-handoff',
  'patient-plan-withdraw',
  'scheduler',
  'external-port',
])
export type CareOutreachTriggerSource = z.infer<typeof careOutreachTriggerSourceSchema>

export const careOutreachStatusSchema = z.enum([
  'generated',
  'queued',
  'sent',
  'delivered',
  'read',
  'replied',
  'unreachable',
  'failed',
  'cancelled',
])
export type CareOutreachStatus = z.infer<typeof careOutreachStatusSchema>

export const careOutreachQaItemSchema = z.strictObject({
  collectionItemId: id,
  labelZh: z.string().trim().min(1).max(200),
  conceptCode: id.optional(),
  presence: clinicalFactPresenceSchema,
  numericValue: z.number().finite().optional(),
  textValue: z.string().trim().min(1).max(1000).optional(),
  booleanValue: z.boolean().optional(),
  adherenceStatus: z.enum(['adherent', 'non-adherent', 'discontinuation-inquiry']).optional(),
  unit: z.string().trim().min(1).max(64).optional(),
  originalNumericValue: z.number().finite().optional(),
  originalUnit: z.string().trim().min(1).max(64).optional(),
  rawAnswerText: z.string().trim().min(1).max(2000),
  reportedFactId: id.optional(),
})
export type CareOutreachQaItem = z.infer<typeof careOutreachQaItemSchema>

export const careOutreachQaPayloadSchema = z.strictObject({
  protocolTitleZh: z.string().trim().min(1).max(200),
  timepointLabelZh: z.string().trim().min(1).max(200),
  items: z.array(careOutreachQaItemSchema).min(1).max(64),
  triageResult: workItemTriageResultSchema.optional(),
})
export type CareOutreachQaPayload = z.infer<typeof careOutreachQaPayloadSchema>

export const careOutreachAttemptSchema = z.strictObject({
  attemptId: id,
  patientId: id,
  workItemId: id.nullable(),
  closureId: id.nullable(),
  outreachKind: careOutreachKindSchema,
  channel: careOutreachChannelSchema,
  triggerSource: careOutreachTriggerSourceSchema,
  status: careOutreachStatusSchema,
  generatedAt: isoDatetime,
  sentAt: isoDatetime.nullable(),
  deliveredAt: isoDatetime.nullable(),
  readAt: isoDatetime.nullable(),
  repliedAt: isoDatetime.nullable(),
  cancelledAt: isoDatetime.nullable(),
  deliveryBasis: z.string().nullable(),
  deliveryReceiptRef: z.string().nullable(),
  deliveredByRoleId: id.nullable(),
  recordedByRoleId: id.nullable(),
  recordedByActorId: id,
  patientChannelSessionId: id.nullable(),
  callConnected: z.boolean().nullable(),
  callSummary: z.string().nullable(),
  qaPayload: careOutreachQaPayloadSchema.nullable(),
  cancellationReason: z.string().nullable(),
  createdAt: isoDatetime,
  updatedAt: isoDatetime,
})
export type CareOutreachAttempt = z.infer<typeof careOutreachAttemptSchema>

export const workItemOutreachListInput = z.strictObject({
  workItemId: id,
})
export type WorkItemOutreachListInput = z.infer<typeof workItemOutreachListInput>

export const workItemOutreachListOutput = z.strictObject({
  workItemId: id,
  attempts: z.array(careOutreachAttemptSchema),
})
export type WorkItemOutreachListOutput = z.infer<typeof workItemOutreachListOutput>
