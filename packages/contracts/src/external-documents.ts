import { z } from 'zod'
import { commandResponseSchema } from './his.ts'

export const documentOriginSchema = z.strictObject({
  institution: z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/).optional(),
  date: z.iso.date().optional(),
})
export const patientMaterialSchema = documentOriginSchema.required().extend({
  identity: z.strictObject({
    name: z.string().trim().min(1).max(120), gender: z.string().min(1).max(32), birthDate: z.iso.date(),
  }).optional(),
  conclusion: z.string().trim().min(1).max(4000).optional(),
  stenosis: z.enum(['severe', 'moderate', 'none-significant']).optional(),
  title: z.string().trim().min(1).max(120), page: z.int().positive().max(9999), finding: z.string().trim().min(1).max(4000).nullable(),
})
export const originalMaterialSchema = patientMaterialSchema.extend({ patientId: z.string().min(1) })
export const documentTargetSchema = z.strictObject({ documentId: z.uuid(), version: z.int().positive() })
export const documentVersionTextSchema = z.string().regex(/^[1-9]\d{0,8}$/)
export const supplementTargetSchema = z.strictObject({ id: z.uuid(), version: documentVersionTextSchema })
export const archiveDocumentInputSchema = documentTargetSchema.extend({ caseId: z.string().regex(/^[A-Za-z0-9.-]{1,64}$/) })
export const archiveDocumentResponseSchema = commandResponseSchema(documentTargetSchema)
export const externalDocumentCategorySchema = z.enum([
  'report',
  'medication-box',
  'prescription',
  'other',
  'irrelevant',
  'unrecognized',
])
export const externalDocumentRecognitionReportItemSchema = z.strictObject({
  name: z.string().trim().min(1).max(64).regex(/^[^\r\n]+$/),
  value: z.string().trim().min(1).max(64).regex(/^[^\r\n]+$/),
  unit: z.string().trim().min(1).max(64).regex(/^[^\r\n]+$/).optional(),
  reference: z.string().trim().min(1).max(64).regex(/^[^\r\n]+$/).optional(),
  flag: z.enum(['H', 'L', '↑', '↓', '偏高', '偏低', '异常', '正常']).optional(),
  status: z.enum(['high', 'low', 'marked', 'within', 'unknown', 'conflict']).optional(),
  explanation: z.string().trim().min(1).max(240).regex(/^[^\r\n]+$/).optional(),
})
export const externalDocumentRecognitionMedicationSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/),
  genericName: z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/).optional(),
  specification: z.string().trim().min(1).max(64).regex(/^[^\r\n]+$/).optional(),
  manufacturer: z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/).optional(),
  packageDirections: z.string().trim().min(1).max(240).regex(/^[^\r\n]+$/).optional(),
})
export const externalDocumentRecognitionSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/),
  source: z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/),
  date: z.iso.date(),
  category: externalDocumentCategorySchema.optional(),
  summary: z.string().trim().min(1).max(400).regex(/^[^\r\n]+$/).optional(),
  reportKind: z.enum(['lab', 'exam']).optional(),
  reportItems: z.array(externalDocumentRecognitionReportItemSchema).max(32).optional(),
  medications: z.array(externalDocumentRecognitionMedicationSchema).max(16).optional(),
  duplicateOf: z.uuid().optional(),
  relevant: z.boolean().optional(),
  recognizedAt: z.iso.datetime().optional(),
})
export type ExternalDocumentRecognition = z.infer<typeof externalDocumentRecognitionSchema>

export const externalDocumentsSchema = z.strictObject({ documents: z.array(documentTargetSchema.extend({
  ...documentOriginSchema.shape,
  edition: z.int().positive().optional(), withdrawn: z.boolean().optional(),
  title: z.string().trim().min(1).max(120).optional(),
  supplementOwner: z.string().optional(), viewedByMe: z.boolean().optional(), verifiedByMe: z.boolean().optional(), patientId: z.string().optional(), hasSupplement: z.boolean().optional(),
  accepted: z.array(z.strictObject({ factId: z.uuid(), metric: z.string(), description: z.string() })).optional(),
  recognition: externalDocumentRecognitionSchema.optional(),
  duplicateOf: z.uuid().optional(),
  source: z.literal('patient-upload'), mediaType: z.enum(['image/jpeg', 'application/pdf', 'application/json']),
  uploadedAt: z.iso.datetime(), supplements: z.uuid().nullable(), size: z.int().positive(), available: z.boolean(),
})) })

export const documentMetrics = {
  '13457-7': { label: '低密度脂蛋白胆固醇', units: ['mmol/L', 'mg/dL'] },
  '2093-3': { label: '总胆固醇', units: ['mmol/L', 'mg/dL'] },
  '2085-9': { label: '高密度脂蛋白胆固醇', units: ['mmol/L', 'mg/dL'] },
  '2571-8': { label: '甘油三酯', units: ['mmol/L', 'mg/dL'] },
  '2160-0': { label: '血清肌酐', units: ['umol/L', 'mg/dL'] },
}
const metric = z.enum(['13457-7', '2093-3', '2085-9', '2571-8', '2160-0'])
const checks = z.strictObject({ identity: z.literal(true), origin: z.literal(true), finding: z.literal(true) }).optional()
export const metricReviewInputSchema = archiveDocumentInputSchema.extend({
  checks, patientId: z.string().min(1).max(128), metric, page: z.int().positive().max(9999),
  value: z.number().finite().positive(), unit: z.string().min(1).max(16),
  institution: z.string().trim().min(1).max(120).nullable(), date: z.iso.date().nullable(),
  decision: z.enum(['adopt', 'ignore']), previousFactId: z.uuid().nullable(),
}).refine(input => (input.decision === 'ignore' || !!input.date) && documentMetrics[input.metric].units.includes(input.unit))
export const findingReviewInputSchema = archiveDocumentInputSchema.extend({
  checks, patientId: z.string().min(1).max(128), metric: z.literal('external-report-finding'),
  transcription: documentOriginSchema.required().extend({
    title: patientMaterialSchema.shape.title, finding: patientMaterialSchema.shape.finding.unwrap(),
  }).optional(),
  page: z.int().positive().max(9999), decision: z.enum(['verify', 'adopt', 'verify-and-adopt', 'ignore', 'request-supplement']),
})
export const documentReviewInputSchema = z.union([metricReviewInputSchema, findingReviewInputSchema])
export type DocumentReview = z.infer<typeof documentReviewInputSchema>
export const documentReviewReceiptSchema = documentTargetSchema.extend({
  metric: metric.or(z.literal('external-report-finding')), decision: findingReviewInputSchema.shape.decision, factId: z.uuid().nullable(),
})
export const documentReviewResponseSchema = commandResponseSchema(documentReviewReceiptSchema)
