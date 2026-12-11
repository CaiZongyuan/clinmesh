import { z } from 'zod'
import {
  CLINICAL_REPORTED_FACT_SOURCE_SYSTEMS,
  clinicalFactCategorySchema, clinicalFactInstitutionScopeSchema, clinicalFactItemCodeSchema,
  clinicalFactPresenceSchema, clinicalFactSubjectKindSchema, clinicalFactValueSchema,
  patientClinicalFactSubjectKindSchema, recordClinicalFactVerificationBodySchema,
} from './clinical-fact-ledger.ts'

export { CLINICAL_REPORTED_FACT_SOURCE_SYSTEMS } from './clinical-fact-ledger.ts'
export const clinicalReportedFactSourceSystemSchema = z.enum(CLINICAL_REPORTED_FACT_SOURCE_SYSTEMS)
const identifier = z.string().trim().min(1).max(512)
const timestamp = z.iso.datetime({ precision: 3 })

export const clinicalReportedFactValueSchema = clinicalFactValueSchema.extend({
  respondent: z.enum(['self', 'family']).optional(),
}).strict()

export const clinicalReportedFactInputSchema = z.object({
  patientId: identifier,
  subjectKind: clinicalFactSubjectKindSchema,
  subjectId: identifier,
  sourceSystemId: clinicalReportedFactSourceSystemSchema,
  category: clinicalFactCategorySchema,
  itemCode: clinicalFactItemCodeSchema.extend({ code: identifier, system: identifier, display: z.string().trim().min(1).max(1000) }),
  presence: clinicalFactPresenceSchema,
  value: clinicalReportedFactValueSchema,
  institutionScope: clinicalFactInstitutionScopeSchema,
  sourceReference: identifier,
  sourceVersion: z.string().trim().min(1).max(64),
  sourceItemKey: identifier,
  supersedesReportedFactId: identifier.nullable().default(null),
  effectiveAt: timestamp,
}).strict().superRefine((fact, ctx) => {
  if (fact.subjectKind === 'patient' && fact.subjectId !== fact.patientId) {
    ctx.addIssue({ code: 'custom', path: ['subjectId'], message: '患者主体编号须等于患者编号' })
  }
  if ((fact.presence === 'unknown' || fact.presence === 'not-asked') && fact.value.normalizedValue !== null) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: '不详与未问的标准化值须为空' })
  }
  if (fact.sourceSystemId === 'clinmesh-external-manual-entry' && fact.institutionScope !== 'external') {
    ctx.addIssue({ code: 'custom', path: ['institutionScope'], message: '外院手工录入须保留外院范围' })
  }
  if (fact.value.respondent !== undefined && fact.sourceSystemId !== 'clinmesh-previsit-intake') {
    ctx.addIssue({ code: 'custom', path: ['value', 'respondent'], message: '填写人快照仅适用于诊前来源' })
  }
})
export type ClinicalReportedFactInput = z.input<typeof clinicalReportedFactInputSchema>
export type ClinicalReportedFact = z.output<typeof clinicalReportedFactInputSchema> & {
  reportedFactId: string
  registeredByActorId: string
  registeredAt: string
}
export const clinicalReportedFactSchema = clinicalReportedFactInputSchema.safeExtend({
  reportedFactId: identifier,
  registeredByActorId: identifier,
  registeredAt: timestamp,
})

export const clinicalReportedFactReferenceSchema = z.object({
  factId: identifier,
  sourceReference: identifier,
  sourceVersion: z.string().trim().min(1).max(64),
}).strict()
export type ClinicalReportedFactReference = z.infer<typeof clinicalReportedFactReferenceSchema>

export const patientClinicalFactVerificationInputSchema = recordClinicalFactVerificationBodySchema.extend({
  patientId: identifier,
  subjectKind: patientClinicalFactSubjectKindSchema,
  subjectId: identifier,
  expectedSourceVersion: z.string().trim().min(1).max(64),
}).strict()
export type PatientClinicalFactVerificationInput = z.infer<typeof patientClinicalFactVerificationInputSchema>
