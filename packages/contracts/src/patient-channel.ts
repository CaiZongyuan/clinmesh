import { z } from 'zod'

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true
  }
  return false
}

function isSafeText(value: string): boolean {
  return (
    !hasControlCharacter(value)
    && !/(?:javascript\s*:|data\s*:\s*text\/html|\b(?:eval|alert|fetch)\s*\(|\bon\w+\s*=)/i.test(value)
  )
}

const safeText = (minLength: number, maxLength: number) =>
  z.string()
    .trim()
    .min(minLength)
    .max(maxLength)
    .regex(/^[^<>`{}]*$/u)
    .refine(isSafeText, 'Text contains disallowed characters or script-like patterns')

// ── Patient Channel Shell Schemas (Content-Agnostic) ─────────────────────────

export const patientChannelScopeKindSchema = z.enum(['previsit'])
export type PatientChannelScopeKind = z.infer<typeof patientChannelScopeKindSchema>

export const patientChannelScopeSchema = z.strictObject({
  scopeKind: patientChannelScopeKindSchema,
  scopeId: z.string().trim().min(1).max(256),
})
export type PatientChannelScope = z.infer<typeof patientChannelScopeSchema>

export const exchangeEntrySchema = z.strictObject({
  entryToken: z.string().trim().min(1).max(256),
})
export type ExchangeEntryInput = z.infer<typeof exchangeEntrySchema>

export const patientSessionSchema = z.strictObject({
  scopeKind: patientChannelScopeKindSchema,
  scopeId: z.string().min(1).max(256),
  expiresAt: z.iso.datetime({ offset: true }),
})
export type PatientSession = z.infer<typeof patientSessionSchema>

// ── Desensitized Context & Extension Sockets (Zero PHI Leakage) ──────────────

export const previsitAgeBandSchema = z.enum(['child', 'adolescent', 'adult', 'older-adult', 'unknown'])
export type PrevisitAgeBand = z.infer<typeof previsitAgeBandSchema>

export const previsitPatientSexSchema = z.enum(['male', 'female', 'other', 'unknown'])
export type PrevisitPatientSex = z.infer<typeof previsitPatientSexSchema>

export const previsitVisitKindSchema = z.enum(['initial', 'revisit'])
export type PrevisitVisitKind = z.infer<typeof previsitVisitKindSchema>

export const previsitIntakeContextSchema = z.strictObject({
  departmentId: z.string().min(1).max(128),
  departmentNameZh: z.string().min(1).max(128),
  departmentNameEn: z.string().min(1).max(128),
  visitKind: previsitVisitKindSchema,
  ageBand: previsitAgeBandSchema,
  sex: previsitPatientSexSchema,
})
export type PrevisitIntakeContext = z.infer<typeof previsitIntakeContextSchema>

// Strict 7-field whitelist for patient-reported clinical document draft import.
// Clinician-exclusive fields (physicalExamination, auxiliaryExamination, assessment,
// disposition, followUp) are structurally forbidden from this schema.
export const PREVISIT_IMPORTABLE_DOCUMENT_FIELDS = [
  'chiefComplaint',
  'historyOfPresentIllness',
  'priorMedicalHistory',
  'allergyHistory',
  'familyHistory',
  'menstrualHistory',
  'obstetricHistory',
] as const

export const previsitImportableDocumentFieldSchema = z.enum(PREVISIT_IMPORTABLE_DOCUMENT_FIELDS)
export type PrevisitImportableDocumentField = z.infer<typeof previsitImportableDocumentFieldSchema>

export const previsitClinicalDraftSchema = z.strictObject({
  chiefComplaint: z.string().max(500).optional(),
  historyOfPresentIllness: z.string().max(2000).optional(),
  priorMedicalHistory: z.string().max(1000).optional(),
  allergyHistory: z.string().max(1000).optional(),
  familyHistory: z.string().max(1000).optional(),
  menstrualHistory: z.string().max(500).optional(),
  obstetricHistory: z.string().max(500).optional(),
})
export type PrevisitClinicalDraft = z.infer<typeof previsitClinicalDraftSchema>

export const previsitFollowUpReasonSchema = z.enum(['not-asked', 'uncertain', 'submitted-early'])
export type PrevisitFollowUpReason = z.infer<typeof previsitFollowUpReasonSchema>

export const previsitFollowUpItemSchema = z.strictObject({
  id: z.string().min(1).max(64),
  question: z.string().min(1).max(240),
  reason: previsitFollowUpReasonSchema,
})
export type PrevisitFollowUpItem = z.infer<typeof previsitFollowUpItemSchema>

export const previsitAttachmentRefSchema = z.strictObject({
  attachmentId: z.string().min(1).max(128),
  kind: z.enum(['lab-report', 'medication-box', 'symptom-photo', 'other']),
  label: z.string().min(1).max(120),
  uploadedAt: z.iso.datetime({ offset: true }),
})
export type PrevisitAttachmentRef = z.infer<typeof previsitAttachmentRefSchema>

// ── Previsit Content & Shell-Slot Schemas (Swappable Content Boundary) ────────

export const previsitRespondentSchema = z.enum(['self', 'family'])
export type PrevisitRespondent = z.infer<typeof previsitRespondentSchema>

export const previsitStatusSchema = z.enum(['active', 'submitted', 'bound', 'expired'])
export type PrevisitStatus = z.infer<typeof previsitStatusSchema>

export const previsitPlaceholderContentSchema = z.strictObject({
  kind: z.literal('placeholder-v1'),
  chiefComplaint: safeText(0, 500),
  supplementalNotes: safeText(1, 1000).optional(),
  submittedEarly: z.boolean().optional(),
})
export type PrevisitPlaceholderContent = z.infer<typeof previsitPlaceholderContentSchema>

export const previsitAllergyStatusSchema = z.enum(['unanswered', 'none-known', 'reported'])
export type PrevisitAllergyStatus = z.infer<typeof previsitAllergyStatusSchema>

export const previsitChronicStatusSchema = z.enum(['unanswered', 'none', 'reported'])
export type PrevisitChronicStatus = z.infer<typeof previsitChronicStatusSchema>

export const previsitDynamicFollowUpAnswerSchema = z.strictObject({
  id: safeText(1, 64),
  label: safeText(1, 100),
  redFlag: z.boolean().optional(),
  familyHistory: z.boolean().optional(),
})
export type PrevisitDynamicFollowUpAnswer = z.infer<typeof previsitDynamicFollowUpAnswerSchema>

export const previsitVisualContentSchema = z.strictObject({
  kind: z.literal('visual-v1'),
  selectedComplaints: z.array(safeText(1, 64)).max(12).default([]),
  freeNote: safeText(1, 1000).optional(),
  selectedBodyParts: z.array(safeText(1, 64)).max(16).default([]),
  bodyPartUnsure: z.boolean().optional(),
  severityScore: z.int().min(0).max(10).optional(),
  duration: safeText(1, 64).optional(),
  timing: safeText(1, 64).optional(),
  selectedQualities: z.array(safeText(1, 64)).max(8).default([]),
  selectedFollowUps: z.array(safeText(1, 64)).max(24).default([]),
  deniedFollowUpGroups: z.array(safeText(1, 64)).max(12).default([]),
  dynamicFollowUpAnswers: z.array(previsitDynamicFollowUpAnswerSchema).max(12).default([]),
  dynamicDeniedSummaries: z.array(safeText(1, 160)).max(6).default([]),
  allergyStatus: previsitAllergyStatusSchema.default('unanswered'),
  selectedAllergies: z.array(safeText(1, 64)).max(16).default([]),
  chronicStatus: previsitChronicStatusSchema.default('unanswered'),
  selectedChronic: z.array(safeText(1, 64)).max(16).default([]),
  preVisitMedication: safeText(1, 128).optional(),
  menstrualNote: safeText(1, 300).optional(),
  obstetricNote: safeText(1, 300).optional(),
  revisitChange: safeText(1, 64).optional(),
  revisitAdherence: safeText(1, 64).optional(),
  revisitNeeds: z.array(safeText(1, 64)).max(8).default([]),
  revisitRedFlags: z.array(safeText(1, 64)).max(8).default([]),
  lastCompletedStep: z.int().min(1).max(5).optional(),
  submittedEarly: z.boolean().optional(),
})
export type PrevisitVisualContent = z.infer<typeof previsitVisualContentSchema>

// ── Previsit AI Assist Schemas (Dynamic Follow-Up Cards & Term Interjection) ─

export const previsitAssistOptionSchema = z.strictObject({
  id: safeText(1, 64),
  title: safeText(1, 80),
  desc: safeText(1, 160),
  redFlag: z.boolean().optional(),
  redFlagLabel: safeText(1, 80).optional(),
  familyHistory: z.boolean().optional(),
})
export type PrevisitAssistOption = z.infer<typeof previsitAssistOptionSchema>

export const previsitAssistFollowUpGroupSchema = z.strictObject({
  id: safeText(1, 64),
  title: safeText(1, 100),
  denyLabel: safeText(1, 48),
  deniedSummary: safeText(1, 160),
  options: z.array(previsitAssistOptionSchema).min(1).max(4),
})
export type PrevisitAssistFollowUpGroup = z.infer<typeof previsitAssistFollowUpGroupSchema>

const previsitAssistBaseInputFields = {
  respondent: previsitRespondentSchema,
  selectedComplaints: z.array(safeText(1, 64)).max(12).default([]),
  selectedBodyParts: z.array(safeText(1, 64)).max(16).default([]),
  severityScore: z.int().min(0).max(10).optional(),
  duration: safeText(1, 64).optional(),
  timing: safeText(1, 64).optional(),
  selectedQualities: z.array(safeText(1, 64)).max(8).default([]),
  freeNote: safeText(1, 1000).optional(),
} as const

export const previsitAssistInputSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('followups'),
    ...previsitAssistBaseInputFields,
  }),
  z.strictObject({
    mode: z.literal('interject'),
    ...previsitAssistBaseInputFields,
    message: safeText(1, 300),
  }),
])
export type PrevisitAssistInput = z.infer<typeof previsitAssistInputSchema>

export const previsitAssistResponseSchema = z.strictObject({
  mode: z.enum(['followups', 'interject']),
  source: z.enum(['llm', 'rules']),
  groups: z.array(previsitAssistFollowUpGroupSchema).max(3).optional(),
  explanation: z.string().max(400).optional(),
  capturedNote: z.string().max(200).optional(),
  redFlags: z.array(z.string()).default([]),
})
export type PrevisitAssistResponse = z.infer<typeof previsitAssistResponseSchema>

// Discriminated union on `kind`: keeps Phase 1 `placeholder-v1` sessions readable alongside
// Phase 2A `visual-v1` structured visual intake without changing channel issuance or binding contracts.
export const previsitContentSchema = z.discriminatedUnion('kind', [
  previsitPlaceholderContentSchema,
  previsitVisualContentSchema,
])
export type PrevisitContent = z.infer<typeof previsitContentSchema>

function hasVisualSubmissionSignal(content: PrevisitVisualContent): boolean {
  return (
    content.selectedComplaints.length > 0
    || (content.freeNote !== undefined && content.freeNote.trim().length > 0)
    || content.selectedBodyParts.length > 0
    || (content.revisitChange !== undefined && content.revisitChange.trim().length > 0)
    || (content.revisitAdherence !== undefined && content.revisitAdherence.trim().length > 0)
    || content.revisitNeeds.length > 0
    || content.revisitRedFlags.length > 0
  )
}

export const previsitIntakeSubmitInputSchema = z.strictObject({
  action: z.enum(['save', 'submit']).default('submit'),
  expectedRevision: z.int().nonnegative(),
  respondent: previsitRespondentSchema,
  content: previsitContentSchema,
}).superRefine((value, ctx) => {
  if (value.action !== 'submit' || value.content.submittedEarly === true) {
    return
  }
  if (value.content.kind === 'placeholder-v1') {
    if (value.content.chiefComplaint.trim().length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['content', 'chiefComplaint'],
        message: '请先填写本次最主要的不适，或选择「先提交，进诊室当面说」',
      })
    }
    return
  }
  if (!hasVisualSubmissionSignal(value.content)) {
    ctx.addIssue({
      code: 'custom',
      path: ['content', 'selectedComplaints'],
      message: '请至少点选一项不适或填写一句说明，或选择「先提交，进诊室当面说」',
    })
  }
})
export type PrevisitIntakeSubmitInput = z.infer<typeof previsitIntakeSubmitInputSchema>

export const previsitIntakeViewSchema = z.strictObject({
  context: previsitIntakeContextSchema,
  status: z.enum(['active', 'submitted']),
  revision: z.int().nonnegative(),
  respondent: previsitRespondentSchema.nullable(),
  content: previsitContentSchema.nullable(),
  summary: z.string(),
  redFlags: z.array(z.string()),
  attachments: z.array(previsitAttachmentRefSchema),
  submittedAt: z.iso.datetime({ offset: true }).nullable(),
})
export type PrevisitIntakeView = z.infer<typeof previsitIntakeViewSchema>

export const previsitQueueBadgeSchema = z.strictObject({
  status: previsitStatusSchema,
  respondent: previsitRespondentSchema.nullable(),
  submittedAt: z.iso.datetime({ offset: true }).nullable(),
  summaryPreview: z.string().nullable(),
  redFlags: z.array(z.string()),
  hasRedFlags: z.boolean(),
})
export type PrevisitQueueBadge = z.infer<typeof previsitQueueBadgeSchema>
