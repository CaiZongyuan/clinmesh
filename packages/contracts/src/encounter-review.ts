import { z } from 'zod'
import { outpatientAdviceRevisionSchema, outpatientAdviceRunSchema } from './clinical-prompt-cards.ts'

export const ambientTriggerKindSchema = z.enum([
  'encounter-start',
  'consultation-answer',
  'external-document',
  'report-published',
  'reports-viewed',
  'diagnosis-revised',
  'ambient-scribe',
  'manual-retry',
])
export type AmbientTriggerKind = z.infer<typeof ambientTriggerKindSchema>

export const ambientTriggerRunStatusSchema = z.enum([
  'running',
  'completed',
  'needs-review',
  'failed',
  'superseded',
])
export type AmbientTriggerRunStatus = z.infer<typeof ambientTriggerRunStatusSchema>

export const encounterReviewToolCallSchema = z.strictObject({
  name: z.string().min(1).max(128),
  status: z.enum(['running', 'done', 'error']),
  summary: z.string().min(1).max(400),
})
export type EncounterReviewToolCall = z.infer<typeof encounterReviewToolCallSchema>

export const ambientNoteFields = [
  'chiefComplaint',
  'presentIllness',
  'pastHistory',
  'familyHistory',
  'allergyHistory',
  'physicalExamination',
  'auxiliaryExamination',
  'assessment',
  'disposition',
  'followUp',
] as const

export const ambientModelOutputSchema = z.strictObject({
  summaryZh: z.string().trim().min(1).max(200),
  proposals: z.array(z.strictObject({
    field: z.enum(ambientNoteFields),
    value: z.string().trim().min(1).max(4000),
    rationale: z.string().trim().min(1).max(400),
    sourceQuote: z.string().trim().min(1).max(400),
    sourceReference: z.optional(z.string().trim().min(1).max(192).nullable()),
    sourceKind: z.enum(['previsit', 'consultation', 'external-document', 'report', 'ambient-exam']),
    ambientSessionId: z.optional(z.string().max(128).nullable()),
    ambientSegmentSeq: z.optional(z.number().int().nonnegative().nullable()),
  })).max(6),
})

export const ambientTriggerRunSchema = z.strictObject({
  runId: z.string().min(1).max(128),
  caseId: z.string().min(1).max(128),
  source: z.enum(['ambient-trigger', 'assistant-chat']),
  triggerKind: ambientTriggerKindSchema,
  inputFactVersion: z.int().nonnegative().optional(),
  output: ambientModelOutputSchema.optional(),
  triggerLabel: z.string().min(1).max(120),
  status: ambientTriggerRunStatusSchema,
  startedAt: z.string().min(1).max(64),
  finishedAt: z.optional(z.string().min(1).max(64)),
  toolCalls: z.array(encounterReviewToolCallSchema),
  affectedFields: z.array(z.string().min(1).max(64)),
  summary: z.string().min(1).max(500),
  errorMessage: z.optional(z.string().min(1).max(500)),
  canRetry: z.boolean(),
})
export type AmbientTriggerRun = z.infer<typeof ambientTriggerRunSchema>

export const encounterReviewTimelineEntrySchema = z.strictObject({
  id: z.string().min(1).max(160),
  at: z.string().min(1).max(64),
  actorKind: z.enum(['patient', 'doctor', 'assistant', 'technician', 'system']),
  actorLabel: z.string().min(1).max(80),
  category: z.enum([
    'previsit',
    'consultation',
    'ambient-scribe',
    'external-document',
    'investigation',
    'diagnosis',
    'clinical-document',
    'medication',
    'completion',
    'advice',
    'agent-work',
  ]),
  title: z.string().min(1).max(160),
  body: z.string().max(4000),
  speaker: z.optional(z.enum(['doctor', 'patient', 'other']).nullable()),
  examLane: z.optional(z.boolean()),
  sourceRef: z.optional(z.string().min(1).max(200)),
  field: z.optional(z.string().min(1).max(64)),
})
export type EncounterReviewTimelineEntry = z.infer<typeof encounterReviewTimelineEntrySchema>

export const encounterReviewFieldChangeSchema = z.strictObject({
  id: z.string().min(1).max(160),
  field: z.string().min(1).max(64),
  fieldLabel: z.string().min(1).max(80),
  at: z.string().min(1).max(64),
  actorLabel: z.string().min(1).max(80),
  sourceKind: z.enum(['previsit', 'ambient-trigger', 'report-summary', 'doctor-edit', 'assistant-chat', 'unknown']),
  status: z.enum(['pending-review', 'auto-applied', 'adopted', 'kept', 'manual', 'unknown']),
  currentValue: z.string().max(5000),
  proposedValue: z.optional(z.string().max(5000)),
  previousValue: z.optional(z.string().max(5000)),
  rationale: z.optional(z.string().max(600)),
  sourceQuote: z.optional(z.string().max(600)),
  sourceReferences: z.optional(z.array(z.string().min(1).max(200))),
  draftId: z.optional(z.string().min(1).max(128)),
  groupId: z.optional(z.string().min(1).max(128)),
  changesetRev: z.optional(z.number().int().nonnegative()),
  stale: z.optional(z.boolean()),
})
export type EncounterReviewFieldChange = z.infer<typeof encounterReviewFieldChangeSchema>

export const encounterReviewResponseSchema = z.strictObject({
  caseId: z.string().min(1).max(128),
  encounterId: z.string().min(1).max(128),
  patientName: z.string().min(1).max(128),
  paused: z.boolean(),
  activeTriggerStatus: z.enum(['idle', 'running', 'failed']),
  lastError: z.optional(z.string().min(1).max(500)),
  timeline: z.array(encounterReviewTimelineEntrySchema),
  recordChanges: z.array(encounterReviewFieldChangeSchema),
  agentWorkLog: z.array(ambientTriggerRunSchema),
  adviceRuns: z.array(outpatientAdviceRunSchema).optional(),
  adviceHistory: z.array(outpatientAdviceRevisionSchema),
})
export type EncounterReviewResponse = z.infer<typeof encounterReviewResponseSchema>

export const ambientTriggerPauseRequestSchema = z.strictObject({
  paused: z.boolean(),
})
export type AmbientTriggerPauseRequest = z.infer<typeof ambientTriggerPauseRequestSchema>

export const ambientTriggerActionResponseSchema = z.strictObject({
  caseId: z.string().min(1).max(128),
  paused: z.boolean(),
  run: z.optional(ambientTriggerRunSchema),
})
export type AmbientTriggerActionResponse = z.infer<typeof ambientTriggerActionResponseSchema>
