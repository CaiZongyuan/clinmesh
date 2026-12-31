import { z } from 'zod'
import { commandResponseSchema, laboratoryServiceSnapshotSchema } from './his.ts'
import { syntheticCaseInstanceSchema } from './scenario.ts'
import { referenceConceptSnapshotSchema, referenceMedicationProductSchema } from './reference-data.ts'
import { inpatientMaterialItemSchema, inpatientProcedureItemSchema } from './inpatient-surgery.ts'

const id = z.string().min(1).max(128)
const text = z.string().min(1)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const amount = z.number().int().positive().safe()
const synthetic = z.literal(true)

export const inpatientPciMedicationDataSchema = z.object({
  id,
  product: referenceMedicationProductSchema,
  referenceReleaseId: id,
  hospitalSupplement: z.object({
    synthetic,
    unit: text,
    priceFen: amount,
    doseBasis: z.object({ amount: z.number().positive().finite(), unit: text }).strict(),
    maxDoseQuantity: amount,
    suggestedDoseText: text,
    suggestedQuantity: amount,
    frequencyCodes: z.array(z.enum(['QD', 'BID', 'TID', 'QN', 'PRN', 'ONCE'])).min(1),
    route: text,
    initialStock: amount,
    note: text,
  }).strict(),
  sourceQuotation: z.object({
    recordId: id,
    sourceLocator: text,
    priceFen: amount,
    unit: z.null(),
    basis: z.literal('denominator_unverified'),
    original: z.record(z.string(), z.json()),
  }).strict().optional(),
}).strict()

export const inpatientPciDataPackageSchema = z.object({
  id,
  version: id,
  synthetic,
  caseDraft: z.object({
    id,
    name: text,
    birthDate: z.iso.date(),
    gender: z.literal('male'),
    chiefComplaint: text,
    history: text,
    baselineObservations: z.array(z.object({
      coding: referenceConceptSnapshotSchema,
      value: z.number().finite(),
      unit: text,
    }).strict()),
    plannedStentCount: z.literal(1),
    intendedUse: z.literal('authoring-only'),
  }).strict(),
  diagnosis: referenceConceptSnapshotSchema,
  procedures: z.array(inpatientProcedureItemSchema).min(1),
  groupingTarget: z.object({
    code: z.literal('FM39'),
    status: z.literal('target-only'),
    note: text,
  }).strict(),
  medications: z.array(inpatientPciMedicationDataSchema),
  materials: z.array(z.object({
    item: inpatientMaterialItemSchema,
    hospitalSupplement: z.object({ synthetic, specification: text, note: text }).strict(),
  }).strict()),
  laboratories: z.array(laboratoryServiceSnapshotSchema),
  paymentParameters: z.object({
    parameterSetId: id,
    version: id,
    synthetic,
    baseRateFen: amount,
    weightsBp: z.object({ FM39: amount }).strict(),
    note: text,
  }).strict(),
  note: text,
}).strict()

export const inpatientPciDataSchema = z.object({
  package: inpatientPciDataPackageSchema,
  contentHash: hash,
  installed: z.object({
    medications: z.array(z.object({
      definitionId: id,
      catalogItemId: id,
      version: amount,
      active: z.boolean(),
      priceFen: z.number().int().nonnegative().safe(),
      unit: z.string().nullable(),
      availableScopes: z.array(z.string()),
      conflicts: z.array(z.enum(['inactive', 'scope-disabled', 'unit-mismatch', 'indication-restricted', 'combination-restricted', 'frequency-restricted', 'unpriced', 'invalid-configuration'])),
      lots: z.array(z.object({ id, version: amount, quantityOnHand: z.number().int().nonnegative(), expiresOn: z.iso.date() }).strict()),
    }).strict()),
    laboratories: z.array(z.object({ definitionId: id, catalogItemId: id, version: amount }).strict()),
    materialIds: z.array(id),
  }).strict(),
}).strict()

export const inpatientPciDataPrepareRequestSchema = z.object({
  input: z.object({ expectedEpoch: id }).strict(),
}).strict()
export const inpatientPciDataResponseSchema = commandResponseSchema(inpatientPciDataSchema)
export const pciCaseSourcePrepareRequestSchema = inpatientPciDataPrepareRequestSchema
export const pciCaseSourceSchema = z.object({
  case: syntheticCaseInstanceSchema, profileId: id, sourceHash: hash, packageVersion: id,
}).strict()
export const pciCaseSourceResponseSchema = commandResponseSchema(pciCaseSourceSchema)
export const authoredCasePackPrepareRequestSchema = inpatientPciDataPrepareRequestSchema
export const coronaryVersion = '2026-12-15.r1'
export const coronarySelectionSchema = z.object({
  draftId: z.enum(['chest-a', 'chest-b', 'chest-ct-3d']),
  version: z.literal(coronaryVersion),
  runId: z.uuid(),
  handoff: z.enum(['automatic', 'manual']).optional(),
  previsitMode: z.enum(['human', 'ai']).optional(),
  participation: z.enum(['human', 'ai']),
}).strict()
export type CoronarySelection = z.infer<typeof coronarySelectionSchema>
export const coronaryPendingItemSchema = z.object({
  kind: z.enum([
    'clinical-document',
    'diagnosis',
    'prescription',
    'investigation-draft',
    'investigation',
    'payment',
    'previsit-risk',
    'registration',
  ]),
  title: text,
  statusLabel: text,
}).strict()
export type CoronaryPendingItem = z.infer<typeof coronaryPendingItemSchema>
export const goldenCasePackPrepareRequestSchema = z.object({
  input: authoredCasePackPrepareRequestSchema.shape.input.extend({
    journey: z.literal('coronary-outpatient').optional(),
    selection: coronarySelectionSchema.optional(),
    restart: z.boolean().optional(),
    confirmPending: z.boolean().optional(),
  }).refine(value => !value.selection || value.journey),
}).strict()
export const goldenCasePackEndRequestSchema = z.object({
  input: z.object({
    expectedEpoch: id,
    selection: coronarySelectionSchema,
    archiveOtherCaseIds: z.array(id).min(1).optional(),
    confirmPending: z.boolean().optional(),
  }).strict(),
}).strict()
export const authoredCasePackEntrySchema = z.object({
  draftId: id, title: text, titleEn: text,
  recommendedEntry: z.enum(['outpatient', 'inpatient']), profileId: id,
  sourceHash: hash, case: syntheticCaseInstanceSchema.nullable(),
}).strict()
export const coronaryHandoffSchema = z.object({
  stage: z.enum(['registration','triage','doctor','payment','unknown','declined','diagnostics','blocked','finished','ended']),
  outpatientCaseId: id.nullish(), registrationId: id.nullish(), encounterId: id.nullish(),
  patientEntryPath: z.string().regex(/^\/p\/previsit#[A-Za-z0-9_-]{43}$/).optional(),
}).strict()
export const coronaryActiveRunSchema = z.object({
  draftId: coronarySelectionSchema.shape.draftId,
  caseId: id,
  patientName: text,
  caseTitle: text,
  selection: coronarySelectionSchema,
  stage: coronaryHandoffSchema.shape.stage,
  startedAt: z.iso.datetime({ offset: true }),
  encounterStatus: z.enum([
    'not-registered',
    'awaiting-triage',
    'awaiting-doctor',
    'in-progress',
    'completed',
  ]),
  reportedCount: z.number().int().nonnegative(),
  outpatientCaseId: id.nullish(),
  registrationId: id.nullish(),
  encounterId: id.nullish(),
  pendingItems: z.array(coronaryPendingItemSchema),
}).strict()
export type CoronaryActiveRun = z.infer<typeof coronaryActiveRunSchema>
export const authoredCasePackSummarySchema = z.object({
  handoff: coronaryHandoffSchema.optional(),
  packageId: id, packageVersion: id, name: text, nameEn: text,
  readyCount: z.number().int().nonnegative(), totalCount: z.number().int().positive(),
  cases: z.array(authoredCasePackEntrySchema).min(1),
}).strict()
export const authoredCasePackPrepareResponseSchema = commandResponseSchema(authoredCasePackSummarySchema).extend({
  previsitEntryPath: z.string().regex(/^\/p\/previsit#[A-Za-z0-9_-]{43}$/).optional(),
})
export const startSyntheticInpatientCaseRequestSchema = z.object({
  activeBriefRevision: z.number().int().positive(), expectedCaseRevision: z.number().int().positive(),
  expectedEpoch: id, wardId: id,
}).strict()
export const startSyntheticInpatientCaseResultSchema = z.object({
  syntheticCaseId: id, patientId: id, admissionId: id, encounterId: id, status: z.literal('registered'),
}).strict()
export const startSyntheticInpatientCaseResponseSchema = commandResponseSchema(startSyntheticInpatientCaseResultSchema)
export const inpatientMonitoringDemoPrepareRequestSchema = inpatientPciDataPrepareRequestSchema
export const inpatientMonitoringDemoBedSchema = z.object({
  admissionId: id,
  bedId: id,
  bedName: text,
  draftId: id,
  patientId: id,
  patientName: text,
  riskTier: z.enum(['high', 'medium', 'watch', 'low']),
  scenarioLabelZh: text,
}).strict()
export const inpatientMonitoringDemoSummarySchema = z.object({
  wardId: id,
  wardName: text,
  virtualTime: z.iso.datetime({ offset: true }),
  beds: z.array(inpatientMonitoringDemoBedSchema).length(3),
}).strict()
export const inpatientMonitoringDemoPrepareResponseSchema = commandResponseSchema(inpatientMonitoringDemoSummarySchema)
export type InpatientMonitoringDemoSummary = z.infer<typeof inpatientMonitoringDemoSummarySchema>
export type InpatientPciDataPackage = z.infer<typeof inpatientPciDataPackageSchema>
