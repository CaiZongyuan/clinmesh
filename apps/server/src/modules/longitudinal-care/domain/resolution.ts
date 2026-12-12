import { z } from 'zod'

export class ClosureResolutionError extends Error {
  readonly status = 422
  readonly code = 'CLOSURE_RESOLUTION_INVALID'
}

const id = z.string().trim().min(1)
const contact = z.enum(['not-required', 'patient-confirmed', 'phone-verified', 'unreachable-escalated'])
const resolved = z.object({
  resolvedByRoleId: id,
  pendingRequestIds: z.array(id).length(0),
  openResponsibilities: z.array(id).length(0),
  reports: z.array(z.object({
    reportId: id, reportVersion: z.number().int().positive(), reviewed: z.literal(true),
    contact, responsibility: z.enum(['resolved', 'transferred']),
  })).nonempty(),
}).and(z.discriminatedUnion('resolution', [
  z.object({ resolution: z.literal('normal-no-contact-needed'), contact: z.literal('not-required') }),
  z.object({ resolution: z.literal('patient-informed-confirmed'), contact: z.literal('patient-confirmed') }),
  z.object({ resolution: z.literal('phone-verified-informed'), contact: z.literal('phone-verified'), resolutionNote: id }),
  z.object({ resolution: z.enum(['followup-encounter-completed', 'transferred-to-specialist-or-inpatient',
    'patient-declined-documented', 'deceased']), contact, resolutionNote: id }),
]))

export function assertClosureResolution(input: unknown): void {
  if (!resolved.safeParse(input).success) throw new ClosureResolutionError('尚有未结责任，或结束人与原因、告知依据不完整')
}
