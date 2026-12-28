import { clinicalDocumentOriginSnapshotSchema } from './clinical-document-origin.ts'
export { clinicalDocumentOriginSnapshotSchema, type ClinicalDocumentOriginSnapshot } from './clinical-document-origin.ts'
import { medicationPackageInsertSchema, medicationRouteSchema, medicationSafetyRuleSchema } from './medication-safety.ts'
import { clinicalOverrideInputSchema, clinicalQualityCheckSchema, clinicalQualityReceiptSchema } from './clinical-quality.ts'
import { z } from 'zod'
import { contractModuleIdSchema, demoProfileIdSchema, worldModeSchema } from './module-ids.ts'
import { catalogInsuranceCoverageSchema, outpatientInvestigationBillingSchema, outpatientInvestigationPriceSchema } from './investigation-billing.ts'
export { catalogInsuranceCoverageSchema, outpatientInvestigationBillingSchema, outpatientInvestigationPriceSchema } from './investigation-billing.ts'
export type { CatalogInsuranceCoverage, OutpatientInvestigationBilling, OutpatientInvestigationPrice } from './investigation-billing.ts'
const optCoverage = catalogInsuranceCoverageSchema.optional()
import { fhirResourceSchema } from './fhir.ts'
import { imagingExamCodeSchema, pathologyExamCodeSchema } from './imaging.ts'
import { pathologySourceProcedureSchema } from './pathology.ts'
import { investigationCodeableValueSchema, investigationResultContentSchema } from './investigation-result.ts'
import {
  laboratoryAlternateCodingSchema,
  referenceConceptSchema,
  referenceConceptSnapshotSchema,
  referenceDataItemIdSchema,
  referenceLaboratoryAdultRuleSchema,
  referenceLaboratoryDefinitionSchema,
  referenceLaboratorySourceDatasetSchema,
  referenceMedicationCatalogItemSchema,
} from './reference-data.ts'

export const actorKindSchema = z.enum(['human', 'agent', 'system'])

export { worldModeSchema }

export const businessClockModeSchema = z.enum(['virtual', 'wall'])

export function workspaceCursorPosition(cursor: string): number {
  return Number(cursor.slice(0, cursor.indexOf('.')))
}

export const workspaceCursorSchema = z.string().regex(/^(0|[1-9]\d{0,15})\.[A-Za-z0-9_-]+$/)
  .refine(cursor => Number.isSafeInteger(workspaceCursorPosition(cursor)))

export const workspaceEventFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.enum(['ready', 'gap', 'heartbeat']), cursor: workspaceCursorSchema }),
  z.strictObject({
    type: z.literal('invalidate'), cursor: workspaceCursorSchema,
    event: z.strictObject({
      family: z.enum(['clock', 'outpatient', 'queue', 'longitudinal']), subjectId: z.string().min(1), revision: z.int().nonnegative(),
    }),
  }),
])
export type WorkspaceEventFrame = z.infer<typeof workspaceEventFrameSchema>

export const workspaceClockSchema = z.object({
  mode: businessClockModeSchema,
  now: z.iso.datetime({ offset: true }),
  revision: z.number().int().nonnegative(),
}).strict()

export const roleCodeSchema = z.enum([
  'administrator',
  'cashier',
  'outpatient-doctor',
  'inpatient-doctor',
  'ward-nurse',
  'medical-records',
  'medical-insurance',
  'pharmacist',
  'registrar',
  'triage-nurse',
  'followup-nurse',
])

export const systemRoleCodeSchema = z.enum([
  'system-background',
  'lis-system',
  'ris-system',
  'pathology-system',
  'previsit-intake-system',
  'followup-care-system',
  'patient-channel-system',
])

export const correlationIdSchema = z.uuid()

/** 请求级执业岗位固定 HTTP 请求头，携带发起页面的执业岗位编号（`practitionerRoleId`）。 */
export const PRACTITIONER_ROLE_HEADER = 'X-ClinMesh-Practitioner-Role' as const

export const PRACTITIONER_ROLE_REQUIRED_ERROR_CODE = 'PRACTITIONER_ROLE_REQUIRED' as const

export const PRACTITIONER_ROLE_ERROR_CODES = [
  PRACTITIONER_ROLE_REQUIRED_ERROR_CODE,
  'ROLE_NOT_ALLOWED',
] as const

export const practitionerRoleErrorCodeSchema = z.enum(PRACTITIONER_ROLE_ERROR_CODES)
export type PractitionerRoleErrorCode = z.infer<typeof practitionerRoleErrorCodeSchema>

export const apiConflictSchema = z.object({
  currentStatus: z.enum([
    'accepted',
    'acknowledged',
    'cancelled',
    'closed',
    'dispensed',
    'dispensing-started',
    'draft',
    'empty',
    'generation-failed',
    'in-progress',
    'issued',
    'missing',
    'paid',
    'reported',
    'signed',
    'superseded',
    'withdrawn',
    'returned',
  ]).optional(),
  currentVersion: z.string().regex(/^\d+$/).optional(),
  expectedVersion: z.string().regex(/^\d+$/).optional(),
  owner: z.enum([
    'clinical-document',
    'laboratory-report',
    'laboratory-request',
    'laboratory-request-draft',
    'imaging-report',
    'imaging-request',
    'imaging-request-draft',
    'examination-report',
    'examination-request',
    'examination-request-draft',
    'pathology-report',
    'pathology-request',
    'pathology-request-draft',
    'prescription',
    'prescription-draft',
  ]),
  resource: z.string().regex(/^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,128}$/),
}).strict()

export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    conflict: apiConflictSchema.optional(),
    correlationId: correlationIdSchema.optional(),
    details: z.record(z.string(), z.unknown()).optional(),
    message: z.string().min(1),
    reason: z.string().min(1).max(64).optional(),
    /** 事中临床质控拒绝详情：CLINICAL_QUALITY_RED_LINE 不可越权，CLINICAL_QUALITY_ALERT 可附 Clinical Override 重提。 */
    clinicalQuality: clinicalQualityCheckSchema.optional(),
  }),
})

const fhirExpectedVersionsSchema = z.record(
  z.string().regex(/^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}$/),
  z.string().regex(/^\d+$/),
)

export const patientSummarySchema = z.object({
  address: z.string().optional(),
  birthDate: z.string().optional(),
  gender: z.string().optional(),
  id: z.string().min(1),
  identifier: z.string(),
  name: z.string(),
  synthetic: z.literal(true),
  versionId: z.string().regex(/^\d+$/),
})

export const clinicalPresentationSchema = z.object({
  chiefComplaint: z.string().min(1),
  summary: z.string().min(1),
  vitalSigns: z.object({
    bloodPressure: z.object({
      diastolicMmHg: z.number().positive(),
      systolicMmHg: z.number().positive(),
    }).strict(),
    heightCm: z.number().finite().min(30).max(260).optional(),
    oxygenSaturationPct: z.number().min(0).max(100),
    pulseBpm: z.number().positive(),
    respirationBpm: z.number().positive(),
    temperatureC: z.number(),
    weightKg: z.number().finite().min(1).max(400).optional(),
  }).strict(),
}).strict()

const paginationShape = {
  page: z.number().int().positive(),
  pageSize: z.number().int().positive().max(100),
  total: z.number().int().nonnegative(),
}

export const sessionContextSchema = z.object({
  actor: z.object({
    actorId: z.string().min(1),
    actorKind: z.enum(['human', 'agent']).optional(),
    epoch: z.string().min(1),
    locationId: z.string().min(1).optional(),
    organizationId: z.string().min(1).optional(),
    practitionerId: z.string().min(1).optional(),
    practitionerRoleId: z.string().min(1).optional(),
    roleCode: roleCodeSchema,
    scenarioRunId: z.string().min(1),
    workspaceId: z.string().min(1),
  }),
  availableRoles: z.array(z.object({
    code: roleCodeSchema,
    id: z.string().min(1),
    locationId: z.string().min(1),
    locationName: z.string().min(1).optional(),
    organizationId: z.string().min(1),
    practitionerId: z.string().min(1),
    practitionerName: z.string().min(1),
  })),
  demoProfile: demoProfileIdSchema.optional(),
  enabledModules: z.array(contractModuleIdSchema).optional(),
  user: z.object({
    email: z.email(),
    id: z.string().min(1),
    name: z.string().min(1),
  }),
  worldMode: worldModeSchema.optional(),
})

export const sessionContextResponseSchema = sessionContextSchema.extend({
  worldMode: worldModeSchema,
})

export const resetScenarioRequestSchema = z.object({
  clearPatientLibrary: z.boolean().default(false),
}).strict()

export const scenarioHandoffsSchema = z.array(z.strictObject({
  stage: z.enum(['registration', 'triage', 'doctor', 'payment', 'unknown', 'declined', 'diagnostics', 'blocked', 'finished', 'ended']),
  count: z.int().positive(),
}))

export const scenarioStateSchema = z.object({
  handoffs: scenarioHandoffsSchema.optional(),
  clinicalReview: z.record(z.string(), z.unknown()).nullable(),
  epoch: z.string().min(1),
  initialStateHash: z.string().min(1),
  kind: z.enum(['candidate', 'density', 'golden']),
  scenarioId: z.string().min(1),
  scenarioRunId: z.string().min(1),
  seed: z.number().int(),
  status: z.enum(['active', 'closed', 'completed']),
  virtualTime: z.string().min(1),
  workspaceId: z.string().min(1),
})

const commandEffectSchema = z.object({
  kind: z.enum(['created', 'updated']),
  reference: z.string().min(1),
  versionId: z.string().min(1),
})

export const commandReceiptLookupSchema = z.object({
  agentGrantId: z.uuid().optional(),
  delegatedSessionId: z.string().min(1).optional(),
  delegatingActorId: z.string().min(1).optional(),
  idempotencyKey: z.string().min(8).max(128),
  operationId: z.string().min(1).max(128),
  response: z.unknown().optional(),
  status: z.enum(['completed', 'executing']),
}).strict()

export function commandResponseSchema<Schema extends z.ZodType>(data: Schema) {
  return z.object({
    auditId: z.string().min(1),
    clinicalQuality: clinicalQualityReceiptSchema.optional(),
    data,
    effects: z.array(commandEffectSchema),
    requestId: z.string().min(1),
    warnings: z.array(z.string()),
  })
}

export const scenarioCommandResponseSchema = commandResponseSchema(scenarioStateSchema)

const catalogItemSchema = z.object({
  id: z.string().min(1),
  nameEn: z.string().min(1),
  nameZh: z.string().min(1),
  priceFen: z.number().int().nonnegative().optional(),
  version: z.number().int().positive(),
})

const clinicalCatalogBaseShape = {
  diagnoses: z.array(catalogItemSchema.extend({
    code: z.string().min(1),
    referenceConcept: referenceConceptSnapshotSchema.optional(),
    system: z.url(),
  })).default([]),
  laboratory: z.array(catalogItemSchema.extend({
    allowedIndicationCodes: z.array(z.string().min(1)).min(1),
    contraindicatedAllergyCodes: z.array(z.string().min(1)),
    outpatientBilling: outpatientInvestigationPriceSchema.optional(),
    referenceConcept: referenceConceptSnapshotSchema.optional(),
  })),
}

const legacyMedicationCatalogItemSchema = catalogItemSchema.extend({
  safety: medicationSafetyRuleSchema.optional(),
  allowedCombinationIds: z.array(z.string().min(1)),
  allowedDoseTexts: z.array(z.string().min(1)).min(1),
  allowedFrequencyCodes: z.array(z.string().min(1)).min(1),
  allowedRouteCodes: z.array(medicationRouteSchema).min(1),
  defaultDoseText: z.string().min(1),
  defaultFrequencyCode: z.string().min(1),
  defaultRouteCode: medicationRouteSchema,
  dosageForm: z.string().min(1).optional(),
  packageDescription: z.string().min(1).optional(),
  packageInsert: medicationPackageInsertSchema.optional(),
  strength: z.string().min(1).optional(),
  unit: z.string().min(1).optional(),
}).strict()

const prescriptionMedicationCatalogItemSchema = legacyMedicationCatalogItemSchema.extend({
  allowedCourseDays: z.array(z.number().int().positive()).min(1),
  allowedQuantities: z.array(z.number().int().positive()).min(1),
  defaultCourseDays: z.number().int().positive(),
  defaultQuantity: z.number().int().positive(),
}).strict()

export const clinicalCatalogSchema = z.discriminatedUnion('prescriptionConclusionSupported', [
  z.object({
    ...clinicalCatalogBaseShape,
    medications: z.array(legacyMedicationCatalogItemSchema),
    prescriptionConclusionSupported: z.literal(false),
  }),
  z.object({
    ...clinicalCatalogBaseShape,
    medications: z.array(prescriptionMedicationCatalogItemSchema),
    prescriptionConclusionSupported: z.literal(true),
  }),
])

const serviceCatalogValueCodingSchema = z.object({
  code: z.string().min(1),
  display: z.string().min(1),
  system: z.string().url(),
  valueSet: z.string().url(),
  version: z.string().min(1),
}).strict()

export const serviceCatalogSearchSchema = z.object({
  items: z.array(z.object({
    availableScopes: z.array(z.enum(['outpatient', 'inpatient'])).min(1),
    billingUnit: serviceCatalogValueCodingSchema,
    category: serviceCatalogValueCodingSchema,
    chargeDefinition: z.object({
      currency: z.literal('CNY'),
      effectiveOn: z.iso.date(),
      id: z.string().min(1),
      priceFen: z.number().int().nonnegative(),
    }).strict(),
    code: z.string().min(1),
    componentServiceIds: z.array(z.string().min(1)),
    executingDepartmentId: z.string().min(1),
    id: z.string().min(1),
    insuranceCoverage: optCoverage,
    nameEn: z.string().min(1),
    nameZh: z.string().min(1),
    nationalService: z.object({
      code: z.string().min(1),
      display: z.string().min(1),
      id: z.string().min(1),
      system: z.literal('urn:clinmesh:reference:nhc-medical-service'),
      version: z.string().min(1),
    }).strict(),
    reportTemplate: z.string().min(1),
    requestCatalogItemIds: z.array(z.string().min(1)),
    tatMinutes: z.number().int().nonnegative(),
    version: z.number().int().positive(),
  }).strict()),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive().max(100),
  total: z.number().int().nonnegative(),
}).strict()

export const orderHospitalServiceRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    clinicalOverride: clinicalOverrideInputSchema.optional(),
  }).strict(),
}).strict()

export const orderHospitalServiceResponseSchema = commandResponseSchema(z.object({
  chargeDefinitionId: z.string().min(1),
  chargeItemId: z.string().min(1).optional(),
  hospitalServiceId: z.string().min(1),
  nationalServiceId: z.string().min(1),
  serviceRequestId: z.string().min(1),
  serviceRequestVersion: z.string().regex(/^\d+$/),
  status: z.literal('requested'),
  taskId: z.string().min(1),
  taskVersion: z.string().regex(/^\d+$/),
  totalFen: z.number().int().nonnegative(),
}).strict())

export const completeHospitalServiceRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({}).strict(),
}).strict()

export const completeHospitalServiceResponseSchema = commandResponseSchema(z.object({
  chargeItemId: z.string().min(1).optional(),
  serviceRequestId: z.string().min(1),
  serviceRequestVersion: z.string().regex(/^\d+$/),
  status: z.literal('completed'),
  taskId: z.string().min(1),
  taskVersion: z.string().regex(/^\d+$/),
}).strict())

export const diagnosisRoleSchema = z.enum(['primary', 'secondary'])

export const investigationGenerationCapabilitySchema = z.discriminatedUnion('supported', [
  z.object({
    source: z.enum(['investigation-agent', 'synthea-exact', 'case-truth-exact']),
    supported: z.literal(true),
  }).strict(),
  z.object({
    reason: z.enum([
      'agent-unavailable',
      'exact-incompatible',
      'metadata-incomplete',
      'no-case-source',
    ]),
    supported: z.literal(false),
  }).strict(),
])

const laboratoryServiceResultDefinitionSchema = z.object({
  adultReferenceRules: z.array(referenceLaboratoryAdultRuleSchema).min(1).max(3).optional(),
  allowedValues: z.array(z.union([
    z.boolean(),
    z.string().min(1).max(256),
    investigationCodeableValueSchema,
  ]))
    .min(1)
    .max(64)
    .optional(),
  alternateCodings: z.array(laboratoryAlternateCodingSchema).max(4).default([]),
  criticalMaximum: z.number().finite().optional(),
  criticalMinimum: z.number().finite().optional(),
  healthyStrategy: z.enum(['uniform', 'fixed-normal']).optional(),
  precision: z.number().int().min(0).max(4).optional(),
  referenceConcept: referenceConceptSnapshotSchema,
  referenceRange: z.object({
    high: z.number().finite().optional(),
    low: z.number().finite().optional(),
    text: z.string().min(1).max(500),
  }).strict(),
  unit: z.object({
    code: z.string().min(1).max(128),
    display: z.string().min(1).max(128),
    system: z.literal('http://unitsofmeasure.org'),
  }).strict().optional(),
  valueType: z.enum(['boolean', 'codeable', 'quantity', 'string']),
}).strict().superRefine((result, context) => {
  const quantitative = result.valueType === 'quantity'
  if (quantitative !== (result.unit !== undefined)) {
    context.addIssue({
      code: 'custom',
      message: 'Only a quantitative Laboratory Service result has a UCUM unit',
      path: ['unit'],
    })
  }
  if (!quantitative && (result.criticalMinimum !== undefined || result.criticalMaximum !== undefined)) {
    context.addIssue({
      code: 'custom',
      message: 'Only a quantitative Laboratory Service result can define critical bounds',
      path: [result.criticalMinimum !== undefined ? 'criticalMinimum' : 'criticalMaximum'],
    })
  }
  if (
    result.criticalMinimum !== undefined
    && result.criticalMaximum !== undefined
    && result.criticalMinimum >= result.criticalMaximum
  ) {
    context.addIssue({
      code: 'custom',
      message: 'Laboratory Service critical minimum must be less than critical maximum',
      path: ['criticalMinimum'],
    })
  }
  if (quantitative && (result.criticalMinimum !== undefined || result.criticalMaximum !== undefined)) {
    const lowBounds = [
      result.referenceRange.low,
      ...(result.adultReferenceRules?.map(rule => rule.low) ?? []),
    ].filter((value): value is number => value !== undefined)
    const highBounds = [
      result.referenceRange.high,
      ...(result.adultReferenceRules?.map(rule => rule.high) ?? []),
    ].filter((value): value is number => value !== undefined)
    if (
      result.criticalMinimum !== undefined
      && (lowBounds.some(low => result.criticalMinimum! > low)
        || highBounds.some(high => result.criticalMinimum! >= high))
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Laboratory Service critical minimum must not exceed normal reference bounds',
        path: ['criticalMinimum'],
      })
    }
    if (
      result.criticalMaximum !== undefined
      && (highBounds.some(high => result.criticalMaximum! < high)
        || lowBounds.some(low => result.criticalMaximum! <= low))
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Laboratory Service critical maximum must not be below normal reference bounds',
        path: ['criticalMaximum'],
      })
    }
  }
  if (quantitative && result.adultReferenceRules === undefined
    && result.referenceRange.low === undefined && result.referenceRange.high === undefined) {
    context.addIssue({
      code: 'custom',
      message: 'A quantitative Laboratory Service result requires a numeric reference boundary',
      path: ['referenceRange'],
    })
  }
  if (!quantitative && result.allowedValues === undefined
    && !(result.healthyStrategy === 'fixed-normal'
      && result.adultReferenceRules !== undefined)) {
    context.addIssue({
      code: 'custom',
      message: 'A qualitative Laboratory Service result requires allowed values',
      path: ['allowedValues'],
    })
  }
  if (result.allowedValues !== undefined) {
    const valuesMatchType = result.allowedValues.every((value) => {
      if (result.valueType === 'boolean') return typeof value === 'boolean'
      if (result.valueType === 'string') return typeof value === 'string'
      if (result.valueType === 'codeable') return typeof value === 'object'
      return false
    })
    if (!valuesMatchType) {
      context.addIssue({
        code: 'custom',
        message: 'Laboratory Service allowed values must match the result value type',
        path: ['allowedValues'],
      })
    }
  }
})

export const laboratorySpecimenContainerCodeSchema = z.enum([
  'edta-k2-purple',
  'sst-yellow',
  'citrate-blue',
  'esr-black',
  'sterile-urine',
  'mixed-specimen',
  'custom-specimen',
])

export const laboratorySpecimenCapColorSchema = z.enum([
  'purple',
  'yellow',
  'blue',
  'black',
  'amber',
  'neutral',
])

export const laboratorySpecimenContainerSchema = z.object({
  capColor: laboratorySpecimenCapColorSchema,
  code: laboratorySpecimenContainerCodeSchema,
  collectionRequirementEn: z.string().min(1).max(240),
  collectionRequirementZh: z.string().min(1).max(240),
  containerNameEn: z.string().min(1).max(120),
  containerNameZh: z.string().min(1).max(120),
  mergeable: z.boolean(),
  specimenCategoryEn: z.string().min(1).max(120),
  specimenCategoryZh: z.string().min(1).max(120),
}).strict()

export const inpatientLaboratoryCategorySchema = z.enum([
  'hematology-coagulation',
  'biochemistry',
  'cardiac-metabolic',
  'urinalysis-infection',
  'endocrine-tumor',
  'preop-routine',
])

export const laboratoryServiceSnapshotSchema = z.object({
  insuranceCoverage: optCoverage,
  outpatientBilling: outpatientInvestigationPriceSchema.optional(),
  allowedIndicationCodes: z.array(z.string().min(1).max(64)).min(1),
  componentServiceIds: z.array(z.string().min(1).max(512)),
  doctorOrderable: z.boolean(),
  executingDepartmentId: z.string().min(1).max(128),
  id: z.string().min(1).max(512),
  localCode: z.string().min(1).max(128),
  nameEn: z.string().min(1).max(1_000).optional(),
  nameZh: z.string().min(1).max(1_000),
  priceFen: z.number().int().nonnegative(),
  publicationPolicyVersion: z.string().min(1).max(128).optional(),
  referenceConcept: referenceConceptSnapshotSchema,
  referenceReleaseId: z.string().min(1).max(256),
  reportDefinition: z.object({
    conclusionTemplate: z.string().min(1).max(1_000),
    results: z.array(laboratoryServiceResultDefinitionSchema).min(1).max(128),
  }).strict().superRefine((report, context) => {
    const ids = report.results.map(result => result.referenceConcept.id)
    if (new Set(ids).size === ids.length) return
    context.addIssue({
      code: 'custom',
      message: 'Laboratory Service report result concepts must be unique',
      path: ['results'],
    })
  }),
  specimen: z.object({
    code: z.string().min(1).max(128),
    display: z.string().min(1).max(1_000),
    system: z.string().url().optional(),
    version: z.string().min(1).max(128).optional(),
  }).strict(),
  specimenContainer: laboratorySpecimenContainerSchema.optional(),
  sourceDataset: z.object({
    datasetId: z.literal('laboratory-cn'),
    releaseId: z.string().min(1).max(256),
  }).strict().optional(),
  standardStatus: z.object({
    effectiveOn: z.literal('2026-11-01'),
    mode: z.enum(['effective', 'future-standard-preview']),
    standard: z.literal('WS/T 886-2026'),
  }).strict().optional(),
  serviceKind: z.literal('laboratory'),
  tatMinutes: z.number().int().nonnegative(),
  version: z.number().int().positive(),
}).strict()

export const laboratoryServiceCandidateSchema = z.object({
  adultApplicability: z.object({
    minimumAgeYears: z.literal(18),
    patientSexes: z.array(z.enum(['female', 'male', 'other', 'unknown'])).min(1).max(4),
  }).strict().nullable(),
  concept: referenceConceptSchema,
  definition: referenceLaboratoryDefinitionSchema,
  error: z.object({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(1_000),
  }).strict().nullable(),
  memberCount: z.number().int().nonnegative(),
  publishedServiceId: z.string().min(1).max(512).nullable(),
  referenceSources: z.array(z.object({
    sourceLocation: z.string().min(1).max(1_000),
    sourceStandard: z.string().min(1).max(1_000),
    sourceType: z.enum(['national-standard', 'project-curated']),
    sourceVersion: z.string().min(1).max(256),
  }).strict()).max(20),
  sourceDataset: z.object({
    datasetId: referenceLaboratorySourceDatasetSchema,
    releaseId: z.string().min(1).max(256),
  }).strict(),
  specimen: z.string().min(1).max(1_000).nullable(),
  standardStatus: laboratoryServiceSnapshotSchema.shape.standardStatus.unwrap().nullable(),
  status: z.enum(['failed', 'published', 'publishing', 'unconfigured']),
  version: z.number().int().nonnegative(),
}).strict()

export const laboratoryServiceCandidateSearchInputSchema = z.object({
  page: z.number().int().positive().default(1),
  pageSize: z.number().int().positive().max(50).default(20),
  panelOnly: z.boolean().default(false),
  query: z.string().trim().min(2).max(100).optional(),
  sourceDataset: referenceLaboratorySourceDatasetSchema.default('laboratory-cn'),
}).strict()

export const laboratoryServiceCandidateSearchSchema = z.object({
  items: z.array(laboratoryServiceCandidateSchema),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive().max(50),
  referenceReleaseId: z.string().min(1).max(256),
  total: z.number().int().nonnegative(),
}).strict()

export const laboratoryServicePublicationJobSchema = z.object({
  conceptIds: z.array(referenceDataItemIdSchema).min(1).max(50),
  createdAt: z.iso.datetime({ offset: true }),
  error: z.object({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(1_000),
  }).strict().nullable(),
  finishedAt: z.iso.datetime({ offset: true }).nullable(),
  jobId: z.string().min(1).max(128),
  publishedServiceIds: z.array(z.string().min(1).max(512)),
  referenceReleaseId: z.string().min(1).max(256),
  startedAt: z.iso.datetime({ offset: true }).nullable(),
  status: z.enum(['failed', 'queued', 'running', 'succeeded']),
  updatedAt: z.iso.datetime({ offset: true }),
  workspaceId: z.string().min(1),
}).strict()

export const publishLaboratoryServicesRequestSchema = z.object({
  input: z.object({
    entries: z.array(z.object({
      conceptId: referenceDataItemIdSchema,
      expectedVersion: z.number().int().nonnegative(),
      insuranceCoverage: optCoverage,
    }).strict()).min(1).max(50),
  }).strict(),
}).strict()

export const publishLaboratoryServicesResponseSchema = commandResponseSchema(
  laboratoryServicePublicationJobSchema,
)

export const caseLaboratoryCatalogSearchSchema = z.object({
  items: z.array(laboratoryServiceSnapshotSchema.safeExtend({
    doctorOrderable: z.literal(true),
  }).strict()),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive().max(50),
  total: z.number().int().nonnegative(),
}).strict()

export const diagnosisVerificationStatusSchema = z.enum(['unconfirmed', 'provisional', 'confirmed', 'refuted'])
export type DiagnosisVerificationStatus = z.infer<typeof diagnosisVerificationStatusSchema>

export const clinicalDocumentFieldSchema = z.enum([
  'chiefComplaint', 'historyOfPresentIllness', 'priorMedicalHistory', 'familyHistory', 'allergyHistory',
  'menstrualHistory', 'obstetricHistory',
  'physicalExamination', 'auxiliaryExamination', 'assessment', 'disposition', 'followUp',
])

export const diagnosisEvidenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('section'), compositionId: z.uuid(), field: clinicalDocumentFieldSchema }),
  z.strictObject({ kind: z.literal('external'), documentId: z.uuid(), version: z.int().positive(), factId: z.uuid() }),
  z.strictObject({ kind: z.literal('report'), reportId: z.string().min(1).max(64), version: z.string().regex(/^[1-9]\d*$/) }),
])
export type DiagnosisEvidence = z.infer<typeof diagnosisEvidenceSchema>

export const diagnosisDraftEntrySchema = z.object({
  evidence: z.array(diagnosisEvidenceSchema).max(32).optional(),
  verificationStatus: diagnosisVerificationStatusSchema.optional(),
  catalogItemId: z.string().min(1),
  note: z.string().trim().min(1).max(500).optional(),
  referenceConcept: referenceConceptSnapshotSchema.optional(),
  role: diagnosisRoleSchema,
}).strict()

export const diagnosisDraftContentSchema = z.object({
  entries: z.array(diagnosisDraftEntrySchema).min(1).max(8),
}).strict()

export const saveDiagnosisDraftRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    entries: z.array(diagnosisDraftEntrySchema.omit({ referenceConcept: true })).max(8),
    expectedDraftVersion: z.number().int().nonnegative(),
  }).strict(),
}).strict()

export const diagnosisDraftResponseSchema = commandResponseSchema(z.object({
  draftVersion: z.number().int().positive(),
}).strict())

export const confirmDiagnosisRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedDraftVersion: z.number().int().positive(),
  }).strict(),
}).strict()

export const diagnosisConfirmationEntrySchema = diagnosisDraftEntrySchema.extend({
  code: z.string().min(1),
  conditionId: z.string().min(1),
  conditionVersion: z.string().regex(/^\d+$/),
  display: z.string().min(1),
  system: z.url(),
}).strict()

export const diagnosisConfirmationSchema = z.object({
  confirmedAt: z.iso.datetime({ offset: true }),
  confirmedByDisplay: z.string().min(1).optional(),
  entries: z.array(diagnosisConfirmationEntrySchema).min(1).max(8),
  id: z.string().min(1),
  provenanceId: z.string().min(1),
  revisionNumber: z.number().int().positive().default(1),
  supersedesConfirmationId: z.string().min(1).optional(),
}).strict()

export const confirmDiagnosisResponseSchema = commandResponseSchema(z.object({
  confirmation: diagnosisConfirmationSchema,
  diagnosisVersion: z.number().int().positive(),
  encounterId: z.string().min(1),
  encounterVersion: z.string().regex(/^\d+$/),
}).strict())

export const diagnosisStateSchema = z.object({
  confirmation: diagnosisConfirmationSchema.optional(),
  history: z.array(diagnosisConfirmationSchema).optional(),
  draft: diagnosisDraftContentSchema.optional(),
  draftVersion: z.number().int().positive(),
}).strict()

export const prescriptionDraftItemSchema = z.object({
  catalogItemId: z.string().min(1),
  courseDays: z.number().int().min(1).max(30),
  doseText: z.string().trim().min(1).max(120),
  frequencyCode: z.string().trim().min(1).max(32),
  instructions: z.string().trim().min(1).max(500).optional(),
  referenceProduct: referenceMedicationCatalogItemSchema.optional(),
  quantity: z.number().int().min(1).max(1_000),
  routeCode: medicationRouteSchema,
}).strict()

export const outpatientOrderPrerequisiteCodeSchema = z.enum([
  'CLINICAL_DOCUMENT_UNSIGNED',
  'DIAGNOSIS_UNCONFIRMED',
])
export type OutpatientOrderPrerequisiteCode = z.infer<typeof outpatientOrderPrerequisiteCodeSchema>

export const prescriptionConflictReasonSchema = z.enum([
  'PRESCRIPTION_ENCOUNTER_NOT_ACTIVE',
  'PRESCRIPTION_NO_MEDICATION_RECORDED',
  'PRESCRIPTION_DRAFT_STALE',
  'PRESCRIPTION_ALLERGY_CONFLICT',
  'PRESCRIPTION_DIAGNOSIS_UNCONFIRMED',
  'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED',
  'PRESCRIPTION_DOSAGE_NOT_ALLOWED',
  'PRESCRIPTION_ROUTE_NOT_ALLOWED',
  'PRESCRIPTION_COMBINATION_NOT_ALLOWED',
])
export type PrescriptionConflictReason = z.infer<typeof prescriptionConflictReasonSchema>

export const prescriptionCategorySchema = z.enum([
  'western-or-patent',
  'external',
  'herbal-decoction',
])
export type PrescriptionCategory = z.infer<typeof prescriptionCategorySchema>

/** `PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED` 错误 `details`：全部适应证不符的药品目录项。 */
export const prescriptionDiagnosisNotAllowedDetailsSchema = z.object({
  medicationCatalogItemIds: z.array(z.string().min(1)).min(1).max(32),
})

export const prescriptionDraftContentSchema = z.object({
  items: z.array(prescriptionDraftItemSchema).min(1).max(32),
}).strict()

export const savePrescriptionDraftRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedDraftVersion: z.number().int().nonnegative(),
    items: z.array(prescriptionDraftItemSchema.omit({ referenceProduct: true })).min(1).max(32),
  }).strict(),
}).strict()

export const deletePrescriptionDraftRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedDraftVersion: z.number().int().positive(),
  }).strict(),
}).strict()

export const prescriptionDraftResponseSchema = commandResponseSchema(z.object({
  draftVersion: z.number().int().positive(),
}).strict())

export const issuedPrescriptionItemSchema = prescriptionDraftItemSchema.extend({
  display: z.string().min(1),
  medicationRequestId: z.string().min(1),
  medicationRequestVersion: z.string().regex(/^\d+$/),
  packageDescription: z.string().min(1).optional(),
  strength: z.string().min(1).optional(),
  unit: z.string().min(1).optional(),
}).strict()

export const prescriptionWithdrawalSchema = z.object({
  id: z.string().min(1),
  prescriptionId: z.string().min(1),
  version: z.number().int().positive(),
  withdrawnAt: z.iso.datetime({ offset: true }),
  withdrawnByActorId: z.string().min(1),
  withdrawnByPractitionerRoleId: z.string().min(1),
}).strict()

export const issuedPrescriptionSchema = z.object({
  authoredAt: z.iso.datetime({ offset: true }),
  authoredByName: z.string().min(1).optional(),
  authoredByPractitionerRoleId: z.string().min(1),
  batchId: z.string().min(1).optional(),
  batchSequence: z.number().int().positive().optional(),
  batchTotal: z.number().int().positive().optional(),
  category: prescriptionCategorySchema.optional(),
  id: z.string().min(1),
  items: z.array(issuedPrescriptionItemSchema).min(1).max(8),
  number: z.string().min(1),
  status: z.enum(['dispensed', 'paid', 'signed', 'withdrawn', 'returned']),
  version: z.number().int().positive(),
  withdrawal: prescriptionWithdrawalSchema.optional(),
}).strict()

const completedCasePrescriptionSchema = issuedPrescriptionSchema.extend({
  withdrawalSupported: z.boolean().default(false),
}).strict()

export const issuePrescriptionRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    clinicalOverride: clinicalOverrideInputSchema.optional(),
    expectedDraftVersion: z.number().int().positive(),
  }).strict(),
}).strict()

export const issuePrescriptionResponseSchema = commandResponseSchema(z.object({
  draftVersion: z.number().int().positive(),
  prescriptions: z.array(issuedPrescriptionSchema).min(1),
}).strict())

export const noMedicationConclusionWithdrawalSchema = z.object({
  conclusionId: z.string().min(1),
  id: z.string().min(1),
  version: z.number().int().positive(),
  withdrawnAt: z.iso.datetime({ offset: true }),
  withdrawnByActorId: z.string().min(1),
  withdrawnByPractitionerRoleId: z.string().min(1),
}).strict()

export const noMedicationConclusionSchema = z.object({
  authoredAt: z.iso.datetime({ offset: true }),
  authoredByActorId: z.string().min(1),
  authoredByPractitionerRoleId: z.string().min(1),
  id: z.string().min(1),
  version: z.number().int().positive(),
  withdrawal: noMedicationConclusionWithdrawalSchema.optional(),
}).strict()

export const confirmNoMedicationRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedDraftVersion: z.number().int().nonnegative(),
  }).strict(),
}).strict()

export const confirmNoMedicationResponseSchema = commandResponseSchema(z.object({
  draftVersion: z.number().int().positive(),
  noMedication: noMedicationConclusionSchema,
}).strict())

export const returnPrescriptionRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedPrescriptionVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).max(2000),
  }).strict(),
}).strict()

export const returnPrescriptionResponseSchema = commandResponseSchema(z.object({
  prescriptionId: z.string().min(1),
  prescriptionVersion: z.number().int().positive(),
  reviewId: z.string().min(1),
  status: z.literal('returned'),
}).strict())

export const withdrawNoMedicationRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    conclusionId: z.string().min(1),
    expectedConclusionVersion: z.number().int().positive(),
  }).strict(),
}).strict()

export const withdrawNoMedicationResponseSchema = commandResponseSchema(z.object({
  conclusionId: z.string().min(1),
  conclusionVersion: z.number().int().positive(),
  status: z.literal('withdrawn'),
  withdrawal: noMedicationConclusionWithdrawalSchema,
}).strict())

export const withdrawPrescriptionRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedPrescriptionVersion: z.number().int().positive(),
  }).strict(),
}).strict()

export const withdrawPrescriptionResponseSchema = commandResponseSchema(z.object({
  medicationRequests: z.array(z.object({
    id: z.string().min(1),
    version: z.string().regex(/^\d+$/),
  }).strict()).min(1),
  prescriptionId: z.string().min(1),
  prescriptionVersion: z.number().int().positive(),
  status: z.literal('withdrawn'),
  withdrawal: prescriptionWithdrawalSchema,
}).strict())

export const medicationConclusionStateSchema = z.object({
  draft: prescriptionDraftContentSchema.optional(),
  draftVersion: z.number().int().positive(),
  noMedication: noMedicationConclusionSchema.optional(),
  noMedicationHistory: z.array(noMedicationConclusionSchema).optional(),
  prescriptions: z.array(issuedPrescriptionSchema).optional(),
  prescriptionHistory: z.array(issuedPrescriptionSchema).optional(),
}).strict()

export const registrationCatalogSchema = z.object({
  departments: z.array(catalogItemSchema),
  locations: z.array(catalogItemSchema),
  virtualDate: z.iso.date(),
  visitTypes: z.array(catalogItemSchema),
})

export const patientSearchSchema = z.object({
  items: z.array(patientSummarySchema),
  ...paginationShape,
})

export const createPatientResponseSchema = commandResponseSchema(z.object({
  patient: patientSummarySchema,
}))

export const registrationIntakeSourceSchema = z.enum([
  'registrar',
  'direct-intake',
  'external-sync',
  'return-window',
])

export const directIntakeSourceSchema = z.enum([
  'direct-intake',
  'external-sync',
  'return-window',
])

export const directIntakeInitialStatusSchema = z.enum([
  'awaiting-doctor',
  'first-visit',
])

export const directIntakeInputSchema = z.object({
  departmentId: z.string().min(1),
  initialStatus: directIntakeInitialStatusSchema.default('awaiting-doctor'),
  intakeSource: directIntakeSourceSchema.default('direct-intake'),
  locationId: z.string().min(1),
  patientId: z.string().min(1),
  targetPractitionerRoleId: z.string().min(1).optional(),
  visitDate: z.iso.date().optional(),
  visitTypeId: z.string().min(1).optional(),
}).strict()

export const directIntakeRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: directIntakeInputSchema,
}).strict()

export const directIntakeResponseSchema = commandResponseSchema(z.object({
  accountId: z.string().min(1),
  caseId: z.string().min(1),
  consultationVersion: z.number().int().positive(),
  doctorTaskId: z.string().min(1),
  doctorTaskVersion: z.string().regex(/^\d+$/),
  encounterId: z.string().min(1),
  encounterVersion: z.string().regex(/^\d+$/),
  initialTaskId: z.string().min(1),
  intakeSource: directIntakeSourceSchema,
  patientId: z.string().min(1),
  registrationId: z.string().min(1),
  registrationNumber: z.string().min(1),
  responsiblePractitionerRoleId: z.string().min(1),
  status: directIntakeInitialStatusSchema,
}).strict())

export const registrationResponseSchema = commandResponseSchema(z.object({
  accountId: z.string().min(1),
  chargeItemId: z.string().min(1).optional(),
  encounterId: z.string().min(1),
  intakeSource: registrationIntakeSourceSchema.optional(),
  patientId: z.string().min(1),
  queueTaskId: z.string().min(1),
  registrationId: z.string().min(1),
  status: z.literal('awaiting-triage'),
  totalFen: z.number().int().nonnegative(),
}))

export const registrationStatusSchema = z.enum([
  'registered',
  'triaged',
  'in-progress',
  'completed',
  'cancelled',
])

export const registrationQueueSchema = z.object({
  items: z.array(z.object({
    arrivedAt: z.string().min(1),
    caseId: z.string().min(1),
    encounterId: z.string().min(1),
    encounterVersion: z.string().regex(/^\d+$/),
    patient: patientSummarySchema,
    registrationId: z.string().min(1),
    registrationNumber: z.string().min(1),
    registrationStatus: registrationStatusSchema,
    status: z.string().min(1),
    taskId: z.string().min(1),
    taskVersion: z.string().regex(/^\d+$/),
  })),
  ...paginationShape,
})

export const triageQueueSchema = z.object({
  items: z.array(z.object({
    arrivedAt: z.string().min(1),
    caseId: z.string().min(1),
    department: z.object({
      id: z.string().min(1),
      nameEn: z.string().min(1),
      nameZh: z.string().min(1),
    }),
    encounterId: z.string().min(1),
    encounterVersion: z.string().regex(/^\d+$/),
    location: z.object({
      id: z.string().min(1),
      nameEn: z.string().min(1),
      nameZh: z.string().min(1),
    }),
    patient: patientSummarySchema,
    registrationNumber: z.string().min(1),
    riskFlags: z.array(z.object({
      code: z.string().min(1),
      display: z.string().min(1),
    })),
    status: z.string().min(1),
    taskId: z.string().min(1),
    taskVersion: z.string().regex(/^\d+$/),
    triage: z.object({
      acuityCode: z.string().min(1),
      bloodPressure: z.object({
        diastolicMmHg: z.number(),
        systolicMmHg: z.number(),
      }),
      chiefComplaint: z.string().min(1),
      heightCm: z.number().finite().min(30).max(260).optional(),
      oxygenSaturationPct: z.number(),
      pulseBpm: z.number(),
      recordedAt: z.string().min(1),
      respirationBpm: z.number(),
      temperatureC: z.number(),
      weightKg: z.number().finite().min(1).max(400).optional(),
    }).optional(),
    visitType: z.object({
      id: z.string().min(1),
      nameEn: z.string().min(1),
      nameZh: z.string().min(1),
    }),
  }).loose()),
  ...paginationShape,
})

export const triageResponseSchema = commandResponseSchema(z.object({
  doctorTaskId: z.string().min(1),
  encounterId: z.string().min(1),
  encounterVersion: z.string().min(1),
  observationId: z.string().min(1),
  status: z.literal('awaiting-doctor'),
}))

const triageSummarySchema = z.object({
  acuityCode: z.string().min(1),
  chiefComplaint: z.string().min(1),
  temperatureC: z.number(),
})

const triageVitalSummarySchema = triageSummarySchema.extend({
  recordedAt: z.iso.datetime({ offset: true }).optional(),
  bloodPressure: z.object({
    diastolicMmHg: z.number(),
    systolicMmHg: z.number(),
  }),
  heightCm: z.number().finite().min(30).max(260).optional(),
  oxygenSaturationPct: z.number(),
  pulseBpm: z.number(),
  respirationBpm: z.number(),
  weightKg: z.number().finite().min(1).max(400).optional(),
})

export const doctorQueueViewSchema = z.enum(['active', 'waiting', 'testing', 'reports-ready'])
export type DoctorQueueView = z.infer<typeof doctorQueueViewSchema>

export const doctorQueueStatusSchema = z.enum([
  'awaiting-doctor',
  'awaiting-report',
  'awaiting-revisit',
  'first-visit',
  'revisit-draft',
])
export type DoctorQueueStatus = z.infer<typeof doctorQueueStatusSchema>

const activeDoctorStatuses = ['first-visit', 'awaiting-report', 'revisit-draft'] as const
export const doctorQueueViewStatusGroups: Record<DoctorQueueView, readonly DoctorQueueStatus[]> = {
  active: activeDoctorStatuses,
  testing: activeDoctorStatuses,
  'reports-ready': activeDoctorStatuses,
  waiting: ['awaiting-doctor', 'awaiting-revisit'],
}

export const patientPayerTypeSchema = z.enum(['social-insurance', 'self-pay'])
export type PatientPayerType = z.infer<typeof patientPayerTypeSchema>

export const doctorQueueItemSchema = z.object({
  previsitProgress: z.strictObject({ rounds: z.int().nonnegative(), handedOff: z.boolean() }).optional(),
  investigationProgress: z.enum(['awaiting-payment', 'in-progress', 'partial-reports', 'reports-ready']).optional(),
  arrivedAt: z.iso.datetime({ offset: true }).optional(),
  caseId: z.string().min(1),
  department: z.object({
    id: z.string().min(1),
    code: z.string().min(1),
    name: z.string().min(1),
  }).optional(),
  registrationNumber: z.string().min(1).nullable(),
  diagnosticReportId: z.string().min(1).optional(),
  encounterId: z.string().min(1),
  encounterVersion: z.string().regex(/^\d+$/),
  patient: patientSummarySchema,
  payerType: patientPayerTypeSchema.optional(),
  presentation: clinicalPresentationSchema.nullable(),
  status: doctorQueueStatusSchema,
  taskId: z.string().min(1),
  taskVersion: z.string().regex(/^\d+$/),
  triage: triageSummarySchema.optional(),
}).loose()

export const doctorQueueSchema = z.object({
  items: z.array(doctorQueueItemSchema),
  ...paginationShape,
})

export const doctorCompletedCaseSummarySchema = z.object({
  caseId: z.string().min(1),
  completedAt: z.iso.datetime({ offset: true }),
  encounterId: z.string().min(1),
  encounterVersion: z.string().regex(/^\d+$/),
  patient: patientSummarySchema,
  primaryDiagnosis: diagnosisConfirmationEntrySchema.extend({
    catalogItemId: diagnosisConfirmationEntrySchema.shape.catalogItemId.optional(),
  }).strict().optional(),
}).strict()

export const doctorCompletedCaseListSchema = z.object({
  items: z.array(doctorCompletedCaseSummarySchema),
  ...paginationShape,
}).strict()

export const coreEncounterCompletionItemCodeSchema = z.enum([
  'primary-diagnosis-confirmed',
  'clinical-document-signed',
  'required-reports-acknowledged',
  'medication-conclusion-recorded',
  'no-pending-drafts',
  'disposition-complete',
  'follow-up-complete',
])

export const encounterCompletionItemCodeSchema = z.enum([
  ...coreEncounterCompletionItemCodeSchema.options,
  'no-unsigned-adopted-changeset',
  'structured-directives-acknowledged',
])

export const encounterCompletionTargetSchema = z.enum([
  'examination',
  'diagnosis',
  'clinical-document',
  'imaging',
  'laboratory',
  'pathology',
  'medication-conclusion',
])

export const encounterCompletionItemSchema = z.object({
  code: encounterCompletionItemCodeSchema,
  status: z.enum(['complete', 'incomplete']),
  statusText: z.string().min(1).regex(/[\u3400-\u9fff]/),
  target: encounterCompletionTargetSchema,
}).strict()

const coreEncounterCompletionItemCodes = coreEncounterCompletionItemCodeSchema.options
const encounterCompletionItemCodes = encounterCompletionItemCodeSchema.options

export function outpatientReportStatus(
  report: { diagnosticReportId: string; diagnosticReportVersion: string; acknowledgement?: unknown },
  views: readonly { reportId: string; version: string }[] = [],
) {
  if (report.acknowledgement) return '已复核'
  return views.some(view => view.reportId === report.diagnosticReportId && view.version === report.diagnosticReportVersion)
    ? '已查看待复核' : '待查看'
}

export const encounterCompletionPreviewSchema = z.object({
  canConfirmNoMedication: z.boolean().optional(),
  reports: z.array(z.object({
    reportId: z.string().min(1), version: z.string().regex(/^[1-9]\d*$/),
    name: z.string().min(1), revision: z.number().int().positive(),
    status: z.enum(['待查看', '已查看待复核', '已复核']),
  }).strict()).optional(),
  canComplete: z.boolean(),
  encounterId: z.string().min(1),
  encounterVersion: z.string().regex(/^\d+$/),
  items: z.array(encounterCompletionItemSchema)
    .min(coreEncounterCompletionItemCodes.length)
    .max(encounterCompletionItemCodes.length)
    .superRefine((items, context) => {
      const codes = new Set<string>()
      for (const item of items) {
        if (codes.has(item.code)) {
          context.addIssue({
            code: 'custom',
            message: `Duplicate Encounter completion condition: ${item.code}`,
          })
        }
        codes.add(item.code)
      }
      for (const code of coreEncounterCompletionItemCodes) {
        if (!codes.has(code)) {
          context.addIssue({
            code: 'custom',
            message: `Missing Encounter completion condition: ${code}`,
          })
        }
      }
    }),
}).strict()

export const completeEncounterRequestSchema = z.object({
  expectedVersions: z.record(
    z.string().regex(/^Encounter\/[A-Za-z0-9.-]{1,64}$/),
    z.string().regex(/^\d+$/),
  ).refine(versions => Object.keys(versions).length === 1, {
    message: 'Exactly one Encounter expected version is required',
  }),
  input: z.object({ clinicalOverride: clinicalOverrideInputSchema.optional() }).strict(),
}).strict()

export const encounterCompletionResponseSchema = commandResponseSchema(z.object({
  completedAt: z.iso.datetime({ offset: true }),
  encounterId: z.string().min(1),
  encounterVersion: z.string().regex(/^\d+$/),
  status: z.literal('completed'),
}).strict())

export const priorFactSchema = z.object({
  clinicalStatus: z.string(),
  code: z.string(),
  display: z.string(),
  id: z.string().min(1),
  recordedDate: z.string().optional(),
})

export const allergyWarningSchema = z.object({
  code: z.string().min(1),
  display: z.string().min(1),
}).strict()

export const consultationTurnSchema = z.object({
  assistantGrantId: z.uuid().optional(),
  actorId: z.string().min(1).nullable().default(null),
  practitionerId: z.string().min(1).nullable().default(null),
  id: z.string().min(1),
  kind: z.enum(['text', 'report-card']),
  messageText: z.string().min(1),
  personaRevision: z.number().int().positive().nullable(),
  recordedAt: z.string().min(1),
  reportReference: z.string().min(1).nullable(),
  sequence: z.number().int().positive(),
  source: z.enum([
    'doctor-typed',
    'patient-agent',
    'persona-opening',
    'report-card',
    'legacy-question-answer',
    'patient-channel',
    'patient-in-person',
    'asr-import',
    'external-sync',
  ]),
  speaker: z.enum(['doctor', 'patient']),
}).strict()

export const consultationReplyErrorCodeSchema = z.enum([
  'AI_AUTH_FAILED', 'AI_REQUEST_FAILED', 'AI_REQUEST_TOO_LARGE', 'AI_RESPONSE_INVALID',
  'AI_RESPONSE_TOO_LARGE', 'AI_TIMEOUT', 'CONSULTATION_REPLY_UNAVAILABLE', 'CONSULTATION_REPLY_UNKNOWN',
  'CONSULTATION_CASE_NOT_FOUND', 'CONSULTATION_PERSONA_OUTDATED',
  'LLM_PROVIDER_UNCONFIGURED',
  'MODEL_CONTROL_BLOCKED',
])

export const consultationReplyAttemptSchema = z.object({
  doctorTurnId: z.string().min(1),
  status: z.enum(['executing', 'succeeded', 'failed', 'unknown', 'blocked']),
  startedAt: z.iso.datetime(),
  deadlineAt: z.iso.datetime(),
  errorCode: consultationReplyErrorCodeSchema.optional(),
}).strict()

export const sendConsultationMessageResponseSchema = commandResponseSchema(z.object({
  caseId: z.string().min(1),
  consultationVersion: z.number().int().positive(),
  doctorTurn: consultationTurnSchema,
  patientTurn: consultationTurnSchema,
}).strict())

export const consultationQuestionResponseSchema = commandResponseSchema(z.union([
  sendConsultationMessageResponseSchema.shape.data,
  z.strictObject({ caseId: z.string().min(1), consultationVersion: z.int().positive(),
    doctorTurn: consultationTurnSchema, pending: z.literal(true) }),
]))

export const retryConsultationReplyResponseSchema = commandResponseSchema(z.object({
  caseId: z.string().min(1),
  consultationVersion: z.number().int().positive(),
  patientTurn: consultationTurnSchema,
}).strict())

export const clinicalVisitKindSchema = z.enum(['unknown', 'initial', 'follow-up'])
export const clinicalHistoryRequirementsSchema = z.object({
  policyVersion: z.string().min(1),
  requiredFields: z.array(z.enum(['menstrualHistory', 'obstetricHistory'])).max(2),
  reason: z.enum(['non-female', 'under-ten', 'under-twelve', 'general-outpatient', 'specialty-initial', 'specialty-follow-up', 'context-incomplete']),
  showByDefault: z.boolean(),
  visitKind: clinicalVisitKindSchema,
}).strict()
export type ClinicalHistoryRequirements = z.infer<typeof clinicalHistoryRequirementsSchema>
export type ClinicalVisitKind = z.infer<typeof clinicalVisitKindSchema>

export const confirmClinicalVisitKindRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    visitKind: z.enum(['initial', 'follow-up']),
    reason: z.string().trim().min(2).max(500),
  }).strict(),
}).strict()
export const confirmClinicalVisitKindResponseSchema = commandResponseSchema(z.object({
  caseId: z.string().min(1),
  encounterId: z.string().min(1),
  encounterVersion: z.string().regex(/^\d+$/),
}).strict())

const deferredSectionSchema = z.string().trim().max(4_000).refine(value => value.length !== 1)

export const clinicalDocumentContentSchema = z.object({
  allergyHistory: z.string().trim().max(4_000).optional(),
  assessment: z.string().trim().min(2).max(4_000),
  auxiliaryExamination: z.string().trim().min(2).max(4_000).optional(),
  chiefComplaint: z.string().trim().min(2).max(1_000),
  disposition: deferredSectionSchema,
  familyHistory: z.string().trim().max(4_000).optional(),
  followUp: deferredSectionSchema,
  historyOfPresentIllness: z.string().trim().min(2).max(5_000),
  menstrualHistory: z.string().trim().max(4_000).optional(),
  obstetricHistory: z.string().trim().max(4_000).optional(),
  physicalExamination: z.string().trim().min(2).max(4_000),
  priorMedicalHistory: z.string().trim().min(2).max(4_000).optional(),
}).strict()

// 草稿与签署分别校验：草稿可不完整，正式文书保持原有必填合同。
export const clinicalDocumentDraftContentSchema = clinicalDocumentContentSchema.extend({
  allergyHistory: z.string().max(4_000).optional(),
  assessment: z.string().max(4_000),
  auxiliaryExamination: z.string().max(4_000).optional(),
  chiefComplaint: z.string().max(1_000),
  disposition: z.string().max(4_000),
  familyHistory: z.string().max(4_000).optional(),
  followUp: z.string().max(4_000),
  historyOfPresentIllness: z.string().max(5_000),
  menstrualHistory: z.string().max(4_000).optional(),
  obstetricHistory: z.string().max(4_000).optional(),
  physicalExamination: z.string().max(4_000),
  priorMedicalHistory: z.string().max(4_000).optional(),
})

export const consultationHistorySourceSchema = z.object({
  sourceTurnId: z.string().min(1).max(128),
  quote: z.string().trim().min(2).max(2_000),
}).strict()

export const clinicalDocumentAgentFactSchema = z.object({
  field: clinicalDocumentFieldSchema,
  text: z.string().trim().min(1).max(5_000),
  sources: z.array(consultationHistorySourceSchema).max(12),
}).strict()

export const clinicalDocumentQualityEvidenceSchema = z.object({
  id: z.string().min(1).max(256),
  kind: z.enum(['document', 'patient', 'doctor', 'report', 'clinical']),
  label: z.string().min(1).max(256),
  text: z.string().min(1).max(20_000),
  field: clinicalDocumentFieldSchema.optional(),
  recordedAt: z.string().optional(),
  reference: z.string().max(512).optional(),
}).strict()

const clinicalDocumentQualityExplanationSchema = z.object({
  impact: z.string().trim().min(1).max(1_000),
  suggestion: z.string().trim().min(1).max(1_000),
}).strict()

export const clinicalDocumentQualityIssueSchema = z.object({
  id: z.string().min(1).max(128),
  kind: z.enum(['missing-field', 'omission', 'inconsistency', 'agent-source']),
  field: clinicalDocumentFieldSchema,
  classification: z.enum(['needs-completion', 'needs-verification']),
  message: z.string().trim().min(1).max(2_000),
  explanation: clinicalDocumentQualityExplanationSchema.optional(),
  basis: z.object({ label: z.string().min(1).max(1_000), kind: z.enum(['official', 'project']),
    url: z.url().optional(), locator: z.string().max(256).optional() }).strict(),
  evidence: z.array(clinicalDocumentQualityEvidenceSchema).max(24),
  relatedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(['open', 'retained']),
  review: z.object({ actorId: z.string().min(1), reviewedAt: z.string().min(1), reason: z.string().max(1_000).optional() }).strict().optional(),
}).strict()

export const clinicalDocumentQualityControlStateSchema = z.object({
  caseId: z.string().min(1), encounterId: z.string().min(1),
  draftVersion: z.number().int().nonnegative(),
  documentFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  inputFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  clientId: z.string().min(1).max(128).optional(),
  clientRevision: z.number().int().nonnegative().optional(),
  generation: z.number().int().nonnegative(),
  stale: z.boolean(),
  status: z.enum(['idle', 'pending', 'ready', 'failed', 'incomplete', 'unavailable']),
  issues: z.array(clinicalDocumentQualityIssueSchema).max(64),
  notices: z.array(z.string().min(1).max(2_000)).max(12),
  checkedAt: z.string().optional(),
  errorCode: z.enum(['MODEL_UNAVAILABLE', 'MODEL_AUTH_FAILED', 'MODEL_TIMEOUT', 'AI_RESPONSE_INVALID', 'WORKFLOW_CONFLICT', 'INPUT_TOO_LARGE']).optional(),
  failure: z.object({
    stage: z.enum(['generation', 'verification']),
    reason: z.enum(['invalid-json', 'invalid-shape', 'invalid-source', 'invalid-coverage', 'invalid-scope',
      'authentication', 'timeout', 'input-limit', 'transport', 'unavailable']),
  }).strict().optional(),
}).strict()

export const checkClinicalDocumentQualityRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedDraftVersion: z.number().int().nonnegative(),
    document: clinicalDocumentDraftContentSchema.optional(),
    clientId: z.string().min(1).max(128).optional(),
    clientRevision: z.number().int().nonnegative().optional(),
    refresh: z.boolean().optional(),
  }).strict().superRefine((input, context) => {
    const candidateParts = [input.document, input.clientId, input.clientRevision].filter(value => value !== undefined).length
    if (candidateParts !== 0 && candidateParts !== 3) {
      context.addIssue({ code: 'custom', path: ['document'], message: 'Unsaved checks require a document, client identity and revision together' })
    }
  }),
}).strict()
export const clinicalDocumentQualityControlResponseSchema = commandResponseSchema(clinicalDocumentQualityControlStateSchema)
export const retainClinicalDocumentQualityIssueRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({ issueId: z.string().min(1).max(128), expectedInputFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    clientId: z.string().min(1).max(128).optional(), reason: z.string().trim().max(1_000).optional() }).strict(),
}).strict()

export type ClinicalDocumentQualityControlState = z.infer<typeof clinicalDocumentQualityControlStateSchema>
export type ClinicalDocumentQualityIssue = z.infer<typeof clinicalDocumentQualityIssueSchema>
export type ClinicalDocumentQualityEvidence = z.infer<typeof clinicalDocumentQualityEvidenceSchema>

export const clinicalDocumentQualityGenerationSchema = z.object({
  issues: z.array(z.object({
    kind: z.enum(['missing-field', 'omission', 'inconsistency']), field: clinicalDocumentFieldSchema,
    message: z.string().trim().min(1).max(2_000),
    explanation: clinicalDocumentQualityExplanationSchema,
    documentQuote: z.string().min(1).max(5_000).optional(),
    sourceQuotes: z.array(z.object({ evidenceId: z.string().min(1).max(256),
      quote: z.string().min(1).max(20_000) }).strict()).max(8),
  }).strict()).max(32),
  agentFactChecks: z.array(z.object({ id: z.string().min(1).max(256), supported: z.boolean() }).strict()).max(64),
}).strict()

export const saveClinicalDocumentDraftRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    document: clinicalDocumentDraftContentSchema,
    expectedDraftVersion: z.number().int().nonnegative(),
    agentGenerated: z.boolean().optional(),
    agentFacts: z.array(clinicalDocumentAgentFactSchema).max(64).optional(),
  }).strict(),
}).strict()

export const clinicalDocumentDraftResponseSchema = commandResponseSchema(z.object({
  caseId: z.string().min(1),
  draftVersion: z.number().int().positive(),
}).strict())

export const previewClinicalDocumentSignRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedDraftVersion: z.number().int().positive(),
  }).strict(),
}).strict()

export const clinicalDocumentSignPreviewResponseSchema = commandResponseSchema(z.object({
  qualityControl: clinicalDocumentQualityControlStateSchema.optional(),
  commitToken: z.string().min(1),
  document: z.object({
    content: clinicalDocumentContentSchema,
    version: z.number().int().positive(),
  }).strict(),
  expiresAt: z.string().min(1),
  previewId: z.string().min(1),
}).strict())

export const signClinicalDocumentRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    commitToken: z.string().min(16).max(256),
    previewId: z.string().min(1).max(128),
  }).strict(),
}).strict()

export const cancelClinicalDocumentSignRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({ previewId: z.string().min(1).max(128) }).strict(),
}).strict()

export const cancelClinicalDocumentSignResponseSchema = commandResponseSchema(z.object({
  previewId: z.string().min(1),
}).strict())

const clinicalDocumentRevisionReasonSchema = z.string().trim().min(2).max(500)

export const reviseClinicalDocumentRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.union([
    z.object({
      document: clinicalDocumentContentSchema,
      reason: clinicalDocumentRevisionReasonSchema,
    }).strict(),
    z.object({
      assessment: z.string().trim().min(2).max(4_000),
      plan: z.string().trim().min(2).max(4_000),
      reason: clinicalDocumentRevisionReasonSchema,
    }).strict(),
  ]),
}).strict()

export const clinicalDocumentSignResponseSchema = commandResponseSchema(z.object({
  bundleId: z.string().min(1),
  compositionId: z.string().min(1),
  compositionVersion: z.string().regex(/^\d+$/),
  documentId: z.string().min(1),
  provenanceId: z.string().min(1),
  revisionNumber: z.literal(1),
}).strict())

export const signedClinicalDocumentSchema = z.object({
  originSnapshot: clinicalDocumentOriginSnapshotSchema.optional(),
  bundleId: z.string().min(1),
  compositionId: z.string().min(1),
  compositionVersion: z.string().regex(/^\d+$/),
  content: clinicalDocumentContentSchema,
  documentId: z.string().min(1),
  provenanceId: z.string().min(1),
  revisionNumber: z.number().int().positive(),
  revisionOfCompositionId: z.string().min(1).optional(),
  revisionReason: z.string().min(1).optional(),
  signedAt: z.string().min(1),
}).strict()

const legacyClinicalDocumentContentSchema = z.object({
  assessment: z.string().trim().min(2).max(4_000),
  plan: z.string().trim().min(2).max(4_000),
}).strict()

export const completedCaseClinicalDocumentSchema = signedClinicalDocumentSchema.extend({
  content: z.union([
    clinicalDocumentContentSchema,
    legacyClinicalDocumentContentSchema,
  ]),
  correctionSupported: z.boolean().default(false),
}).strict()

export const clinicalDocumentStateSchema = z.object({
  requiresReportUpdate: z.boolean().optional(),
  draft: clinicalDocumentDraftContentSchema.extend({
    updatedAt: z.string().min(1),
    version: z.number().int().positive(),
  }).strict().optional(),
  signed: z.array(signedClinicalDocumentSchema),
}).strict()

export const laboratoryRequestDraftResponseSchema = commandResponseSchema(z.object({
  caseId: z.string().min(1),
  draftVersion: z.number().int().positive(),
}).strict())

export const laboratoryRequestCatalogItemIdSchema = z.string().min(1).max(512)

export const saveLaboratoryRequestDraftRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    catalogItemId: laboratoryRequestCatalogItemIdSchema,
    expectedDraftVersion: z.number().int().nonnegative(),
    indicationCode: z.string().min(1).max(64),
  }).strict(),
}).strict()

export const deleteLaboratoryRequestDraftRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedDraftVersion: z.number().int().positive(),
  }).strict(),
}).strict()

export const laboratoryRequestStatusSchema = z.enum([
  'issued',
  'accepted',
  'in-progress',
  'generation-failed',
  'reported',
  'acknowledged',
  'cancelled',
])

export const laboratoryResultInterpretationSchema = z.enum(['normal', 'abnormal', 'high', 'low'])

const quantitativeLaboratoryReferenceRangeSchema = z.object({
  high: z.number().finite().optional(),
  low: z.number().finite().optional(),
  text: z.string().min(1),
}).strict().superRefine((range, context) => {
  if (range.low === undefined && range.high === undefined) {
    context.addIssue({
      code: 'custom',
      message: 'A quantitative laboratory reference range must contain a low or high boundary',
    })
  }
  if (range.low !== undefined && range.high !== undefined && range.low > range.high) {
    context.addIssue({
      code: 'custom',
      message: 'Laboratory result reference range low must not exceed high',
    })
  }
})

const laboratoryResultMeasurementShape = {
  code: z.string().min(1),
  critical: z.boolean().optional(),
  display: z.string().min(1),
  interpretation: laboratoryResultInterpretationSchema,
  referenceRange: quantitativeLaboratoryReferenceRangeSchema,
  unit: z.object({
    code: z.string().min(1),
    display: z.string().min(1),
    system: z.literal('http://unitsofmeasure.org'),
  }).strict(),
  value: z.number().finite(),
} as const

function laboratoryInterpretationMatchesRange(result: {
  interpretation: z.infer<typeof laboratoryResultInterpretationSchema>
  referenceRange: { high?: number | undefined; low?: number | undefined }
  value: number
}): boolean {
  if (result.referenceRange.low !== undefined && result.value < result.referenceRange.low) {
    return result.interpretation === 'low'
  }
  if (result.referenceRange.high !== undefined && result.value > result.referenceRange.high) {
    return result.interpretation === 'high'
  }
  return result.interpretation === 'normal'
}

export const laboratoryResultMeasurementSchema = z.object(
  laboratoryResultMeasurementShape,
).strict().refine(laboratoryInterpretationMatchesRange, {
  message: 'Laboratory result interpretation must match its value and reference range',
})

const quantitativeLaboratoryResultSchema = z.object({
  ...laboratoryResultMeasurementShape,
  observationId: z.string().min(1),
}).strict().refine(laboratoryInterpretationMatchesRange, {
  message: 'Laboratory result interpretation must match its value and reference range',
})

const qualitativeLaboratoryResultSchema = z.object({
  code: z.string().min(1),
  display: z.string().min(1),
  interpretation: laboratoryResultInterpretationSchema,
  observationId: z.string().min(1),
  referenceRange: z.object({ text: z.string().min(1) }).strict(),
  value: z.union([
    z.boolean(),
    z.string().min(1),
    investigationCodeableValueSchema,
  ]),
}).strict()

export const laboratoryResultSchema = z.union([
  quantitativeLaboratoryResultSchema,
  qualitativeLaboratoryResultSchema,
])

export const laboratoryReportAcknowledgementSchema = z.object({
  acknowledgedAt: z.string().datetime({ offset: true }),
  acknowledgedBy: z.string().min(1),
  id: z.string().min(1),
}).strict()

interface LaboratoryReportRevisionFields {
  revisionNumber: number
  revisionOfDiagnosticReportId?: string | undefined
  revisionReason?: string | undefined
}

function validateLaboratoryReportRevision(
  report: LaboratoryReportRevisionFields,
  context: z.RefinementCtx,
): void {
  const isRevision = report.revisionNumber > 1
  if (
    isRevision === (report.revisionOfDiagnosticReportId !== undefined)
    && isRevision === (report.revisionReason !== undefined)
  ) return
  context.addIssue({
    code: 'custom',
    message: isRevision
      ? 'A revised laboratory report must identify its source and reason'
      : 'The initial laboratory report cannot identify a revision source',
    path: ['revisionNumber'],
  })
}

interface LaboratoryRequestReportFields {
  report?: { acknowledgement?: unknown } | undefined
  status: z.infer<typeof laboratoryRequestStatusSchema>
}

function validateLaboratoryRequestReport(
  request: LaboratoryRequestReportFields,
  context: z.RefinementCtx,
): void {
  const requiresReport = request.status === 'reported' || request.status === 'acknowledged'
  if (requiresReport !== (request.report !== undefined)) {
    context.addIssue({
      code: 'custom',
      message: requiresReport
        ? 'A reported laboratory request must include its report'
        : 'A laboratory request cannot include a report before it is reported',
      path: ['report'],
    })
    return
  }
  if (request.report === undefined) return
  const requiresAcknowledgement = request.status === 'acknowledged'
  if (requiresAcknowledgement === (request.report.acknowledgement !== undefined)) return
  context.addIssue({
    code: 'custom',
    message: requiresAcknowledgement
      ? 'An acknowledged laboratory request must include its acknowledgement'
      : 'A reported laboratory request cannot include a current acknowledgement',
    path: ['report', 'acknowledgement'],
  })
}

export const signedDiagnosticReportStatusSchema = z.enum(['final', 'amended', 'corrected'])
export type SignedDiagnosticReportStatus = z.infer<typeof signedDiagnosticReportStatusSchema>

export const laboratoryReportSchema = z.object({
  acknowledgement: laboratoryReportAcknowledgementSchema.optional(),
  conclusion: z.string().min(1),
  diagnosticReportId: z.string().min(1),
  diagnosticReportVersion: z.string().regex(/^\d+$/),
  issuedAt: z.string().datetime({ offset: true }),
  revisionNumber: z.number().int().positive(),
  revisionOfDiagnosticReportId: z.string().min(1).optional(),
  revisionReason: z.string().min(1).optional(),
  results: z.array(laboratoryResultSchema).min(1),
  specimenId: z.string().min(1),
  status: signedDiagnosticReportStatusSchema,
}).strict().superRefine(validateLaboratoryReportRevision)

const laboratoryReportCorrectionResultSchema = z.object({
  code: z.string().min(1),
  value: z.number().finite(),
}).strict()

export const correctLaboratoryReportRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    conclusion: z.string().trim().min(2).max(2_000),
    expectedRequestVersion: z.number().int().positive(),
    reason: z.string().trim().min(2).max(500),
    results: z.array(laboratoryReportCorrectionResultSchema).min(1).max(32),
  }).strict().superRefine((input, context) => {
    const codes = new Set(input.results.map(result => result.code))
    if (codes.size === input.results.length) return
    context.addIssue({
      code: 'custom',
      message: 'Laboratory report correction result codes must be unique',
      path: ['results'],
    })
  }),
}).strict()

export const correctLaboratoryReportResponseSchema = commandResponseSchema(z.object({
  diagnosticReportId: z.string().min(1),
  previousDiagnosticReportId: z.string().min(1),
  provenanceId: z.string().min(1),
  requestId: z.string().min(1),
  requestVersion: z.number().int().positive(),
  status: z.literal('reported'),
}).strict())

export const laboratoryRequestSchema = z.object({
  billing: outpatientInvestigationBillingSchema.optional(),
  authoredAt: z.iso.datetime({ offset: true }).optional(),
  catalogItemId: laboratoryRequestCatalogItemIdSchema,
  generationError: z.object({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(1_000),
  }).strict().optional(),
  id: z.string().min(1),
  indicationCode: z.string().min(1),
  laboratoryService: laboratoryServiceSnapshotSchema.optional(),
  previousReports: z.array(laboratoryReportSchema).default([]),
  referenceConcept: referenceConceptSnapshotSchema.optional(),
  report: laboratoryReportSchema.optional(),
  serviceRequestId: z.string().min(1),
  serviceRequestVersion: z.string().regex(/^\d+$/),
  status: laboratoryRequestStatusSchema,
  surgeryExecutionId: z.string().regex(/^[A-Za-z0-9.-]{1,64}$/).optional(),
  taskId: z.string().min(1),
  taskVersion: z.string().regex(/^\d+$/),
  version: z.number().int().positive(),
}).strict().superRefine(validateLaboratoryRequestReport)

const completedCaseLaboratoryResultSchema = z.object({
  code: z.string().min(1),
  critical: z.boolean().optional(),
  display: z.string().min(1),
  interpretation: z.string().min(1).optional(),
  observationId: z.string().min(1),
  referenceRange: z.object({
    text: z.string().min(1),
  }).loose().optional(),
  unit: z.object({
    code: z.string().min(1).optional(),
    display: z.string().min(1),
    system: z.string().url().optional(),
  }).strict().optional(),
  value: z.union([
    z.boolean(),
    z.number().finite(),
    z.string(),
    investigationCodeableValueSchema,
  ]),
}).strict().refine(
  result => result.critical === undefined || typeof result.value === 'number',
  { message: 'Only a quantitative laboratory result can declare a critical flag' },
)

const completedCaseLaboratoryReportSchema = z.object({
  acknowledgement: laboratoryReportAcknowledgementSchema.optional(),
  conclusion: z.string().min(1),
  diagnosticReportId: z.string().min(1),
  diagnosticReportVersion: z.string().regex(/^\d+$/),
  issuedAt: z.string().datetime({ offset: true }),
  revisionNumber: z.number().int().positive(),
  revisionOfDiagnosticReportId: z.string().min(1).optional(),
  revisionReason: z.string().min(1).optional(),
  results: z.array(completedCaseLaboratoryResultSchema).min(1),
  specimenId: z.string().min(1),
  status: signedDiagnosticReportStatusSchema,
}).strict().superRefine(validateLaboratoryReportRevision)

export const completedCaseLaboratoryRequestSchema = z.object({
  billing: outpatientInvestigationBillingSchema.optional(),
  authoredAt: z.iso.datetime({ offset: true }).optional(),
  catalogDisplay: z.string().min(1).optional(),
  catalogItemId: referenceDataItemIdSchema.optional(),
  correctionSupported: z.boolean().default(false),
  id: z.string().min(1),
  indicationCode: z.string().min(1),
  laboratoryService: laboratoryServiceSnapshotSchema.optional(),
  previousReports: z.array(completedCaseLaboratoryReportSchema).default([]),
  referenceConcept: referenceConceptSnapshotSchema.optional(),
  report: completedCaseLaboratoryReportSchema.optional(),
  serviceRequestId: z.string().min(1),
  serviceRequestVersion: z.string().regex(/^\d+$/),
  status: laboratoryRequestStatusSchema,
  taskId: z.string().min(1).optional(),
  taskVersion: z.string().regex(/^\d+$/).optional(),
  version: z.number().int().positive(),
}).strict().superRefine((request, context) => {
  if ((request.taskId === undefined) !== (request.taskVersion === undefined)) {
    context.addIssue({
      code: 'custom',
      message: 'Laboratory task ID and version must be present together',
      path: ['taskId'],
    })
  }
  validateLaboratoryRequestReport(request, context)
})

export const issueLaboratoryRequestRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    clinicalOverride: clinicalOverrideInputSchema.optional(),
    expectedDraftVersion: z.number().int().positive(),
  }).strict(),
}).strict()

export const issueLaboratoryRequestResponseSchema = commandResponseSchema(z.object({
  caseId: z.string().min(1),
  draftVersion: z.number().int().positive(),
  request: laboratoryRequestSchema,
}).strict())

export const cancelLaboratoryRequestRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedRequestVersion: z.number().int().positive(),
    reasonCode: z.literal('no-longer-needed'),
  }).strict(),
}).strict()

export const laboratoryRequestActionResponseSchema = commandResponseSchema(z.object({
  request: laboratoryRequestSchema,
}).strict())

export const retryLaboratoryResultGenerationRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedRequestVersion: z.number().int().positive(),
  }).strict(),
}).strict()

export const laboratoryRequestStateSchema = z.object({
  draft: z.object({
    catalogItemId: laboratoryRequestCatalogItemIdSchema,
    indicationCode: z.string().min(1),
    laboratoryService: laboratoryServiceSnapshotSchema.optional(),
    referenceConcept: referenceConceptSnapshotSchema.optional(),
  }).strict().optional(),
  draftVersion: z.number().int().nonnegative(),
  reportingSupported: z.boolean(),
  requests: z.array(laboratoryRequestSchema),
}).strict()

/** 开立时冻结的放射服务定义：部位、检查方式、执行科室、适用范围与报告结构。 */
export const imagingServiceSnapshotSchema = z.object({
  insuranceCoverage: optCoverage,
  outpatientBilling: outpatientInvestigationPriceSchema.optional(),
  applicability: z.string().min(1),
  bodySite: z.string().min(1),
  code: z.string().min(1).max(64),
  department: z.string().min(1),
  examCode: imagingExamCodeSchema,
  id: z.string().min(1).max(128),
  method: z.string().min(1),
  modality: z.enum(['CT', 'DX']),
  name: z.string().min(1),
  reportSections: z.array(z.enum(['findings', 'impression', 'technique'])).min(1),
  version: z.number().int().positive(),
}).strict()

/** 医生可见的放射服务目录；`available` 由医院启用状态与素材就绪共同决定，与具体病例无关。 */
export const caseImagingServiceCatalogSchema = z.object({
  items: z.array(z.object({
    available: z.boolean(),
    service: imagingServiceSnapshotSchema,
  }).strict()),
}).strict()

/** 检查指征。弹窗确认与草稿保存共用同一值域。 */
export const imagingIndicationSchema = z.string().trim().min(2).max(500)

export const saveImagingRequestDraftRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedDraftVersion: z.number().int().nonnegative(),
    indication: imagingIndicationSchema,
    serviceId: z.string().min(1).max(128),
  }).strict(),
}).strict()

export const deleteImagingRequestDraftRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedDraftVersion: z.number().int().positive(),
  }).strict(),
}).strict()

export const imagingRequestDraftResponseSchema = commandResponseSchema(z.object({
  caseId: z.string().min(1),
  draftVersion: z.number().int().positive(),
}).strict())

/** 放射报告：检查技术、所见、印象和本院检查引用；不含标本与检验数值。 */
export const imagingReportSchema = z.object({
  acknowledgement: laboratoryReportAcknowledgementSchema.optional(),
  diagnosticReportId: z.string().min(1),
  diagnosticReportVersion: z.string().regex(/^\d+$/),
  examinedAt: z.string().datetime({ offset: true }),
  findings: z.string().min(1),
  impression: z.string().min(1),
  issuedAt: z.string().datetime({ offset: true }),
  revisionNumber: z.number().int().positive(),
  revisionOfDiagnosticReportId: z.string().min(1).optional(),
  revisionReason: z.string().min(1).optional(),
  status: signedDiagnosticReportStatusSchema,
  studyId: z.string().min(1),
  technique: z.string().min(1),
}).strict().superRefine(validateLaboratoryReportRevision)

export const imagingRequestSchema = z.object({
  billing: outpatientInvestigationBillingSchema.optional(),
  authoredAt: z.iso.datetime({ offset: true }).optional(),
  generationError: z.object({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(1_000),
  }).strict().optional(),
  id: z.string().min(1),
  indication: imagingIndicationSchema,
  previousReports: z.array(imagingReportSchema).default([]),
  report: imagingReportSchema.optional(),
  service: imagingServiceSnapshotSchema,
  serviceRequestId: z.string().min(1),
  serviceRequestVersion: z.string().regex(/^\d+$/),
  status: laboratoryRequestStatusSchema,
  surgeryExecutionId: z.string().regex(/^[A-Za-z0-9.-]{1,64}$/).optional(),
  taskId: z.string().min(1),
  taskVersion: z.string().regex(/^\d+$/),
  version: z.number().int().positive(),
}).strict()

export const imagingRequestStateSchema = z.object({
  draft: z.object({
    indication: imagingIndicationSchema,
    service: imagingServiceSnapshotSchema,
  }).strict().optional(),
  draftVersion: z.number().int().nonnegative(),
  requests: z.array(imagingRequestSchema),
}).strict()

export const issueImagingRequestRequestSchema = issueLaboratoryRequestRequestSchema
export const cancelImagingRequestRequestSchema = cancelLaboratoryRequestRequestSchema
export const retryImagingRequestRequestSchema = retryLaboratoryResultGenerationRequestSchema

export const issueImagingRequestResponseSchema = commandResponseSchema(z.object({
  caseId: z.string().min(1),
  draftVersion: z.number().int().positive(),
  request: imagingRequestSchema,
}).strict())

export const imagingRequestActionResponseSchema = commandResponseSchema(z.object({
  request: imagingRequestSchema,
}).strict())


/** 管理员更正只能从同一素材已核对发布的报告内容修订中选择，不接受自由改写。 */
export const correctImagingReportRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedRequestVersion: z.number().int().positive(),
    reason: z.string().trim().min(2).max(500),
    reportRevision: z.number().int().positive(),
  }).strict(),
}).strict()

export const correctImagingReportResponseSchema = correctLaboratoryReportResponseSchema

/** 无像素功能检查，使用共享申请状态与纯文本结构化指标。 */
export const examinationExamCodeSchema = z.enum(['ecg-12-lead', 'tte', 'thyroid-neck-ultrasound'])
export const examinationServiceSnapshotSchema = imagingServiceSnapshotSchema.extend({
  examCode: examinationExamCodeSchema,
  modality: z.enum(['ECG', 'US']),
}).strict()
export const examinationReportSchema = z.object({
  acknowledgement: laboratoryReportAcknowledgementSchema.optional(),
  diagnosticReportId: z.string().min(1),
  diagnosticReportVersion: z.string().regex(/^\d+$/),
  examinedAt: z.iso.datetime({ offset: true }),
  issuedAt: z.iso.datetime({ offset: true }),
  findings: z.string().min(1),
  impression: z.string().min(1),
  technique: z.string().min(1),
  revisionNumber: z.number().int().positive(),
  revisionOfDiagnosticReportId: z.string().min(1).optional(),
  revisionReason: z.string().min(1).optional(),
  status: signedDiagnosticReportStatusSchema,
  results: investigationResultContentSchema.shape.results,
}).strict().superRefine(validateLaboratoryReportRevision)
export const examinationRequestSchema = imagingRequestSchema.extend({
  service: examinationServiceSnapshotSchema,
  report: examinationReportSchema.optional(),
  previousReports: z.array(examinationReportSchema).default([]),
}).strict()
export const examinationRequestStateSchema = imagingRequestStateSchema.extend({
  draft: z.object({ indication: imagingIndicationSchema, service: examinationServiceSnapshotSchema }).strict().optional(),
  requests: z.array(examinationRequestSchema),
}).strict()
export const caseExaminationServiceCatalogSchema = z.object({
  items: z.array(z.object({ available: z.boolean(), service: examinationServiceSnapshotSchema }).strict()),
}).strict()
export const issueExaminationRequestResponseSchema = commandResponseSchema(z.object({
  caseId: z.string().min(1), draftVersion: z.number().int().positive(), request: examinationRequestSchema,
}).strict())
export const examinationRequestActionResponseSchema = commandResponseSchema(z.object({ request: examinationRequestSchema }).strict())
export const saveExaminationRequestDraftRequestSchema = saveImagingRequestDraftRequestSchema
export const deleteExaminationRequestDraftRequestSchema = deleteImagingRequestDraftRequestSchema
export const issueExaminationRequestRequestSchema = issueImagingRequestRequestSchema
export const cancelExaminationRequestRequestSchema = cancelImagingRequestRequestSchema
export const retryExaminationRequestRequestSchema = retryImagingRequestRequestSchema
export const examinationRequestDraftResponseSchema = imagingRequestDraftResponseSchema
export const correctExaminationReportRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    conclusion: investigationResultContentSchema.shape.conclusion,
    expectedRequestVersion: z.number().int().positive(),
    reason: z.string().trim().min(2).max(500),
    results: investigationResultContentSchema.shape.results,
  }).strict().superRefine((input, context) => {
    const parsed = investigationResultContentSchema.safeParse({
      conclusion: input.conclusion,
      results: input.results,
    })
    if (parsed.success) return
    for (const issue of parsed.error.issues) {
      context.addIssue({
        code: 'custom',
        message: issue.message,
        path: issue.path,
      })
    }
  }),
}).strict()
export const correctExaminationReportResponseSchema = correctLaboratoryReportResponseSchema
export type ExaminationReport = z.infer<typeof examinationReportSchema>
export type ExaminationRequest = z.infer<typeof examinationRequestSchema>
export type ExaminationServiceSnapshot = z.infer<typeof examinationServiceSnapshotSchema>

/** 开立时冻结的病理会诊服务定义：部位、标本类型、染色、执行科室、适用范围与报告结构。 */
export const pathologyServiceSnapshotSchema = z.object({
  insuranceCoverage: optCoverage,
  outpatientBilling: outpatientInvestigationPriceSchema.optional(),
  applicability: z.string().min(1),
  bodySite: z.string().min(1),
  code: z.string().min(1).max(64),
  department: z.string().min(1),
  examCode: pathologyExamCodeSchema,
  id: z.string().min(1).max(128),
  name: z.string().min(1),
  reportSections: z.array(z.enum(['diagnosis', 'immunohistochemistry', 'microscopy', 'note', 'specimen'])).min(1),
  specimenType: z.string().min(1),
  stain: z.literal('HE'),
  version: z.number().int().positive(),
}).strict()

/**
 * 医生可见的病理会诊服务目录。`available` 由医院启用状态与素材就绪共同决定，与具体病例无关；
 * `sourceProcedures` 是该病例可见来源病史中可送检的既往手术，不依赖隐藏病情或素材占用。
 */
export const casePathologyServiceCatalogSchema = z.object({
  items: z.array(z.object({
    available: z.boolean(),
    service: pathologyServiceSnapshotSchema,
    sourceProcedures: z.array(pathologySourceProcedureSchema),
  }).strict()),
}).strict()

/** 会诊目的。弹窗确认与草稿保存共用同一值域。 */
export const pathologyPurposeSchema = z.string().trim().min(2).max(500)

export const savePathologyRequestDraftRequestSchema = z.object({
  expectedVersions: fhirExpectedVersionsSchema,
  input: z.object({
    expectedDraftVersion: z.number().int().nonnegative(),
    /** 会诊目的。 */
    purpose: pathologyPurposeSchema,
    serviceId: z.string().min(1).max(128),
    /** 送检对应的既往手术：病例可见来源病史中的来源引用。 */
    sourceProcedureReference: z.string().min(1).max(512),
  }).strict(),
}).strict()

export const deletePathologyRequestDraftRequestSchema = deleteImagingRequestDraftRequestSchema

export const pathologyRequestDraftResponseSchema = imagingRequestDraftResponseSchema

/** 病理会诊报告：标本信息、镜下所见、病理诊断、既有免疫组化结果、备注和本院检查引用。 */
export const pathologyReportSchema = z.object({
  acknowledgement: laboratoryReportAcknowledgementSchema.optional(),
  diagnosis: z.string().min(1),
  diagnosticReportId: z.string().min(1),
  diagnosticReportVersion: z.string().regex(/^\d+$/),
  immunohistochemistry: z.string().min(1),
  issuedAt: z.string().datetime({ offset: true }),
  microscopy: z.string().min(1),
  note: z.string().min(1),
  /** 收片登记时间。 */
  receivedAt: z.string().datetime({ offset: true }),
  revisionNumber: z.number().int().positive(),
  revisionOfDiagnosticReportId: z.string().min(1).optional(),
  revisionReason: z.string().min(1).optional(),
  specimen: z.object({
    /** 既往手术名称与日期取自申请所选的来源手术。 */
    procedure: pathologySourceProcedureSchema,
    slideCount: z.number().int().positive(),
    specimenId: z.string().min(1),
    stain: z.literal('HE'),
  }).strict(),
  status: signedDiagnosticReportStatusSchema,
  studyId: z.string().min(1),
}).strict().superRefine(validateLaboratoryReportRevision)

export const pathologyRequestSchema = z.object({
  billing: outpatientInvestigationBillingSchema.optional(),
  authoredAt: z.iso.datetime({ offset: true }).optional(),
  generationError: z.object({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(1_000),
  }).strict().optional(),
  id: z.string().min(1),
  previousReports: z.array(pathologyReportSchema).default([]),
  purpose: pathologyPurposeSchema,
  report: pathologyReportSchema.optional(),
  service: pathologyServiceSnapshotSchema,
  serviceRequestId: z.string().min(1),
  serviceRequestVersion: z.string().regex(/^\d+$/),
  /** 开立时保存的来源手术引用快照。 */
  sourceProcedure: pathologySourceProcedureSchema,
  status: laboratoryRequestStatusSchema,
  taskId: z.string().min(1),
  taskVersion: z.string().regex(/^\d+$/),
  version: z.number().int().positive(),
}).strict()

export const pathologyRequestStateSchema = z.object({
  draft: z.object({
    purpose: pathologyPurposeSchema,
    service: pathologyServiceSnapshotSchema,
    sourceProcedure: pathologySourceProcedureSchema,
  }).strict().optional(),
  draftVersion: z.number().int().nonnegative(),
  requests: z.array(pathologyRequestSchema),
}).strict()

export const issuePathologyRequestRequestSchema = issueLaboratoryRequestRequestSchema
export const cancelPathologyRequestRequestSchema = cancelLaboratoryRequestRequestSchema
export const retryPathologyRequestRequestSchema = retryLaboratoryResultGenerationRequestSchema

export const issuePathologyRequestResponseSchema = commandResponseSchema(z.object({
  caseId: z.string().min(1),
  draftVersion: z.number().int().positive(),
  request: pathologyRequestSchema,
}).strict())

export const pathologyRequestActionResponseSchema = commandResponseSchema(z.object({
  request: pathologyRequestSchema,
}).strict())


/** 管理员更正只能从同一切片素材已核对发布的报告内容修订中选择，不接受自由改写。 */
export const correctPathologyReportRequestSchema = correctImagingReportRequestSchema

export const correctPathologyReportResponseSchema = correctLaboratoryReportResponseSchema

export const doctorCompletedCaseTimelineKindSchema = z.enum([
  'consultation-recorded',
  'clinical-document-signed',
  'clinical-document-revised',
  'laboratory-request-draft-deleted',
  'laboratory-request-issued',
  'laboratory-request-cancelled',
  'laboratory-report-issued',
  'laboratory-report-revised',
  'laboratory-report-acknowledged',
  'imaging-request-draft-deleted',
  'imaging-request-issued',
  'imaging-request-cancelled',
  'imaging-report-issued',
  'imaging-report-revised',
  'imaging-report-acknowledged',
  'examination-request-draft-deleted',
  'examination-request-issued',
  'examination-request-cancelled',
  'examination-report-issued',
  'examination-report-revised',
  'examination-report-acknowledged',
  'pathology-request-draft-deleted',
  'pathology-request-issued',
  'pathology-request-cancelled',
  'pathology-report-issued',
  'pathology-report-revised',
  'pathology-report-acknowledged',
  'diagnosis-confirmed',
  'prescription-draft-deleted',
  'prescription-issued',
  'prescription-withdrawn',
  'no-medication-confirmed',
  'no-medication-withdrawn',
  'encounter-completed',
])

const doctorCompletedCaseTimelineReferenceSchema = z.string().regex(
  /^[A-Za-z][A-Za-z0-9]+\/[A-Za-z0-9.-]+$/,
)

export const doctorCompletedCaseTimelineEventSchema = z.object({
  kind: doctorCompletedCaseTimelineKindSchema,
  occurredAt: z.iso.datetime({ offset: true }),
  reference: doctorCompletedCaseTimelineReferenceSchema,
  relatedReferences: z.array(doctorCompletedCaseTimelineReferenceSchema),
}).strict()

const completedDiagnosisRevisionSchema = diagnosisConfirmationSchema.extend({
  entries: z.array(diagnosisConfirmationEntrySchema.extend({
    catalogItemId: diagnosisConfirmationEntrySchema.shape.catalogItemId.optional(),
  }).strict()).min(1),
}).strict()

export const doctorCompletedCaseDetailSchema = z.object({
  caseId: z.string().min(1),
  clinicalDocuments: z.array(completedCaseClinicalDocumentSchema),
  completedAt: z.iso.datetime({ offset: true }),
  consultation: z.object({
    turns: z.array(consultationTurnSchema),
    version: z.number().int().positive(),
  }).strict().optional(),
  diagnosis: completedDiagnosisRevisionSchema.optional(),
  diagnosisHistory: z.array(completedDiagnosisRevisionSchema).optional(),
  encounter: z.object({
    id: z.string().min(1),
    status: z.literal('completed'),
    versionId: z.string().regex(/^\d+$/),
  }).strict(),
  imagingRequests: z.array(imagingRequestSchema).default([]),
  examinationRequests: z.array(examinationRequestSchema).default([]),
  laboratoryRequests: z.array(completedCaseLaboratoryRequestSchema),
  pathologyRequests: z.array(pathologyRequestSchema).default([]),
  medicationConclusion: z.object({
    noMedication: noMedicationConclusionSchema.optional(),
    noMedicationHistory: z.array(noMedicationConclusionSchema).optional(),
    prescriptions: z.array(completedCasePrescriptionSchema).optional(),
    prescriptionHistory: z.array(completedCasePrescriptionSchema).optional(),
  }).strict().optional(),
  patient: patientSummarySchema,
  timeline: z.array(doctorCompletedCaseTimelineEventSchema),
}).strict()

export const careTeamAccessSchema = z.object({
  canClaim: z.boolean().optional(),
  canWrite: z.boolean(),
  handoffReadonly: z.boolean(),
  readonlyUntil: z.iso.datetime({ offset: true }).optional(),
}).strict()

export type CareTeamAccess = z.infer<typeof careTeamAccessSchema>

export const sameVisitReportViewSchema = z.object({
  reportId: z.string().min(1), version: z.string().regex(/^[1-9]\d*$/),
}).strict()
export const sameVisitReportViewResponseSchema = commandResponseSchema(sameVisitReportViewSchema)

export const doctorCaseDetailSchema = z.object({
  requiresSameVisitReview: z.boolean().optional(),
  timeAdvances: z.array(z.object({
    calibration: z.boolean().optional(),
    minutes: z.number().int().positive(),
    occurredAt: z.iso.datetime({ offset: true }),
    title: z.string().min(1),
  }).strict()).optional(),
  sameVisitReportViews: z.array(sameVisitReportViewSchema).optional(),
  payerType: patientPayerTypeSchema.optional(),
  allergies: z.array(allergyWarningSchema),
  careTeamAccess: careTeamAccessSchema.optional(),
  caseId: z.string().min(1),
  department: z.object({
    id: z.string().min(1),
    code: z.string().min(1),
    name: z.string().min(1),
  }).optional(),
  registrationNumber: z.string().min(1).nullable(),
  clinicalDocument: clinicalDocumentStateSchema.optional(),
  clinicalHistory: clinicalHistoryRequirementsSchema.extend({ classificationEditable: z.boolean() }).optional(),
  qualityControl: clinicalDocumentQualityControlStateSchema.optional(),
  consultation: z.object({
    turns: z.array(consultationTurnSchema),
    version: z.number().int().positive(),
    mode: z.enum(['human-roleplay', 'simulated-agent', 'face-to-face']).optional(),
    awaitingHuman: z.literal(true).optional(),
    replyAttempt: consultationReplyAttemptSchema.optional(),
  }).strict().optional(),
  diagnosis: diagnosisStateSchema.optional(),
  drafts: z.object({
    document: z.object({
      assessment: z.string(),
      composition: fhirResourceSchema,
      medicationRequestIds: z.array(z.string()).optional(),
      plan: z.string(),
      version: z.number().int().positive(),
    }).loose().optional(),
    firstVisit: z.object({
      assessment: z.string(),
      historyOfPresentIllness: z.string(),
      version: z.number().int().positive(),
    }).loose().optional(),
    prescription: z.object({
      id: z.string().min(1),
      items: z.array(z.object({
        doseText: z.string(),
        frequencyCode: z.string(),
        medicationId: z.string().min(1),
        medicationRequestId: z.string().min(1),
        quantity: z.number().int().positive(),
        routeCode: medicationRouteSchema,
        versionId: z.string().regex(/^\d+$/),
      })),
      number: z.string().min(1),
      status: z.string().min(1),
      version: z.number().int().positive(),
    }).loose().optional(),
    revisit: z.object({
      conditionId: z.string().min(1),
      conditionVersion: z.string().regex(/^\d+$/),
      diagnosis: z.object({ code: z.string(), display: z.string() }),
      version: z.number().int().positive(),
    }).loose().optional(),
  }).partial().optional(),
  encounter: z.object({
    id: z.string().min(1),
    status: z.string().optional(),
    versionId: z.string().regex(/^\d+$/),
  }),
  imagingRequests: imagingRequestStateSchema.optional(),
  examinationRequests: examinationRequestStateSchema.optional(),
  laboratoryRequests: laboratoryRequestStateSchema.optional(),
  pathologyRequests: pathologyRequestStateSchema.optional(),
  medicationConclusion: medicationConclusionStateSchema.optional(),
  patient: patientSummarySchema,
  presentation: clinicalPresentationSchema.nullable(),
  priorFacts: z.array(priorFactSchema),
  report: z.object({
    id: z.string().min(1),
    results: z.array(z.object({
      code: z.string(),
      interpretation: z.string().optional(),
      referenceRange: z.string().optional(),
      unit: z.string().optional(),
      value: z.union([z.boolean(), z.number(), z.string()]),
    })),
    status: z.string(),
  }).optional(),
  status: z.string().min(1),
  taskId: z.string().min(1),
  taskVersion: z.string().regex(/^\d+$/),
  triage: triageVitalSummarySchema.optional(),
}).loose()

export const startVisitResponseSchema = commandResponseSchema(z.object({
  encounterVersion: z.string().min(1),
  status: z.enum(['first-visit', 'revisit-draft']),
  taskVersion: z.string().min(1),
}))

export const firstVisitDraftResponseSchema = commandResponseSchema(z.object({
  draftVersion: z.number().int().positive(),
}))

export const laboratoryOrderResponseSchema = commandResponseSchema(z.object({
  chargeItemId: z.string().min(1).optional(),
  encounterId: z.string().min(1),
  encounterVersion: z.string().min(1),
  serviceRequestId: z.string().min(1),
  status: z.enum(['awaiting-lab-payment', 'awaiting-lis']),
  totalFen: z.number().int().nonnegative(),
}))

export const revisitDraftResponseSchema = commandResponseSchema(z.object({
  conditionId: z.string().min(1),
  documentDraftVersion: z.number().int().positive(),
  medicationRequestIds: z.array(z.string().min(1)).min(1),
  prescriptionId: z.string().min(1),
  prescriptionNumber: z.string().min(1),
  prescriptionVersion: z.number().int().positive(),
  revisitDraftVersion: z.number().int().positive(),
}))

export const clinicalSignPreviewResponseSchema = commandResponseSchema(z.object({
  commitToken: z.string().min(1),
  expiresAt: z.string().min(1),
  medicationTotalFen: z.number().int().nonnegative(),
  previewId: z.string().min(1),
  summary: z.object({
    diagnosis: z.object({
      code: z.string(),
      display: z.string(),
    }),
    document: z.object({
      assessment: z.string(),
      plan: z.string(),
    }),
    medications: z.array(z.object({
      medicationId: z.string().min(1),
      medicationRequestId: z.string().min(1),
      nameEn: z.string().min(1),
      nameZh: z.string().min(1),
      quantity: z.number().int().positive(),
      subtotalFen: z.number().int().nonnegative(),
      unitPriceFen: z.number().int().nonnegative(),
    })).min(1),
  }),
}))

export const clinicalSignResponseSchema = commandResponseSchema(z.object({
  bundleId: z.string().min(1),
  chargeItemId: z.string().min(1).optional(),
  compositionId: z.string().min(1),
  encounterId: z.string().min(1),
  encounterVersion: z.string().min(1),
  provenanceId: z.string().min(1),
  status: z.enum(['awaiting-medication-payment', 'awaiting-dispense', 'completed']),
}))

export const clinicalDocumentRevisionResponseSchema = commandResponseSchema(z.object({
  bundleId: z.string().min(1),
  compositionId: z.string().min(1),
  compositionVersion: z.string().regex(/^\d+$/),
  documentId: z.string().min(1),
  provenanceId: z.string().min(1),
  revisionNumber: z.number().int().min(2),
  revisionOfCompositionId: z.string().min(1),
}))

export const billingCategorySchema = z.enum(['laboratory', 'imaging', 'pathology', 'examination', 'medication'])
export type BillingCategory = z.infer<typeof billingCategorySchema>

export const billingQueueSchema = z.object({
  items: z.array(z.object({
    accountId: z.string().min(1),
    amountFen: z.number().int().nonnegative(),
    caseId: z.string().min(1),
    category: billingCategorySchema,
    chargeItemId: z.string().min(1),
    chargeVersion: z.number().int().positive(),
    descriptionEn: z.string().min(1),
    descriptionZh: z.string().min(1),
    encounterId: z.string().min(1),
    requestId: z.string().min(1).optional(),
    sourceReference: z.string().min(1).optional(),
    price: outpatientInvestigationPriceSchema.optional(),
    lines: z.array(z.object({
      descriptionEn: z.string().min(1),
      descriptionZh: z.string().min(1),
      quantity: z.number().int().positive(),
      sourceReference: z.string().min(1),
      subtotalFen: z.number().int().nonnegative(),
      unitPriceFen: z.number().int().nonnegative(),
    })).min(1),
    patient: patientSummarySchema,
    status: z.string().min(1),
  }).loose()),
  ...paginationShape,
})

export const paymentTendersSchema = z.array(z.object({
  amountFen: z.number().int().positive().max(1_000_000_000),
  method: z.enum(['cash', 'bank-card', 'mobile']),
}).strict()).min(1).max(3).refine(
  tenders => new Set(tenders.map(tender => tender.method)).size === tenders.length,
  'Payment methods must be unique',
)

export const paymentSimulatorRuleSchema = z.enum([
  'success', 'decline', 'ambiguous', 'ambiguous-decline', 'ambiguous-pending',
])

// Historical zero-priced receivables remain readable; explicit new tenders stay positive.
export const paymentRecordedTendersSchema = paymentTendersSchema.or(z.tuple([
  z.object({ amountFen: z.literal(0), method: z.literal('cash') }).strict(),
]))

const singlePaymentAttemptSchema = z.object({
  amountFen: z.number().int().nonnegative(),
  chargeItemId: z.string().min(1),
  correlationId: z.string().min(1),
  createdAt: z.string().min(1),
  initialOutcome: z.enum(['ambiguous', 'declined', 'success']),
  outcome: z.enum(['ambiguous', 'declined', 'success']),
  paymentId: z.string().min(1),
  previewId: z.string().min(1),
  resolvedAt: z.string().min(1).nullable(),
  tenders: paymentRecordedTendersSchema,
  version: z.number().int().positive(),
  kind: z.never().optional(),
  allocations: z.never().optional(),
}).strict()

export const paymentAllocationSchema = z.object({
  chargeItemId: z.string().min(1), amountFen: z.number().int().nonnegative(),
}).strict()

const paymentAttemptSchema = z.union([
  singlePaymentAttemptSchema,
  singlePaymentAttemptSchema.omit({ chargeItemId: true, kind: true, allocations: true }).extend({
    kind: z.literal('multi-charge'), chargeItemId: z.never().optional(),
    allocations: z.array(paymentAllocationSchema).min(2).max(20),
  }).strict(),
])

export const billingCaseSchema = z.object({
  accountId: z.string().min(1),
  caseId: z.string().min(1),
  encounterId: z.string().min(1),
  patient: patientSummarySchema,
  charges: z.array(z.object({
    amountFen: z.number().int().nonnegative(),
    category: z.enum(['registration', ...billingCategorySchema.options]),
    chargeItemId: z.string().min(1),
    chargeVersion: z.number().int().positive(),
    descriptionEn: z.string().min(1),
    descriptionZh: z.string().min(1),
    requestId: z.string().min(1).optional(),
    sourceReference: z.string().min(1).optional(),
    price: outpatientInvestigationPriceSchema.optional(),
    paidFen: z.number().int().nonnegative(),
    insuranceFen: z.number().int().nonnegative().default(0),
    remainingFen: z.number().int().nonnegative(),
    status: z.string().min(1),
  })),
  payments: z.array(paymentAttemptSchema).max(100),
  paymentsPagination: z.object(paginationShape),
  paidFen: z.number().int().nonnegative(),
  remainingFen: z.number().int().nonnegative(),
  totalFen: z.number().int().nonnegative(),
})

export const paymentPreviewResponseSchema = commandResponseSchema(z.object({
  allocations: z.array(z.object({
    amountFen: z.number().int().nonnegative(),
    chargeItemId: z.string().min(1),
  })).min(1),
  amountFen: z.number().int().nonnegative(),
  channel: z.literal('synthetic-payment'),
  chargeItemId: z.string().min(1),
  chargeVersion: z.number().int().positive(),
  commitToken: z.string().min(1),
  expectedOutcome: z.enum(['ambiguous', 'declined', 'success']),
  expiresAt: z.string().min(1),
  previewId: z.string().min(1),
  tenders: paymentRecordedTendersSchema.optional(),
  paidFen: z.number().int().nonnegative().optional(),
  remainingFen: z.number().int().nonnegative().optional(),
}))

export const multiChargeItemIdsSchema = z.array(z.string().min(1)).min(2).max(20).refine(
  ids => new Set(ids).size === ids.length, 'Charge items must be unique',
)

export const multiChargePaymentPreviewInputSchema = z.object({
  caseId: z.string().min(1),
  chargeItemIds: multiChargeItemIdsSchema,
  simulatorRule: paymentSimulatorRuleSchema,
  tenders: paymentTendersSchema.optional(),
}).strict()

export const multiChargePaymentPreviewResponseSchema = commandResponseSchema(z.object({
  amountFen: z.number().int().positive(),
  caseId: z.string().min(1),
  patientId: z.string().min(1),
  encounterId: z.string().min(1),
  charges: z.array(billingCaseSchema.shape.charges.element.omit({ price: true, requestId: true, sourceReference: true, status: true }).extend({
    category: billingCategorySchema,
    collectionAmountFen: z.number().int().positive(),
  }).strict()).min(2).max(20),
  channel: z.literal('synthetic-payment'),
  commitToken: z.string().min(1),
  expectedOutcome: z.enum(['ambiguous', 'declined', 'success']),
  expiresAt: z.iso.datetime(),
  previewId: z.string().min(1),
  totalFen: z.number().int().nonnegative(),
  paidFen: z.number().int().nonnegative(),
  insuranceFen: z.number().int().nonnegative(),
  remainingFen: z.number().int().positive(),
  tenders: paymentTendersSchema,
}).strict())

export const paymentResponseSchema = commandResponseSchema(z.object({
  amountFen: z.number().int().nonnegative(),
  outcome: z.enum(['ambiguous', 'declined', 'success']),
  paymentId: z.string().min(1),
  remainingFen: z.number().int().nonnegative().optional(),
  status: z.string().min(1),
}))

export const multiChargePaymentConfirmInputSchema = z.object({ commitToken: z.string().min(16).max(256) }).strict()
export const multiChargePaymentRecoverInputSchema = z.object({ expectedPaymentVersion: z.number().int().positive() }).strict()
export const multiChargePaymentResponseSchema = commandResponseSchema(z.object({
  kind: z.literal('multi-charge'), paymentId: z.string().min(1), version: z.number().int().positive(),
  caseId: z.string().min(1), patientId: z.string().min(1), encounterId: z.string().min(1),
  amountFen: z.number().int().positive(), outcome: z.enum(['ambiguous', 'declined', 'success']), tenders: paymentTendersSchema,
  allocations: z.array(paymentAllocationSchema.extend({
    chargeVersion: z.number().int().positive(), remainingFen: z.number().int().nonnegative(), status: z.string().min(1),
  }).strict()).min(2).max(20),
}).strict())

const inventoryLotSchema = z.object({
  expiresOn: z.iso.date(),
  id: z.string().min(1),
  locationId: z.string().min(1),
  lotNumber: z.string().min(1),
  quantityOnHand: z.number().int().nonnegative(),
  version: z.number().int().positive(),
})

export const pharmacyQueueSchema = z.object({
  items: z.array(z.object({
    allergyWarnings: z.array(allergyWarningSchema),
    authoredBy: z.string().min(1),
    caseId: z.string().min(1),
    encounterId: z.string().min(1),
    encounterStatus: z.string().optional(),
    encounterVersion: z.string().regex(/^\d+$/),
    medications: z.array(z.object({
      doseText: z.string().min(1),
      dispensedQuantity: z.number().int().nonnegative(),
      frequencyCode: z.string().min(1),
      lots: z.array(inventoryLotSchema),
      medicationId: z.string().min(1),
      medicationRequestId: z.string().min(1),
      medicationRequestVersion: z.string().regex(/^\d+$/),
      nameEn: z.string().min(1),
      nameZh: z.string().min(1),
      quantity: z.number().int().positive(),
      remainingQuantity: z.number().int().nonnegative(),
      routeCode: medicationRouteSchema,
      unitPriceFen: z.number().int().nonnegative(),
    })),
    patient: patientSummarySchema,
    batchId: z.string().min(1).optional(),
    batchSequence: z.number().int().positive().optional(),
    batchTotal: z.number().int().positive().optional(),
    prescriptionId: z.string().min(1),
    prescriptionNumber: z.string().min(1),
    prescriptionStatus: z.string().min(1),
    prescriptionVersion: z.number().int().positive(),
    review: z.object({
      note: z.string().min(1),
      reviewId: z.string().min(1),
      reviewedAt: z.string().min(1),
      reviewedBy: z.string().min(1),
    }).optional(),
    status: z.enum(['awaiting-review', 'awaiting-dispense', 'completed', 'partially-dispensed']),
  })),
  ...paginationShape,
})

export const prescriptionReviewResponseSchema = commandResponseSchema(z.object({
  prescriptionId: z.string().min(1),
  prescriptionVersion: z.number().int().positive(),
  reviewId: z.string().min(1),
  status: z.literal('awaiting-dispense'),
}))

export const dispenseResponseSchema = commandResponseSchema(z.object({
  medicationDispenseIds: z.array(z.string().min(1)).min(1),
  prescriptionId: z.string().min(1),
  prescriptionVersion: z.number().int().positive(),
  scenarioStatus: z.enum(['active', 'completed']),
  status: z.enum(['completed', 'partial']),
}))

export type ActorKind = z.infer<typeof actorKindSchema>
export type WorldMode = z.infer<typeof worldModeSchema>
export type RoleCode = z.infer<typeof roleCodeSchema>
export type SystemRoleCode = z.infer<typeof systemRoleCodeSchema>
export type RegistrationIntakeSource = z.infer<typeof registrationIntakeSourceSchema>
export type DirectIntakeSource = z.infer<typeof directIntakeSourceSchema>
export type DirectIntakeInitialStatus = z.infer<typeof directIntakeInitialStatusSchema>
export type DirectIntakeInput = z.infer<typeof directIntakeInputSchema>
export type ImagingServiceSnapshot = z.infer<typeof imagingServiceSnapshotSchema>
export type ImagingRequest = z.infer<typeof imagingRequestSchema>
export type ImagingReport = z.infer<typeof imagingReportSchema>
export type PathologyServiceSnapshot = z.infer<typeof pathologyServiceSnapshotSchema>
export type PathologyRequest = z.infer<typeof pathologyRequestSchema>
export type PathologyReport = z.infer<typeof pathologyReportSchema>
export type ApiConflict = z.infer<typeof apiConflictSchema>
export type SessionContext = z.infer<typeof sessionContextSchema>
export type SessionContextResponse = z.infer<typeof sessionContextResponseSchema>
export type BusinessClockMode = z.infer<typeof businessClockModeSchema>
export type WorkspaceClock = z.infer<typeof workspaceClockSchema>
export type ScenarioState = z.infer<typeof scenarioStateSchema>
export type PatientSummary = z.infer<typeof patientSummarySchema>
export type ClinicalPresentation = z.infer<typeof clinicalPresentationSchema>
export type ClinicalDocumentContent = z.infer<typeof clinicalDocumentContentSchema>
export type CaseLaboratoryCatalogSearch = z.infer<typeof caseLaboratoryCatalogSearchSchema>
export type DiagnosisDraftEntry = z.infer<typeof diagnosisDraftEntrySchema>
export type DiagnosisConfirmation = z.infer<typeof diagnosisConfirmationSchema>
export type DiagnosisState = z.infer<typeof diagnosisStateSchema>
export type PrescriptionDraftItem = z.infer<typeof prescriptionDraftItemSchema>
export type ClinicalCatalog = z.infer<typeof clinicalCatalogSchema>
export type TriageQueueItem = z.infer<typeof triageQueueSchema>['items'][number]
export type DoctorQueueItem = z.infer<typeof doctorQueueItemSchema>
export type DoctorCompletedCaseSummary = z.infer<typeof doctorCompletedCaseSummarySchema>
export type DoctorCompletedCaseList = z.infer<typeof doctorCompletedCaseListSchema>
export type DoctorCompletedCaseDetail = z.infer<typeof doctorCompletedCaseDetailSchema>
export type DoctorCompletedCaseTimelineEvent = z.infer<typeof doctorCompletedCaseTimelineEventSchema>
export type DoctorCaseDetail = z.infer<typeof doctorCaseDetailSchema>
export type EncounterCompletionItem = z.infer<typeof encounterCompletionItemSchema>
export type EncounterCompletionPreview = z.infer<typeof encounterCompletionPreviewSchema>
export type EncounterCompletionTarget = z.infer<typeof encounterCompletionTargetSchema>
export type LaboratoryRequestCatalogItemId = z.infer<typeof laboratoryRequestCatalogItemIdSchema>
export type LaboratoryRequest = z.infer<typeof laboratoryRequestSchema>
export type InvestigationGenerationCapability = z.infer<typeof investigationGenerationCapabilitySchema>
export type LaboratoryServicePublicationJob = z.infer<typeof laboratoryServicePublicationJobSchema>
export type LaboratoryServiceSnapshot = z.infer<typeof laboratoryServiceSnapshotSchema>
export type LaboratorySpecimenContainer = z.infer<typeof laboratorySpecimenContainerSchema>
export type LaboratorySpecimenContainerCode = z.infer<typeof laboratorySpecimenContainerCodeSchema>
export type LaboratorySpecimenCapColor = z.infer<typeof laboratorySpecimenCapColorSchema>
export type InpatientLaboratoryCategory = z.infer<typeof inpatientLaboratoryCategorySchema>
export type LaboratoryReport = z.infer<typeof laboratoryReportSchema>
export type BillingQueueItem = z.infer<typeof billingQueueSchema>['items'][number]
export type PharmacyQueueItem = z.infer<typeof pharmacyQueueSchema>['items'][number]
