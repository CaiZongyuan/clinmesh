import {
  hospitalConfigurationPackSchema,
  safeRelativePosixPathSchema,
  type HospitalConfigurationPack,
} from '@clinmesh/contracts/data-foundation'
import {
  inpatientMaterialReferenceSchema,
  inpatientSurgeryCatalogSchema,
} from '@clinmesh/contracts/inpatient-surgery'
import { catalogInsuranceCoverageSchema } from '@clinmesh/contracts/insurance'
import {
  medicationPackageInsertSchema,
  medicationRouteSchema,
  medicationSafetyRuleSchema,
  outpatientMedicationPackageSchema,
} from '@clinmesh/contracts/medication-safety'
import { z } from 'zod'

export const drgPaymentParameterSetSchema = z.object({
  parameterSetId: z.string().min(1),
  version: z.string().min(1),
  synthetic: z.literal(true).optional(),
  baseRateFen: z.number().int().positive(),
  weightsBp: z.record(z.string().min(1), z.number().int().positive()),
  note: z.string().min(1),
}).strict()

export const hospitalPoliciesSchema = z.object({
  drgPaymentParameters: drgPaymentParameterSetSchema,
  pciDrgPaymentParameters: drgPaymentParameterSetSchema.extend({ synthetic: z.literal(true) }),
  angiographyDrgPaymentParameters: drgPaymentParameterSetSchema.extend({ synthetic: z.literal(true) }),
}).strict()

export const hospitalDepartmentEntrySchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  priceFen: z.number().int().nonnegative(),
  displayOrder: z.number().int().nonnegative(),
  registrationAvailable: z.boolean(),
  type: z.literal('department'),
}).strict()

export const hospitalWardRoomSchema = z.object({
  id: z.string().min(1),
  bedNumbers: z.array(z.number().int().positive()).min(1),
  bedPriceFen: z.number().int().nonnegative(),
}).strict()

export const hospitalWardEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  department: z.string().min(1),
  organizationId: z.string().min(1),
  organizationName: z.string().min(1),
  rooms: z.array(hospitalWardRoomSchema).min(1),
}).strict()

export const hospitalOrganizationConfigSchema = z.object({
  active: z.boolean(),
  businessCode: z.string().min(1),
  displayOrder: z.number().int().nonnegative(),
  status: z.literal('active'),
  type: z.string().min(1),
  departments: z.array(hospitalDepartmentEntrySchema).min(1),
  wards: z.array(hospitalWardEntrySchema).default([]),
}).strict()

export const hospitalDiagnosisEntrySchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  codeSystem: z.string().min(1),
  priceFen: z.number().int().nonnegative().default(0),
}).strict()

export const hospitalInvestigationEntrySchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  allowedIndicationCodes: z.array(z.string().min(1)).optional(),
  assayCv: z.number().positive().optional(),
  available: z.boolean().optional(),
  category: z.enum(['examination', 'imaging', 'laboratory']).optional(),
  componentItemIds: z.array(z.string().min(1)).optional(),
  criticalMaximum: z.number().finite().optional(),
  criticalMinimum: z.number().finite().optional(),
  maximum: z.number().finite().optional(),
  mean: z.number().finite().optional(),
  minimum: z.number().finite().optional(),
  physiologyGeneratorId: z.string().min(1).optional(),
  priceFen: z.number().int().nonnegative(),
  referenceRange: z.string().min(1),
  reportTemplate: z.string().min(1),
  standardDeviation: z.number().positive().optional(),
  tatMinutes: z.number().int().nonnegative(),
  unit: z.string().min(1).optional(),
  valueType: z.enum(['boolean', 'codeable', 'panel', 'quantity', 'string']).optional(),
}).strict()

export const baselineMedicationEntrySchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  priceFen: z.number().int().nonnegative(),
  referenceProductCode: z.string().min(1),
  availableScopes: z.array(z.enum(['outpatient', 'inpatient'])).min(1),
  category: z.string().min(1),
  defaultDose: z.string().min(1),
  defaultFrequency: z.string().min(1),
  defaultRoute: z.string().min(1),
  dosageForm: z.string().min(1),
  insuranceCoverage: catalogInsuranceCoverageSchema,
  drugConcept: z.object({
    code: z.string().min(1),
    conceptId: z.string().min(1),
    display: z.string().min(1),
    kind: z.literal('drug-concept'),
    system: z.literal('urn:clinmesh:reference:drug-concept'),
    version: z.string().min(1),
  }).strict(),
  restriction: z.string().min(1),
  unit: z.string().min(1),
  outpatientPackage: outpatientMedicationPackageSchema.optional(),
  verifiedAt: z.iso.datetime({ offset: true }),
  workflow: z.object({
    allowedCombinationIds: z.array(z.string().min(1)),
    allowedCourseDays: z.array(z.number().int().positive()),
    allowedDiagnosisCodes: z.array(z.string().min(1)),
    allowedDoseTexts: z.array(z.string().min(1)),
    allowedFrequencyCodes: z.array(z.string().min(1)),
    allowedQuantities: z.array(z.number().int().positive()),
    allowedRouteCodes: z.array(medicationRouteSchema),
    defaultCourseDays: z.number().int().positive(),
    defaultQuantity: z.number().int().positive(),
    defaultRouteCode: medicationRouteSchema,
  }).strict(),
}).strict()

export const standardMedicationDefSchema = z.object({
  id: z.string().min(1).optional(),
  suffix: z.string().min(1),
  insertKey: z.string().min(1).optional(),
  name: z.string().min(1),
  pharmacologyClass: z.string().min(1),
  indicationPrefixes: z.array(z.string().min(1)).min(1),
  defaultDoseAmount: z.number().positive(),
  doseBasisAmount: z.number().positive().optional(),
  minimumSingleDose: z.number().positive(),
  maximumSingleDose: z.number().positive(),
  maximumDailyDose: z.number().positive(),
  frequency: z.string().min(1),
  priceFen: z.number().int().nonnegative(),
  unit: z.string().min(1),
  doseUnit: z.enum(['mg', 'g', 'mL', 'IU']),
  dosageForm: z.string().min(1),
  defaultRouteDisplay: z.string().min(1),
  allowedQuantities: z.array(z.number().int().positive()).min(1).default([1]),
  defaultCourseDays: z.number().int().positive().default(1),
  defaultQuantity: z.number().int().positive().default(1),
  packageDescription: z.string().min(1).optional(),
  outpatientPackage: z.object({
    unit: z.string().trim().min(1),
    packSize: z.number().int().positive(),
    priceFen: z.number().int().nonnegative().optional(),
    doseUnitsPerPackage: z.number().int().positive().optional(),
  }).strict().optional(),
  restriction: z.string().min(1).optional(),
  insuranceCoverage: catalogInsuranceCoverageSchema,
}).strict()

export const legacyMedicationRuleSchema = z.object({
  classes: z.array(z.string().min(1)).min(1),
  prefixes: z.array(z.string().min(1)).min(1),
  basis: z.number().positive(),
  minimum: z.number().positive(),
  single: z.number().positive(),
  daily: z.number().positive(),
}).strict()

export const specialSafetyOverrideSchema = medicationSafetyRuleSchema.extend({
  doseBasis: z.object({
    amount: z.number().positive(),
    unit: z.string().min(1),
  }).strict(),
})

export const pciMedicationOverrideSchema = z.object({
  id: z.string().min(1),
  doseBasis: z.object({
    amount: z.number().positive(),
    unit: z.string().min(1),
  }).strict(),
  route: z.string().min(1),
  outpatientPackage: z.object({
    unit: z.string().trim().min(1),
    packSize: z.number().int().positive(),
    priceFen: z.number().int().nonnegative().optional(),
    doseUnitsPerPackage: z.number().int().positive().optional(),
  }).strict().optional(),
  product: z.object({
    id: z.string().min(1),
    system: z.literal('urn:clinmesh:reference:nhsa-medication-product'),
    version: z.string().min(1),
    code: z.string().min(1),
    genericName: z.string().min(1),
    brandName: z.string().nullable(),
    dosageForm: z.string().min(1),
    strength: z.string().min(1),
    packageDescription: z.string().min(1),
    manufacturer: z.string().min(1),
    approvalNumber: z.string().min(1),
  }).strict(),
}).strict()

export const standardMedicationsConfigSchema = z.object({
  defaultManufacturer: z.string().min(1),
  defaultRestriction: z.string().min(1).default('Synthetic formulary rule for simulation only.'),
  defaultPackageTemplate: z.string().min(1).default('10{unit}'),
  idPrefixes: z.array(z.string().min(1)).min(1).default(['medication-']),
  definitions: z.array(standardMedicationDefSchema).min(1),
  legacyRules: z.record(z.string().min(1), legacyMedicationRuleSchema),
  specialSafetyOverrides: z.record(z.string().min(1), specialSafetyOverrideSchema),
  specialRoutes: z.record(
    z.string().min(1),
    z.object({
      defaultRouteCode: medicationRouteSchema,
      allowedRouteCodes: z.array(medicationRouteSchema).min(1),
    }).strict(),
  ),
  pciOverrides: z.record(z.string().min(1), pciMedicationOverrideSchema),
}).strict()

export const hospitalServiceEntrySchema = z.object({
  itemId: z.string().min(1),
  localCode: z.string().min(1),
  name: z.string().min(1),
  nationalServiceCode: z.string().min(1),
  componentServiceIds: z.array(z.string().min(1)).default([]),
  executingDepartmentId: z.string().min(1).default('department-laboratory'),
  insuranceCoverage: catalogInsuranceCoverageSchema,
  priceFen: z.number().int().nonnegative(),
  effectiveOn: z.iso.date().optional(),
  reportTemplate: z.string().min(1),
  requestCatalogItemIds: z.array(z.string().min(1)),
  tatMinutes: z.number().int().nonnegative(),
}).strict()

export const hospitalInventoryLotEntrySchema = z.object({
  itemId: z.string().min(1),
  lotId: z.string().min(1),
  expiresOn: z.iso.date(),
  quantity: z.number().int().positive(),
}).strict()

export const inpatientSurgeryProcedureEntrySchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  display: z.string().min(1),
  category: z.enum(['手术', '介入治疗', '诊断性操作']),
  row: z.number().int().positive(),
  priceFen: z.number().int().nonnegative(),
}).strict()

export const inpatientSurgeryConfigSchema = z.object({
  procedureCodingSystem: z.string().min(1),
  procedureCodingVersion: z.string().min(1),
  procedureReleaseId: z.string().min(1),
  procedureSourceUrl: z.string().url(),
  procedureSourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  procedureUnit: z.string().min(1).default('session'),
  cardiovascularSheetName: z.string().min(1).default('cardiovascular-pricing'),
  procedures: z.array(inpatientSurgeryProcedureEntrySchema).min(1),
  baseMaterials: inpatientSurgeryCatalogSchema.shape.materials,
  cardiovascularMaterialsFile: safeRelativePosixPathSchema.optional(),
}).strict()

export const hospitalCatalogSectionSchema = z.object({
  diagnoses: z.array(hospitalDiagnosisEntrySchema).min(1),
  investigations: z.array(hospitalInvestigationEntrySchema).min(1),
  baselineMedications: z.array(baselineMedicationEntrySchema).min(1),
  standardMedications: standardMedicationsConfigSchema,
  defaultServiceEffectiveOn: z.iso.date().default('2026-08-28'),
  services: z.array(hospitalServiceEntrySchema).min(1),
  inventory: z.array(hospitalInventoryLotEntrySchema),
  inpatientSurgery: inpatientSurgeryConfigSchema,
  medicationPackageInsertsFile: safeRelativePosixPathSchema.optional(),
}).strict()

const rawPackageInsertSchema = medicationPackageInsertSchema.omit({ disclaimer: true })

export const medicationPackageInsertsFileSchema = z.object({
  schemaVersion: z.literal('clinmesh.medication-package-inserts.v1'),
  inserts: z.record(z.string().min(1), rawPackageInsertSchema),
}).strict()

const cvRefShape = inpatientMaterialReferenceSchema.shape

export const cardiovascularMaterialsFileSchema = z.object({
  workbookSha256: cvRefShape.workbookSha256,
  verifiedOn: z.iso.date(),
  sources: z.record(z.string(), cvRefShape.source),
  records: z.array(z.object({
    row: cvRefShape.row,
    priceFen: cvRefShape.priceFen,
    baseSupplyPriceFen: cvRefShape.baseSupplyPriceFen,
    effectiveFrom: cvRefShape.effectiveFrom,
    effectiveThrough: cvRefShape.effectiveThrough,
    original: cvRefShape.original,
  }).strict()).min(1),
}).strict()

export type StructuredHospitalPolicies = z.infer<typeof hospitalPoliciesSchema>
export type StructuredHospitalOrganization = z.infer<typeof hospitalOrganizationConfigSchema>
export type StructuredHospitalCatalogSection = z.infer<typeof hospitalCatalogSectionSchema>
export type CardiovascularMaterialsDocument = z.infer<typeof cardiovascularMaterialsFileSchema>
export type MedicationPackageInsertsDocument = z.infer<typeof medicationPackageInsertsFileSchema>

export interface ValidatedHospitalPack {
  readonly raw: HospitalConfigurationPack
  readonly policies: StructuredHospitalPolicies
  readonly organization: StructuredHospitalOrganization
  readonly catalog: StructuredHospitalCatalogSection
}

export function validateHospitalConfigurationPack(raw: unknown): ValidatedHospitalPack {
  const base = hospitalConfigurationPackSchema.parse(raw)
  const policies = hospitalPoliciesSchema.parse(base.policies)
  const organization = hospitalOrganizationConfigSchema.parse(base.organization)
  const catalog = hospitalCatalogSectionSchema.parse(base.catalog)
  return { raw: base, policies, organization, catalog }
}
