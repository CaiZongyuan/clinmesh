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

// ── Opt-In 5-Slot FIFO Trial Pool Schemas (Zero Consultation Queue Sync) ─────

export const PREVISIT_TRIAL_MAX_SLOTS = 5

export const previsitTrialProfileIdSchema = z.enum([
  'ent',
  'cardiology',
  'general',
  'gastroenterology',
  'endocrinology',
])
export type PrevisitTrialProfileId = z.infer<typeof previsitTrialProfileIdSchema>

export interface PrevisitTrialProfileSpec {
  readonly profile: PrevisitTrialProfileId
  readonly departmentId: string
  readonly nameZh: string
  readonly nameEn: string
}

export const PREVISIT_TRIAL_PROFILES: readonly PrevisitTrialProfileSpec[] = [
  { profile: 'ent', departmentId: 'department-ent', nameZh: '耳科', nameEn: 'Otology' },
  { profile: 'cardiology', departmentId: 'department-cardiology', nameZh: '心血管内科', nameEn: 'Cardiology' },
  { profile: 'general', departmentId: 'department-general-medicine', nameZh: '全科医学科', nameEn: 'General Medicine' },
  { profile: 'gastroenterology', departmentId: 'department-gastroenterology', nameZh: '消化内科', nameEn: 'Gastroenterology' },
  { profile: 'endocrinology', departmentId: 'department-endocrinology', nameZh: '内分泌科', nameEn: 'Endocrinology' },
] as const

/** Resolves a previsit trial department profile, defaulting to Otology (`'ent'`). */
export function resolvePrevisitTrialProfile(profile?: PrevisitTrialProfileId): PrevisitTrialProfileSpec {
  return PREVISIT_TRIAL_PROFILES.find(item => item.profile === (profile ?? 'ent')) ?? PREVISIT_TRIAL_PROFILES[0]!
}

export const previsitTrialIssueInputSchema = z.strictObject({
  profile: previsitTrialProfileIdSchema.optional(),
})
export type PrevisitTrialIssueInput = z.infer<typeof previsitTrialIssueInputSchema>

export const previsitTrialIssueResponseSchema = z.strictObject({
  entryToken: z.string().min(1).max(256),
  entryPath: z.string().min(1).max(512),
  sessionId: z.uuid(),
  expiresAt: z.iso.datetime({ offset: true }),
  slotNumber: z.int().min(1).max(PREVISIT_TRIAL_MAX_SLOTS),
  activeCount: z.int().min(1).max(PREVISIT_TRIAL_MAX_SLOTS),
  maxSlots: z.literal(PREVISIT_TRIAL_MAX_SLOTS),
  profile: previsitTrialProfileIdSchema,
  departmentNameZh: z.string().min(1).max(128),
})
export type PrevisitTrialIssueResponse = z.infer<typeof previsitTrialIssueResponseSchema>

export const previsitTrialViewSchema = z.strictObject({
  slotNumber: z.int().min(1).max(PREVISIT_TRIAL_MAX_SLOTS),
  activeCount: z.int().min(1).max(PREVISIT_TRIAL_MAX_SLOTS),
  maxSlots: z.literal(PREVISIT_TRIAL_MAX_SLOTS),
  profile: previsitTrialProfileIdSchema,
})
export type PrevisitTrialView = z.infer<typeof previsitTrialViewSchema>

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

export const previsitAttachmentKindSchema = z.enum(['report-or-medication', 'lab-report', 'medication-box', 'symptom-photo', 'other'])
export type PrevisitAttachmentKind = z.infer<typeof previsitAttachmentKindSchema>

export const previsitUploadableAttachmentKindSchema = z.enum(['report-or-medication', 'lab-report', 'medication-box', 'other'])
export type PrevisitUploadableAttachmentKind = z.infer<typeof previsitUploadableAttachmentKindSchema>

export const previsitAttachmentMimeTypeSchema = z.enum([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
])
export type PrevisitAttachmentMimeType = z.infer<typeof previsitAttachmentMimeTypeSchema>

export const PREVISIT_MAX_ATTACHMENTS = 6
export const PREVISIT_MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024

export const previsitAttachmentRefSchema = z.strictObject({
  attachmentId: z.string().min(1).max(128),
  kind: previsitAttachmentKindSchema,
  label: z.string().min(1).max(120),
  mimeType: previsitAttachmentMimeTypeSchema.optional(),
  sizeBytes: z.int().nonnegative().max(PREVISIT_MAX_ATTACHMENT_BYTES).optional(),
  uploadedAt: z.iso.datetime({ offset: true }),
})
export type PrevisitAttachmentRef = z.infer<typeof previsitAttachmentRefSchema>

export const previsitRecognitionInputSchema = z.strictObject({
  attachmentId: z.uuid(),
  expectedRevision: z.int().nonnegative(),
  consent: z.literal(true).optional(), // Legacy clients
})
export type PrevisitRecognitionInput = z.infer<typeof previsitRecognitionInputSchema>

export const previsitReportItemSchema = z.strictObject({
  name: z.string().trim().min(1).max(64),
  value: z.string().trim().min(1).max(64),
  reference: z.string().trim().min(1).max(64).optional(),
  flag: z.enum(['H', 'L', '↑', '↓', '偏高', '偏低', '异常', '正常']).optional(),
  status: z.enum(['high', 'low', 'marked', 'within', 'unknown', 'conflict']),
  explanation: z.string().trim().min(1).max(240).optional(),
})
export type PrevisitReportItem = z.infer<typeof previsitReportItemSchema>

export const previsitReportSchema = z.strictObject({
  kind: z.enum(['lab', 'exam']),
  summary: z.string().trim().min(1).max(400),
  items: z.array(previsitReportItemSchema).min(1).max(24),
})
export type PrevisitReport = z.infer<typeof previsitReportSchema>

export const previsitRecognizedSchema = z.strictObject({
  status: z.literal('recognized'),
  text: z.string().trim().min(1).max(240),
  report: previsitReportSchema.optional(),
})
export type PrevisitRecognized = z.infer<typeof previsitRecognizedSchema>

export const previsitRecognitionResultSchema = z.discriminatedUnion('status', [
  previsitRecognizedSchema,
  z.strictObject({ status: z.literal('unavailable'), reason: z.enum(['no-model', 'model-not-found', 'length', 'provider', 'no-readable-items']).optional() }),
])
export type PrevisitRecognitionResult = z.infer<typeof previsitRecognitionResultSchema>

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

export const previsitAgentFindingSchema = z.strictObject({
  label: safeText(1, 80),
  value: safeText(1, 160),
  packCode: safeText(1, 64).optional(),
  redFlag: z.boolean().optional(),
})
export type PrevisitAgentFinding = z.infer<typeof previsitAgentFindingSchema>

export const previsitMatchedDiseasePackSchema = z.strictObject({
  packId: safeText(1, 64),
  titleZh: safeText(1, 100),
  matchSource: z.enum(['prior-history', 'chief-complaint', 'department']),
})
export type PrevisitMatchedDiseasePack = z.infer<typeof previsitMatchedDiseasePackSchema>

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
  agentFindings: z.array(previsitAgentFindingSchema).max(16).default([]),
  matchedDiseasePacks: z.array(previsitMatchedDiseasePackSchema).max(6).default([]),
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

// ── Dynamic Previsit Agent Widget Registry & Turn Contracts ──────────────────

export const previsitWidgetKindSchema = z.enum([
  'body_atlas',
  'scale_slider',
  'choice_cards',
  'timeline_pills',
  'swatch_select',
  'safety_confirm',
])
export type PrevisitWidgetKind = z.infer<typeof previsitWidgetKindSchema>

export const previsitSwatchToneSchema = z.enum([
  'clear',
  'white',
  'yellow',
  'green',
  'rust',
  'red',
  'black',
  'brown',
  'pale',
  'amber',
])
export type PrevisitSwatchTone = z.infer<typeof previsitSwatchToneSchema>

export const previsitBodyAtlasWidgetSchema = z.strictObject({
  kind: z.literal('body_atlas'),
  id: safeText(1, 64),
  title: safeText(1, 100),
  hint: safeText(1, 160).optional(),
  defaultView: z.enum(['front', 'back', 'abdomen']).default('front'),
})
export type PrevisitBodyAtlasWidget = z.infer<typeof previsitBodyAtlasWidgetSchema>

export const previsitScaleTickSchema = z.strictObject({
  value: z.number().min(0).max(50),
  label: safeText(1, 24),
})

export const previsitScaleSliderWidgetSchema = z.strictObject({
  kind: z.literal('scale_slider'),
  id: safeText(1, 64),
  title: safeText(1, 100),
  hint: safeText(1, 160).optional(),
  scaleType: z.enum(['pain', 'temperature', 'symptom']),
  min: z.number().min(0).max(45),
  max: z.number().min(1).max(50),
  step: z.number().positive().max(5),
  unit: safeText(1, 16),
  defaultValue: z.number().min(0).max(50),
  ticks: z.array(previsitScaleTickSchema).min(2).max(6),
  redFlagAtOrAbove: z.number().min(0).max(50).optional(),
  redFlagLabel: safeText(1, 80).optional(),
})
export type PrevisitScaleSliderWidget = z.infer<typeof previsitScaleSliderWidgetSchema>

export const previsitChoiceOptionSchema = z.strictObject({
  id: safeText(1, 64),
  title: safeText(1, 80),
  desc: safeText(1, 160).optional(),
  packCode: safeText(1, 64).optional(),
  redFlag: z.boolean().optional(),
  redFlagLabel: safeText(1, 80).optional(),
  familyHistory: z.boolean().optional(),
  bodyParts: z.array(safeText(1, 64)).max(6).optional(),
  bodyPartUnsure: z.boolean().optional(),
  duration: safeText(1, 64).optional(),
  timing: safeText(1, 64).optional(),
  findingLabel: safeText(1, 80).optional(),
  findingValue: safeText(1, 160).optional(),
  allergyStatus: previsitAllergyStatusSchema.optional(),
  allergies: z.array(safeText(1, 64)).max(6).optional(),
  chronicStatus: previsitChronicStatusSchema.optional(),
  chronicItems: z.array(safeText(1, 64)).max(6).optional(),
  preVisitMedication: safeText(1, 128).optional(),
  revisitAdherence: safeText(1, 64).optional(),
  revisitNeeds: z.array(safeText(1, 64)).max(4).optional(),
})
export type PrevisitChoiceOption = z.infer<typeof previsitChoiceOptionSchema>

export const previsitChoiceCardsWidgetSchema = z.strictObject({
  kind: z.literal('choice_cards'),
  id: safeText(1, 64),
  title: safeText(1, 100),
  hint: safeText(1, 160).optional(),
  multi: z.boolean().default(true),
  layout: z.enum(['cards', 'capsules']).default('cards'),
  options: z.array(previsitChoiceOptionSchema).min(1).max(6),
  denyLabel: safeText(1, 48).optional(),
  deniedSummary: safeText(1, 160).optional(),
})
export type PrevisitChoiceCardsWidget = z.infer<typeof previsitChoiceCardsWidgetSchema>

export const previsitTimelinePillsWidgetSchema = z.strictObject({
  kind: z.literal('timeline_pills'),
  id: safeText(1, 64),
  title: safeText(1, 100),
  durationLabel: safeText(1, 64).optional(),
  durationOptions: z.array(safeText(1, 40)).min(2).max(8),
  timingLabel: safeText(1, 64).optional(),
  timingOptions: z.array(safeText(1, 40)).max(8).default([]),
})
export type PrevisitTimelinePillsWidget = z.infer<typeof previsitTimelinePillsWidgetSchema>

export const previsitSwatchOptionSchema = z.strictObject({
  id: safeText(1, 64),
  title: safeText(1, 60),
  desc: safeText(1, 120).optional(),
  swatch: previsitSwatchToneSchema,
  redFlag: z.boolean().optional(),
  redFlagLabel: safeText(1, 80).optional(),
})
export type PrevisitSwatchOption = z.infer<typeof previsitSwatchOptionSchema>

export const previsitSwatchSelectWidgetSchema = z.strictObject({
  kind: z.literal('swatch_select'),
  id: safeText(1, 64),
  title: safeText(1, 100),
  hint: safeText(1, 160).optional(),
  multi: z.boolean().default(false),
  options: z.array(previsitSwatchOptionSchema).min(2).max(6),
  denyLabel: safeText(1, 48).optional(),
  deniedSummary: safeText(1, 160).optional(),
})
export type PrevisitSwatchSelectWidget = z.infer<typeof previsitSwatchSelectWidgetSchema>

export const previsitSafetyConfirmWidgetSchema = z.strictObject({
  kind: z.literal('safety_confirm'),
  id: safeText(1, 64),
  title: safeText(1, 100),
  showFemaleSpecialist: z.boolean().optional(),
})
export type PrevisitSafetyConfirmWidget = z.infer<typeof previsitSafetyConfirmWidgetSchema>

export const previsitWidgetSchema = z.discriminatedUnion('kind', [
  previsitBodyAtlasWidgetSchema,
  previsitScaleSliderWidgetSchema,
  previsitChoiceCardsWidgetSchema,
  previsitTimelinePillsWidgetSchema,
  previsitSwatchSelectWidgetSchema,
  previsitSafetyConfirmWidgetSchema,
])
export type PrevisitWidget = z.infer<typeof previsitWidgetSchema>

export const previsitTranscriptEntrySchema = z.strictObject({
  role: z.enum(['assistant', 'user']),
  text: safeText(1, 500),
})
export type PrevisitTranscriptEntry = z.infer<typeof previsitTranscriptEntrySchema>

export const previsitSafetyDraftSchema = previsitVisualContentSchema.pick({
  allergyStatus: true,
  selectedAllergies: true,
  chronicStatus: true,
  selectedChronic: true,
  preVisitMedication: true,
}).partial()

export const previsitAgentFactPatchSchema = z.strictObject({
  safety: previsitSafetyDraftSchema.optional(),
  capturedNote: z.string().max(200).optional(),
  positiveFindings: z.array(safeText(1, 100)).max(6).default([]),
  deniedFindings: z.array(safeText(1, 120)).max(6).default([]),
  inferredDuration: safeText(1, 64).optional(),
})
export type PrevisitAgentFactPatch = z.infer<typeof previsitAgentFactPatchSchema>

// Pure questions preserve the current card. A mixed message still carries patient evidence.
export function previsitStatement(text: string): string {
  return text.split(/(?<=[。！？!?；;，,])/u)
    .map(part => part.trim().replace(/^请问\s*/u, '').replace(/[，,。；;！!？?]+$/u, ''))
    .map(part => part.replace(/(?:是不是|会不会是|严不严重|怎么办|正常吗|要紧吗|该怎么办).*$/u, '').trim())
    .filter(part => part && !/^(?:我|这|那)$|^(?:什么是|什么叫|怎么选|怎么填|为什么|为何|(?:大概|还)?要等多久)|(?:什么意思|是什么|有哪些|吗)$/u.test(part))
    .join('，')
}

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
  z.strictObject({
    mode: z.literal('turn'),
    ...previsitAssistBaseInputFields,
    turnNumber: z.int().positive(),
    imageExcerpts: z.array(z.string().trim().min(1).max(3200)).min(1).max(6).optional(),
    transcript: z.array(previsitTranscriptEntrySchema).max(32).default([]),
    askedWidgetKinds: z.array(previsitWidgetKindSchema).max(16).default([]),
    agentFindings: z.array(previsitAgentFindingSchema).max(16).default([]),
    allergyStatus: previsitAllergyStatusSchema.default('unanswered'),
    chronicStatus: previsitChronicStatusSchema.default('unanswered'),
    preVisitMedication: safeText(1, 128).optional(),
    latestUserMessage: safeText(0, 400),
    isInterjection: z.boolean().optional(),
    revisitChange: safeText(1, 64).optional(),
    revisitAdherence: safeText(1, 64).optional(),
    revisitNeeds: z.array(safeText(1, 64)).max(8).optional(),
  }).refine(input => Boolean(input.latestUserMessage || input.imageExcerpts?.length), {
    message: '请提供文字或图片摘录',
  }),
])
export type PrevisitAssistInput = z.infer<typeof previsitAssistInputSchema>

export const previsitAssistResponseSchema = z.strictObject({
  mode: z.enum(['followups', 'interject', 'turn']),
  source: z.enum(['llm', 'rules']),
  groups: z.array(previsitAssistFollowUpGroupSchema).max(3).optional(),
  explanation: z.string().max(400).optional(),
  capturedNote: z.string().max(200).optional(),
  action: z.enum(['ask', 'complete']).optional(),
  assistantMessage: z.string().max(500).optional(),
  clinicalFocus: z.string().max(120).optional(),
  widgets: z.array(previsitWidgetSchema).max(2).optional(),
  factPatch: previsitAgentFactPatchSchema.optional(),
  keepCurrentWidgets: z.boolean().optional(),
  redFlags: z.array(z.string()).default([]),
})
export type PrevisitAssistResponse = z.infer<typeof previsitAssistResponseSchema>

// Previews replace each other (including an empty reset on retry). Only final commits a turn.
export const previsitAssistEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('preview'), text: z.string().max(500) }),
  z.strictObject({ type: z.literal('final'), response: previsitAssistResponseSchema.extend({
    mode: z.literal('turn'),
    action: z.enum(['ask', 'complete']),
    assistantMessage: z.string().min(1).max(500),
  }) }),
  z.strictObject({ type: z.literal('error'), expired: z.boolean() }),
])
export type PrevisitAssistEvent = z.infer<typeof previsitAssistEventSchema>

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
    || content.agentFindings.length > 0
    || content.dynamicFollowUpAnswers.length > 0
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

export const previsitQueueStatusSchema = z.strictObject({
  stage: z.enum(['awaiting-triage', 'awaiting-doctor']),
  queueNumber: z.string().min(1).max(32),
  clinicRoomZh: z.string().min(1).max(64).optional(),
  aheadCount: z.int().nonnegative(),
  inConsultationCount: z.int().nonnegative(),
  totalWaitingCount: z.int().nonnegative(),
  estimatedWaitMinutes: z.int().nonnegative(),
  priorityElevated: z.boolean(),
  acuityLabelZh: z.string().max(32).optional(),
  updatedAt: z.iso.datetime({ offset: true }),
})
export type PrevisitQueueStatus = z.infer<typeof previsitQueueStatusSchema>

export const previsitIntakeViewSchema = z.strictObject({
  context: previsitIntakeContextSchema,
  queue: previsitQueueStatusSchema.optional(),
  trial: previsitTrialViewSchema.optional(),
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
