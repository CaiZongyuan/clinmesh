import * as z from 'zod/mini'

export const channelConsentSchema = z.strictObject({
  status: z.enum(['pending', 'consented', 'opted-out', 'death-closed']),
})

export type ChannelConsent = z.infer<typeof channelConsentSchema>

export const patientChannelScopeSchema = z.strictObject({
  scopeKind: z.enum(['previsit', 'result', 'followup', 'roleplay']),
  scopeId: z.string().check(z.minLength(1), z.maxLength(256)),
})
export type PatientChannelScope = z.infer<typeof patientChannelScopeSchema>
export const previsitEntryErrorSchema = z.object({
  error: z.object({
    code: z.enum([
      'PATIENT_CHANNEL_ENTRY_REPLACED',
      'PATIENT_CHANNEL_VISIT_ENDED',
      'PATIENT_CHANNEL_ENTRY_EXPIRED',
      'PATIENT_CHANNEL_ENTRY_INVALID',
      'PATIENT_CHANNEL_SCOPE_DENIED',
      'PATIENT_CHANNEL_VERIFICATION_FAILED',
    ]),
  }),
})
export type PrevisitEntryErrorCode = z.infer<typeof previsitEntryErrorSchema>['error']['code']

export const exchangeEntrySchema = z.strictObject({
  entryToken: z.string(), birthDate: z.optional(z.string()),
})
export const verifyBirthDateSchema = z.strictObject({ birthDate: z.string() })
export const patientSessionSchema = z.extend(patientChannelScopeSchema, {
  verified: z.boolean(), expiresAt: z.iso.datetime(),
})

const label = z.string().check(z.minLength(1))
export const patientResultsSchema = z.strictObject({
  releases: z.array(z.strictObject({
    releaseId: z.uuid(),
    reports: z.array(z.strictObject({
      reportId: label, reportVersion: z.int().check(z.positive()), title: label,
    })).check(z.minLength(1)),
    doctor: label, pending: z.array(label), explanation: label, nextStep: label, confirmed: z.boolean(), canConfirm: z.boolean(),
  })),
  progress: z.array(z.strictObject({ title: label, state: z.enum(['pending', 'received', 'cancelled']) })),
})
export type PatientResults = z.infer<typeof patientResultsSchema>

export const confirmResultSchema = z.strictObject({
  releaseId: z.uuid(),
  expectedReports: z.array(z.strictObject({
    reportId: label, reportVersion: z.int().check(z.positive()),
  })).check(z.minLength(1)),
})
export type ConfirmResult = z.infer<typeof confirmResultSchema>
export const resultConfirmationSchema = z.strictObject({ releaseId: z.uuid(), confirmed: z.literal(true) })

const followupId = z.string().check(z.minLength(1), z.maxLength(128), z.refine(value => value.trim().length > 0))
const followupText = z.string().check(z.minLength(1), z.maxLength(1000), z.refine(value => value.trim().length > 0))
const followupAnswerText = z.string().check(z.minLength(1), z.maxLength(2000), z.refine(value => value.trim().length > 0))
const followupReason = z.string().check(z.minLength(1), z.maxLength(500), z.refine(value => value.trim().length > 0))

export const patientFollowupCollectionItemSchema = z.strictObject({
  id: followupId,
  kind: z.enum(['symptom-question', 'measurement', 'medication-adherence', 'recheck-reminder']),
  choiceMode: z.optional(z.enum(['medication-adherence', 'discontinuation-intent'])),
  label: label,
  required: z.boolean(),
  unit: z.optional(z.string().check(z.minLength(1), z.maxLength(64))),
})
export type PatientFollowupCollectionItem = z.infer<typeof patientFollowupCollectionItemSchema>

export const patientFollowupCardSchema = z.strictObject({
  protocolTitle: label,
  timepointLabel: label,
  mandatoryInPerson: z.boolean(),
  collectionItems: z.array(patientFollowupCollectionItemSchema).check(z.minLength(1), z.maxLength(32)),
  educationNodes: z.array(z.strictObject({
    title: label,
    summary: followupText,
  })).check(z.maxLength(32)),
})
export type PatientFollowupCard = z.infer<typeof patientFollowupCardSchema>

export const patientFollowupReplySummarySchema = z.strictObject({
  repliedAt: z.iso.datetime(),
  triageSeverity: z.enum(['routine', 'same-day-manual', 'urgent-red-flag']),
  medicalGuidance: z.nullable(followupText),
  items: z.array(z.strictObject({
    collectionItemId: followupId,
    label: label,
    answerText: followupAnswerText,
  })),
})
export type PatientFollowupReplySummary = z.infer<typeof patientFollowupReplySummarySchema>

export const patientFollowupHistoryItemSchema = z.strictObject({
  attemptId: followupId,
  recordedAt: z.iso.datetime(),
  kind: z.enum(['reply', 'handoff', 'manual-contact']),
  summary: followupAnswerText,
  items: z.optional(z.array(z.strictObject({
    label: label,
    answerText: followupAnswerText,
  }))),
})
export type PatientFollowupHistoryItem = z.infer<typeof patientFollowupHistoryItemSchema>

export const patientFollowupSchema = z.strictObject({
  workItemId: followupId,
  planId: z.nullable(followupId),
  planTitle: label,
  planStatus: z.enum(['active', 'on-hold', 'completed', 'revoked']),
  workItemStatus: z.enum([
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
  ]),
  workItemTier: z.enum([
    'urgent-red-flag',
    'conflict-and-recall',
    'unreachable-overdue',
    'same-day-manual',
    'routine',
    'scheduled',
  ]),
  consentStatus: channelConsentSchema.shape.status,
  aiDisclosure: z.strictObject({
    assistantName: label,
    summary: followupText,
  }),
  goals: z.array(followupText).check(z.maxLength(32)),
  card: z.nullable(patientFollowupCardSchema),
  canSubmitReply: z.boolean(),
  pendingCollectionItemIds: z.array(followupId),
  canRequestHandoff: z.boolean(),
  canWithdrawPlan: z.boolean(),
  canOptOutAll: z.boolean(),
  replySummary: z.nullable(patientFollowupReplySummarySchema),
  handoffRequested: z.boolean(),
  history: z.array(patientFollowupHistoryItemSchema),
})
export type PatientFollowup = z.infer<typeof patientFollowupSchema>

export const patientFollowupConsentRequestSchema = z.strictObject({
  agree: z.literal(true),
  idempotencyKey: z.optional(followupId),
})
export type PatientFollowupConsentRequest = z.infer<typeof patientFollowupConsentRequestSchema>

export const patientFollowupReplyAnswerSchema = z.strictObject({
  collectionItemId: followupId,
  answerKind: z.enum(['option', 'measurement', 'text', 'unknown']),
  presence: z.enum(['present', 'absent', 'unknown']),
  numericValue: z.optional(z.number()),
  unit: z.optional(z.string().check(z.minLength(1), z.maxLength(64), z.refine(value => value.trim().length > 0))),
  textValue: z.optional(followupText),
  booleanValue: z.optional(z.boolean()),
  adherenceStatus: z.optional(z.enum(['adherent', 'non-adherent', 'discontinuation-inquiry'])),
  unknownReason: z.optional(z.enum(['cant-remember', 'not-checked'])),
  rawAnswerText: followupAnswerText,
})
export type PatientFollowupReplyAnswer = z.infer<typeof patientFollowupReplyAnswerSchema>

export const patientFollowupReplyRequestSchema = z.strictObject({
  idempotencyKey: followupId,
  items: z.array(patientFollowupReplyAnswerSchema).check(
    z.minLength(1),
    z.maxLength(64),
    z.refine(items => new Set(items.map(item => item.collectionItemId)).size === items.length),
  ),
})
export type PatientFollowupReplyRequest = z.infer<typeof patientFollowupReplyRequestSchema>

export const patientFollowupReplyResponseSchema = z.strictObject({
  attemptId: followupId,
  workItemId: followupId,
  repliedAt: z.iso.datetime(),
  triageSeverity: z.enum(['routine', 'same-day-manual', 'urgent-red-flag']),
  medicalGuidance: z.nullable(followupText),
  escalated: z.boolean(),
})
export type PatientFollowupReplyResponse = z.infer<typeof patientFollowupReplyResponseSchema>

export const patientFollowupHandoffRequestSchema = z.strictObject({
  idempotencyKey: followupId,
  reason: z.optional(followupReason),
})
export type PatientFollowupHandoffRequest = z.infer<typeof patientFollowupHandoffRequestSchema>

export const patientFollowupHandoffResponseSchema = z.strictObject({
  attemptId: followupId,
  workItemId: followupId,
  status: patientFollowupSchema.shape.workItemStatus,
  tier: patientFollowupSchema.shape.workItemTier,
  handedOff: z.literal(true),
})
export type PatientFollowupHandoffResponse = z.infer<typeof patientFollowupHandoffResponseSchema>

export const patientFollowupWithdrawPlanRequestSchema = z.strictObject({
  confirmed: z.literal(true),
  idempotencyKey: followupId,
  reason: z.optional(followupReason),
})
export type PatientFollowupWithdrawPlanRequest = z.infer<typeof patientFollowupWithdrawPlanRequestSchema>

export const patientFollowupWithdrawPlanResponseSchema = z.strictObject({
  planId: followupId,
  planStatus: z.literal('revoked'),
  cancelledWorkItemIds: z.array(followupId),
  cancelledOutreachAttemptIds: z.array(followupId),
})
export type PatientFollowupWithdrawPlanResponse = z.infer<typeof patientFollowupWithdrawPlanResponseSchema>

const documentVersion = z.strictObject({ documentId: z.uuid(), version: z.int().check(z.positive()) })
const reportLabel = z.string().check(z.trim(), z.minLength(1), z.maxLength(120), z.regex(/^[^\r\n]+$/))
const recognitionShortText = z.string().check(z.trim(), z.minLength(1), z.maxLength(64), z.regex(/^[^\r\n]+$/))
const recognitionSummaryText = z.string().check(z.trim(), z.minLength(1), z.maxLength(400), z.regex(/^[^\r\n]+$/))
export const documentCategorySchema = z.enum(['report', 'medication-box', 'prescription', 'other', 'irrelevant', 'unrecognized'])
export type DocumentCategory = z.infer<typeof documentCategorySchema>
export const recognitionReportItemSchema = z.strictObject({
  name: recognitionShortText,
  value: recognitionShortText,
  unit: z.optional(recognitionShortText),
  reference: z.optional(recognitionShortText),
  flag: z.optional(z.enum(['H', 'L', '↑', '↓', '偏高', '偏低', '异常', '正常'])),
  status: z.optional(z.enum(['high', 'low', 'marked', 'within', 'unknown', 'conflict'])),
  explanation: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(240), z.regex(/^[^\r\n]+$/))),
})
export type RecognitionReportItem = z.infer<typeof recognitionReportItemSchema>
export const recognitionMedicationSchema = z.strictObject({
  name: reportLabel,
  genericName: z.optional(reportLabel),
  specification: z.optional(recognitionShortText),
  manufacturer: z.optional(reportLabel),
  packageDirections: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(240), z.regex(/^[^\r\n]+$/))),
})
export type RecognitionMedication = z.infer<typeof recognitionMedicationSchema>
export const recognitionSchema = z.strictObject({
  name: reportLabel,
  source: reportLabel,
  date: z.iso.date(),
  category: z.optional(documentCategorySchema),
  summary: z.optional(recognitionSummaryText),
  reportKind: z.optional(z.enum(['lab', 'exam'])),
  reportItems: z.optional(z.array(recognitionReportItemSchema).check(z.maxLength(32))),
  medications: z.optional(z.array(recognitionMedicationSchema).check(z.maxLength(16))),
  duplicateOf: z.optional(z.uuid()),
  relevant: z.optional(z.boolean()),
  recognizedAt: z.optional(z.iso.datetime()),
})
export type DocumentRecognition = z.infer<typeof recognitionSchema>
export const documentReceiptSchema = z.extend(documentVersion, {
  recognition: z.optional(recognitionSchema),
  duplicateOf: z.optional(z.uuid()),
})
export type DocumentReceipt = z.infer<typeof documentReceiptSchema>
export const documentRecognitionResponseSchema = z.discriminatedUnion('status', [
  z.extend(documentVersion, {
    status: z.literal('recognized'),
    recognition: recognitionSchema,
    duplicateOf: z.optional(z.uuid()),
  }),
  z.extend(documentVersion, {
    status: z.literal('unrecognized'),
    recognition: z.optional(recognitionSchema),
    duplicateOf: z.optional(z.uuid()),
  }),
  z.extend(documentVersion, {
    status: z.literal('withdrawn'),
  }),
])
export type DocumentRecognitionResponse = z.infer<typeof documentRecognitionResponseSchema>
const patientDocumentListItemSchema = z.extend(documentVersion, {
  uploadedAt: z.iso.datetime(),
  status: z.enum(['pending', 'archived', 'expired']),
  supplements: z.nullable(z.uuid()),
  recognition: z.optional(recognitionSchema),
  duplicateOf: z.optional(z.uuid()),
})
export const patientDocumentsSchema = z.strictObject({
  materialTitle: z.optional(z.string()),
  replaceable: z.optional(z.array(z.extend(documentVersion, {
    title: z.optional(reportLabel), uploadedAt: z.iso.datetime(),
  }))),
  verified: z.boolean(), fileBytes: z.int().check(z.positive()),
  canVerify: z.optional(z.boolean()),
  documents: z.array(patientDocumentListItemSchema),
  ownDocuments: z.optional(z.array(patientDocumentListItemSchema)),
})
export type PatientDocuments = z.infer<typeof patientDocumentsSchema>

export const patientRoleCardSchema = z.strictObject({
  openingStatement: z.string().check(z.minLength(1), z.maxLength(1000)),
  symptomExperience: z.string().check(z.minLength(1), z.maxLength(4000)),
  knownHistorySummary: z.string().check(z.minLength(1), z.maxLength(2000)),
  medicationMemory: z.string().check(z.minLength(1), z.maxLength(1000)),
})
export type PatientRoleCard = z.infer<typeof patientRoleCardSchema>
export const roleplaySnapshotSchema = z.strictObject({
  roleCard: z.optional(patientRoleCardSchema),
  version: z.int().check(z.positive()),
  question: z.nullable(z.strictObject({ id: label, message: label })),
})
export const roleplayAnswerSchema = z.strictObject({
  doctorTurnId: label,
  expectedConsultationVersion: z.int().check(z.positive()),
  message: z.string().check(z.trim(), z.minLength(1), z.maxLength(2000)),
})
export const roleplayReceiptSchema = z.strictObject({ version: z.int().check(z.positive()) })
export type RoleplayAnswer = z.infer<typeof roleplayAnswerSchema>

const key = z.string().check(z.regex(/^[a-z][a-z0-9-]{0,63}$/))
const hasControlCharacter = (value: string) => {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) <= 0x1f) return true
  }
  return false
}
const text = z.string().check(z.minLength(1), z.maxLength(500), z.regex(/^[^<>`{}]+$/u),
  z.refine(value => !hasControlCharacter(value) && !!value.trim() && !/(?:javascript\s*:|data\s*:\s*text\/html|\b(?:eval|alert|fetch)\s*\(|\bon\w+\s*=)/i.test(value)))
const version = z.int().check(z.positive())
const option = z.strictObject({ id: key, label: text })
const group = z.strictObject({ id: key, label: text, options: z.array(option) })
export const intakeControlSchema = z.union([
  z.strictObject({ kind: z.literal('duration'), item: z.literal('duration'), version: z.literal(1), min: z.literal(1), max: z.literal(1440), unit: z.literal('分钟') }),
  z.strictObject({ kind: z.literal('scale'), item: z.literal('severity'), version: z.literal(1), min: z.literal(0), max: z.literal(10), unit: z.literal('分') }),
  z.strictObject({ kind: z.literal('datetime'), item: z.literal('onset'), version: z.literal(1) }),
])
export const previsitRegistrationContextSchema = z.strictObject({
  hospital: label,
  department: label,
  slotLabel: z.optional(label),
  sessionPeriod: z.optional(label),
  room: z.optional(label),
  visitDate: z.iso.date(),
})
export type PrevisitRegistrationContext = z.infer<typeof previsitRegistrationContextSchema>

export const previsitQueueStatusSchema = z.strictObject({
  ticketNumber: z.optional(label),
  aheadCount: z.int().check(z.gte(0)),
  statusLabel: label,
})
export type PrevisitQueueStatus = z.infer<typeof previsitQueueStatusSchema>

const openuiProgramText = z.string().check(z.minLength(1), z.maxLength(65_536))

const cardLabel = z.string().check(z.trim(), z.minLength(1), z.maxLength(240))
const id = z.string().check(z.trim(), z.minLength(1), z.maxLength(128))
const metric = z.strictObject({
  type: z.literal('metric'), id, name: cardLabel, value: cardLabel, unit: cardLabel,
  date: z.iso.date(), ref: cardLabel, source: cardLabel, interpretation: z.optional(cardLabel),
})
const prescription = z.strictObject({
  type: z.literal('prescription'), id, name: cardLabel, alias: cardLabel, dose: cardLabel, dept: cardLabel, date: z.iso.date(),
})
const document = z.strictObject({
  type: z.literal('document'), id, name: cardLabel, origin: z.enum(['hospital', 'external']), date: z.iso.date(), source: cardLabel,
  category: z.optional(documentCategorySchema),
  summary: z.optional(recognitionSummaryText),
  recognitionJson: z.optional(z.string().check(z.maxLength(16_384))),
})
export const previsitRecordSchema = z.discriminatedUnion('type', [metric, prescription, document])
export type PrevisitRecord = z.infer<typeof previsitRecordSchema>
const timelineItem = z.strictObject({ id: z.uuid(), time: z.nullable(z.string().check(z.maxLength(4000))), quote: z.string().check(z.minLength(1), z.maxLength(4000)) })
const recordIds = z.array(id).check(z.minLength(1), z.maxLength(64))
export const presentationSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('metric'), recordIds, items: z.array(metric).check(z.length(1)) }),
  z.strictObject({ type: z.literal('document'), recordIds, items: z.array(document) }),
  z.strictObject({ type: z.literal('prescription'), recordIds, items: z.array(prescription) }),
  z.strictObject({ type: z.literal('timeline'), recordIds, items: z.array(timelineItem) }),
  z.strictObject({ type: z.literal('location'), recordIds: z.tuple([]) }),
]).check(z.refine(card => card.type === 'location' || (card.items.length === card.recordIds.length &&
  card.items.every((item, index) => item.id === card.recordIds[index]))))
export type Presentation = z.infer<typeof presentationSchema>

export const cardSchema = z.strictObject({
  presentation: z.optional(presentationSchema),
  control: z.catch(z.optional(intakeControlSchema), undefined), id: key, version, item: key, question: text, modelSelected: z.optional(z.boolean()), allowText: z.optional(z.boolean()), kind: z.enum(['text', 'number', 'time', 'single', 'multiple', 'history']),
  options: z.array(option).check(z.maxLength(16)), groups: z.array(group).check(z.maxLength(7)), unit: z.optional(text),
  openuiProgram: z.optional(openuiProgramText),
  openuiLibraryVersion: z.optional(label),
}).check(z.refine(card => (card.kind === 'number') === !!card.unit && (card.kind === 'history') === !!card.groups.length
  && card.id === card.item && card.question.trim().length > 0 && card.question.trim().length <= 240
  && ((card.kind === 'text' && !card.options.length) || [card, ...card.groups].every(item => item.options.at(-2)?.id === 'unsure' && item.options.at(-1)?.id === 'unchecked'
    && new Set(item.options.map(choice => choice.id)).size === item.options.length))))
export type Card = z.infer<typeof cardSchema>
export const respondentSchema = z.enum(['self', 'family'])
const selections = z.array(key).check(z.minLength(1), z.maxLength(16), z.refine(values => new Set(values).size === values.length))
export const answerSchema = z.strictObject({
  action: z.literal('answer'), revision: version, cardId: key, version,
  value: z.union([text, z.number().check(z.gte(0), z.lte(10)), selections, z.record(key, selections)]),
})
export const reviewItemSchema = z.enum(['complaint', 'site', 'trigger', 'onset', 'relief', 'report', 'severity', 'duration'])
export type ReviewItem = z.infer<typeof reviewItemSchema>
export const intakeInputSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), revision: z.literal(0), respondent: respondentSchema, conversation: z.optional(z.literal(true)) }),
  answerSchema, z.strictObject({ action: z.literal('correct'), revision: version, target: z.optional(reviewItemSchema), correction: text }),
  z.strictObject({ action: z.literal('submit'), revision: version, target: z.optional(reviewItemSchema), correction: z.optional(text) }),
])
export type IntakeInput = z.infer<typeof intakeInputSchema>
export const intakeViewSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('identity'),
    roleCard: z.optional(patientRoleCardSchema),
    revision: z.literal(0),
    registration: z.optional(previsitRegistrationContextSchema),
    queue: z.optional(previsitQueueStatusSchema),
    sandbox: z.optional(z.boolean()),
  }),
  z.strictObject({ status: z.literal('active'), roleCard: z.optional(patientRoleCardSchema), revision: version, rounds: z.int().check(z.gte(0), z.lte(64)), card: cardSchema,
    voiceAllowed: z.optional(z.boolean()), department: z.optional(label), respondent: z.optional(respondentSchema), guidance: z.optional(z.enum(['controlled', 'model'])),
    registration: z.optional(previsitRegistrationContextSchema),
    queue: z.optional(previsitQueueStatusSchema),
    openuiProgram: z.optional(openuiProgramText),
    openuiLibraryVersion: z.optional(label),
    sandbox: z.optional(z.boolean()),
    phrases: z.optional(z.array(z.strictObject({ item: reviewItemSchema, quote: text })).check(z.maxLength(12))),
    digest: z.optional(z.string().check(z.maxLength(8192))),
    history: z.optional(z.array(z.strictObject({ item: key, question: text, answer: text, presentation: z.optional(presentationSchema) })).check(z.maxLength(64))) }),
  z.strictObject({ status: z.literal('submitted'), urgent: z.boolean(), sandbox: z.optional(z.boolean()) }),
])
export type IntakeView = z.infer<typeof intakeViewSchema>

// ── Isolated Trial Previsit Pool Schemas (Zero Formal SQLite Writes) ─────────

export const DEFAULT_PREVISIT_TRIAL_MAX_SLOTS = 15

export const previsitTrialProfileSchema = z.enum([
  'ent',
  'cardiology',
  'general',
  'gastroenterology',
  'endocrinology',
])
export type PrevisitTrialProfile = z.infer<typeof previsitTrialProfileSchema>

export interface PrevisitTrialProfileSpec {
  readonly profile: PrevisitTrialProfile
  readonly departmentId: string
  readonly departmentCode: string
  readonly nameZh: string
  readonly nameEn: string
}

export const PREVISIT_TRIAL_PROFILES: readonly PrevisitTrialProfileSpec[] = [
  { profile: 'ent', departmentId: 'department-ent', departmentCode: 'ENT', nameZh: '耳科', nameEn: 'Otology' },
  { profile: 'cardiology', departmentId: 'department-cardiology', departmentCode: 'CARD', nameZh: '心血管内科', nameEn: 'Cardiology' },
  { profile: 'general', departmentId: 'department-general-medicine', departmentCode: 'GM', nameZh: '全科医学科', nameEn: 'General Medicine' },
  { profile: 'gastroenterology', departmentId: 'department-gastroenterology', departmentCode: 'GI', nameZh: '消化内科', nameEn: 'Gastroenterology' },
  { profile: 'endocrinology', departmentId: 'department-endocrinology', departmentCode: 'ENDO', nameZh: '内分泌科', nameEn: 'Endocrinology' },
] as const

export function resolvePrevisitTrialProfile(profile?: PrevisitTrialProfile): PrevisitTrialProfileSpec {
  return PREVISIT_TRIAL_PROFILES.find(item => item.profile === (profile ?? 'ent')) ?? PREVISIT_TRIAL_PROFILES[0]!
}

export const previsitTrialIssueInputSchema = z.strictObject({
  profile: z.optional(previsitTrialProfileSchema),
})
export type PrevisitTrialIssueInput = z.infer<typeof previsitTrialIssueInputSchema>

export const previsitTrialIssueResponseSchema = z.strictObject({
  sessionId: z.uuid(),
  scopeKind: z.literal('previsit'),
  scopeId: z.string().check(z.minLength(1), z.maxLength(256)),
  expiresAt: z.iso.datetime({ offset: true }),
  slotNumber: z.int().check(z.positive()),
  activeCount: z.int().check(z.positive()),
  maxSlots: z.int().check(z.positive()),
  profile: previsitTrialProfileSchema,
  departmentNameZh: z.string().check(z.minLength(1), z.maxLength(128)),
  departmentNameEn: z.string().check(z.minLength(1), z.maxLength(128)),
  entryPath: z.optional(z.string().check(z.minLength(1), z.maxLength(512))),
})
export type PrevisitTrialIssueResponse = z.infer<typeof previsitTrialIssueResponseSchema>
