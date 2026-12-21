import {
  inpatientPciDataPrepareRequestSchema,
  inpatientPciDataSchema,
} from '@clinmesh/contracts/inpatient-pci-data'
import { medicationSafetyRuleSchema } from '@clinmesh/contracts/medication-safety'
import { medicationCombinationConflict, medicationIndicationMatches } from '@clinmesh/core/medication-safety'
import { z } from 'zod'
import type { ActorContext, CommandEffect } from '../../../kernel/index.ts'
import { CLASS_A_COVERAGE, CLASS_B_10_COVERAGE } from '../../billing/ports.ts'
import {
  getDefaultCompiledHospitalPack,
  getStandardMedicationPackageInsert,
  getStandardMedicationRoutes,
  getStandardMedicationSafety,
  storeMaterialSnapshot,
} from '../../hospital-catalog/index.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import type { InpatientUnitContext } from './inpatient-unit-context.ts'

/** 固定 PCI 数据准备；不生成患者、就诊或临床事实。 */
export class InpatientPciDataService {
  readonly #unit: InpatientUnitContext

  constructor(unit: InpatientUnitContext) {
    this.#unit = unit
  }

  read(context: ActorContext): z.infer<typeof inpatientPciDataSchema> {
    if (this.#unit.external.inTransaction()) return this.#snapshot(context)
    let result: z.infer<typeof inpatientPciDataSchema>
    try {
      result = this.#snapshot(context)
    } catch (error) {
      try {
        this.#unit.commands.auditRead(context, 'inpatient.pci-data.read', {}, 'failed')
      } catch {
        // 读取失败仍返回原始原因。
      }
      throw error
    }
    this.#unit.commands.auditRead(context, 'inpatient.pci-data.read', {}, 'success')
    return result
  }

  #snapshot(context: ActorContext): z.infer<typeof inpatientPciDataSchema> {
    this.#unit.assertReadRole(context, ['administrator', 'inpatient-doctor'])
    const pciDataPackage = this.#unit.external.pciDataPackage
    const defaultPack = getDefaultCompiledHospitalPack()

    const medications = pciDataPackage.medications.flatMap((definition) => {
      const row = this.#medication(context, definition.product)
      if (row === undefined) return []
      const parsedConfig = z.object({
        safety: medicationSafetyRuleSchema.optional(),
        unit: z.string().nullish(),
        availableScopes: z.array(z.string()).optional(),
        inpatientIndications: z.array(z.object({
          id: z.string(),
          system: z.string(),
          version: z.string(),
          code: z.string(),
          sourceLocator: z.string(),
        })).optional(),
        allowedCombinationIds: z.array(z.string()).optional(),
        allowedFrequencyCodes: z.array(z.string()).optional(),
      }).safeParse(JSON.parse(row.config_json))
      const config = parsedConfig.success ? parsedConfig.data : {}
      const conflicts: string[] = []
      if (!parsedConfig.success) conflicts.push('invalid-configuration')
      if (row.active === 0) conflicts.push('inactive')
      if (!config.availableScopes?.includes('inpatient')) conflicts.push('scope-disabled')
      if (config.unit !== definition.hospitalSupplement.unit) conflicts.push('unit-mismatch')
      if (row.price_fen <= 0) conflicts.push('unpriced')
      if (!(config.safety
        ? medicationIndicationMatches(config.safety.indicationPrefixes, [pciDataPackage.diagnosis.code])
        : config.inpatientIndications?.some(coding =>
            coding.id === pciDataPackage.diagnosis.id
            && coding.system === pciDataPackage.diagnosis.system
            && coding.version === pciDataPackage.diagnosis.version
            && coding.code === pciDataPackage.diagnosis.code
            && coding.sourceLocator === pciDataPackage.diagnosis.sourceLocator,
          ))) {
        conflicts.push('indication-restricted')
      }
      if (!definition.hospitalSupplement.frequencyCodes.some(code => config.allowedFrequencyCodes?.includes(code))) {
        conflicts.push('frequency-restricted')
      }
      if (pciDataPackage.medications.some((other) => {
        if (other.id === definition.id) return false
        const otherSafety = getStandardMedicationSafety(defaultPack, other.id)
        if (config.safety && otherSafety) {
          return medicationCombinationConflict(config.safety.pharmacologyClasses, otherSafety.pharmacologyClasses)
        }
        return !config.allowedCombinationIds?.includes(this.#medication(context, other.product)?.item_id ?? other.id)
      })) {
        conflicts.push('combination-restricted')
      }
      return [{
        definitionId: definition.id,
        catalogItemId: row.item_id,
        version: row.version,
        active: row.active === 1,
        priceFen: row.price_fen,
        unit: config.unit ?? null,
        availableScopes: config.availableScopes ?? [],
        conflicts,
        lots: this.#unit.pharmacy.listInventoryLotsByMedication(context, row.item_id),
      }]
    })

    const laboratories = pciDataPackage.laboratories.flatMap((definition) => {
      const row = this.#laboratory(context, definition.referenceConcept)
      return row === undefined ? [] : [{ definitionId: definition.id, catalogItemId: row.service_id, version: row.version }]
    })

    const materialIds = pciDataPackage.materials.flatMap(({ item }) =>
      this.#unit.catalogRepository.hasInpatientSurgeryCatalogItem(
        context.workspaceId,
        context.epoch,
        item.id,
        'material',
      ) ? [item.id] : [],
    )

    return inpatientPciDataSchema.parse({
      package: pciDataPackage,
      contentHash: canonicalJsonHash(pciDataPackage),
      installed: { medications, laboratories, materialIds },
    })
  }

  prepare(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientPciDataPrepareRequestSchema.shape.input.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.pci-data.prepare',
      expectedVersions: {},
      dataSchema: inpatientPciDataSchema,
      authorize: () => {
        this.#unit.assertRole(context, ['administrator'])
        if (input.expectedEpoch !== context.epoch) {
          throw new InpatientError('INPATIENT_PCI_EPOCH_CONFLICT', 'PCI 数据准备的 Epoch 已变化，请刷新后重试')
        }
      },
    }, () => {
      const effects: CommandEffect[] = []
      this.#prepareMedications(context, effects)
      this.#prepareLaboratories(context, effects)
      for (const { item } of this.#unit.external.pciDataPackage.materials) {
        const inserted = this.#unit.catalogRepository.insertInpatientSurgeryCatalogIfAbsent(
          context.workspaceId,
          context.epoch,
          {
            itemId: item.id,
            kind: 'material',
            version: item.version,
            snapshotJson: JSON.stringify(storeMaterialSnapshot(item)),
          },
        )
        if (inserted) {
          effects.push({ kind: 'created', reference: `InpatientMaterial/${item.id}`, versionId: String(item.version) })
        }
      }
      return { data: this.read(context), effects }
    })
  }

  #prepareLaboratories(context: ActorContext, effects: CommandEffect[]): void {
    const pciDataPackage = this.#unit.external.pciDataPackage
    for (const definition of pciDataPackage.laboratories) {
      const current = this.#laboratory(context, definition.referenceConcept)
      const serviceId = current?.service_id ?? definition.id
      const old = current === undefined ? {} : z.record(z.string(), z.json()).parse(JSON.parse(current.config_json))
      const previousPrice = z.object({
        chargeDefinition: z.object({ priceFen: z.number().int().positive().safe() }).optional(),
      }).safeParse(old)
      const priceFen = previousPrice.success
        ? previousPrice.data.chargeDefinition?.priceFen ?? definition.priceFen
        : definition.priceFen
      const billing = {
        id: `inpatient-charge-${serviceId}`,
        version: 1,
        display: definition.nameZh,
        priceFen,
        currency: 'CNY',
        trigger: 'execution-completed',
        source: previousPrice.success && previousPrice.data.chargeDefinition !== undefined
          ? 'published-hospital-price'
          : `synthetic-pci-${pciDataPackage.version}`,
        availableScopes: ['inpatient'],
        effectiveOn: '2026-10-25',
      }
      const legacyPciConclusion = 'ClinMesh 固定合成资料支持的检验结果，仅用于仿真。'
      const legacyRefRangeSuffix = '（合成院内参考区间）'
      const oldLab = old.laboratoryService !== null && typeof old.laboratoryService === 'object' && !Array.isArray(old.laboratoryService)
        ? old.laboratoryService as Record<string, unknown>
        : undefined
      let nextLab: unknown = oldLab === undefined
        ? definition
        : oldLab.specimenContainer === undefined && definition.specimenContainer !== undefined
          ? { ...oldLab, specimenContainer: definition.specimenContainer }
          : oldLab
      if (oldLab !== undefined && nextLab !== null && typeof nextLab === 'object' && !Array.isArray(nextLab)) {
        const nextLabRecord = nextLab as Record<string, unknown>
        const reportDef = nextLabRecord.reportDefinition
        if (reportDef !== null && typeof reportDef === 'object' && !Array.isArray(reportDef)) {
          const reportDefRecord = reportDef as Record<string, unknown>
          const conclusionChanged = reportDefRecord.conclusionTemplate === legacyPciConclusion
          const oldResults = Array.isArray(reportDefRecord.results) ? reportDefRecord.results : undefined
          let resultsChanged = false
          const nextResults = oldResults?.map((item, idx) => {
            if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
            const itemRecord = item as Record<string, unknown>
            const refRange = itemRecord.referenceRange
            if (refRange === null || typeof refRange !== 'object' || Array.isArray(refRange)) return item
            const refRecord = refRange as Record<string, unknown>
            const expectedText = definition.reportDefinition.results[idx]?.referenceRange.text
            if (typeof refRecord.text === 'string' && refRecord.text.endsWith(legacyRefRangeSuffix)) {
              const stripped = refRecord.text.slice(0, -legacyRefRangeSuffix.length)
              if (expectedText === undefined || stripped === expectedText) {
                resultsChanged = true
                return { ...itemRecord, referenceRange: { ...refRecord, text: expectedText ?? stripped } }
              }
            }
            return item
          })
          if (conclusionChanged || resultsChanged) {
            nextLab = {
              ...nextLabRecord,
              reportDefinition: {
                ...reportDefRecord,
                ...(conclusionChanged ? { conclusionTemplate: definition.reportDefinition.conclusionTemplate } : {}),
                ...(resultsChanged && nextResults !== undefined ? { results: nextResults } : {}),
              },
            }
          }
        }
      }
      const oldNationalService = old.nationalService !== null && typeof old.nationalService === 'object' && !Array.isArray(old.nationalService)
        ? old.nationalService as Record<string, unknown>
        : undefined
      const nextNationalService = oldNationalService === undefined
        ? {
            code: 'CM-NHC-SERVICE-LABORATORY',
            display: '实验室检验服务',
            id: 'reference-service-synthetic-laboratory',
            system: 'urn:clinmesh:reference:nhc-medical-service',
            version: 'synthetic-2026',
          }
        : oldNationalService.display === '合成实验室检验服务'
          ? { ...oldNationalService, display: '实验室检验服务' }
          : old.nationalService
      const nextReportTemplate = old.reportTemplate === undefined || old.reportTemplate === legacyPciConclusion
        ? definition.reportDefinition.conclusionTemplate
        : old.reportTemplate
      const config = {
        ...old,
        ...(old.billingUnit === undefined || old.billingUnit === null
          ? {
              billingUnit: {
                code: 'ITEM',
                display: '项目',
                system: 'urn:clinmesh:wst:billing-unit',
                valueSet: 'urn:clinmesh:wst:value-set:billing-unit',
                version: `synthetic-pci-${pciDataPackage.version}`,
              },
            }
          : {}),
        ...(old.category === undefined
          ? {
              category: {
                code: 'LABORATORY',
                display: '实验室检验',
                system: 'urn:clinmesh:wst:service-category',
                valueSet: 'urn:clinmesh:wst:value-set:service-category',
                version: `synthetic-pci-${pciDataPackage.version}`,
              },
            }
          : {}),
        ...(old.chargeDefinition === undefined
          ? { chargeDefinition: { id: `charge-definition-${serviceId}`, currency: 'CNY', effectiveOn: '2026-10-25', priceFen } }
          : {}),
        ...(old.componentServiceIds === undefined ? { componentServiceIds: definition.componentServiceIds } : {}),
        ...(old.executingDepartmentId === undefined ? { executingDepartmentId: definition.executingDepartmentId } : {}),
        nationalService: nextNationalService,
        reportTemplate: nextReportTemplate,
        ...(old.requestCatalogItemIds === undefined ? { requestCatalogItemIds: [definition.referenceConcept.id] } : {}),
        ...(old.tatMinutes === undefined ? { tatMinutes: definition.tatMinutes } : {}),
        ...(old.availableScopes === undefined ? { availableScopes: ['outpatient', 'inpatient'] } : {}),
        laboratoryService: nextLab,
        ...(old.inpatientInvestigationBilling === undefined || old.inpatientInvestigationBilling === null
          ? { inpatientInvestigationBilling: billing }
          : {}),
        ...(old.insuranceCoverage === undefined ? { insuranceCoverage: CLASS_A_COVERAGE } : {}),
        ...(old.pciDataSupplement === undefined
          ? {
              pciDataSupplement: {
                synthetic: true,
                packageId: pciDataPackage.id,
                version: pciDataPackage.version,
                referenceRanges: 'synthetic-hospital',
              },
            }
          : {}),
      }
      if (current === undefined) {
        const inserted = this.#unit.catalogRepository.insertHospitalServiceIfAbsent(context.workspaceId, context.epoch, {
          serviceId,
          code: definition.localCode,
          nameZh: definition.nameZh,
          nameEn: definition.nameZh,
          configJson: JSON.stringify(config),
        })
        if (!inserted) {
          throw new InpatientError('INPATIENT_PCI_CATALOG_AMBIGUOUS', 'PCI 检验院内 ID 已被其他项目占用')
        }
        effects.push({ kind: 'created', reference: `HospitalService/${serviceId}`, versionId: '1' })
      } else if (JSON.stringify(config) !== JSON.stringify(old)) {
        this.#unit.catalogRepository.updateHospitalServiceConfigVersioned(
          context.workspaceId,
          context.epoch,
          serviceId,
          current.version,
          JSON.stringify(config),
        )
        effects.push({ kind: 'updated', reference: `HospitalService/${serviceId}`, versionId: String(current.version + 1) })
      }
    }
  }

  #prepareMedications(context: ActorContext, effects: CommandEffect[]): void {
    const pciDataPackage = this.#unit.external.pciDataPackage
    const defaultPack = getDefaultCompiledHospitalPack()
    const identities = new Map(
      pciDataPackage.medications.map(definition => [
        definition.id,
        this.#medication(context, definition.product)?.item_id ?? definition.id,
      ]),
    )
    for (const definition of pciDataPackage.medications) {
      const current = this.#medication(context, definition.product)
      const itemId = identities.get(definition.id)!
      const supplement = definition.hospitalSupplement
      const { sourceLocator: _sourceLocator, status: _status, ...productSnapshot } = definition.product
      const safety = getStandardMedicationSafety(defaultPack, itemId)
      const packageInsert = getStandardMedicationPackageInsert(defaultPack, itemId)
        ?? getStandardMedicationPackageInsert(defaultPack, definition.id)
      const routes = getStandardMedicationRoutes(defaultPack, itemId)
        ?? getStandardMedicationRoutes(defaultPack, definition.id)
      const defaults = {
        ...(safety ? { safety } : {}),
        ...(packageInsert ? { packageInsert } : {}),
        ...(routes ? routes : {}),
        ...(definition.id === 'medication-pci-iohexol' || definition.id === 'medication-pci-heparin'
          ? { surgicalBaseStock: true }
          : {}),
        product: productSnapshot,
        availableScopes: ['outpatient', 'inpatient'],
        unit: supplement.unit,
        dose: supplement.suggestedDoseText,
        frequency: supplement.frequencyCodes[0],
        route: supplement.route,
        inpatientDoses: [{ doseText: supplement.suggestedDoseText, quantity: supplement.suggestedQuantity }],
        inpatientDoseBasis: supplement.doseBasis,
        inpatientMaxDoseQuantity: supplement.maxDoseQuantity,
        allowedDoseTexts: [supplement.suggestedDoseText],
        allowedFrequencyCodes: supplement.frequencyCodes,
        allowedCombinationIds: [...identities.values()].filter(id => id !== itemId),
        allowedDiagnosisCatalogItemIds: [pciDataPackage.diagnosis.id],
        inpatientIndications: [pciDataPackage.diagnosis],
        inpatientBillingTrigger: 'dispense',
        allowedCourseDays: [1],
        defaultCourseDays: 1,
        allowedQuantities: [supplement.suggestedQuantity],
        defaultQuantity: supplement.suggestedQuantity,
        insuranceCoverage: CLASS_B_10_COVERAGE,
        pciDataSupplement: { packageId: pciDataPackage.id, version: pciDataPackage.version, ...supplement },
      }
      const old = current === undefined ? {} : z.record(z.string(), z.json()).parse(JSON.parse(current.config_json))
      const config: Record<string, unknown> = { ...old }
      const unitMismatch = old.unit !== undefined && old.unit !== null && old.unit !== supplement.unit
      if (current?.active === 1 && old.pciDataSupplement === undefined && Array.isArray(old.availableScopes)) {
        config.availableScopes = [...new Set([...z.array(z.string()).parse(old.availableScopes), 'inpatient'])]
      }
      for (const [key, value] of Object.entries(defaults)) {
        if (config[key] !== undefined && config[key] !== null) continue
        // 剂量、数量和上限均按补充单位声明，不能把按片的配置套给既有盒价。
        if (unitMismatch && [
          'dose',
          'allowedDoseTexts',
          'allowedQuantities',
          'defaultQuantity',
          'inpatientDoses',
          'inpatientDoseBasis',
          'inpatientMaxDoseQuantity',
        ].includes(key)) {
          continue
        }
        config[key] = value
      }
      if (current === undefined) {
        const inserted = this.#unit.catalogRepository.insertOutpatientMedicationIfAbsent(
          context.workspaceId,
          context.epoch,
          {
            itemId,
            code: definition.product.code,
            nameZh: definition.product.genericName,
            nameEn: definition.product.genericName,
            priceFen: supplement.priceFen,
            configJson: JSON.stringify(config),
          },
        )
        if (!inserted) {
          throw new InpatientError('INPATIENT_PCI_CATALOG_AMBIGUOUS', 'PCI 药品院内 ID 已被其他产品占用')
        }
        effects.push({ kind: 'created', reference: `HospitalMedication/${itemId}`, versionId: '1' })
      } else if (JSON.stringify(config) !== JSON.stringify(old)) {
        const { packageInsert: _nextInsert, surgicalBaseStock: _nextBaseStock, ...configWithoutBackfill } = config
        const { packageInsert: oldInsert, surgicalBaseStock: oldBaseStock, ...oldWithoutBackfill } = old
        const onlyBackfilled = ((oldInsert === undefined || oldInsert === null) || (oldBaseStock === undefined || oldBaseStock === null))
          && JSON.stringify(configWithoutBackfill) === JSON.stringify(oldWithoutBackfill)
        this.#unit.catalogRepository.updateOutpatientMedicationConfigJson(
          context.workspaceId,
          context.epoch,
          {
            itemId,
            expectedVersion: current.version,
            configJson: JSON.stringify(config),
            incrementVersion: !onlyBackfilled,
          },
        )
        if (!onlyBackfilled) {
          effects.push({ kind: 'updated', reference: `HospitalMedication/${itemId}`, versionId: String(current.version + 1) })
        }
      }
      if (!this.#unit.fhir.exists(context, 'Medication', itemId)) {
        this.#unit.fhir.create(context, {
          resourceType: 'Medication',
          id: itemId,
          status: current?.active === 0 ? 'inactive' : 'active',
          code: {
            coding: [{
              system: definition.product.system,
              version: definition.product.version,
              code: definition.product.code,
              display: definition.product.genericName,
            }],
            text: definition.product.genericName,
          },
        })
        effects.push({ kind: 'created', reference: `Medication/${itemId}`, versionId: '1' })
      }
      if (this.#unit.pharmacy.hasInventoryLotForMedication(context, itemId)) continue
      // 旧单位不同或停用项目只补目录资料；不制造数量口径不明的库存。
      if (current?.active === 0 || config.unit !== supplement.unit) continue
      const lotId = `lot-pci-${definition.id.replace('medication-pci-', '')}-20261025`
      const expiresOn = '2028-12-31'
      this.#unit.pharmacy.insertInventoryLot(context, {
        lotId,
        medicationId: itemId,
        locationId: 'location-pharmacist',
        lotNumber: `SYN-PCI-${definition.product.code}`,
        expiresOn,
        quantityOnHand: supplement.initialStock,
      })
      this.#unit.fhir.createProjection(context, {
        resourceType: 'InventoryItem',
        id: lotId,
        status: 'active',
        category: [{ text: 'PCI 药品批次' }],
        code: [{ text: definition.product.genericName }],
        baseUnit: { text: supplement.unit },
        netContent: { value: supplement.initialStock, unit: supplement.unit },
        instance: {
          lotNumber: `SYN-PCI-${definition.product.code}`,
          expiry: expiresOn,
          location: { reference: 'Location/location-pharmacist' },
        },
      }, { sourceModule: 'pharmacy' })
      effects.push({ kind: 'created', reference: `InventoryItem/${lotId}`, versionId: '1' })
    }
  }

  #medication(context: ActorContext, product: { id: string; system: string; version: string }) {
    const rows = this.#unit.catalogRepository.listMedicationsByProductRef(
      context.workspaceId,
      context.epoch,
      product,
    )
    if (rows.length > 1) {
      throw new InpatientError('INPATIENT_PCI_CATALOG_AMBIGUOUS', '同一具体药品产品匹配多个院内项目，须先明确映射')
    }
    return rows[0]
  }

  #laboratory(context: ActorContext, coding: { id: string; system: string; version: string }) {
    const rows = this.#unit.catalogRepository.listDoctorOrderableLabsByReferenceConcept(
      context.workspaceId,
      context.epoch,
      coding,
    )
    if (rows.length > 1) {
      throw new InpatientError('INPATIENT_PCI_CATALOG_AMBIGUOUS', '同一检验根项目匹配多个院内服务，须先明确映射')
    }
    return rows[0]
  }
}
