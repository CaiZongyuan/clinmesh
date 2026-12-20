import { z } from 'zod'
import { commandResponseSchema } from './his.ts'

const idSchema = z.string().trim().min(1).max(128)
export const dutyKindSchema = z.enum(['on-duty', 'backup'])
export const dutyRosterTimestampSchema = z.iso.datetime({ precision: 3 })
export const dutyRosterErrorCodeSchema = z.enum([
  'DUTY_ROSTER_WINDOW_INVALID',
  'DUTY_ROSTER_TARGET_INVALID',
  'DUTY_ROSTER_ENTRY_NOT_FOUND',
  'DUTY_ROSTER_BUSINESS_CLOCK_UNAVAILABLE',
])
export const dutyRosterEntrySchema = z.object({
  rosterEntryId: idSchema,
  practitionerRoleId: idSchema,
  organizationId: idSchema,
  dutyKind: dutyKindSchema,
  startsAt: dutyRosterTimestampSchema,
  endsAt: dutyRosterTimestampSchema,
  status: z.enum(['active', 'revoked']),
  note: z.string().min(1).max(500).nullable(),
  setByActorId: idSchema,
  setAt: dutyRosterTimestampSchema,
  revokedByActorId: idSchema.nullable(),
  revokedAt: dutyRosterTimestampSchema.nullable(),
  revokeReason: z.string().min(1).max(500).nullable(),
}).strict()
export type DutyRosterEntry = z.infer<typeof dutyRosterEntrySchema>

export const listDutyRosterQuerySchema = z.object({
  organizationId: idSchema.optional(),
  practitionerRoleId: idSchema.optional(),
  dutyKind: dutyKindSchema.optional(),
  from: dutyRosterTimestampSchema.optional(),
  to: dutyRosterTimestampSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
}).strict().refine(value => value.from === undefined || value.to === undefined || value.to > value.from, {
  message: '查询结束时间必须晚于开始时间', path: ['to'],
})
export type ListDutyRosterQuery = z.infer<typeof listDutyRosterQuerySchema>
export const listDutyRosterResponseSchema = z.object({
  items: z.array(dutyRosterEntrySchema), total: z.number().int().nonnegative(),
  limit: z.number().int().positive(), offset: z.number().int().nonnegative(),
}).strict()
export type ListDutyRosterResponse = z.infer<typeof listDutyRosterResponseSchema>

export const setDutyRosterInputSchema = z.object({
  practitionerRoleId: idSchema,
  organizationId: idSchema,
  dutyKind: dutyKindSchema,
  startsAt: z.string().min(1).max(64),
  endsAt: z.string().min(1).max(64),
  note: z.string().trim().min(1).max(500).optional(),
}).strict()
export type SetDutyRosterInput = z.infer<typeof setDutyRosterInputSchema>
export const setDutyRosterRequestSchema = z.object({ input: setDutyRosterInputSchema }).strict()
export const revokeDutyRosterInputSchema = z.object({ rosterEntryId: idSchema, reason: z.string().trim().min(1).max(500) }).strict()
export type RevokeDutyRosterInput = z.infer<typeof revokeDutyRosterInputSchema>
export const revokeDutyRosterRequestSchema = z.object({ input: revokeDutyRosterInputSchema.omit({ rosterEntryId: true }) }).strict()
export const dutyRosterResponseDataSchema = z.object({ entry: dutyRosterEntrySchema }).strict()
export const dutyRosterCommandResponseSchema = commandResponseSchema(dutyRosterResponseDataSchema)
export type DutyRosterCommandResponse = z.infer<typeof dutyRosterCommandResponseSchema>
