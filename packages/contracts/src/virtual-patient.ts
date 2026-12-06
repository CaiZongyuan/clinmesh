import { z } from 'zod'
import {
  dataClassificationSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
  sha256HexSchema,
} from './data-foundation.ts'
import { patientPersonaContentSchema, type PatientPersonaContent } from './scenario.ts'

export const VIRTUAL_PATIENT_SCHEMA_VERSION = 'clinmesh.virtual-patient.v1' as const

export const virtualPatientOriginSchema = z.enum([
  'authored-synthetic',
  'open-dataset',
  'deidentified-real',
])

export const virtualPatientItemDerivationSchema = z.enum([
  'observed',
  'simulated',
  'derived',
])

/**
 * Virtual patients are NEVER pure `observed` research data.
 * Open-dataset or de-identified real backbones combined with synthetic CN identity
 * or simulated completion carry `mixed`; purely authored cases carry `simulated`.
 */
export const virtualPatientNatureSchema = z.enum([
  'simulated',
  'mixed',
])

export const virtualPatientClassificationSchema = z.literal('synthetic')

export const virtualPatientReadinessSchema = z.enum([
  'draft',
  'needs-review',
  'ready',
])

export const unconfiguredExamPolicySchema = z.enum([
  'fail-closed',
  'adult-reference-baseline',
])

export const virtualPatientTruthStageSchema = z.enum([
  'initial',
  'inpatient',
  'repeat',
  'follow-up',
])

export const virtualPatientSexSchema = z.enum(['male', 'female'])

const isoDateOrDateTimeSchema = z.union([
  z.iso.date(),
  z.iso.datetime({ offset: true }),
])

// ── ① Clinical Backbone ─────────────────────────────────────────────────────

export const virtualPatientTimelineItemSchema = z.object({
  id: z.string().trim().min(1).max(128),
  date: isoDateOrDateTimeSchema,
  category: z.enum([
    'condition',
    'surgery',
    'hospitalization',
    'allergy',
    'lifestyle',
    'other',
  ]).default('condition'),
  summary: z.string().trim().min(1).max(1_000),
  code: z.string().trim().min(1).max(128).optional(),
  system: z.string().trim().min(1).max(256).optional(),
  derivation: virtualPatientItemDerivationSchema,
}).strict()

export const virtualPatientDiagnosisItemSchema = z.object({
  id: z.string().trim().min(1).max(128),
  code: z.string().trim().min(1).max(128),
  system: z.string().trim().min(1).max(256).default('http://hl7.org/fhir/sid/icd-10'),
  display: z.string().trim().min(1).max(256),
  localizedDisplay: z.string().trim().min(1).max(256).optional(),
  onsetDate: isoDateOrDateTimeSchema.optional(),
  status: z.enum(['active', 'resolved', 'history']).default('active'),
  isPrimary: z.boolean().default(false),
  visibleInHistory: z.boolean().default(false),
  derivation: virtualPatientItemDerivationSchema,
}).strict()

export const virtualPatientLabReferenceRangeSchema = z.object({
  low: z.number().finite().optional(),
  high: z.number().finite().optional(),
  text: z.string().trim().min(1).max(256),
}).strict()

export const virtualPatientLabItemSchema = z.object({
  id: z.string().trim().min(1).max(128),
  code: z.string().trim().min(1).max(128),
  system: z.string().trim().min(1).max(256).default('http://loinc.org'),
  display: z.string().trim().min(1).max(256),
  localizedDisplay: z.string().trim().min(1).max(256).optional(),
  value: z.union([z.number().finite(), z.string().trim().min(1).max(500)]),
  unit: z.string().trim().min(1).max(64),
  referenceRange: virtualPatientLabReferenceRangeSchema.optional(),
  interpretation: z.enum(['H', 'L', 'N']).optional(),
  collectedAt: isoDateOrDateTimeSchema.optional(),
  stage: virtualPatientTruthStageSchema.optional(),
  visibleInHistory: z.boolean().default(false),
  derivation: virtualPatientItemDerivationSchema,
}).strict()

export const virtualPatientMedicationItemSchema = z.object({
  id: z.string().trim().min(1).max(128),
  code: z.string().trim().min(1).max(128),
  system: z.string().trim().min(1).max(256).default('urn:clinmesh:reference:drug-concept'),
  display: z.string().trim().min(1).max(256),
  localizedDisplay: z.string().trim().min(1).max(256).optional(),
  dosage: z.string().trim().min(1).max(256).optional(),
  frequency: z.string().trim().min(1).max(128).optional(),
  route: z.string().trim().min(1).max(128).optional(),
  startedAt: isoDateOrDateTimeSchema.optional(),
  active: z.boolean().default(true),
  derivation: virtualPatientItemDerivationSchema,
}).strict()

export const virtualPatientProcedureItemSchema = z.object({
  id: z.string().trim().min(1).max(128),
  code: z.string().trim().min(1).max(128),
  system: z.string().trim().min(1).max(256).default('http://snomed.info/sct'),
  display: z.string().trim().min(1).max(256),
  localizedDisplay: z.string().trim().min(1).max(256).optional(),
  performedAt: isoDateOrDateTimeSchema.optional(),
  notes: z.string().trim().min(1).max(1_000).optional(),
  derivation: virtualPatientItemDerivationSchema,
}).strict()

export const virtualPatientBackboneSchema = z.object({
  origin: virtualPatientOriginSchema,
  sourceDatasetId: z.string().trim().min(1).max(256).optional(),
  sourceCaseId: z.string().trim().min(1).max(256).optional(),
  deidentificationAttestationRef: z.string().trim().min(1).max(512).optional(),
  specialtyTags: z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  sex: virtualPatientSexSchema,
  ageYears: z.number().int().min(0).max(120),
  birthDate: z.iso.date().optional(),
  chiefComplaint: z.string().trim().min(1).max(500),
  historyOfPresentIllness: z.string().trim().min(1).max(4_000),
  pastHistory: z.array(virtualPatientTimelineItemSchema).max(200).default([]),
  diagnoses: z.array(virtualPatientDiagnosisItemSchema).max(100).default([]),
  labs: z.array(virtualPatientLabItemSchema).max(300).default([]),
  medications: z.array(virtualPatientMedicationItemSchema).max(200).default([]),
  procedures: z.array(virtualPatientProcedureItemSchema).max(200).default([]),
}).strict().superRefine((backbone, ctx) => {
  if (backbone.origin === 'deidentified-real' && backbone.deidentificationAttestationRef === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['deidentificationAttestationRef'],
      message: 'deidentified-real backbone requires deidentificationAttestationRef',
    })
  }
})

// ── ② CN Localization Overlay ───────────────────────────────────────────────

export const virtualPatientLocalizationSchema = z.object({
  seed: z.string().trim().min(1).max(256),
  displayName: z.string().trim().min(1).max(100),
  province: z.string().trim().min(1).max(64),
  city: z.string().trim().min(1).max(64),
  district: z.string().trim().min(1).max(64),
  street: z.string().trim().min(1).max(256),
  postalCode: z.string().regex(/^\d{6}$/, 'Postal code must be 6 digits'),
  residentId: z.string().regex(/^990000\d{11}[\dX]$/, 'Synthetic resident ID must use reserved 990000 prefix'),
  phone: z.string().regex(/^1\d{10}$/, 'Synthetic CN mobile phone must be 11 digits starting with 1'),
  mrn: z.string().trim().min(1).max(64),
  email: z.string().email().max(200).optional(),
  insuranceDisplay: z.string().trim().min(1).max(100).default('合成医疗保障'),
  localizedDisplayOverrides: z.record(z.string(), z.string()).optional(),
}).strict()

// ── ③ Interactive & Truth Layer ─────────────────────────────────────────────

export const virtualPatientHiddenDiagnosisSchema = z.object({
  code: z.string().trim().min(1).max(128),
  system: z.string().trim().min(1).max(256).default('http://hl7.org/fhir/sid/icd-10'),
  display: z.string().trim().min(1).max(256),
  localizedDisplay: z.string().trim().min(1).max(256).optional(),
  notes: z.string().trim().min(1).max(1_000).optional(),
}).strict()

export const virtualPatientExamFindingSchema = z.object({
  examCode: z.string().trim().min(1).max(128),
  modality: z.string().trim().min(1).max(64).optional(),
  summary: z.string().trim().min(1).max(1_000),
  conclusion: z.string().trim().min(1).max(1_000),
  abnormal: z.boolean().default(false),
}).strict()

export const virtualPatientStagedTruthSchema = z.object({
  stage: virtualPatientTruthStageSchema,
  hiddenDiagnoses: z.array(virtualPatientHiddenDiagnosisSchema).max(50).default([]),
  confirmedLabs: z.array(virtualPatientLabItemSchema).max(200).default([]),
  examFindings: z.array(virtualPatientExamFindingSchema).max(100).default([]),
  expectedClinicalActions: z.array(z.string().trim().min(1).max(500)).max(50).default([]),
  notes: z.string().max(2_000).optional(),
}).strict()

export const virtualPatientCaseTruthSchema = z.object({
  stages: z.array(virtualPatientStagedTruthSchema).min(1).max(8),
}).strict()

/** Zero pixel bytes — strictly declarative asset metadata references. */
export const virtualPatientImagingBindingSchema = z.object({
  modality: z.string().trim().min(1).max(64),
  examCode: z.string().trim().min(1).max(128),
  assetId: z.string().trim().min(1).max(256),
  summary: z.string().trim().min(1).max(1_000),
}).strict()

/** Zero pixel bytes — strictly declarative slide asset metadata references. */
export const virtualPatientPathologyBindingSchema = z.object({
  examCode: z.string().trim().min(1).max(128),
  assetId: z.string().trim().min(1).max(256),
  summary: z.string().trim().min(1).max(1_000),
}).strict()

export const virtualPatientFollowUpMilestoneSchema = z.object({
  offsetHours: z.number().int().min(0).max(87_600),
  stage: virtualPatientTruthStageSchema,
  summary: z.string().trim().min(1).max(1_000),
}).strict()

export const virtualPatientInteractiveTruthSchema = z.object({
  persona: patientPersonaContentSchema,
  caseTruth: virtualPatientCaseTruthSchema,
  imagingBindings: z.array(virtualPatientImagingBindingSchema).max(32).default([]),
  pathologyBindings: z.array(virtualPatientPathologyBindingSchema).max(32).default([]),
  followUpMilestones: z.array(virtualPatientFollowUpMilestoneSchema).max(32).default([]),
  unconfiguredExamPolicy: unconfiguredExamPolicySchema.default('fail-closed'),
}).strict()

export const virtualPatientInteractivePublicViewSchema = z.object({
  persona: patientPersonaContentSchema,
  imagingBindings: z.array(virtualPatientImagingBindingSchema).max(32).default([]),
  pathologyBindings: z.array(virtualPatientPathologyBindingSchema).max(32).default([]),
  followUpMilestones: z.array(virtualPatientFollowUpMilestoneSchema).max(32).default([]),
  unconfiguredExamPolicy: unconfiguredExamPolicySchema.default('fail-closed'),
}).strict()

// ── Coverage & Persona Leak Report ──────────────────────────────────────────

export const virtualPatientCoverageReportSchema = z.object({
  score: z.number().int().min(0).max(100),
  hasDemographics: z.boolean(),
  hasPastHistory: z.boolean(),
  hasLabs: z.boolean(),
  hasDiagnoses: z.boolean(),
  hasPersona: z.boolean(),
  personaLeakFree: z.boolean(),
  hasCaseTruth: z.boolean(),
  hasMediaBindings: z.boolean(),
  missingDimensions: z.array(z.string().min(1)),
  readiness: virtualPatientReadinessSchema,
}).strict()

export const virtualPatientPersonaLeakCheckSchema = z.object({
  leaks: z.boolean(),
  matchedTerms: z.array(z.string().min(1)),
}).strict()

// ── Top-level VirtualPatientCase & Public View ──────────────────────────────

const virtualPatientBaseFields = {
  schemaVersion: z.literal(VIRTUAL_PATIENT_SCHEMA_VERSION),
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2_000).optional(),
  nature: virtualPatientNatureSchema,
  classification: virtualPatientClassificationSchema,
  backbone: virtualPatientBackboneSchema,
  localization: virtualPatientLocalizationSchema,
  coverage: virtualPatientCoverageReportSchema,
  personaLeakCheck: virtualPatientPersonaLeakCheckSchema,
  version: z.number().int().positive(),
  materializedProfileId: z.string().trim().min(1).max(128).optional(),
  materializedCaseId: z.string().trim().min(1).max(128).optional(),
  createdBy: z.string().trim().min(1).max(128),
  updatedBy: z.string().trim().min(1).max(128),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
} as const

export const virtualPatientCaseSchema = z.object({
  ...virtualPatientBaseFields,
  interactiveTruth: virtualPatientInteractiveTruthSchema,
}).strict()

/**
 * Redacted non-administrator view: `caseTruth` is completely omitted.
 */
export const virtualPatientCasePublicViewSchema = z.object({
  ...virtualPatientBaseFields,
  interactiveTruth: virtualPatientInteractivePublicViewSchema,
}).strict()

export const virtualPatientDetailResponseSchema = z.union([
  virtualPatientCaseSchema,
  virtualPatientCasePublicViewSchema,
])

export const virtualPatientSummarySchema = z.object({
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(200),
  origin: virtualPatientOriginSchema,
  nature: virtualPatientNatureSchema,
  classification: virtualPatientClassificationSchema,
  specialtyTags: z.array(z.string().trim().min(1).max(64)),
  displayName: z.string().trim().min(1).max(100),
  sex: virtualPatientSexSchema,
  ageYears: z.number().int().min(0).max(120),
  mrn: z.string().trim().min(1).max(64),
  chiefComplaint: z.string().trim().min(1).max(500),
  coverageScore: z.number().int().min(0).max(100),
  readiness: virtualPatientReadinessSchema,
  personaLeaks: z.boolean(),
  unconfiguredExamPolicy: unconfiguredExamPolicySchema,
  materializedCaseId: z.string().trim().min(1).max(128).optional(),
  materializedProfileId: z.string().trim().min(1).max(128).optional(),
  version: z.number().int().positive(),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()

export const listVirtualPatientsQuerySchema = z.object({
  origin: virtualPatientOriginSchema.optional(),
  specialty: z.string().trim().min(1).max(64).optional(),
  readiness: virtualPatientReadinessSchema.optional(),
  minCoverage: z.coerce.number().int().min(0).max(100).optional(),
  maxCoverage: z.coerce.number().int().min(0).max(100).optional(),
  q: z.string().trim().min(1).max(120).optional(),
}).strict().superRefine((query, ctx) => {
  if (
    query.minCoverage !== undefined
    && query.maxCoverage !== undefined
    && query.minCoverage > query.maxCoverage
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['minCoverage'],
      message: 'minCoverage must not exceed maxCoverage',
    })
  }
})

export const virtualPatientListResponseSchema = z.object({
  items: z.array(virtualPatientSummarySchema),
  total: z.number().int().nonnegative(),
}).strict()

// ── API Request / Response Schemas ──────────────────────────────────────────

export const createVirtualPatientRequestSchema = z.object({
  id: safeSingleSegmentIdSchema.optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2_000).optional(),
  backbone: virtualPatientBackboneSchema,
  localization: virtualPatientLocalizationSchema.optional(),
  interactiveTruth: virtualPatientInteractiveTruthSchema,
}).strict()

export const updateVirtualPatientRequestSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2_000).optional(),
  backbone: virtualPatientBackboneSchema.optional(),
  localization: virtualPatientLocalizationSchema.optional(),
  interactiveTruth: virtualPatientInteractiveTruthSchema.optional(),
}).strict()

export const localizePreviewRequestSchema = z.object({
  seed: z.string().trim().min(1).max(256),
  sex: virtualPatientSexSchema,
  ageYears: z.number().int().min(0).max(120),
  birthDate: z.iso.date().optional(),
  diagnoses: z.array(z.string().trim().min(1).max(256)).max(100).optional(),
  labs: z.array(z.string().trim().min(1).max(256)).max(200).optional(),
}).strict()

export const draftAssistRequestSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  origin: virtualPatientOriginSchema.default('open-dataset'),
  sourceDatasetId: z.string().trim().min(1).max(256).optional(),
  sourceCaseId: z.string().trim().min(1).max(256).optional(),
  deidentificationAttestationRef: z.string().trim().min(1).max(512).optional(),
  specialtyTags: z.array(z.string().trim().min(1).max(64)).max(24).optional(),
  seed: z.string().trim().min(1).max(256).optional(),
  rawText: z.string().trim().min(1).max(20_000).optional(),
  rawJson: z.record(z.string(), z.unknown()).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.rawText === undefined && value.rawJson === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['rawText'],
      message: 'Provide either rawText or rawJson clinical source input for draft-assist',
    })
  }
  if (value.origin === 'deidentified-real' && value.deidentificationAttestationRef === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['deidentificationAttestationRef'],
      message: 'deidentified-real draft-assist requires deidentificationAttestationRef',
    })
  }
})

export const draftAssistResponseSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2_000),
  nature: virtualPatientNatureSchema,
  classification: virtualPatientClassificationSchema,
  backbone: virtualPatientBackboneSchema,
  localization: virtualPatientLocalizationSchema,
  interactiveTruth: virtualPatientInteractiveTruthSchema,
  coverage: virtualPatientCoverageReportSchema,
  personaLeakCheck: virtualPatientPersonaLeakCheckSchema,
  suggestedSimulatedAdditions: z.array(z.string().min(1)),
}).strict()

export const validatePersonaRequestSchema = z.object({
  persona: patientPersonaContentSchema.optional(),
}).strict()

export const virtualPatientFieldDerivationEntrySchema = z.object({
  section: z.enum(['pastHistory', 'diagnoses', 'labs', 'medications', 'procedures', 'localization']),
  itemId: z.string().min(1).max(128),
  label: z.string().min(1).max(256),
  derivation: virtualPatientItemDerivationSchema,
}).strict()

export const compileVirtualPatientResponseSchema = z.object({
  virtualPatientId: z.string().min(1).max(128),
  version: z.number().int().positive(),
  nature: virtualPatientNatureSchema,
  classification: virtualPatientClassificationSchema,
  contentHash: sha256HexSchema,
  caseType: z.enum(['follow-up', 'new-problem', 'preventive']),
  indexEncounterReference: z.string().min(1).max(512),
  visibleHistoryCount: z.number().int().nonnegative(),
  hiddenResourceCount: z.number().int().nonnegative(),
  unconfiguredExamPolicy: unconfiguredExamPolicySchema,
  unconfiguredExamErrorCode: z.literal('INVESTIGATION_UNSUPPORTED'),
  bundleResourceCount: z.number().int().positive(),
  fieldDerivations: z.array(virtualPatientFieldDerivationEntrySchema),
  casePackPreview: z.object({
    packId: safeSingleSegmentIdSchema,
    version: safeSingleSegmentVersionSchema,
    packKind: z.literal('case-pack'),
    nature: virtualPatientNatureSchema,
    classification: dataClassificationSchema,
    origin: virtualPatientOriginSchema,
  }).strict(),
}).strict()

export const materializeVirtualPatientResponseSchema = z.object({
  virtualPatientId: z.string().min(1).max(128),
  virtualPatientVersion: z.number().int().positive(),
  profileId: z.string().min(1).max(128),
  caseId: z.string().min(1).max(128),
  caseRevision: z.number().int().positive(),
  activeBriefRevision: z.number().int().positive(),
  status: z.enum(['brief-ready', 'started', 'completed']),
  caseType: z.enum(['follow-up', 'new-problem', 'preventive']),
  visibleHistoryCount: z.number().int().nonnegative(),
  nature: virtualPatientNatureSchema,
  classification: virtualPatientClassificationSchema,
  unconfiguredExamPolicy: unconfiguredExamPolicySchema,
  materializedEpoch: z.string().min(1).max(128),
}).strict()

export const exportCasePackRequestSchema = z.object({
  packId: safeSingleSegmentIdSchema.optional(),
  version: safeSingleSegmentVersionSchema.optional(),
  description: z.string().max(2_000).optional(),
}).strict()

export const exportCasePackResponseSchema = z.object({
  virtualPatientId: z.string().min(1).max(128),
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  packKind: z.literal('case-pack'),
  nature: virtualPatientNatureSchema,
  classification: dataClassificationSchema,
  assetId: safeSingleSegmentIdSchema,
  blobKey: z.string().min(1).max(1_024),
  storageUri: z.string().min(1).max(2_000),
  contentHash: sha256HexSchema,
  files: z.array(z.object({
    path: z.string().min(1),
    sha256: sha256HexSchema,
    byteLength: z.number().int().nonnegative(),
  }).strict()),
  exportedAt: z.iso.datetime({ offset: true }),
}).strict()

export const exportVirtualPatientRecordRequestSchema = z.object({
  recordId: safeSingleSegmentIdSchema.optional(),
  version: safeSingleSegmentVersionSchema.optional(),
  description: z.string().max(2_000).optional(),
}).strict()

export const exportVirtualPatientRecordResponseSchema = z.object({
  virtualPatientId: z.string().min(1).max(128),
  schemaVersion: z.literal('clinmesh.patient-record.v1'),
  recordId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  packKind: z.literal('patient-record-snapshot'),
  nature: virtualPatientNatureSchema,
  classification: dataClassificationSchema,
  assetId: safeSingleSegmentIdSchema,
  blobKey: z.string().min(1).max(1_024),
  storageUri: z.string().min(1).max(2_000),
  contentHash: sha256HexSchema,
  strippedCaseTruth: z.literal(true),
  files: z.array(z.object({
    path: z.string().min(1),
    sha256: sha256HexSchema,
    byteLength: z.number().int().nonnegative(),
  }).strict()),
  exportedAt: z.iso.datetime({ offset: true }),
}).strict()

export const deleteVirtualPatientResponseSchema = z.object({
  id: z.string().min(1).max(128),
  deleted: z.literal(true),
}).strict()

// ── Exported TypeScript Types ───────────────────────────────────────────────

export type VirtualPatientOrigin = z.infer<typeof virtualPatientOriginSchema>
export type VirtualPatientItemDerivation = z.infer<typeof virtualPatientItemDerivationSchema>
export type VirtualPatientNature = z.infer<typeof virtualPatientNatureSchema>
export type VirtualPatientClassification = z.infer<typeof virtualPatientClassificationSchema>
export type VirtualPatientReadiness = z.infer<typeof virtualPatientReadinessSchema>
export type UnconfiguredExamPolicy = z.infer<typeof unconfiguredExamPolicySchema>
export type VirtualPatientTruthStage = z.infer<typeof virtualPatientTruthStageSchema>
export type VirtualPatientSex = z.infer<typeof virtualPatientSexSchema>
export type VirtualPatientTimelineItem = z.infer<typeof virtualPatientTimelineItemSchema>
export type VirtualPatientDiagnosisItem = z.infer<typeof virtualPatientDiagnosisItemSchema>
export type VirtualPatientLabItem = z.infer<typeof virtualPatientLabItemSchema>
export type VirtualPatientMedicationItem = z.infer<typeof virtualPatientMedicationItemSchema>
export type VirtualPatientProcedureItem = z.infer<typeof virtualPatientProcedureItemSchema>
export type VirtualPatientBackbone = z.infer<typeof virtualPatientBackboneSchema>
export type VirtualPatientLocalization = z.infer<typeof virtualPatientLocalizationSchema>
export type VirtualPatientHiddenDiagnosis = z.infer<typeof virtualPatientHiddenDiagnosisSchema>
export type VirtualPatientExamFinding = z.infer<typeof virtualPatientExamFindingSchema>
export type VirtualPatientStagedTruth = z.infer<typeof virtualPatientStagedTruthSchema>
export type VirtualPatientCaseTruth = z.infer<typeof virtualPatientCaseTruthSchema>
export type VirtualPatientImagingBinding = z.infer<typeof virtualPatientImagingBindingSchema>
export type VirtualPatientPathologyBinding = z.infer<typeof virtualPatientPathologyBindingSchema>
export type VirtualPatientFollowUpMilestone = z.infer<typeof virtualPatientFollowUpMilestoneSchema>
export type VirtualPatientInteractiveTruth = z.infer<typeof virtualPatientInteractiveTruthSchema>
export type VirtualPatientInteractivePublicView = z.infer<typeof virtualPatientInteractivePublicViewSchema>
export type VirtualPatientCoverageReport = z.infer<typeof virtualPatientCoverageReportSchema>
export type VirtualPatientPersonaLeakCheck = z.infer<typeof virtualPatientPersonaLeakCheckSchema>
export type VirtualPatientCase = z.infer<typeof virtualPatientCaseSchema>
export type VirtualPatientCasePublicView = z.infer<typeof virtualPatientCasePublicViewSchema>
export type VirtualPatientDetailResponse = z.infer<typeof virtualPatientDetailResponseSchema>
export type VirtualPatientSummary = z.infer<typeof virtualPatientSummarySchema>
export type ListVirtualPatientsQuery = z.infer<typeof listVirtualPatientsQuerySchema>
export type VirtualPatientListResponse = z.infer<typeof virtualPatientListResponseSchema>
export type CreateVirtualPatientRequest = z.input<typeof createVirtualPatientRequestSchema>
export type UpdateVirtualPatientRequest = z.input<typeof updateVirtualPatientRequestSchema>
export type LocalizePreviewRequest = z.input<typeof localizePreviewRequestSchema>
export type DraftAssistRequest = z.input<typeof draftAssistRequestSchema>
export type DraftAssistResponse = z.infer<typeof draftAssistResponseSchema>
export type ValidatePersonaRequest = z.input<typeof validatePersonaRequestSchema>
export type VirtualPatientFieldDerivationEntry = z.infer<typeof virtualPatientFieldDerivationEntrySchema>
export type CompileVirtualPatientResponse = z.infer<typeof compileVirtualPatientResponseSchema>
export type MaterializeVirtualPatientResponse = z.infer<typeof materializeVirtualPatientResponseSchema>
export type ExportCasePackRequest = z.input<typeof exportCasePackRequestSchema>
export type ExportCasePackResponse = z.infer<typeof exportCasePackResponseSchema>
export type ExportVirtualPatientRecordRequest = z.input<typeof exportVirtualPatientRecordRequestSchema>
export type ExportVirtualPatientRecordResponse = z.infer<typeof exportVirtualPatientRecordResponseSchema>
export type DeleteVirtualPatientResponse = z.infer<typeof deleteVirtualPatientResponseSchema>
export type { PatientPersonaContent }
