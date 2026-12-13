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
  resolvedByRoleId: id.nullish(), resolvedAt: id.nullish(), resolution: id.nullish(), resolutionNote: id.nullish(),
  status: z.enum(['awaiting-report', 'partial-reported', 'pending-review', 'communicating-patient',
    'action-scheduled', 'closed', 'reopened-by-amendment', 'cancelled']),
  contact: z.enum(['not-required', 'message-sent', 'patient-read', 'patient-confirmed', 'phone-verified', 'unreachable-escalated']),
})
const version = z.number().int().positive()
const reportKey = z.object({ reportId: id, reportVersion: version }).strict()
const release = z.object({ kind: z.literal('release'), reports: z.array(reportKey).nonempty(),
  pendingRequestIds: z.array(id), explanation: id, nextStep: id, notify: z.boolean(), needsFollowup: z.boolean() }).strict()
const contact = z.object({ kind: z.literal('contact'), releaseId: id, contact: z.enum(['message-sent', 'patient-read', 'phone-verified', 'unreachable-escalated']), note: id }).strict()
const disposition = z.object({ kind: z.literal('disposition'), releaseId: id, responsibility: z.enum(['resolved', 'transferred']), note: id, acceptedBy: id.optional() }).strict()
const recall = z.object({ kind: z.literal('recall'), releaseId: id, note: id }).strict()
const finish = z.object({ kind: z.literal('finish'), resolution: z.enum(['normal-no-contact-needed', 'patient-informed-confirmed', 'phone-verified-informed',
  'followup-encounter-completed', 'transferred-to-specialist-or-inpatient', 'patient-declined-documented', 'deceased']), resolutionNote: id.optional() }).strict()
export const closureActionsSchema = z.array(z.discriminatedUnion('kind', [release, contact, disposition, recall, finish])).nonempty()
export const closureDraftSchema = z.object({ revision: version, actions: closureActionsSchema }).strict()
export const closureChangesetSchema = z.object({ changesetId: id, rev: version, draft: closureDraftSchema.optional(), previewed: z.boolean() })
const target = z.object({ patientId: id, revision: version, changesetId: id, rev: version }).strict()
export const closureCommandSchema = z.discriminatedUnion('stage', [
  target.extend({ stage: z.literal('edit'), actions: closureActionsSchema }),
  target.extend({ stage: z.literal('preview') }), target.extend({ stage: z.literal('sign') }),
])
export const closureResultSchema = z.object({ closureId: id, revision: version, rev: version, actions: closureActionsSchema })
export const actionOperations = {
  edit: closureCommandSchema.options[0].omit({ stage: true }).extend({ closureId: id }),
  preview: target.extend({ closureId: id }),
  apply: target.extend({ closureId: id }),
}
export const closureCommandResponseSchema = commandResponseSchema(closureResultSchema)
const signature = { signedBy: id, actorId: id, at: id }
export const releaseSchema = release.extend({ releaseId: id, ...signature,
  reviews: z.array(reportKey.extend({ reviewedAt: id, reviewedByRoleId: id })).nonempty() })
export const withdrawalSchema = reportKey.extend({ kind: z.literal('withdraw'), releaseId: id, at: id, replacement: id, replacementVersion: version, recall: z.boolean() })
export const closureEventSchema = z.discriminatedUnion('kind', [releaseSchema, withdrawalSchema, contact.extend(signature),
  disposition.extend(signature), recall.extend(signature), finish.extend(signature),
  z.object({ kind: z.literal('read'), at: id, actorId: id, releaseId: id }).strict(),
  z.object({ kind: z.literal('confirmation'), at: id, actorId: id, releaseId: id }).strict()])
export const patientReleaseSchema = release.pick({ explanation: true, nextStep: true, reports: true, pendingRequestIds: true })
  .extend({ releaseId: id, confirmed: z.boolean() })
export const effectiveReleaseSchema = releaseSchema.extend({ readAt: id.optional(), contact: closureHeaderSchema.shape.contact.or(z.literal('pending')),
  responsibility: z.enum(['open', 'resolved', 'transferred']), contactNote: id.optional(), acceptedBy: id.optional() })
const closureSchema = closureHeaderSchema.extend({
  changeset: closureChangesetSchema.optional(), releases: z.array(effectiveReleaseSchema).optional(), recalls: z.array(withdrawalSchema).optional(),
  reviewTasks: z.array(z.object({
    reportId: id, reportVersion: z.number().int().positive(), reportStatus: id,
    localReport: z.union([laboratoryReportSchema, imagingReportSchema, pathologyReportSchema, examinationReportSchema]).optional(),
    title: id.optional(), conclusion: z.string().optional(), findings: z.array(z.string()).optional(),
  })).default([]),
  pendingRequestIds: z.array(id),
  cancelledRequestIds: z.array(id),
  reports: z.array(z.object({
    reportId: id, reportVersion: z.number().int().positive(), reportStatus: id,
    receiptId: id.nullable().optional(),
    serviceRequestIds: z.array(id), pendingReview: z.boolean(),
    reviewedByMe: z.boolean().optional(), superseded: z.boolean().optional(),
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
