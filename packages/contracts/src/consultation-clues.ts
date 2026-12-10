import { z } from 'zod'
import { consultationClueInputSchema } from './disease-pack-preload.ts'
import { diseasePackSlugSchema } from './pack-source.ts'
import { diseasePackRuntimeBundleSchema } from './disease-pack.ts'
import { commandResponseSchema } from './his.ts'

const subjectId = z.string().trim().min(1).max(128)

export const consultationCluesRecordBodySchema = z.object({
  clues: z.array(consultationClueInputSchema).max(64),
  throughSequence: z.number().int().positive(),
  expectedVersion: z.number().int().nonnegative().optional(),
}).strict()
export type ConsultationCluesRecordBody = z.infer<typeof consultationCluesRecordBodySchema>

export const consultationCluesRecordInputSchema = consultationCluesRecordBodySchema.extend({ caseId: subjectId })
export type ConsultationCluesRecordInput = z.infer<typeof consultationCluesRecordInputSchema>

export const diseasePackPreloadDismissBodySchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  sourceRevision: z.number().int().positive(),
  note: z.string().trim().min(1).max(500).optional(),
}).strict()
export type DiseasePackPreloadDismissBody = z.infer<typeof diseasePackPreloadDismissBodySchema>

export const diseasePackPreloadDismissInputSchema = diseasePackPreloadDismissBodySchema.extend({
  caseId: subjectId,
  packId: diseasePackSlugSchema,
})
export type DiseasePackPreloadDismissInput = z.infer<typeof diseasePackPreloadDismissInputSchema>

export const diseasePackPreloadMutationResponseSchema = commandResponseSchema(diseasePackRuntimeBundleSchema)
