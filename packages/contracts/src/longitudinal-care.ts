import { z } from 'zod'
import { directIntakeResponseSchema } from './his.ts'
import { criticalAlertStatusPayloadSchema } from './narrow-ports.ts'

const id = z.string().trim().min(1)
export const claimOrphanSchema = z.object({ patientId: id, receiptId: id }).strict()
export const closureCreatedSchema = z.object({ closureId: id })
export const closurePrioritySchema = z.enum(['routine', 'high', 'urgent'])
export const issueExternalSchema = z.object({
  patientId: id, encounterId: id, placerOrderNo: id.max(128), service: id.max(200), performer: id.max(200), priority: closurePrioritySchema,
}).strict()
export const externalIssuedSchema = closureCreatedSchema.extend({ serviceRequestId: id })
export const returnVisitSchema = z.object({ patientId: id, closureId: id }).strict()
const followupReport = z.object({
  patientId: id, reportId: id, reportVersion: z.number().int().positive(), priority: closurePrioritySchema,
}).strict()
export const abnormalFollowupSchema = z.union([
  followupReport.extend({ closureId: id }), followupReport.extend({ serviceRequestId: id }),
])
export const returnVisitDataSchema = directIntakeResponseSchema.shape.data.extend({
  originEncounterId: id, paymentPolicy: z.literal('waived'),
})
export const closureListQuerySchema = z.object({ patientId: id.optional() }).strict()
export const closureReadQuerySchema = z.object({ closureId: id }).strict()
export const closureHeaderSchema = z.object({
  dueAt: id.nullable(), escalationDeadlineAt: id.nullable(),
  kind: z.enum(['in-flight-encounter', 'external-order-tracking', 'orphan-unmatched', 'abnormal-followup', 'external-procedure-tracking']),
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
    receiptId: id.nullable().optional(), superseded: z.boolean().optional(),
    serviceRequestIds: z.array(id), pendingReview: z.boolean(),
  })),
  criticalAlerts: z.array(criticalAlertStatusPayloadSchema).nullable(),
})
export const closureListResponseSchema = z.object({ closures: z.array(closureSchema) })
export const closureReadResponseSchema = z.object({ closure: closureSchema })
