import { createHash } from 'node:crypto'
import type { HospitalConfigurationPack } from '@clinmesh/contracts/data-foundation'
import {
  inpatientMaterialReferenceSchema,
  inpatientSurgeryCatalogSchema,
} from '@clinmesh/contracts/inpatient-surgery'
import {
  SYNTHETIC_PACKAGE_INSERT_DISCLAIMER,
  medicationPackageInsertSchema,
  type MedicationPackageInsert,
  type MedicationRoute,
  type MedicationSafetyRule,
} from '@clinmesh/contracts/medication-safety'
import type {
  ReferenceMedicalService,
  ReferenceMedicationProduct,
  ReferenceValueSetEntry,
} from '@clinmesh/contracts/reference-data'
import type {
  ScenarioHospitalServiceCatalogItem,
  ScenarioInvestigationCatalogItem,
  ScenarioProductMedicationCatalogItem,
  scenarioLoincCodingSchema,
  scenarioUcumUnitSchema,
} from '@clinmesh/contracts/scenario'
import { medicationCombinationConflict } from '@clinmesh/core/medication-safety'
import { z } from 'zod'
import {
  cardiovascularMaterialsFileSchema,
  medicationPackageInsertsFileSchema,
  validateHospitalConfigurationPack,
  type StructuredHospitalCatalogSection,
  type StructuredHospitalOrganization,
  type StructuredHospitalPolicies,
} from './hospital-pack-schema.ts'

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalize(entry)]),
  )
}

function canonicalJsonHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}

const referenceShape = inpatientMaterialReferenceSchema.shape
type MaterialReference = z.infer<typeof inpatientMaterialReferenceSchema>
export type SurgeryCatalogMaterial = z.infer<typeof inpatientSurgeryCatalogSchema>['materials'][number]
export type InpatientSurgeryCatalog = z.infer<typeof inpatientSurgeryCatalogSchema>

// 固定列顺序属于持久格式 v1；字段改名或重排须保留此读取顺序。
const originalColumns = [
  '类别', '产品或支付类别名称', '企业（原表口径）', '型号或规格', '中选价格（元）', '原表计价单位', '价格类型',
  '来源地区', '执行起日', '原周期止日', '适用性说明', '原耗材代码', '注册证号', '来源编号', '原表定位', '提取备注', '基准品拟供应价（元）',
] as const

const sourceColumns = [
  '来源编号', '官方发布', '价格类型', '适用范围', '执行起日', '原协议止日', '记录粒度', '当前适用性', '通知地址', '原始附件', '原件 SHA-256', '提取说明',
] as const

const storedReferenceSchema = z.object({
  storageFormat: z.literal('cardiovascular-columns-v1'),
  workbookSha256: referenceShape.workbookSha256,
  verifiedOn: referenceShape.verifiedOn,
  sheet: referenceShape.sheet,
  row: referenceShape.row,
  priceFen: referenceShape.priceFen,
  baseSupplyPriceFen: referenceShape.baseSupplyPriceFen,
  effectiveFrom: referenceShape.effectiveFrom,
  effectiveThrough: referenceShape.effectiveThrough,
  originalValues: z.array(z.string()).length(originalColumns.length),
  sourceValues: z.array(z.string()).length(sourceColumns.length),
}).strict()

const storedMaterialMarkerSchema = z.object({
  reference: z.object({ storageFormat: z.literal('cardiovascular-columns-v1') }).passthrough(),
}).passthrough()

const storedMaterialSchema = z.object({ reference: storedReferenceSchema }).passthrough()

function fullMaterialReference(
  input: Pick<
    MaterialReference,
    'workbookSha256' | 'verifiedOn' | 'sheet' | 'row' | 'priceFen' | 'baseSupplyPriceFen' | 'effectiveFrom' | 'effectiveThrough' | 'original' | 'source'
  >,
): MaterialReference {
  const raw = input.original
  return {
    ...input,
    category: raw['类别'],
    enterprise: raw['企业（原表口径）'],
    specification: raw['型号或规格'] || null,
    unit: raw['原表计价单位'] === '原表未列' || raw['原表计价单位'] === '' ? null : raw['原表计价单位'],
    priceType: raw['价格类型'],
    region: raw['来源地区'],
    applicability: raw['适用性说明'],
    materialCode: raw['原耗材代码'] || null,
    registrationNumber: raw['注册证号'] || null,
    sourceId: raw['来源编号'],
    sourceLocator: raw['原表定位'],
  }
}

export function storeMaterialSnapshot(item: SurgeryCatalogMaterial) {
  if (!item.reference) return item
  const {
    workbookSha256, verifiedOn, sheet, row, priceFen, baseSupplyPriceFen,
    effectiveFrom, effectiveThrough, original, source,
  } = item.reference
  return {
    ...item,
    reference: {
      storageFormat: 'cardiovascular-columns-v1' as const,
      workbookSha256,
      verifiedOn,
      sheet,
      row,
      priceFen,
      baseSupplyPriceFen,
      effectiveFrom,
      effectiveThrough,
      originalValues: originalColumns.map(column => original[column]),
      sourceValues: sourceColumns.map(column => source[column]),
    },
  }
}

export function readMaterialSnapshot(value: unknown): unknown {
  if (!storedMaterialMarkerSchema.safeParse(value).success) return value
  const item = storedMaterialSchema.parse(value)
  const { storageFormat: _format, originalValues, sourceValues, ...rest } = item.reference
  const original = referenceShape.original.parse(
    Object.fromEntries(originalColumns.map((column, index) => [column, originalValues[index]])),
  )
  const source = referenceShape.source.parse(
    Object.fromEntries(sourceColumns.map((column, index) => [column, sourceValues[index]])),
  )
  return { ...item, reference: fullMaterialReference({ ...rest, original, source }) }
}

export interface HospitalPackExternalFiles {
  readonly cardiovascularMaterials?: unknown
  readonly medicationPackageInserts?: unknown
}

export interface CodingResolver {
  investigationLoincCoding(catalogItemId: string): z.infer<typeof scenarioLoincCodingSchema> | undefined
  resolveUcumUnit(input: { display?: string }): z.infer<typeof scenarioUcumUnitSchema> | undefined
}

export interface CompiledHospitalPack {
  readonly packId: string
  readonly version: string
  readonly contentHash: string
  readonly raw: HospitalConfigurationPack
  readonly policies: StructuredHospitalPolicies
  readonly organization: StructuredHospitalOrganization
  readonly catalog: StructuredHospitalCatalogSection
  readonly packageInserts: Readonly<Record<string, MedicationPackageInsert>>
  readonly cardiovascularMaterials: readonly SurgeryCatalogMaterial[]
  readonly inpatientSurgeryCatalog: InpatientSurgeryCatalog
  readonly standardMedications: readonly ScenarioProductMedicationCatalogItem[]
}

function resolveStandardMedicationId(
  config: StructuredHospitalCatalogSection['standardMedications'],
  definition: StructuredHospitalCatalogSection['standardMedications']['definitions'][number],
): string {
  const pci = config.pciOverrides[definition.suffix]
  return definition.id ?? pci?.id ?? `medication-${definition.suffix}`
}

function findStandardMedicationDefinition(
  config: StructuredHospitalCatalogSection['standardMedications'],
  id: string,
): StructuredHospitalCatalogSection['standardMedications']['definitions'][number] | undefined {
  return config.definitions.find((item) => {
    if (resolveStandardMedicationId(config, item) === id) return true
    return config.idPrefixes.some(prefix => id === `${prefix}${item.suffix}`)
  })
}

function resolvePackageInsertKey(
  config: StructuredHospitalCatalogSection['standardMedications'],
  id: string,
): string {
  const definition = findStandardMedicationDefinition(config, id)
  if (definition !== undefined) {
    return definition.insertKey ?? definition.suffix
  }
  const orderedPrefixes = [...config.idPrefixes].toSorted((left, right) => right.length - left.length)
  for (const prefix of orderedPrefixes) {
    if (id.startsWith(prefix)) {
      return id.slice(prefix.length)
    }
  }
  return id
}

export function getStandardMedicationPackageInsert(
  pack: CompiledHospitalPack,
  id: string,
): MedicationPackageInsert | undefined {
  if (pack.packageInserts[id] !== undefined) return pack.packageInserts[id]
  const key = resolvePackageInsertKey(pack.catalog.standardMedications, id)
  return pack.packageInserts[key]
}

export function getStandardMedicationSafety(
  pack: CompiledHospitalPack,
  id: string,
): MedicationSafetyRule | undefined {
  const config = pack.catalog.standardMedications
  const special = config.specialSafetyOverrides[id]
  if (special !== undefined) {
    return {
      maximumDailyQuantity: special.maximumDailyQuantity,
      pharmacologyClasses: [...special.pharmacologyClasses],
      indicationPrefixes: [...special.indicationPrefixes],
      doseLimits: { ...special.doseLimits },
    }
  }
  const legacy = config.legacyRules[id]
  if (legacy !== undefined) {
    return {
      maximumDailyQuantity: legacy.daily / legacy.basis,
      pharmacologyClasses: [...legacy.classes],
      indicationPrefixes: [...legacy.prefixes],
      doseLimits: {
        unit: 'mg',
        minimumSingleDose: legacy.minimum,
        maximumSingleDose: legacy.single,
        maximumDailyDose: legacy.daily,
      },
    }
  }
  const definition = findStandardMedicationDefinition(config, id)
  if (definition === undefined) return undefined
  const pciOverride = config.pciOverrides[definition.suffix]
  const matchesPciId = pciOverride !== undefined && pciOverride.id === id
  const basisAmount = definition.doseBasisAmount !== undefined
    ? definition.doseBasisAmount
    : matchesPciId
      ? pciOverride.doseBasis.amount
      : definition.defaultDoseAmount
  return {
    maximumDailyQuantity: definition.maximumDailyDose / basisAmount,
    pharmacologyClasses: [definition.pharmacologyClass],
    indicationPrefixes: [...definition.indicationPrefixes],
    doseLimits: {
      unit: definition.doseUnit,
      minimumSingleDose: definition.minimumSingleDose,
      maximumSingleDose: definition.maximumSingleDose,
      maximumDailyDose: definition.maximumDailyDose,
    },
  }
}

export function getStandardMedicationDoseBasis(
  pack: CompiledHospitalPack,
  id: string,
): { amount: number; unit: string } | undefined {
  const config = pack.catalog.standardMedications
  const special = config.specialSafetyOverrides[id]
  if (special !== undefined) return { ...special.doseBasis }
  const legacy = config.legacyRules[id]
  if (legacy !== undefined) return { amount: legacy.basis, unit: 'mg' }
  const definition = findStandardMedicationDefinition(config, id)
  if (definition === undefined) return undefined
  const pciOverride = config.pciOverrides[definition.suffix]
  if (pciOverride !== undefined && pciOverride.id === id) {
    return { ...pciOverride.doseBasis }
  }
  const safety = getStandardMedicationSafety(pack, id)!
  return { amount: definition.defaultDoseAmount, unit: safety.doseLimits.unit }
}

export function getStandardMedicationRoutes(
  pack: CompiledHospitalPack,
  id: string,
): { defaultRouteCode: MedicationRoute; allowedRouteCodes: MedicationRoute[] } | undefined {
  const config = pack.catalog.standardMedications
  const special = config.specialRoutes[id]
  if (special !== undefined) {
    return {
      defaultRouteCode: special.defaultRouteCode,
      allowedRouteCodes: [...special.allowedRouteCodes],
    }
  }
  if (
    config.legacyRules[id] !== undefined
    || findStandardMedicationDefinition(config, id) !== undefined
  ) {
    return { defaultRouteCode: 'PO', allowedRouteCodes: ['PO'] }
  }
  return undefined
}

function buildStandardMedicationsFromPack(
  hospitalId: string,
  catalog: StructuredHospitalCatalogSection,
  packageInserts: Readonly<Record<string, MedicationPackageInsert>>,
): ScenarioProductMedicationCatalogItem[] {
  const std = catalog.standardMedications
  return std.definitions.map((def) => {
    const pci = std.pciOverrides[def.suffix]
    const id = resolveStandardMedicationId(std, def)
    const unit = def.unit
    const doseUnit = def.doseUnit
    const basisAmount = def.doseBasisAmount !== undefined
      ? def.doseBasisAmount
      : (pci?.doseBasis.amount ?? def.defaultDoseAmount)
    const basis = pci?.doseBasis ?? { amount: def.defaultDoseAmount, unit: doseUnit }
    const safety: MedicationSafetyRule = {
      maximumDailyQuantity: def.maximumDailyDose / basisAmount,
      pharmacologyClasses: [def.pharmacologyClass],
      indicationPrefixes: [...def.indicationPrefixes],
      doseLimits: {
        unit: doseUnit,
        minimumSingleDose: def.minimumSingleDose,
        maximumSingleDose: def.maximumSingleDose,
        maximumDailyDose: def.maximumDailyDose,
      },
    }
    const doseText = `${def.defaultDoseAmount} ${safety.doseLimits.unit}`
    const snapshot = pci?.product ?? {
      id: `synthetic-medication-product-${def.suffix}`,
      code: `CM-NHSA-PRODUCT-${def.suffix.toUpperCase()}`,
      version: 'clinmesh-synthetic-medications-2026-11-13',
      system: 'urn:clinmesh:reference:nhsa-medication-product' as const,
      approvalNumber: `CM-SYNTHETIC-${def.suffix.toUpperCase()}`,
      brandName: null,
      dosageForm: def.dosageForm,
      genericName: def.name,
      manufacturer: std.defaultManufacturer,
      packageDescription: def.packageDescription ?? std.defaultPackageTemplate.replaceAll('{unit}', unit),
      strength: `${basis.amount} ${basis.unit}`,
    }
    const routeConfig = std.specialRoutes[id] ?? { defaultRouteCode: 'PO' as const, allowedRouteCodes: ['PO' as const] }
    const insertKey = def.insertKey ?? def.suffix
    const packageInsert = packageInserts[id] ?? packageInserts[insertKey]
    const rawOutpatientPackage = pci?.outpatientPackage ?? def.outpatientPackage
    const outpatientPackage = rawOutpatientPackage === undefined
      ? undefined
      : {
          unit: rawOutpatientPackage.unit,
          packSize: rawOutpatientPackage.packSize,
          priceFen: rawOutpatientPackage.priceFen ?? def.priceFen * rawOutpatientPackage.packSize,
          ...(rawOutpatientPackage.doseUnitsPerPackage === undefined
            ? {}
            : { doseUnitsPerPackage: rawOutpatientPackage.doseUnitsPerPackage }),
        }
    return {
      id,
      code: def.suffix.toUpperCase(),
      name: def.name,
      priceFen: def.priceFen,
      active: true,
      status: 'active' as const,
      organizationId: hospitalId,
      availableScopes: ['outpatient', 'inpatient'],
      category: def.pharmacologyClass,
      defaultDose: doseText,
      defaultFrequency: def.frequency,
      defaultRoute: pci?.route ?? def.defaultRouteDisplay,
      dosageForm: snapshot.dosageForm,
      insuranceCoverage: { ...def.insuranceCoverage },
      ...(outpatientPackage === undefined ? {} : { outpatientPackage }),
      ...(packageInsert === undefined ? {} : { packageInsert }),
      unit,
      restriction: def.restriction ?? std.defaultRestriction,
      product: { ...snapshot, system: 'urn:clinmesh:reference:nhsa-medication-product' as const },
      drugConcept: {
        code: `CM-DRUG-${def.suffix.toUpperCase()}`,
        conceptId: `drug-concept-${def.suffix}`,
        display: def.name,
        kind: 'drug-concept' as const,
        system: 'urn:clinmesh:reference:drug-concept' as const,
        version: 'clinmesh-synthetic-medications-2026-11-13',
      },
      regulatoryVerification: {
        evidenceUrl: 'https://www.nmpa.gov.cn/datasearch/home-index.html',
        result: 'synthetic-match' as const,
        source: 'nmpa-manual-check' as const,
        verifiedAt: '2026-11-13T00:00:00+08:00',
        verifiedFieldsHash: canonicalJsonHash({
          approvalNumber: snapshot.approvalNumber,
          genericName: snapshot.genericName,
          manufacturer: snapshot.manufacturer,
        }),
      },
      workflow: {
        allowedCombinationIds: [],
        allowedCourseDays: Array.from({ length: 30 }, (_, i) => i + 1),
        allowedDiagnosisCodes: [...def.indicationPrefixes],
        allowedDoseTexts: [doseText],
        allowedFrequencyCodes: ['QD', 'BID', 'TID', 'QN', 'PRN', 'ONCE'],
        allowedQuantities: [...def.allowedQuantities],
        defaultRouteCode: routeConfig.defaultRouteCode,
        allowedRouteCodes: [...routeConfig.allowedRouteCodes],
        defaultCourseDays: def.defaultCourseDays,
        defaultQuantity: def.defaultQuantity,
        safety,
      },
    }
  })
}

export function enableStandardMedicationRulesWithPack(
  pack: CompiledHospitalPack,
  medications: readonly ScenarioProductMedicationCatalogItem[],
): ScenarioProductMedicationCatalogItem[] {
  return medications.map((medication) => {
    const safety = getStandardMedicationSafety(pack, medication.id)
    const packageInsert = medication.packageInsert ?? getStandardMedicationPackageInsert(pack, medication.id)
    const routes = getStandardMedicationRoutes(pack, medication.id)
    if (safety === undefined) {
      return packageInsert === undefined ? medication : { ...medication, packageInsert }
    }
    return {
      ...medication,
      ...(packageInsert === undefined ? {} : { packageInsert }),
      availableScopes: ['outpatient', 'inpatient'],
      workflow: {
        ...medication.workflow,
        safety,
        ...(routes === undefined ? {} : routes),
        allowedCourseDays: Array.from({ length: 30 }, (_, i) => i + 1),
        allowedQuantities: medication.workflow.allowedQuantities,
        allowedFrequencyCodes: ['QD', 'BID', 'TID', 'QN', 'PRN', 'ONCE'],
        allowedCombinationIds: medications
          .filter(other => (
            other.id !== medication.id
            && !medicationCombinationConflict(
              safety.pharmacologyClasses,
              getStandardMedicationSafety(pack, other.id)?.pharmacologyClasses ?? [],
            )
          ))
          .map(other => other.id),
      },
    }
  })
}

export function compileHospitalPack(
  rawPack: unknown,
  externalFiles: HospitalPackExternalFiles = {},
): CompiledHospitalPack {
  const validated = validateHospitalConfigurationPack(rawPack)

  const packageInsertsMap: Record<string, MedicationPackageInsert> = {}
  if (externalFiles.medicationPackageInserts !== undefined) {
    const parsedInserts = medicationPackageInsertsFileSchema.parse(externalFiles.medicationPackageInserts)
    for (const [key, value] of Object.entries(parsedInserts.inserts)) {
      packageInsertsMap[key] = Object.freeze(medicationPackageInsertSchema.parse({
        ...value,
        disclaimer: SYNTHETIC_PACKAGE_INSERT_DISCLAIMER,
      }))
    }
  }

  const surgeryCfg = validated.catalog.inpatientSurgery
  let cardiovascularMaterials: SurgeryCatalogMaterial[] = []
  if (externalFiles.cardiovascularMaterials !== undefined) {
    const cvDoc = cardiovascularMaterialsFileSchema.parse(externalFiles.cardiovascularMaterials)
    cardiovascularMaterials = inpatientSurgeryCatalogSchema.shape.materials.parse(
      cvDoc.records.map((record) => {
        const raw = record.original
        const metadata = fullMaterialReference({
          workbookSha256: cvDoc.workbookSha256,
          verifiedOn: cvDoc.verifiedOn,
          sheet: surgeryCfg.cardiovascularSheetName,
          ...record,
          source: referenceShape.source.parse(cvDoc.sources[raw['来源编号']]),
        })
        const unit = metadata.unit
        const id = `hospital-material-cv-${record.row}`
        return {
          id,
          version: 1,
          display: `${raw['产品或支付类别名称']} · ${raw['企业（原表口径）']} · ${raw['来源编号']}-${record.row}`,
          reference: metadata,
          ...(unit === null
            ? { unavailableReason: 'unit-unconfirmed' as const }
            : {
                chargeDefinition: {
                  id: `hospital-charge-cv-${record.row}`,
                  priceFen: record.priceFen,
                  unit,
                  synthetic: true as const,
                  trigger: 'execution' as const,
                },
              }),
        }
      }),
    )
  }

  const inpatientSurgeryCatalog = inpatientSurgeryCatalogSchema.parse({
    procedures: surgeryCfg.procedures.map((proc, index) => ({
      id: proc.id,
      version: 1,
      coding: {
        system: surgeryCfg.procedureCodingSystem,
        version: surgeryCfg.procedureCodingVersion,
        code: proc.code,
        display: proc.display,
        category: proc.category,
        releaseId: surgeryCfg.procedureReleaseId,
        sourceUrl: surgeryCfg.procedureSourceUrl,
        sourceSha256: surgeryCfg.procedureSourceSha256,
        sourceLocator: `${surgeryCfg.procedureCodingVersion}!A${proc.row}:E${proc.row}`,
      },
      chargeDefinition: {
        id: `hospital-charge-surgery-${index + 1}`,
        priceFen: proc.priceFen,
        unit: surgeryCfg.procedureUnit,
        synthetic: true as const,
        trigger: 'execution' as const,
      },
    })),
    materials: [
      ...surgeryCfg.baseMaterials,
      ...cardiovascularMaterials,
    ],
  })

  const frozenInserts = Object.freeze(packageInsertsMap)
  const standardMedications = buildStandardMedicationsFromPack(
    validated.raw.hospital.id,
    validated.catalog,
    frozenInserts,
  )

  const contentHash = canonicalJsonHash({
    pack: validated.raw,
    cardiovascularMaterialsCount: cardiovascularMaterials.length,
    packageInsertsCount: Object.keys(frozenInserts).length,
  })

  return {
    packId: validated.raw.packId,
    version: validated.raw.version,
    contentHash,
    raw: validated.raw,
    policies: validated.policies,
    organization: validated.organization,
    catalog: validated.catalog,
    packageInserts: frozenInserts,
    cardiovascularMaterials,
    inpatientSurgeryCatalog,
    standardMedications,
  }
}

function regulatoryVerification(
  product: { approvalNumber: string; genericName: string; manufacturer: string },
  verifiedAt: string,
) {
  return {
    evidenceUrl: 'https://www.nmpa.gov.cn/datasearch/home-index.html',
    result: 'synthetic-match' as const,
    source: 'nmpa-manual-check' as const,
    verifiedAt,
    verifiedFieldsHash: canonicalJsonHash({
      approvalNumber: product.approvalNumber,
      genericName: product.genericName,
      manufacturer: product.manufacturer,
    }),
  }
}

export const NHSA_MEDICATION_PRODUCT_SYSTEM = 'urn:clinmesh:reference:nhsa-medication-product' as const

export function requiredMedicationCodingsForPack(
  pack: CompiledHospitalPack,
): readonly { readonly system: typeof NHSA_MEDICATION_PRODUCT_SYSTEM; readonly code: string }[] {
  return [...new Set(pack.catalog.baselineMedications.map(med => med.referenceProductCode))]
    .map(code => ({ system: NHSA_MEDICATION_PRODUCT_SYSTEM, code }))
}

function selectMedicationProduct(
  products: readonly ReferenceMedicationProduct[],
  catalogItemId: string,
  code: string,
): ReferenceMedicationProduct {
  const matches = products.filter(product => (
    product.code === code
    && product.system === NHSA_MEDICATION_PRODUCT_SYSTEM
  ))
  if (matches.length !== 1) {
    throw new Error(`Medication Product snapshot must contain exactly one ${catalogItemId}`)
  }
  const product = matches[0]!
  if (product.status !== 'active') throw new Error(`Medication Product ${catalogItemId} is not active`)
  return product
}

function selectProductSnapshot(product: ReferenceMedicationProduct) {
  return {
    approvalNumber: product.approvalNumber,
    brandName: product.brandName,
    code: product.code,
    dosageForm: product.dosageForm,
    genericName: product.genericName,
    id: product.id,
    manufacturer: product.manufacturer,
    packageDescription: product.packageDescription,
    strength: product.strength,
    system: NHSA_MEDICATION_PRODUCT_SYSTEM,
    version: product.version,
  }
}

function selectMedicalService(
  services: readonly ReferenceMedicalService[],
  code: string,
): ReferenceMedicalService {
  const matches = services.filter(service => (
    service.code === code
    && service.system === 'urn:clinmesh:reference:nhc-medical-service'
  ))
  if (matches.length !== 1) {
    throw new Error(`Medical Service snapshot must contain exactly one ${code}`)
  }
  const service = matches[0]!
  if (service.status !== 'active') throw new Error(`Medical Service ${code} is not active`)
  return service
}

function selectValueSetEntry(
  entries: readonly ReferenceValueSetEntry[],
  system: string,
  code: string,
) {
  const matches = entries.filter(entry => entry.system === system && entry.code === code)
  if (matches.length !== 1) throw new Error(`WS/T snapshot must contain exactly one ${system}|${code}`)
  const entry = matches[0]!
  if (entry.status !== 'active') throw new Error(`WS/T value ${system}|${code} is not active`)
  return {
    code: entry.code,
    display: entry.display,
    system: entry.system,
    valueSet: entry.valueSet,
    version: entry.version,
  }
}

export function buildHospitalBaselineFromPack(
  pack: CompiledHospitalPack,
  medicationProducts: readonly ReferenceMedicationProduct[],
  medicalServices: readonly ReferenceMedicalService[],
  valueSetEntries: readonly ReferenceValueSetEntry[],
  codingResolver: CodingResolver,
) {
  const hospitalId = pack.raw.hospital.id
  const catalogBase = (input: { code: string; id: string; name: string; priceFen: number }) => ({
    active: true,
    code: input.code,
    id: input.id,
    name: input.name,
    organizationId: hospitalId,
    priceFen: input.priceFen,
    status: 'active' as const,
  })

  const departments = pack.organization.departments.map(dept => ({
    ...catalogBase({ code: dept.code, id: dept.id, name: dept.name, priceFen: dept.priceFen }),
    displayOrder: dept.displayOrder,
    parentId: hospitalId,
    registrationAvailable: dept.registrationAvailable,
    type: dept.type,
  }))

  const diagnoses = pack.catalog.diagnoses.map(diag => ({
    ...catalogBase({ code: diag.code, id: diag.id, name: diag.name, priceFen: diag.priceFen }),
    codeSystem: diag.codeSystem,
  }))

  const investigations: ScenarioInvestigationCatalogItem[] = pack.catalog.investigations.map((input) => {
    const normalDistribution = input.assayCv !== undefined
      && input.maximum !== undefined
      && input.mean !== undefined
      && input.minimum !== undefined
      && input.standardDeviation !== undefined
      ? {
          assayCv: input.assayCv,
          maximum: input.maximum,
          mean: input.mean,
          minimum: input.minimum,
          standardDeviation: input.standardDeviation,
        }
      : undefined
    const coding = codingResolver.investigationLoincCoding(input.id)
    const unit = input.unit === undefined ? undefined : codingResolver.resolveUcumUnit({ display: input.unit })
    if (input.unit !== undefined && unit === undefined) {
      throw new Error(`Investigation ${input.id} has an unknown UCUM unit: ${input.unit}`)
    }
    return {
      ...catalogBase(input),
      allowedIndicationCodes: input.allowedIndicationCodes ?? ['clinical-assessment'],
      available: input.available ?? true,
      category: input.category ?? 'laboratory',
      ...(coding === undefined ? {} : { coding }),
      ...(input.componentItemIds === undefined ? {} : { componentItemIds: input.componentItemIds }),
      contraindicatedAllergyCodes: [],
      ...(input.criticalMaximum === undefined ? {} : { criticalMaximum: input.criticalMaximum }),
      ...(input.criticalMinimum === undefined ? {} : { criticalMinimum: input.criticalMinimum }),
      ...(normalDistribution === undefined ? {} : { normalDistribution }),
      ...(input.physiologyGeneratorId === undefined ? {} : { physiologyGeneratorId: input.physiologyGeneratorId }),
      referenceRanges: [{
        appliesToGender: 'any',
        ...(input.maximum === undefined ? {} : { maximum: input.maximum }),
        ...(input.minimum === undefined ? {} : { minimum: input.minimum }),
        text: input.referenceRange,
      }],
      reportTemplate: input.reportTemplate,
      tatMinutes: input.tatMinutes,
      ...(unit === undefined ? {} : { unit }),
      valueType: input.valueType ?? 'quantity',
    }
  })

  const baselineMedications: ScenarioProductMedicationCatalogItem[] = pack.catalog.baselineMedications.map((med) => {
    const product = selectMedicationProduct(medicationProducts, med.id, med.referenceProductCode)
    return {
      ...catalogBase({ code: med.code, id: med.id, name: med.name, priceFen: med.priceFen }),
      availableScopes: [...med.availableScopes],
      category: med.category,
      defaultDose: med.defaultDose,
      defaultFrequency: med.defaultFrequency,
      defaultRoute: med.defaultRoute,
      dosageForm: med.dosageForm,
      insuranceCoverage: { ...med.insuranceCoverage },
      drugConcept: { ...med.drugConcept },
      product: selectProductSnapshot(product),
      regulatoryVerification: regulatoryVerification(product, med.verifiedAt),
      restriction: med.restriction,
      unit: med.unit,
      ...(med.outpatientPackage === undefined ? {} : { outpatientPackage: { ...med.outpatientPackage } }),
      workflow: {
        allowedCombinationIds: [...med.workflow.allowedCombinationIds],
        allowedCourseDays: [...med.workflow.allowedCourseDays],
        allowedDiagnosisCodes: [...med.workflow.allowedDiagnosisCodes],
        allowedDoseTexts: [...med.workflow.allowedDoseTexts],
        allowedFrequencyCodes: [...med.workflow.allowedFrequencyCodes],
        allowedQuantities: [...med.workflow.allowedQuantities],
        allowedRouteCodes: [...med.workflow.allowedRouteCodes],
        defaultCourseDays: med.workflow.defaultCourseDays,
        defaultQuantity: med.workflow.defaultQuantity,
        defaultRouteCode: med.workflow.defaultRouteCode,
      },
    }
  })

  const medications = enableStandardMedicationRulesWithPack(pack, [
    ...baselineMedications,
    ...pack.standardMedications,
  ])

  const services: Array<
    Omit<ScenarioHospitalServiceCatalogItem, 'chargeDefinition'> & {
      chargeDefinition: Omit<ScenarioHospitalServiceCatalogItem['chargeDefinition'], 'currency'> & {
        currency: string
      }
    }
  > = pack.catalog.services.map((svc) => {
    const nationalService = selectMedicalService(medicalServices, svc.nationalServiceCode)
    return {
      ...catalogBase({ code: svc.localCode, id: svc.itemId, name: svc.name, priceFen: svc.priceFen }),
      availableScopes: ['outpatient'],
      billingUnit: selectValueSetEntry(
        valueSetEntries,
        'urn:clinmesh:wst:billing-unit',
        nationalService.billingUnitCode,
      ),
      category: selectValueSetEntry(
        valueSetEntries,
        'urn:clinmesh:wst:service-category',
        nationalService.categoryCode,
      ),
      chargeDefinition: {
        currency: pack.raw.hospital.currency.code,
        effectiveOn: svc.effectiveOn ?? pack.catalog.defaultServiceEffectiveOn,
        id: `charge-definition-${svc.itemId}`,
        priceFen: svc.priceFen,
      },
      componentServiceIds: [...svc.componentServiceIds],
      executingDepartmentId: svc.executingDepartmentId,
      insuranceCoverage: { ...svc.insuranceCoverage },
      nationalService: {
        code: nationalService.code,
        display: nationalService.display,
        id: nationalService.id,
        system: 'urn:clinmesh:reference:nhc-medical-service',
        version: nationalService.version,
      },
      reportTemplate: svc.reportTemplate,
      requestCatalogItemIds: [...svc.requestCatalogItemIds],
      tatMinutes: svc.tatMinutes,
    }
  })

  const baseInventory = pack.catalog.inventory.map(lot => ({ ...lot }))
  const additionalLots = medications
    .filter(item => !baseInventory.some(lot => lot.itemId === item.id))
    .map(item => ({
      itemId: item.id,
      lotId: `lot-${item.id}-synthetic-001`,
      expiresOn: '2030-12-31',
      quantity: 1000,
    }))

  return {
    packId: pack.packId,
    packVersion: pack.version,
    currency: pack.raw.hospital.currency,
    defaultManufacturer: pack.catalog.standardMedications.defaultManufacturer,
    organization: pack.organization,
    catalog: {
      departments,
      diagnoses,
      investigations,
      medications,
      services,
    },
    hospital: {
      active: pack.organization.active,
      businessCode: pack.organization.businessCode,
      displayOrder: pack.organization.displayOrder,
      id: hospitalId,
      locale: pack.raw.hospital.locale,
      name: pack.raw.hospital.name,
      status: pack.organization.status,
      type: pack.organization.type,
    },
    inventory: [...baseInventory, ...additionalLots],
    inpatientSurgeryCatalog: pack.inpatientSurgeryCatalog,
    resolveMedicationDoseBasis: (medicationId: string) => getStandardMedicationDoseBasis(pack, medicationId),
    resolveMedicationRoutes: (medicationId: string) => getStandardMedicationRoutes(pack, medicationId),
    resolveMedicationSafety: (medicationId: string) => getStandardMedicationSafety(pack, medicationId),
    resolvePackageInsert: (medicationId: string) => getStandardMedicationPackageInsert(pack, medicationId),
  }
}

export type HospitalBaseline = ReturnType<typeof buildHospitalBaselineFromPack>
