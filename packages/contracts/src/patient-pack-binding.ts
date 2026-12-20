import { z } from 'zod'
import { recordClinicalFactVerificationBodySchema } from './clinical-fact-ledger.ts'
import { commandResponseSchema } from './his.ts'
import { diseasePackTriggerCandidateSchema } from './disease-pack-declarations.ts'

const text = z.string().trim().min(1).max(128)
export const packBindingResponsibilitySchema = z.object({
  kind: z.enum(['outpatient', 'inpatient', 'patient']),
  id: text,
}).strict()
export const packBindingBasisSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('clinician-assessment'), note: z.string().trim().min(1).max(1000) }).strict(),
  z.object({
    kind: z.literal('clinical-fact'), factId: recordClinicalFactVerificationBodySchema.shape.factId,
    sourceReference: z.string().min(1).max('ClinicalReportedFact/'.length + 512), sourceVersion: text,
  }).strict(),
])
export const confirmPatientPackBindingBodySchema = z.object({
  packId: z.string().trim().min(1).max(64),
  responsibility: packBindingResponsibilitySchema,
  expectedRevision: z.number().int().nonnegative(),
  reason: z.string().trim().min(1).max(1000),
  evidence: z.array(packBindingBasisSchema).min(1).max(100),
}).strict()
export const confirmPatientPackBindingInputSchema = confirmPatientPackBindingBodySchema.extend({ patientId: text })
export const readPatientPackBindingsInputSchema = z.object({ patientId: text }).strict()
export const clinicianPackBindingEvidenceSchema = z.object({
  kind: z.literal('clinician-confirm'),
  responsibility: packBindingResponsibilitySchema,
  practitionerRoleId: text,
  reason: z.string().trim().min(1).max(1000),
  basis: z.array(packBindingBasisSchema).min(1).max(100),
}).strict()
const enrollmentCandidateSchema = diseasePackTriggerCandidateSchema.extend({
  basis: diseasePackTriggerCandidateSchema.shape.basis.min(1),
}).refine(({ basis, matchedTriggerIds }) => {
  const supported = new Set(basis.map(item => item.triggerId))
  const matched = new Set(matchedTriggerIds)
  return supported.size === matched.size && matchedTriggerIds.every(id => supported.has(id))
}, '入组建议的触发器与依据必须相符')

const automaticKind = z.enum(['specialist-visit', 'hospital-enrollment', 'confirmed-diagnosis', 'performed-procedure'])
export const automaticPackEvidenceSchema = z.strictObject({
  kind: automaticKind, subjectKind: z.enum(['outpatient', 'inpatient']), subjectId: text,
  departmentCode: text, code: text, sourceReference: z.string().min(1).max(640), sourceVersion: text,
  contentHash: diseasePackTriggerCandidateSchema.shape.contentHash, packVersion: text, reason: text,
})
export type AutomaticPackEvidence = z.infer<typeof automaticPackEvidenceSchema>
export const packBindingEvidenceSchema = z.discriminatedUnion('kind', [
  automaticPackEvidenceSchema,
  clinicianPackBindingEvidenceSchema,
  z.object({ kind: z.literal('trigger-suggestion'), candidate: enrollmentCandidateSchema }).strict(),
])
export const packBindingPlanSnapshotSchema = z.object({
  planId: text, version: text, packVersion: text, status: z.enum(['active', 'on-hold', 'draft', 'completed', 'revoked']),
  responsibility: z.object({ subjectKind: z.literal('care-plan'), subjectId: text, organizationId: text }).strict(),
}).strict()
export const exitImpactInputSchema = readPatientPackBindingsInputSchema.extend({ packId: confirmPatientPackBindingBodySchema.shape.packId })
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/)
export const exitPatientPackBindingBodySchema = confirmPatientPackBindingBodySchema.pick({ packId: true, reason: true }).extend({
  expectedRevision: z.number().int().positive(), fingerprint,
})
export const exitPatientPackBindingInputSchema = exitPatientPackBindingBodySchema.extend({ patientId: text })
export type ExitPatientPackBindingBody = z.infer<typeof exitPatientPackBindingBodySchema>
export const patientPackEnrollmentSchema = z.object({
  bindingId: text,
  bindingKind: z.literal('enrollment'),
  patientId: text,
  packId: z.string().min(1).max(64),
  subjectKind: z.null(), subjectId: z.null(), packVersion: z.null(),
  status: z.enum(['suggested', 'active', 'exited']),
  sourceKind: z.enum(['clinician-confirm', 'trigger-suggestion', ...automaticKind.options]),
  evidence: z.array(packBindingEvidenceSchema).min(1),
  decisionChoices: z.object({}).strict(),
  revision: z.number().int().positive(),
  activatedAt: z.iso.datetime().nullable(), activatedByActorId: text.nullable(),
  exitedAt: z.iso.datetime().nullable(), exitedByActorId: text.nullable(), exitReason: z.string().min(1).nullable(),
  affectedPlans: z.array(packBindingPlanSnapshotSchema).optional(),
  createdByActorId: text, updatedByActorId: text,
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
}).strict()
export const readPatientPackBindingsResponseSchema = z.object({ patientId: text, items: z.array(patientPackEnrollmentSchema) }).strict()
export const confirmPatientPackBindingResponseSchema = commandResponseSchema(z.object({ binding: patientPackEnrollmentSchema }).strict())
export type ConfirmPatientPackBindingBody = z.infer<typeof confirmPatientPackBindingBodySchema>
export type PatientPackEnrollment = z.infer<typeof patientPackEnrollmentSchema>

export const subjectPackKeySchema = z.object({
  patientId: text, subjectKind: z.enum(['outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure']), subjectId: text,
}).strict()
const packIdentity = z.object({ packId: confirmPatientPackBindingBodySchema.shape.packId, packVersion: text }).strict()
export const subjectPackWriteInputSchema = subjectPackKeySchema.extend({
  ...packIdentity.shape, expectedRevision: confirmPatientPackBindingBodySchema.shape.expectedRevision,
  reason: confirmPatientPackBindingBodySchema.shape.reason,
})
export const subjectPackWriteBodySchema = subjectPackWriteInputSchema.omit({ patientId: true })
export const subjectPackChoicesSchema = z.record(z.string().regex(/^[a-z][a-z0-9.-]{0,127}$/), packIdentity.extend({
  section: z.enum(['followUpProtocols', 'safetyDeclarations', 'summaryBlocks', 'preVisitQuestions']), declarationId: text,
}))
export const packReviewSchema = z.strictObject({
  reason: z.enum(['hospital-revoked', 'hospital-expired', 'inapplicable', 'source-invalid', 'exit-condition']),
  sourceReference: z.string().min(1), sourceVersion: text,
})
const suggestionEvidence = z.strictObject({ kind: z.literal('trigger-suggestion'), reason: text,
  sourceReference: z.string().min(1).max(640), sourceVersion: text, candidate: z.union([enrollmentCandidateSchema, z.strictObject({
    enrollmentId: text, patientId: text, packId: text, version: text, contentHash: diseasePackTriggerCandidateSchema.shape.contentHash,
  })]) })
export const subjectPackBindingSchema = subjectPackKeySchema.extend({
  review: packReviewSchema.optional(),
  ...packIdentity.shape, bindingId: text, bindingKind: z.literal('subject'), status: z.enum(['suggested', 'adopted', 'disabled']),
  sourceKind: z.enum(['clinician-confirm', 'legacy-subject', 'trigger-suggestion', ...automaticKind.options]), decisionChoices: subjectPackChoicesSchema,
  evidence: z.array(z.discriminatedUnion('kind', [
    automaticPackEvidenceSchema,
    suggestionEvidence,
    z.object({ kind: z.literal('clinician-confirm'), practitionerRoleId: text, note: z.string().max(500).nullable().optional(), reason: confirmPatientPackBindingBodySchema.shape.reason, suggestions: z.array(suggestionEvidence).min(1).optional() }).strict(),
    z.strictObject({ kind: z.literal('legacy-subject'), note: z.string().max(500).nullable(), reason: z.string().min(1), auditId: text.nullable(), matchedFactIds: z.array(z.string().min(1)) }),
  ])).min(1),
  revision: z.number().int().positive(), createdByActorId: text, updatedByActorId: text, createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
}).refine(row => row.evidence.every(entry => {
  if (entry.kind !== row.sourceKind) return false
  if ('packVersion' in entry) return row.status === 'adopted' && entry.packVersion === row.packVersion
    && entry.subjectId === row.subjectId && entry.subjectKind === row.subjectKind
  if (entry.kind === 'legacy-subject') return true
  if (entry.kind === 'trigger-suggestion' && row.status !== 'suggested') return false
  const suggestions = entry.kind === 'trigger-suggestion' ? [entry] : entry.suggestions ?? []
  return suggestions.every(({ candidate, sourceReference, sourceVersion }) => candidate.packId === row.packId && candidate.version === row.packVersion
    && ('enrollmentId' in candidate ? candidate.patientId === row.patientId && sourceReference === `PatientPackBinding/${candidate.enrollmentId}` && /^[1-9]\d*$/.test(sourceVersion)
      : candidate.evaluation.subject?.patientId === row.patientId && candidate.evaluation.subject.subjectId === row.subjectId
        && candidate.evaluation.subject.subjectKind === row.subjectKind))
}) && (row.subjectKind !== 'patient' || row.patientId === row.subjectId) && Object.values(row.decisionChoices).every(choice =>
  row.status === 'adopted' && choice.packId === row.packId && choice.packVersion === row.packVersion))
export const subjectPackReadResponseSchema = subjectPackKeySchema.extend({ items: z.array(subjectPackBindingSchema) })
export const subjectPackWriteResponseSchema = commandResponseSchema(z.object({ binding: subjectPackBindingSchema }).strict())
export type SubjectPackKey = z.infer<typeof subjectPackKeySchema>
export type SubjectPackBinding = z.infer<typeof subjectPackBindingSchema>
export type SubjectPackWriteInput = z.infer<typeof subjectPackWriteInputSchema>

export const packBindingPlanInventorySchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('complete'), plans: z.array(packBindingPlanSnapshotSchema) }).strict(),
  z.object({ status: z.literal('not-installed'), plans: z.tuple([]) }).strict(),
  z.object({ status: z.literal('unavailable'), reason: z.string().min(1).max(500) }).strict(),
])
export const packBindingPlanImpactSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('complete'), plans: z.array(packBindingPlanSnapshotSchema), fingerprint }).strict(),
  z.object({ status: z.literal('not-installed'), plans: z.tuple([]), fingerprint }).strict(),
  z.object({ status: z.literal('unavailable'), reason: z.string().min(1).max(500) }).strict(),
])
export type PackBindingPlanImpact = z.infer<typeof packBindingPlanImpactSchema>
export const exitImpactResponseSchema = z.discriminatedUnion('status', [
  packBindingPlanImpactSchema.options[0].extend({ ...exitImpactInputSchema.shape, revision: z.number().int().positive() }),
  packBindingPlanImpactSchema.options[1].extend({ ...exitImpactInputSchema.shape, revision: z.number().int().positive() }),
])
