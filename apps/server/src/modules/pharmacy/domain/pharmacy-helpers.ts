import { createHash } from 'node:crypto'
import { formatShanghaiDateBucket } from '@clinmesh/core/as-of-cutoff'
import { fhirResourceSchema, type FhirResource } from '@clinmesh/contracts/fhir'
import type { ClinicalCatalog, PatientSummary } from '@clinmesh/contracts/his'
import {
  medicationPackageInsertSchema,
  medicationRouteSchema,
  medicationSafetyRuleSchema,
  outpatientMedicationPackageSchema,
  type MedicationRoute,
  type OutpatientMedicationPackage,
} from '@clinmesh/contracts/medication-safety'
import type {
  OrderSetCandidate,
  OrderSetDraftItem,
  OrderSetPatientFacts,
  OrderSetReason,
  OrderSetTemplateItem,
  OrderSetTemplateOption,
} from '@clinmesh/contracts/order-set-templates'
import { scenarioProductMedicationCatalogItemSchema } from '@clinmesh/contracts/scenario'
import {
  orderSetAllergyReason,
  orderSetDisposition,
  screenOrderSetActiveOrder,
  screenOrderSetInFlightInvestigation,
  screenOrderSetRules,
  type OrderSetActiveOrderFact,
  type OrderSetInFlightInvestigationFact,
  type OrderSetScreeningFacts,
} from '@clinmesh/core/order-set-screening'
import { z } from 'zod'

export interface PharmacyCatalogRow {
  code: string
  config_json?: string | undefined
  item_id: string
  name_en: string
  name_zh: string
  price_fen: number
  version: number
}

export interface MedicationRuleSelection {
  catalogItemId: string
  configJson: string | undefined
  courseDays?: number | undefined
  doseText: string
  frequencyCode: string
  nameZh?: string | undefined
  quantity?: number | undefined
  routeCode: MedicationRoute
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalize(entry)]),
  )
}

export function canonicalJsonHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}

export function businessDate(time: string): string {
  return formatShanghaiDateBucket(time)
}

const medicationScopeConfigSchema = z.object({
  availableScopes: z.array(z.string()).optional(),
}).strip()

export function isOutpatientMedicationConfig(rawConfig: unknown): boolean {
  const scope = medicationScopeConfigSchema.safeParse(rawConfig)
  if (!scope.success) return false
  return scope.data.availableScopes === undefined
    || scope.data.availableScopes.includes('outpatient')
}

export const medicationPresentationSchema = z.object({
  outpatientPackage: outpatientMedicationPackageSchema.optional(),
  packageInsert: medicationPackageInsertSchema.optional().catch(undefined),
  product: z.object({
    dosageForm: z.string().trim().min(1).optional(),
    packageDescription: z.string().trim().min(1).optional(),
    strength: z.string().trim().min(1).optional(),
  }).partial().optional(),
  unit: z.string().trim().min(1).nullable().optional(),
}).strip()

export interface ResolvedOutpatientMedicationPackage {
  readonly baseUnit: string | undefined
  readonly doseUnitsPerPackage: number
  readonly explicit: boolean
  readonly outpatientPackage: OutpatientMedicationPackage | undefined
  readonly packSize: number
  readonly priceFen: number
  readonly unit: string | undefined
}

/** 解析药品目录项的门诊整包装计价与扣库换算信息；未配置 outpatientPackage 时回退为按最小单位 1:1 计价发药。 */
export function resolveOutpatientMedicationPackage(
  rawConfig: unknown,
  catalogPriceFen: number,
): ResolvedOutpatientMedicationPackage {
  const presentation = medicationPresentationSchema.safeParse(rawConfig)
  const baseUnit = presentation.success ? (presentation.data.unit ?? undefined) : undefined
  const outpatientPackage = presentation.success ? presentation.data.outpatientPackage : undefined
  if (outpatientPackage !== undefined) {
    return {
      baseUnit,
      doseUnitsPerPackage: outpatientPackage.doseUnitsPerPackage ?? outpatientPackage.packSize,
      explicit: true,
      outpatientPackage,
      packSize: outpatientPackage.packSize,
      priceFen: outpatientPackage.priceFen,
      unit: outpatientPackage.unit,
    }
  }
  return {
    baseUnit,
    doseUnitsPerPackage: 1,
    explicit: false,
    outpatientPackage: undefined,
    packSize: 1,
    priceFen: catalogPriceFen,
    unit: baseUnit,
  }
}

export const prescriptionItemOperationalSnapshotSchema = z.object({
  baseUnit: z.string().trim().min(1).optional(),
  packSize: z.number().int().positive().optional(),
  packageDescription: z.string().trim().min(1).optional(),
  strength: z.string().trim().min(1).optional(),
  unit: z.string().trim().min(1).optional(),
})

export function parseCatalogMedicationPresentation(configJson: string | undefined) {
  const rawConfig = JSON.parse(configJson ?? '{}') as unknown
  const presentation = medicationPresentationSchema.safeParse(rawConfig)
  const baseConfig = z.object({ dose: z.string().trim().min(1).optional() }).safeParse(rawConfig)
  const dose = baseConfig.success ? baseConfig.data.dose : undefined
  const baseUnit = presentation.success ? (presentation.data.unit ?? undefined) : undefined
  const outpatientPackage = presentation.success ? presentation.data.outpatientPackage : undefined
  return {
    baseUnit,
    dosageForm: presentation.success ? presentation.data.product?.dosageForm : undefined,
    outpatientPackage,
    packageDescription: presentation.success ? presentation.data.product?.packageDescription : undefined,
    strength: presentation.success ? (presentation.data.product?.strength ?? dose) : dose,
    unit: outpatientPackage?.unit ?? baseUnit,
  }
}

export const legacyMedicationCatalogConfigSchema = z.object({
  safety: medicationSafetyRuleSchema.optional(),
  outpatientPackage: outpatientMedicationPackageSchema.optional(),
  allowedCombinationIds: z.array(z.string().min(1)),
  allowedDoseTexts: z.array(z.string().min(1)).min(1),
  allowedFrequencyCodes: z.array(z.string().min(1)).min(1),
  allowedRouteCodes: z.array(medicationRouteSchema).min(1).optional(),
  defaultRouteCode: medicationRouteSchema.optional(),
  dose: z.string().min(1),
  frequency: z.string().min(1),
  route: z.string().min(1).optional(),
})

export const prescriptionMedicationCatalogConfigSchema = legacyMedicationCatalogConfigSchema.extend({
  allowedCourseDays: z.array(z.number().int().positive()).min(1),
  allowedDiagnosisCatalogItemIds: z.array(z.string().min(1)),
  allowedQuantities: z.array(z.number().int().positive()).min(1),
  defaultCourseDays: z.number().int().positive(),
  defaultQuantity: z.number().int().positive(),
})

export const recommendationMedicationPresentationSchema = scenarioProductMedicationCatalogItemSchema.pick({
  availableScopes: true,
  drugConcept: true,
  product: true,
  regulatoryVerification: true,
}).partial().strip()

export type DoctorRecommendationMedicationCatalogItem = Omit<Extract<
  ClinicalCatalog,
  { prescriptionConclusionSupported: true }
>['medications'][number], 'packageInsert'> & z.infer<typeof recommendationMedicationPresentationSchema>

export const issuedMedicationRequestSchema = z.object({
  dosageInstruction: z.array(z.object({
    patientInstruction: z.string().trim().min(1).max(500).optional(),
  }).loose()).optional(),
  medication: z.object({
    reference: z.object({
      display: z.string().min(1).optional(),
      reference: z.string().min(1),
    }),
  }),
  requester: z.object({ reference: z.string().regex(/^PractitionerRole\/[A-Za-z0-9._-]+$/) }),
})

export const inpatientServiceConfigSchema = z.object({
  billingUnit: z.object({ display: z.string() }),
  chargeDefinition: z.object({ priceFen: z.number().int().nonnegative() }),
  inpatientBillingTrigger: z.literal('execution'),
})

export const allergyIntoleranceResourceSchema = z.object({
  category: z.array(z.string()).optional(),
  clinicalStatus: z.object({ coding: z.array(z.object({ code: z.string() })).optional() }).optional(),
  code: z.object({
    coding: z.array(z.object({ code: z.string(), display: z.string().optional() })).optional(),
    text: z.string().optional(),
  }).optional(),
  id: z.string().optional(),
  verificationStatus: z.object({ coding: z.array(z.object({ code: z.string() })).optional() }).optional(),
})

export const orderSetMedicationConfigSchema = z.object({
  allowedCourseDays: z.array(z.number()).optional(),
  allowedDoseTexts: z.array(z.string()).default([]),
  allowedFrequencyCodes: z.array(z.string()).default([]),
  allowedQuantities: z.array(z.number()).default([]),
  allowedRouteCodes: z.array(medicationRouteSchema).min(1).optional(),
  availableScopes: z.array(z.string()).optional(),
  defaultRouteCode: medicationRouteSchema.optional(),
  drugConcept: z.object({ code: z.string().optional(), display: z.string().optional() }).optional(),
  inpatientDoseBasis: z.object({ amount: z.number().positive(), unit: z.string().min(1) }).optional(),
  outpatientPackage: outpatientMedicationPackageSchema.optional(),
  product: z.object({
    code: z.string().optional(),
    dosageForm: z.string().optional(),
    genericName: z.string().optional(),
    strength: z.string().optional(),
  }).optional(),
  route: z.string().optional(),
  safety: medicationSafetyRuleSchema.optional(),
})

export function parseStoredFhirResource(content: string): FhirResource {
  return fhirResourceSchema.parse(JSON.parse(content))
}

function patientAddressText(resource: FhirResource): string | undefined {
  const addresses = Array.isArray(resource.address) ? resource.address : []
  const first = addresses[0] as { text?: unknown } | undefined
  return typeof first?.text === 'string' && first.text.length > 0 ? first.text : undefined
}

export function patientSummary(resource: FhirResource): PatientSummary {
  const identifier = Array.isArray(resource.identifier)
    ? (resource.identifier[0] as { value?: unknown } | undefined)?.value
    : undefined
  const name = Array.isArray(resource.name)
    ? (resource.name[0] as { text?: unknown } | undefined)?.text
    : undefined
  const clinicalName = typeof name === 'string'
    ? name.replace(/^合成(?:候选|密度)?患者/, '').replace(/^Synthetic\s+(?:candidate\s+)?patient\s+/i, '')
    : ''
  const address = patientAddressText(resource)
  return {
    ...(address === undefined ? {} : { address }),
    ...(typeof resource.birthDate === 'string' ? { birthDate: resource.birthDate } : {}),
    ...(typeof resource.gender === 'string' ? { gender: resource.gender } : {}),
    id: resource.id,
    identifier: typeof identifier === 'string' ? identifier : '',
    name: clinicalName,
    synthetic: true,
    versionId: resource.meta?.versionId ?? '1',
  }
}

export type OrderSetResolution = {
  candidate: OrderSetCandidate
  codes?: readonly string[]
  drugConceptCode?: string | undefined
  genericName?: string | undefined
  pharmacologyClasses?: readonly string[]
  referenceCode?: string
} | { unavailable: OrderSetReason }

export interface OrderSetCatalogResolver {
  laboratory(option: Extract<OrderSetTemplateOption, { kind: 'laboratory' }>): OrderSetResolution
  examination(option: Extract<OrderSetTemplateOption, { kind: 'examination' }>): OrderSetResolution
  medication(option: Extract<OrderSetTemplateOption, { kind: 'medication' }>): OrderSetResolution
  service(option: Extract<OrderSetTemplateOption, { kind: 'service' }>): OrderSetResolution
}

export interface OrderSetActiveDeduplicationContext {
  activeOrders: readonly OrderSetActiveOrderFact[]
  inFlightInvestigations: readonly OrderSetInFlightInvestigationFact[]
  alwaysApply: boolean
}

export const reducedHydrationInstructionsZh
  = '静脉滴注，合并心力衰竭或 LVEF ≤ 35% 按 0.5 mL/kg/h 减量调整滴速，覆盖造影前 3–12 h 至术后 6–24 h'

export function orderSetUnavailable(
  code: 'catalog-unavailable' | 'catalog-rule-mismatch' | 'catalog-unpriced',
  messageZh: string,
): { unavailable: OrderSetReason } {
  return {
    unavailable: {
      code,
      messageZh,
      observedValue: null,
      severity: 'unavailable',
      sourceReference: null,
      threshold: null,
    },
  }
}

function candidateCatalogId(candidate: OrderSetCandidate): string {
  return candidate.kind === 'examination' || candidate.kind === 'service'
    ? candidate.serviceId
    : candidate.catalogItemId
}

export function dedupeOrderSetReasons(reasons: OrderSetReason[]): OrderSetReason[] {
  const seen = new Set<string>()
  return reasons.filter(reason => {
    const key = `${reason.code}:${reason.severity}:${reason.threshold}:${reason.sourceReference}:${reason.messageZh}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, 16)
}

type OrderSetAllergy = OrderSetPatientFacts['allergies'][number]

/** 依序尝试同一临床目的的目录编码候选；一旦命中已启用条目则按患者客观禁忌筛选，不在过敏或体征禁用时跨药自动改选。 */
export function evaluateOrderSetItem(
  item: OrderSetTemplateItem,
  facts: OrderSetScreeningFacts,
  patient: OrderSetPatientFacts,
  catalog: OrderSetCatalogResolver,
  extraReasons: readonly OrderSetReason[] = [],
  deduplication?: OrderSetActiveDeduplicationContext,
): OrderSetDraftItem {
  const base = { key: item.key, kind: item.kind, titleZh: item.titleZh }
  const itemReasons = [...screenOrderSetRules(item.rules, facts), ...extraReasons]
  const unavailableReasons: OrderSetReason[] = []
  for (const option of item.options) {
    const resolution = option.kind === 'laboratory' ? catalog.laboratory(option)
      : option.kind === 'examination' ? catalog.examination(option)
        : option.kind === 'service' ? catalog.service(option)
          : catalog.medication(option)
    if ('unavailable' in resolution) {
      unavailableReasons.push(resolution.unavailable)
      continue
    }
    const matchedCatalogId = candidateCatalogId(resolution.candidate)
    const reasons = [...itemReasons]
    if (option.kind === 'medication') {
      reasons.push(...screenOrderSetRules(option.rules, facts))
      const normalizedCodes = new Set((resolution.codes ?? []).map(code => code.trim().toUpperCase()))
      const allergy = patient.allergies.find((candidate: OrderSetAllergy) =>
        normalizedCodes.has(candidate.code.trim().toUpperCase()),
      )
      if (allergy !== undefined) reasons.push(orderSetAllergyReason(allergy))
    }
    if (deduplication !== undefined) {
      if (resolution.candidate.kind === 'medication') {
        const skipReason = screenOrderSetActiveOrder({
          catalogItemId: resolution.candidate.catalogItemId,
          code: resolution.codes?.[0],
          display: resolution.candidate.display,
          drugConceptCode: resolution.drugConceptCode,
          genericName: resolution.genericName,
          kind: 'medication',
          pharmacologyClasses: resolution.pharmacologyClasses,
        }, deduplication.activeOrders)
        if (skipReason !== undefined) reasons.push(skipReason)
      } else if (resolution.candidate.kind === 'service') {
        const skipReason = screenOrderSetActiveOrder({
          catalogItemId: resolution.candidate.serviceId,
          display: resolution.candidate.display,
          kind: 'service',
        }, deduplication.activeOrders)
        if (skipReason !== undefined) reasons.push(skipReason)
      } else if (resolution.candidate.kind === 'laboratory') {
        const skipReason = screenOrderSetInFlightInvestigation({
          catalogItemId: resolution.candidate.catalogItemId,
          display: resolution.candidate.display,
          kind: 'laboratory',
          referenceCode: resolution.referenceCode,
        }, deduplication.inFlightInvestigations)
        if (skipReason !== undefined) reasons.push(skipReason)
      } else if (resolution.candidate.kind === 'examination') {
        const skipReason = screenOrderSetInFlightInvestigation({
          catalogItemId: resolution.candidate.serviceId,
          display: resolution.candidate.display,
          examCode: resolution.candidate.examCode,
          kind: 'examination',
        }, deduplication.inFlightInvestigations)
        if (skipReason !== undefined) reasons.push(skipReason)
      }
    }
    const finalReasons = dedupeOrderSetReasons(reasons)
    const disposition = orderSetDisposition(finalReasons)
    if (disposition === 'excluded' || disposition === 'skipped') {
      return { ...base, candidate: null, disposition, matchedCatalogId, reasons: finalReasons }
    }
    const candidate = resolution.candidate.kind === 'medication'
      && (item.key === 'isotonic-saline-hydration' || item.key === 'postop-saline-hydration')
      && extraReasons.length > 0
      ? { ...resolution.candidate, instructionsZh: reducedHydrationInstructionsZh }
      : resolution.candidate
    return { ...base, candidate, disposition, matchedCatalogId, reasons: finalReasons }
  }
  return {
    ...base,
    candidate: null,
    disposition: 'unavailable',
    matchedCatalogId: null,
    reasons: dedupeOrderSetReasons(unavailableReasons),
  }
}
