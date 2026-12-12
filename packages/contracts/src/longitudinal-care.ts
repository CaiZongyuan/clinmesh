import { z } from 'zod'
import { criticalAlertStatusPayloadSchema } from './narrow-ports.ts'

const id = z.string().trim().min(1)
export const closureListQuerySchema = z.object({ patientId: id.optional() }).strict()
export const closureReadQuerySchema = z.object({ closureId: id }).strict()
export const closureHeaderSchema = z.object({
  closureId: id, taskId: id, patientId: id, originEncounterId: id.nullable(),
  organizationId: id, ownerRoleId: id, revision: z.number().int().positive(),
  status: z.enum(['awaiting-report', 'partial-reported', 'pending-review', 'communicating-patient',
    'action-scheduled', 'closed', 'reopened-by-amendment', 'cancelled']),
  contact: z.enum(['not-required', 'message-sent', 'patient-read', 'patient-confirmed', 'phone-verified', 'unreachable-escalated']),
})
const closureSchema = closureHeaderSchema.extend({
  pendingRequestIds: z.array(id),
  cancelledRequestIds: z.array(id),
  reports: z.array(z.object({
    reportId: id, reportVersion: z.number().int().positive(), reportStatus: id,
    serviceRequestIds: z.array(id), pendingReview: z.boolean(),
  })),
  criticalAlerts: z.array(criticalAlertStatusPayloadSchema).nullable(),
})
export const closureListResponseSchema = z.object({ closures: z.array(closureSchema) })
export const closureReadResponseSchema = z.object({ closure: closureSchema })
