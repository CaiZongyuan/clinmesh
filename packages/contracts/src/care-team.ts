import { z } from 'zod'
import { commandResponseSchema } from './his.ts'

export const careTeamSubjectKindSchema = z.enum([
  'outpatient',
  'inpatient',
  'patient',
  'care-plan',
  'diagnostic-closure',
])

export type CareTeamSubjectKind = z.infer<typeof careTeamSubjectKindSchema>

export const careTeamRoleSchema = z.enum([
  'outpatient-attending',
  'inpatient-attending',
  'followup-nurse',
  'backup-doctor',
  'consultant',
  'unit-pool',
])

export type CareTeamRole = z.infer<typeof careTeamRoleSchema>

export const careTeamAssignmentStatusSchema = z.enum([
  'active',
  'handed-off-readonly',
  'completed',
  'ended',
])

export type CareTeamAssignmentStatus = z.infer<typeof careTeamAssignmentStatusSchema>

export const careTeamSourceKindSchema = z.enum([
  'registration',
  'direct-intake',
  'outpatient-claim',
  'inpatient-admission',
  'inpatient-transfer',
  'inpatient-discharge',
  'manual-transfer',
  'escalation-takeover',
  'discharge-handoff',
  'consult-request',
  'external-sync',
  'diagnostic-closure-open',
  'orphan-claim',
  'care-plan-activation',
  'followup-claim',
  'escalation-pool',
])

export type CareTeamSourceKind = z.infer<typeof careTeamSourceKindSchema>

export const careTeamAssignmentSchema = z.object({
  assignmentId: z.string().min(1),
  patientId: z.string().min(1),
  subjectKind: careTeamSubjectKindSchema,
  subjectId: z.string().min(1),
  teamRole: careTeamRoleSchema,
  organizationId: z.string().min(1),
  locationId: z.string().min(1).nullable(),
  practitionerRoleId: z.string().min(1).nullable(),
  status: careTeamAssignmentStatusSchema,
  readonlyUntil: z.iso.datetime({ offset: true }).nullable(),
  sourceKind: careTeamSourceKindSchema,
  sourceReference: z.string().min(1).nullable(),
  transferredFromPractitionerRoleId: z.string().min(1).nullable(),
  assignedByActorId: z.string().min(1),
  assignedAt: z.iso.datetime({ offset: true }),
  endedAt: z.iso.datetime({ offset: true }).nullable(),
}).strict()

export type CareTeamAssignment = z.infer<typeof careTeamAssignmentSchema>

export const listCareTeamAssignmentsQuerySchema = z.object({
  subjectKind: careTeamSubjectKindSchema,
  subjectId: z.string().trim().min(1).max(128),
  status: careTeamAssignmentStatusSchema.optional(),
}).strict()

export type ListCareTeamAssignmentsQuery = z.infer<typeof listCareTeamAssignmentsQuerySchema>

export const listCareTeamAssignmentsResponseSchema = z.object({
  subjectKind: careTeamSubjectKindSchema,
  subjectId: z.string().min(1),
  assignments: z.array(careTeamAssignmentSchema),
}).strict()

export type ListCareTeamAssignmentsResponse = z.infer<typeof listCareTeamAssignmentsResponseSchema>

export const transferCareTeamInputSchema = z.object({
  subjectKind: z.literal('outpatient'),
  subjectId: z.string().trim().min(1).max(128),
  expectedAssignmentId: z.string().trim().min(1).max(128),
  targetPractitionerRoleId: z.string().trim().min(1).max(128),
  reason: z.string().trim().min(1).max(500).optional(),
}).strict()

export type TransferCareTeamInput = z.infer<typeof transferCareTeamInputSchema>

export const transferCareTeamRequestSchema = z.object({
  input: transferCareTeamInputSchema,
}).strict()

export type TransferCareTeamRequest = z.infer<typeof transferCareTeamRequestSchema>

export const transferCareTeamResponseDataSchema = z.object({
  previousAssignment: careTeamAssignmentSchema,
  activeAssignment: careTeamAssignmentSchema,
}).strict()

export type TransferCareTeamResponseData = z.infer<typeof transferCareTeamResponseDataSchema>

export const transferCareTeamResponseSchema = commandResponseSchema(
  transferCareTeamResponseDataSchema,
)

export type TransferCareTeamResponse = z.infer<typeof transferCareTeamResponseSchema>
