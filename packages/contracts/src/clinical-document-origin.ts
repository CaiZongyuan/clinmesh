import { z } from 'zod'

const identifier = z.string().trim().min(1).max(512)

export const clinicalReportedFactReferenceSchema = z.object({
  factId: identifier,
  sourceReference: identifier,
  sourceVersion: z.string().trim().min(1).max(64),
}).strict()
export type ClinicalReportedFactReference = z.infer<typeof clinicalReportedFactReferenceSchema>

export const changesetSourceReferenceSchema = z.object({
  reference: z.string().trim().regex(/^[A-Za-z]+\/[A-Za-z0-9._-]{1,128}$/),
  versionId: z.string().trim().min(1).max(64),
}).strict()
export type ChangesetSourceReference = z.infer<typeof changesetSourceReferenceSchema>

export const changesetFieldOriginSchema = z.object({
  draftId: z.string().min(1).optional(),
  sourceReferences: z.array(changesetSourceReferenceSchema).optional(),
  reportedFactReferences: z.array(clinicalReportedFactReferenceSchema).max(32).optional(),
  sourceKind: z.enum(['ambient-trigger', 'assistant-chat', 'doctor-edit', 'report-summary', 'previsit']),
  adoptionMode: z.enum(['ai-adopted', 'ai-edited', 'manual', 'auto-applied']),
  updatedAt: z.iso.datetime({ offset: true }),
  actorId: z.string().min(1).optional(),
  turnId: z.string().min(1).optional(),
  rationale: z.string().max(600).optional(),
}).strict()
export type ChangesetFieldOrigin = z.infer<typeof changesetFieldOriginSchema>
export const changesetFieldOriginsMapSchema = z.record(z.string().min(1), changesetFieldOriginSchema)
export type ChangesetFieldOriginsMap = z.infer<typeof changesetFieldOriginsMapSchema>

export const clinicalDocumentOriginSnapshotSchema = z.object({
  groupId: z.string().min(1).optional(),
  fieldOrigins: changesetFieldOriginsMapSchema,
  omittedDrafts: z.array(z.object({
    draftId: z.string().min(1),
    fieldPath: z.string().min(1),
    turnId: z.string().min(1),
  }).strict()),
}).strict()
export type ClinicalDocumentOriginSnapshot = z.infer<typeof clinicalDocumentOriginSnapshotSchema>
