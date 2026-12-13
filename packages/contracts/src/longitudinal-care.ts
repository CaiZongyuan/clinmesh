import { commandResponseSchema, laboratoryReportSchema, imagingReportSchema, pathologyReportSchema, examinationReportSchema } from './his.ts'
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
  reviewTasks: z.array(z.object({
    reportId: id, reportVersion: z.number().int().positive(), reportStatus: id,
    localReport: z.union([laboratoryReportSchema, imagingReportSchema, pathologyReportSchema, examinationReportSchema]).optional(),
    title: id.optional(), conclusion: z.string().optional(), findings: z.array(z.string()).optional(),
  })).default([]),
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

export const reviewTargetSchema = z.object({
  patientId: id, reportId: id.regex(/^[A-Za-z0-9.-]{1,64}$/), reportVersion: z.number().int().positive(),
}).strict()
export const reviewOperationSchema = reviewTargetSchema.extend({ closureId: id })
export const reviewRequestSchema = z.object({
  expectedVersions: z.record(id, id), input: reviewTargetSchema,
}).strict().refine(({ expectedVersions, input }) => Object.keys(expectedVersions).length === 1
  && expectedVersions[`DiagnosticReport/${input.reportId}`] === String(input.reportVersion))
export const reviewEvidenceSchema = reviewOperationSchema.extend({
  reviewedByRoleId: id, reviewedAt: z.iso.datetime({ offset: true }),
})
export const reviewResponseSchema = commandResponseSchema(reviewEvidenceSchema)

export const closureItemTargetSchema = z.object({
  reference: z.string().regex(/^[^/]+\/[A-Za-z0-9.-]{1,64}$/), revision: z.number().int().positive(),
}).transform(({ reference, revision }) => {
  const [closureId, reportId] = reference.split('/')
  return { closureId: closureId!, reportId: reportId!, reportVersion: revision }
})
export type ClosureItemTarget = z.infer<typeof closureItemTargetSchema>
