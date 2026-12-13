import { z } from 'zod'
import { commandResponseSchema } from './his.ts'

export const documentTargetSchema = z.strictObject({ documentId: z.uuid(), version: z.int().positive() })
export const documentVersionTextSchema = z.string().regex(/^[1-9]\d{0,8}$/)
export const supplementTargetSchema = z.strictObject({ id: z.uuid(), version: documentVersionTextSchema })
export const archiveDocumentInputSchema = documentTargetSchema.extend({ caseId: z.string().regex(/^[A-Za-z0-9.-]{1,64}$/) })
export const archiveDocumentResponseSchema = commandResponseSchema(documentTargetSchema)
export const externalDocumentsSchema = z.strictObject({ documents: z.array(documentTargetSchema.extend({
  source: z.literal('patient-upload'), mediaType: z.enum(['image/jpeg', 'application/pdf']),
  uploadedAt: z.iso.datetime(), supplements: z.uuid().nullable(), size: z.int().positive(), available: z.boolean(),
})) })
