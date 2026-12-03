import { deriveReferenceMedicationRoutes } from '@clinmesh/core/medication-safety'
import {
  medicationPackageInsertSchema,
  medicationRouteSchema,
  medicationSafetyRuleSchema,
  type MedicationRoute,
} from '@clinmesh/contracts/medication-safety'
import { laboratoryServiceSnapshotSchema } from '@clinmesh/contracts/his'
import type { InpatientCatalogMissingField } from '@clinmesh/contracts/inpatient-clinical'
import { z } from 'zod'

export const inpatientMedicationConfigSchema = z.object({
  safety: medicationSafetyRuleSchema.optional(),
  packageInsert: medicationPackageInsertSchema.optional().catch(undefined),
  defaultRouteCode: medicationRouteSchema.optional(),
  allowedRouteCodes: z.array(medicationRouteSchema).min(1).optional(),
  route: z.string().trim().min(1).optional(),
  availableScopes: z.array(z.string()),
  unit: z.string().trim().min(1),
  product: z.object({
    id: z.string().min(1),
    system: z.string().min(1),
    version: z.string().min(1),
    strength: z.string().min(1),
    dosageForm: z.string().min(1),
    packageDescription: z.string().min(1),
  }),
  inpatientDoses: z.array(z.object({ doseText: z.string(), quantity: z.number().int().positive().max(100) })).default([]),
  inpatientDoseBasis: z.object({ amount: z.number().positive(), unit: z.string().trim().min(1) }).optional(),
  inpatientMaxDoseQuantity: z.number().int().positive().max(100).optional(),
  allowedFrequencyCodes: z.array(z.string()),
  allowedCombinationIds: z.array(z.string()),
  allowedDiagnosisCatalogItemIds: z.array(z.string()).default([]),
  inpatientIndications: z.array(z.object({
    id: z.string(),
    system: z.string(),
    version: z.string(),
    code: z.string(),
    sourceLocator: z.string(),
  })).default([]),
  inpatientBillingTrigger: z.literal('dispense'),
})

export function resolveCatalogMedicationRoutes(
  config: {
    allowedRouteCodes?: readonly MedicationRoute[] | undefined
    defaultRouteCode?: MedicationRoute | undefined
    product?: { dosageForm?: string | undefined } | undefined
    route?: string | undefined
  },
  genericName: string,
): { defaultRouteCode: MedicationRoute; allowedRouteCodes: MedicationRoute[] } {
  if (config.defaultRouteCode !== undefined && config.allowedRouteCodes !== undefined && config.allowedRouteCodes.length > 0) {
    return {
      defaultRouteCode: config.defaultRouteCode,
      allowedRouteCodes: config.allowedRouteCodes.includes(config.defaultRouteCode)
        ? [...config.allowedRouteCodes]
        : [config.defaultRouteCode, ...config.allowedRouteCodes],
    }
  }
  return deriveReferenceMedicationRoutes({
    dosageForm: config.product?.dosageForm ?? config.route ?? '',
    genericName,
  })
}

export function inpatientMedicationMissingFields(raw: unknown, priceFen: number): InpatientCatalogMissingField[] {
  const record = z.record(z.string(), z.unknown()).safeParse(raw)
  const config = record.success ? record.data : {}
  const result = inpatientMedicationConfigSchema.safeParse(config)
  const fields = new Set<InpatientCatalogMissingField>()
  if (!result.success) {
    for (const issue of result.error.issues) {
      const key = issue.path[0]
      fields.add(key === 'product'
        ? (issue.path[1] === 'strength' ? 'strength' : 'product')
        : key === 'unit'
          ? 'unit'
          : key === 'availableScopes'
            ? 'inpatient-scope'
            : key === 'allowedFrequencyCodes'
              ? 'frequency'
              : key === 'inpatientBillingTrigger'
                ? 'billing'
                : key === 'allowedCombinationIds'
                  ? 'combination'
                  : key === 'inpatientDoseBasis'
                    ? 'conversion'
                    : key === 'inpatientIndications' || key === 'allowedDiagnosisCatalogItemIds'
                      ? 'indication'
                      : 'dose-limit')
    }
  }
  if (!Number.isSafeInteger(priceFen) || priceFen <= 0) fields.add('price')
  const shape = inpatientMedicationConfigSchema.shape
  const scopes = shape.availableScopes.safeParse(config.availableScopes)
  if (scopes.success && !scopes.data.includes('inpatient')) fields.add('inpatient-scope')
  const doses = shape.inpatientDoses.safeParse(config.inpatientDoses)
  const maximum = shape.inpatientMaxDoseQuantity.safeParse(config.inpatientMaxDoseQuantity)
  if (maximum.success && maximum.data === undefined && doses.success && doses.data.length === 0) fields.add('dose-limit')
  const frequencies = shape.allowedFrequencyCodes.safeParse(config.allowedFrequencyCodes)
  if (frequencies.success && !frequencies.data.some(code => ['QD', 'BID', 'TID', 'QN', 'PRN', 'ONCE'].includes(code))) {
    fields.add('frequency')
  }
  const diagnoses = shape.allowedDiagnosisCatalogItemIds.safeParse(config.allowedDiagnosisCatalogItemIds)
  const indications = shape.inpatientIndications.safeParse(config.inpatientIndications)
  if (
    diagnoses.success
    && indications.success
    && diagnoses.data.length === 0
    && indications.data.length === 0
    && !(result.success && result.data.safety)
  ) {
    fields.add('indication')
  }
  return [...fields]
}

export const inpatientInvestigationBillingSchema = z.object({
  display: z.string().min(1),
  priceFen: z.number().int().positive().safe(),
  currency: z.literal('CNY'),
  trigger: z.literal('execution-completed'),
  source: z.string().min(1),
  availableScopes: z.array(z.string()).refine(value => value.includes('inpatient')),
}).passthrough()

export function inpatientLaboratoryConfiguration(raw: unknown) {
  const record = z.record(z.string(), z.unknown()).safeParse(raw)
  const config = record.success ? record.data : {}
  const service = laboratoryServiceSnapshotSchema.safeParse(config.laboratoryService)
  const billing = inpatientInvestigationBillingSchema.safeParse(config.inpatientInvestigationBilling)
  const scopes = z.array(z.string()).safeParse(config.availableScopes)
  const charge = z.object({
    id: z.string().min(1),
    currency: z.literal('CNY'),
    priceFen: z.number().int().positive().safe(),
  }).passthrough().safeParse(config.chargeDefinition)
  const missingFields: InpatientCatalogMissingField[] = []
  if (!service.success) missingFields.push('laboratory-definition')
  else if (!service.data.doctorOrderable) missingFields.push('not-orderable')
  if (!z.object({ display: z.string().trim().min(1) }).safeParse(config.billingUnit).success) missingFields.push('unit')
  const inpatient = scopes.success && scopes.data.includes('inpatient')
  if (!billing.success && !inpatient) missingFields.push('inpatient-scope')
  if (config.inpatientInvestigationBilling !== undefined && !billing.success) missingFields.push('billing')
  const chargeDefinition = billing.success
    ? billing.data
    : config.inpatientInvestigationBilling === undefined && inpatient && charge.success
      ? charge.data
      : undefined
  const priceFen = chargeDefinition?.priceFen
  if (priceFen === undefined) missingFields.push('price')
  return {
    missingFields,
    ...(service.success ? { service: service.data } : {}),
    ...(chargeDefinition === undefined ? {} : { priceFen, chargeDefinition }),
  }
}
