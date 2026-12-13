import { z } from 'zod'
import { roleCodeSchema } from './his.ts'

const nonBlankStringSchema = z.string().trim().min(1)

export const LAUNCH_SIGNATURE_MODES = [
  'disabled',
  'asymmetric',
  'hmac-degraded',
] as const

export const launchSignatureModeSchema = z.enum(LAUNCH_SIGNATURE_MODES)
export type LaunchSignatureMode = z.infer<typeof launchSignatureModeSchema>

export const LAUNCH_DISPLAY_MODES = [
  'new-tab',
  'embed',
] as const

export const launchDisplayModeSchema = z.enum(LAUNCH_DISPLAY_MODES)
export type LaunchDisplayMode = z.infer<typeof launchDisplayModeSchema>

// 管理员永不经诊间拉起自动进入；随访护士在 longitudinal-care 启用时由服务端分流至 /care-operations。
export const launchableRoleCodeSchema = roleCodeSchema.exclude(['administrator'])
export type LaunchableRoleCode = z.infer<typeof launchableRoleCodeSchema>

export const smartFhirContextItemSchema = z.union([
  nonBlankStringSchema,
  z.object({
    reference: nonBlankStringSchema,
    type: nonBlankStringSchema.optional(),
    role: nonBlankStringSchema.optional(),
    canonical: nonBlankStringSchema.optional(),
  }),
])
export type SmartFhirContextItem = z.infer<typeof smartFhirContextItemSchema>

/**
 * 诊间拉起单次短效票据载荷，对齐 SMART App Launch 2.2.0 上下文语义
 * （患者 `patient`、就诊 `encounter`、执业人员 `fhirUser`、发起意图 `intent`、上下文 `fhirContext`）。
 */
export const launchTicketPayloadSchema = z.object({
  iss: nonBlankStringSchema,
  aud: z.union([nonBlankStringSchema, z.array(nonBlankStringSchema).min(1)]),
  sub: nonBlankStringSchema,
  iat: z.number().finite(),
  exp: z.number().finite(),
  nbf: z.number().finite().optional(),
  jti: nonBlankStringSchema.max(256),
  // SMART App Launch 2.2.0 context claims
  patient: nonBlankStringSchema.optional(),
  encounter: nonBlankStringSchema.optional(),
  fhirUser: nonBlankStringSchema.optional(),
  intent: nonBlankStringSchema.optional(),
  fhirContext: z.array(smartFhirContextItemSchema).optional(),
  need_patient_banner: z.boolean().optional(),
  smart_style_url: z.url().optional(),
  tenant: nonBlankStringSchema.optional(),
  // Optional hospital/ClinMesh staff & clinical location hints
  practitioner: nonBlankStringSchema.optional(),
  externalStaffId: nonBlankStringSchema.optional(),
  staffId: nonBlankStringSchema.optional(),
  actorId: nonBlankStringSchema.optional(),
  email: z.email().optional(),
  departmentId: nonBlankStringSchema.optional(),
  wardId: nonBlankStringSchema.optional(),
  workspaceId: nonBlankStringSchema.optional(),
  sourceSystem: nonBlankStringSchema.optional(),
  displayMode: launchDisplayModeSchema.optional(),
})
export type LaunchTicketPayload = z.infer<typeof launchTicketPayloadSchema>

export const launchContextTicketRequestSchema = z.object({
  ticket: nonBlankStringSchema,
  displayMode: launchDisplayModeSchema.optional(),
  selectedPractitionerRoleId: nonBlankStringSchema.optional(),
}).strict()

export const launchContextRoleSelectionRequestSchema = z.object({
  selectionToken: nonBlankStringSchema,
  selectedPractitionerRoleId: nonBlankStringSchema,
  displayMode: launchDisplayModeSchema.optional(),
}).strict()

export const launchContextExchangeRequestSchema = z.union([
  launchContextTicketRequestSchema,
  launchContextRoleSelectionRequestSchema,
])
export type LaunchContextExchangeRequest = z.infer<typeof launchContextExchangeRequestSchema>

export const launchRoleSelectionCandidateSchema = z.object({
  practitionerRoleId: nonBlankStringSchema,
  roleCode: launchableRoleCodeSchema,
  practitionerId: nonBlankStringSchema,
  practitionerName: nonBlankStringSchema,
  departmentId: nonBlankStringSchema,
  wardId: nonBlankStringSchema,
  locationName: nonBlankStringSchema.optional(),
}).strict()
export type LaunchRoleSelectionCandidate = z.infer<typeof launchRoleSelectionCandidateSchema>

export const launchRoleSelectionResponseSchema = z.object({
  status: z.literal('role-selection-required'),
  selectionToken: nonBlankStringSchema,
  expiresAt: z.iso.datetime({ offset: true }),
  displayMode: launchDisplayModeSchema,
  candidates: z.array(launchRoleSelectionCandidateSchema).min(2),
}).strict()
export type LaunchRoleSelectionResponse = z.infer<typeof launchRoleSelectionResponseSchema>
