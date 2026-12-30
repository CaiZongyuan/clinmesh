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
  'deferred',
  'failed',
  'superseded',
])
export type AmbientTriggerRunStatus = z.infer<typeof ambientTriggerRunStatusSchema>

export const ambientTriggerRunStageSchema = z.enum([
  'initializing',
  'collecting-facts',
  'drafting',
  'proposing',
  'done',
])
export type AmbientTriggerRunStage = z.infer<typeof ambientTriggerRunStageSchema>

export const ambientTriggerRunOutcomeSchema = z.enum([
  'needs-review',
  'partial-applied',
  'no-changes',
  'all-rejected',
  'deferred-doctor-edit',
  'deferred-signoff-preview',
  'proposal-failed',
  'superseded',
  'paused',
  'timeout',
  'invalid-output',
  'service-stopped',
  'failed',
])
export type AmbientTriggerRunOutcome = z.infer<typeof ambientTriggerRunOutcomeSchema>

export const ambientTurnProgressSchema = z.strictObject({
  completed: z.int().nonnegative(),
  total: z.int().nonnegative(),
  pending: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  failedTurnIndices: z.array(z.int().positive()).max(64).optional(),
  /** 与 `failedTurnIndices` 逐项对应，供单轮重试传入 `turnId`。 */
  failedTurnIds: z.array(z.string().min(1).max(128)).max(64).optional(),
})
export type AmbientTurnProgress = z.infer<typeof ambientTurnProgressSchema>

export const ambientCandidateOutcomeReasonSchema = z.enum([
  'submitted',
  'unchanged',
  'quote-mismatch',
  'reference-mismatch',
  'ambiguous-source',
  'allergy-namespace-mismatch',
  'exam-lane-required',
  'exam-segment-missing',
  'reproductive-quote-required',
  'batch-not-merged',
  'source-not-patient',
  'deferred-doctor-edit',
  'deferred-signoff-preview',
  'proposal-failed',
])
export type AmbientCandidateOutcomeReason = z.infer<typeof ambientCandidateOutcomeReasonSchema>

export const ambientCandidateOutcomeSchema = z.strictObject({
  field: z.string().min(1).max(64),
  status: z.enum(['submitted', 'filtered', 'deferred', 'unchanged']),
  reason: ambientCandidateOutcomeReasonSchema,
})
export type AmbientCandidateOutcome = z.infer<typeof ambientCandidateOutcomeSchema>

export const ambientCoverageSchema = z.strictObject({
  totalProposalsGenerated: z.int().nonnegative(),
  proposalsProcessed: z.int().nonnegative(),
  truncatedProposals: z.boolean(),
  totalSpeechSegments: z.int().nonnegative(),
  speechSegmentsIncluded: z.int().nonnegative(),
  totalExternalFacts: z.int().nonnegative(),
  externalFactsIncluded: z.int().nonnegative(),
  batchesRun: z.int().positive(),
  truncated: z.boolean(),
  note: z.string().min(1).max(300).optional(),
})
export type AmbientCoverage = z.infer<typeof ambientCoverageSchema>

export const ambientTelemetryEntrySchema = z.strictObject({
  stage: z.enum(['consultation_history_increment', 'background_draft']),
  turnId: z.string().min(1).max(128).optional(),
  turnIndex: z.int().positive().optional(),
  elapsedMs: z.int().nonnegative(),
  attempts: z.int().positive(),
  inputTokens: z.int().nonnegative().nullable().optional(),
  outputTokens: z.int().nonnegative().nullable().optional(),
  reasoningTokens: z.int().nonnegative().nullable().optional(),
  finishReason: z.string().min(1).max(64).nullable().optional(),
  stopKind: z.enum(['succeeded', 'timeout', 'cancelled', 'superseded', 'invalid-output', 'service-stopped', 'failed']),
})
export type AmbientTelemetryEntry = z.infer<typeof ambientTelemetryEntrySchema>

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
  'menstrualHistory',
  'obstetricHistory',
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
  })).max(12),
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
  stage: z.optional(ambientTriggerRunStageSchema),
  outcome: z.optional(ambientTriggerRunOutcomeSchema),
  startedAt: z.string().min(1).max(64),
  finishedAt: z.optional(z.string().min(1).max(64)),
  toolCalls: z.array(encounterReviewToolCallSchema),
  affectedFields: z.array(z.string().min(1).max(64)),
  summary: z.string().min(1).max(500),
  errorCode: z.optional(z.string().min(1).max(128)),
  errorMessage: z.optional(z.string().min(1).max(500)),
  turnProgress: z.optional(ambientTurnProgressSchema),
  candidateOutcomes: z.optional(z.array(ambientCandidateOutcomeSchema).max(64)),
  coverage: z.optional(ambientCoverageSchema),
  telemetry: z.optional(z.array(ambientTelemetryEntrySchema).max(64)),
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
  activeTriggerStatus: z.enum(['idle', 'running', 'deferred', 'failed']),
  lastError: z.optional(z.string().min(1).max(500)),
  turnProgress: z.optional(ambientTurnProgressSchema),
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

export const ambientTriggerRetryRequestSchema = z.strictObject({
  turnId: z.string().trim().min(1).max(128).optional(),
})
export type AmbientTriggerRetryRequest = z.infer<typeof ambientTriggerRetryRequestSchema>

export const ambientTriggerActionResponseSchema = z.strictObject({
  caseId: z.string().min(1).max(128),
  paused: z.boolean(),
  run: z.optional(ambientTriggerRunSchema),
})
export type AmbientTriggerActionResponse = z.infer<typeof ambientTriggerActionResponseSchema>
