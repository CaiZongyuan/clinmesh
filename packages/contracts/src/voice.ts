import { z } from 'zod'

export const VOICE_SAMPLE_RATE = 16_000 as const
export const RECORDING_MAX_BYTES = 44 + 30 * VOICE_SAMPLE_RATE * 2
export const VOICE_TTS_MAX_TEXT_LENGTH = 1_000 as const

export const VOICE_RUNTIME_HEADERS = {
  apiKey: 'x-clinmesh-voice-api-key',
  workspace: 'x-clinmesh-voice-workspace',
} as const

export const voiceSttProviderSchema = z.enum(['server', 'web-speech', 'unavailable'])
export type VoiceSttProvider = z.infer<typeof voiceSttProviderSchema>
export const voiceTtsProviderSchema = voiceSttProviderSchema
export type VoiceTtsProvider = z.infer<typeof voiceTtsProviderSchema>
export const voiceCaptureModeSchema = z.enum(['continuous', 'hold'])
export type VoiceCaptureMode = z.infer<typeof voiceCaptureModeSchema>

export const voiceIdSchema = z.string().min(1).max(128)
export type VoiceId = z.infer<typeof voiceIdSchema>
export const voiceOptionSchema = z.object({
  id: voiceIdSchema,
  nameZh: z.string().min(1),
  nameEn: z.string().min(1),
  gender: z.enum(['male', 'female', 'unknown']),
  ageGroup: z.enum(['child', 'young', 'adult', 'senior']),
}).strict()
export type VoiceOption = z.infer<typeof voiceOptionSchema>
export const voiceTtsOptionSchema = z.enum(['rate', 'pitch', 'volume', 'patient-demographics'])

export const voiceConfigResponseSchema = z.object({
  fileTrial: z.literal(true).optional(),
  sttProvider: voiceSttProviderSchema,
  ttsProvider: voiceTtsProviderSchema,
  sttAvailable: z.boolean(),
  ttsAvailable: z.boolean(),
  browserFallbackAllowed: z.boolean(),
  serverTokenConfigured: z.boolean(),
  storedCredentialConfigured: z.boolean().optional(),
  policyDisabled: z.boolean().optional(),
  defaultVoice: voiceIdSchema.nullable(),
  sampleRate: z.literal(VOICE_SAMPLE_RATE),
  voices: z.array(voiceOptionSchema),
  ttsOptions: z.array(voiceTtsOptionSchema),
})
export type VoiceConfigResponse = z.infer<typeof voiceConfigResponseSchema>

export const voiceSynthesizeRequestSchema = z.object({
  text: z.string().trim().min(1).max(VOICE_TTS_MAX_TEXT_LENGTH),
  voice: voiceIdSchema.optional(),
  patientGender: z.string().trim().max(32).optional(),
  patientBirthDate: z.string().trim().max(32).optional(),
  rate: z.number().min(0.5).max(2).optional(),
  pitch: z.number().min(0.5).max(2).optional(),
  volume: z.number().int().min(0).max(100).optional(),
}).strict()
export type VoiceSynthesizeRequest = z.infer<typeof voiceSynthesizeRequestSchema>
export const voiceSynthesisMetadataSchema = z.object({
  voice: voiceIdSchema,
  rate: z.number().min(0.5).max(2),
  format: z.literal('wav'),
}).strict()
export type VoiceSynthesisMetadata = z.infer<typeof voiceSynthesisMetadataSchema>

export const voiceSegmentTimingSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('known'),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
  }).strict().refine(value => value.endMs >= value.startMs, { message: 'Segment end must not precede start' }),
  z.object({ status: z.literal('unknown') }).strict(),
])
export const voiceSegmentSchema = z.object({
  id: z.string().min(1).max(128),
  text: z.string().trim().min(1),
  finalized: z.boolean(),
  timing: voiceSegmentTimingSchema,
}).strict()
export type VoiceSegment = z.infer<typeof voiceSegmentSchema>

export const ambientQuerySchema = z.object({ caseId: voiceIdSchema }).strict()
const control = ambientQuerySchema.extend({ revision: z.int().nonnegative() })
const speaker = z.enum(['doctor', 'patient', 'other']).nullable()
export const ambientControls = {
  start: control.extend({ fileConsent: z.literal(true).optional() }), pause: control, resume: control, decline: control,
  'withdraw-decline': control, end: control,
  'exam-lane.toggle': control.extend({ active: z.boolean() }),
  speaker: control.extend({ sessionId: voiceIdSchema, seq: z.int().nonnegative(), speaker }),
}
export type AmbientAction = keyof typeof ambientControls
export type AmbientInput = z.infer<typeof ambientControls[AmbientAction]>
export const ambientActions = Object.keys(ambientControls) as AmbientAction[]
export const ambientSessionSchema = z.object({
  sessionId: voiceIdSchema, caseId: voiceIdSchema, businessDate: z.iso.date(),
  status: z.enum(['pending', 'recording', 'paused', 'declined', 'ended']),
  pauseCount: z.int().nonnegative(), declinedAt: z.string().nullable(), examActive: z.boolean(), revision: z.int().positive(),
}).strict()
export type AmbientSession = z.infer<typeof ambientSessionSchema>
export const ambientViewSchema = z.object({
  session: ambientSessionSchema.nullable(),
  segments: z.array(voiceSegmentSchema.extend({ recordedAt: z.iso.datetime({ offset: true }).optional(), sessionId: voiceIdSchema, seq: z.int().nonnegative(), streamId: voiceIdSchema, speaker, examLane: z.boolean() })),
}).strict()
export type AmbientView = z.infer<typeof ambientViewSchema>
export const ambientManualSegmentInputSchema = z.object({
  caseId: voiceIdSchema,
  speaker: z.enum(['doctor', 'patient', 'other']),
  text: z.string().trim().min(1).max(1000),
  examLane: z.boolean().optional(),
}).strict()
export type AmbientManualSegmentInput = z.infer<typeof ambientManualSegmentInputSchema>
export const voiceTranscriptSchema = z.object({
  text: z.string().min(1),
  segments: z.array(voiceSegmentSchema).min(1),
}).strict().refine(value => value.text === value.segments.map(segment => segment.text).join(''), {
  message: 'Transcript text must match its segments',
})
export type VoiceTranscript = z.infer<typeof voiceTranscriptSchema>

export function isVoiceSegmentCitable(segment: VoiceSegment): boolean {
  return segment.finalized && segment.timing.status === 'known'
}

export const ambientBindingSchema = control.extend({ sessionId: voiceIdSchema, browser: z.boolean().optional() })
export type AmbientBinding = z.infer<typeof ambientBindingSchema>
export const voiceSttClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('start'),
    ambient: ambientBindingSchema.optional(),
    mode: voiceCaptureModeSchema.default('continuous'),
    sampleRate: z.literal(VOICE_SAMPLE_RATE).default(VOICE_SAMPLE_RATE),
    languageHints: z.array(z.enum(['zh', 'en'])).min(1).max(4).optional(),
    apiKey: z.string().trim().min(1).max(512).optional(),
    workspace: z.string().trim().min(1).max(128).optional(),
  }).strict(),
  z.strictObject({ type: z.literal('browser'), id: voiceIdSchema, text: z.string().trim().min(1).max(4000), finalized: z.boolean() }),
  z.strictObject({ type: z.literal('exam-boundary'), revision: z.int().positive() }),
  z.object({ type: z.literal('commit') }).strict(),
  z.object({ type: z.literal('cancel') }).strict(),
  z.object({ type: z.literal('stop') }).strict(),
])
export type VoiceSttClientMessage = z.infer<typeof voiceSttClientMessageSchema>

export const voiceSttServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ready'),
    provider: z.literal('server'),
    mode: voiceCaptureModeSchema,
    sampleRate: z.literal(VOICE_SAMPLE_RATE),
  }).strict(),
  voiceTranscriptSchema.safeExtend({ type: z.literal('interim') }),
  voiceTranscriptSchema.safeExtend({ type: z.literal('final') }),
  z.object({ type: z.literal('empty') }).strict(),
  z.object({ type: z.literal('error'), code: z.string().min(1), message: z.string().min(1) }).strict(),
])
export type VoiceSttServerMessage = z.infer<typeof voiceSttServerMessageSchema>
