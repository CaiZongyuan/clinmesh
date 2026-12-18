import type {
  MedicationPackageInsert,
  MedicationRoute,
  MedicationSafetyRule,
} from '@clinmesh/contracts/medication-safety'
import { SURGICAL_LOCATIONS } from '@clinmesh/core/inpatient-surgery-consent'
import type { FhirRepository, RepositoryContext } from '../../../kernel/index.ts'
import { CLASS_A_COVERAGE } from '../../billing/ports.ts'
import {
  getDefaultCompiledHospitalPack,
  getStandardMedicationDoseBasis,
  getStandardMedicationPackageInsert,
  getStandardMedicationRoutes,
  getStandardMedicationSafety,
  storeMaterialSnapshot,
  type HospitalBaseline,
  type HospitalCatalogRepository,
  type InpatientSurgeryCatalog,
  type StructuredHospitalOrganization,
} from '../../hospital-catalog/index.ts'
import { syntheticAccounts } from '../../identity/ports.ts'

function createSurgicalLidocaineProduct(manufacturer: string) {
  return {
    id: 'synthetic-medication-product-surgical-lidocaine',
    code: 'CM-NHSA-PRODUCT-SURGICAL-LIDOCAINE',
    system: 'urn:clinmesh:reference:nhsa-medication-product',
    version: 'clinmesh-synthetic-medications-2026-11-24',
    approvalNumber: 'CM-SYNTHETIC-SURGICAL-LIDOCAINE',
    brandName: null,
    dosageForm: '注射剂',
    genericName: '盐酸利多卡因注射液',
    manufacturer,
    packageDescription: '5mL:100mg×5支/盒',
    strength: '5 mL:100 mg',
  } as const
}

const INTRAOPERATIVE_NURSING_SERVICES = [
  {
    serviceId: 'hospital-service-intraoperative-interventional-nursing',
    code: 'HOSP-SVC-INTRAOP-INTERVENTIONAL-NURSING',
    nameZh: '术中介入专科护理',
    nameEn: 'Intraoperative Interventional Specialty Nursing',
    executingDepartmentId: 'location-catheterization-lab',
    priceFen: 8000,
    procedureIds: [
      'hospital-surgery-1',
      'hospital-surgery-2',
      'hospital-surgery-3',
      'hospital-surgery-7',
      'hospital-surgery-8',
    ],
  },
  {
    serviceId: 'hospital-service-intraoperative-surgical-nursing',
    code: 'HOSP-SVC-INTRAOP-SURGICAL-NURSING',
    nameZh: '术中手术室专科护理',
    nameEn: 'Intraoperative Operating Room Specialty Nursing',
    executingDepartmentId: 'location-operating-center',
    priceFen: 10000,
    procedureIds: ['hospital-surgery-5'],
  },
] as const

const POSTOPERATIVE_WARD_NURSING_SERVICES = [
  {
    serviceId: 'hospital-service-postop-ecg-monitoring',
    code: 'HOSP-SVC-POSTOP-ECG-MONITORING',
    nameZh: '术后持续心电监护',
    nameEn: 'Postoperative Continuous ECG Monitoring',
    priceFen: 6000,
    reportTemplate: '病房护士执行术后持续心电、血压、血氧监护并记录病情观察。',
  },
  {
    serviceId: 'hospital-service-postop-puncture-immobilization',
    code: 'HOSP-SVC-POSTOP-PUNCTURE-IMMOBILIZATION',
    nameZh: '穿刺部位压迫止血与肢体制动护理',
    nameEn: 'Post-PCI Puncture Site Compression and Limb Immobilization Nursing',
    priceFen: 4000,
    reportTemplate: '病房护士观察穿刺点渗血、血肿及远端动脉搏动，规范压迫止血与肢体制动护理。',
  },
  {
    serviceId: 'hospital-service-postop-wound-vital-nursing',
    code: 'HOSP-SVC-POSTOP-WOUND-VITAL-NURSING',
    nameZh: '术后常规切口与生命体征护理',
    nameEn: 'Postoperative Routine Wound and Vital Signs Nursing',
    priceFen: 3500,
    reportTemplate: '病房护士观察手术切口敷料、引流及生命体征，落实术后常规病房护理。',
  },
] as const

export interface SeedInpatientEnvironmentOptions {
  readonly currencyCode?: string | undefined
  readonly defaultManufacturer?: string | undefined
  readonly resolveMedicationDoseBasis?: ((id: string) => { amount: number; unit: string } | undefined) | undefined
  readonly resolveMedicationRoutes?: ((id: string) => { defaultRouteCode: MedicationRoute; allowedRouteCodes: MedicationRoute[] } | undefined) | undefined
  readonly resolveMedicationSafety?: ((id: string) => MedicationSafetyRule | undefined) | undefined
  readonly resolvePackageInsert?: ((id: string) => MedicationPackageInsert | undefined) | undefined
  readonly skipPackageInsertBackfill?: boolean | undefined
  readonly surgeryCatalog?: InpatientSurgeryCatalog | undefined
  readonly wards?: StructuredHospitalOrganization['wards'] | undefined
}

export function backfillMedicationPackageInsertsFromCatalog(
  catalogRepository: HospitalCatalogRepository,
  context: RepositoryContext,
  resolveInsert: (id: string) => MedicationPackageInsert | undefined = (id) =>
    getStandardMedicationPackageInsert(getDefaultCompiledHospitalPack(), id),
): void {
  const missing = catalogRepository.listMedicationItemIdsMissingPackageInsert(
    context.workspaceId,
    context.epoch,
  )
  for (const itemId of missing) {
    const packageInsert = resolveInsert(itemId)
    if (packageInsert !== undefined) {
      catalogRepository.setMedicationPackageInsertIfMissing(
        context.workspaceId,
        context.epoch,
        itemId,
        JSON.stringify(packageInsert),
      )
    }
  }
}

export const inpatientEducationServiceId = 'hospital-service-diabetes-education'

export function seedInpatientEnvironmentFromPorts(
  catalogRepository: HospitalCatalogRepository,
  fhir: FhirRepository,
  context: RepositoryContext,
  medications: HospitalBaseline['catalog']['medications'],
  options?: SeedInpatientEnvironmentOptions,
): void {
  const defaultPack = getDefaultCompiledHospitalPack()
  const currencyCode = options?.currencyCode ?? defaultPack.raw.hospital.currency.code
  const defaultManufacturer = options?.defaultManufacturer ?? defaultPack.catalog.standardMedications.defaultManufacturer
  const resolveInsert = options?.resolvePackageInsert ?? ((id: string) => getStandardMedicationPackageInsert(defaultPack, id))
  const resolveDoseBasis = options?.resolveMedicationDoseBasis ?? ((id: string) => getStandardMedicationDoseBasis(defaultPack, id))
  const resolveRoutes = options?.resolveMedicationRoutes ?? ((id: string) => getStandardMedicationRoutes(defaultPack, id))
  const resolveSafety = options?.resolveMedicationSafety ?? ((id: string) => getStandardMedicationSafety(defaultPack, id))

  if (!options?.skipPackageInsertBackfill) {
    backfillMedicationPackageInsertsFromCatalog(catalogRepository, context, resolveInsert)
  }

  const surgeryCatalog = options?.surgeryCatalog ?? defaultPack.inpatientSurgeryCatalog
  const wards = options?.wards ?? defaultPack.organization.wards
  const surgicalLidocaineProduct = createSurgicalLidocaineProduct(defaultManufacturer)

  const existingSurgeryItems = new Set(
    catalogRepository
      .listInpatientSurgeryCatalog(context.workspaceId, context.epoch)
      .map(row => row.item_id),
  )
  for (const [kind, items] of [
    ['procedure', surgeryCatalog.procedures],
    ['material', surgeryCatalog.materials.map(storeMaterialSnapshot)],
  ] as const) {
    for (const item of items) {
      if (!existingSurgeryItems.has(item.id)) {
        catalogRepository.insertInpatientSurgeryCatalogIfAbsent(
          context.workspaceId,
          context.epoch,
          {
            itemId: item.id,
            kind,
            version: item.version,
            snapshotJson: JSON.stringify(item),
          },
        )
      }
    }
  }

  for (const medication of medications) {
    catalogRepository.setMedicationInpatientDefaultsIfMissing(
      context.workspaceId,
      context.epoch,
      medication.id,
      medication.unit,
      JSON.stringify([{ doseText: medication.defaultDose, quantity: 1 }]),
    )
  }

  // 合成本院有界规则；编码身份取自锁定临床版，不据此宣称通用临床适应症。
  for (const [medicationId, code, row] of [
    ['medication-amlodipine', 'I10.x09', 12457],
    ['medication-metformin', 'E11.900', 7261],
    ['medication-acetaminophen', 'R50.900', 27266],
  ] as const) {
    catalogRepository.setMedicationInpatientIndicationsIfMissing(
      context.workspaceId,
      context.epoch,
      medicationId,
      JSON.stringify([{
        id: `nhsa-diagnosis:nhc-icd10-clinical@2022.r4:${code}`,
        system: 'urn:clinmesh:reference:nhsa-diagnosis',
        version: '2022',
        code,
        sourceLocator: `cn-health:nhc-icd10-clinical@2022.r4:diagnosis:${row}`,
      }]),
    )
  }

  catalogRepository.setHospitalServiceInpatientExecutionDefaultsIfMissing(
    context.workspaceId,
    context.epoch,
    inpatientEducationServiceId,
  )

  const lidocaineConfig = {
    availableScopes: ['surgical-base'],
    surgicalBaseStock: true,
    unit: 'mL',
    dose: '5 mL',
    frequency: 'ONCE',
    route: '注射',
    ...resolveRoutes('medication-surgical-lidocaine')!,
    product: surgicalLidocaineProduct,
    inpatientDoses: [
      { doseText: '5 mL', quantity: 5 },
      { doseText: '100 mg', quantity: 5 },
    ],
    inpatientDoseBasis: resolveDoseBasis('medication-surgical-lidocaine')!,
    inpatientMaxDoseQuantity: 20,
    allowedFrequencyCodes: ['ONCE'],
    allowedCombinationIds: [],
    inpatientBillingTrigger: 'dispense',
    insuranceCoverage: CLASS_A_COVERAGE,
    safety: resolveSafety('medication-surgical-lidocaine')!,
    packageInsert: resolveInsert('medication-surgical-lidocaine')!,
  }
  catalogRepository.insertOutpatientMedicationIfAbsent(context.workspaceId, context.epoch, {
    itemId: 'medication-surgical-lidocaine',
    code: 'SURGICAL-LIDOCAINE',
    nameZh: '盐酸利多卡因注射液',
    nameEn: 'Lidocaine Hydrochloride Injection',
    priceFen: 120,
    configJson: JSON.stringify(lidocaineConfig),
  })
  catalogRepository.markSurgicalBaseStockMedications(context.workspaceId, context.epoch, [
    'medication-pci-heparin',
    'medication-nitroglycerin',
    'medication-sodium-chloride',
    'medication-pci-iohexol',
  ])

  for (const nursing of INTRAOPERATIVE_NURSING_SERVICES) {
    const config = {
      availableScopes: ['inpatient'],
      billingUnit: {
        code: 'SESSION',
        display: '次',
        system: 'urn:clinmesh:wst:billing-unit',
        valueSet: 'urn:clinmesh:wst:value-set:billing-unit',
        version: 'synthetic-surgery-nursing-2026-11-24',
      },
      category: {
        code: 'NURSING',
        display: '专科护理',
        system: 'urn:clinmesh:wst:service-category',
        valueSet: 'urn:clinmesh:wst:value-set:service-category',
        version: 'synthetic-surgery-nursing-2026-11-24',
      },
      chargeDefinition: {
        id: `charge-definition-${nursing.serviceId}`,
        currency: currencyCode,
        effectiveOn: '2026-11-24',
        priceFen: nursing.priceFen,
      },
      componentServiceIds: [],
      executingDepartmentId: nursing.executingDepartmentId,
      insuranceCoverage: CLASS_A_COVERAGE,
      nationalService: {
        code: 'CM-NHC-SERVICE-SURGICAL-NURSING',
        display: '合成术中专科护理服务',
        id: `reference-service-${nursing.serviceId}`,
        system: 'urn:clinmesh:reference:nhc-medical-service',
        version: 'synthetic-2026-11-24',
      },
      reportTemplate: `${nursing.nameZh}随对应术式完成自动联动计费。`,
      requestCatalogItemIds: [],
      tatMinutes: 30,
      inpatientBillingTrigger: 'surgery-completion',
      surgicalProcedureIds: [...nursing.procedureIds],
    }
    catalogRepository.insertHospitalServiceIfAbsent(context.workspaceId, context.epoch, {
      serviceId: nursing.serviceId,
      code: nursing.code,
      nameZh: nursing.nameZh,
      nameEn: nursing.nameEn,
      configJson: JSON.stringify(config),
    })
  }

  for (const nursing of POSTOPERATIVE_WARD_NURSING_SERVICES) {
    const config = {
      availableScopes: ['inpatient'],
      billingUnit: {
        code: 'SESSION',
        display: '次',
        system: 'urn:clinmesh:wst:billing-unit',
        valueSet: 'urn:clinmesh:wst:value-set:billing-unit',
        version: 'synthetic-postop-ward-nursing-2026-11-25',
      },
      category: {
        code: 'NURSING',
        display: '病房护理',
        system: 'urn:clinmesh:wst:service-category',
        valueSet: 'urn:clinmesh:wst:value-set:service-category',
        version: 'synthetic-postop-ward-nursing-2026-11-25',
      },
      chargeDefinition: {
        id: `charge-definition-${nursing.serviceId}`,
        currency: currencyCode,
        effectiveOn: '2026-11-25',
        priceFen: nursing.priceFen,
      },
      componentServiceIds: [],
      executingDepartmentId: 'ward-general',
      insuranceCoverage: CLASS_A_COVERAGE,
      nationalService: {
        code: 'CM-NHC-SERVICE-POSTOP-WARD-NURSING',
        display: '合成术后病房护理服务',
        id: `reference-service-${nursing.serviceId}`,
        system: 'urn:clinmesh:reference:nhc-medical-service',
        version: 'synthetic-2026-11-25',
      },
      reportTemplate: nursing.reportTemplate,
      requestCatalogItemIds: [],
      tatMinutes: 30,
      inpatientBillingTrigger: 'execution',
    }
    catalogRepository.insertHospitalServiceIfAbsent(context.workspaceId, context.epoch, {
      serviceId: nursing.serviceId,
      code: nursing.code,
      nameZh: nursing.nameZh,
      nameEn: nursing.nameEn,
      configJson: JSON.stringify(config),
    })
  }

  const exists = (type: string, id: string) => fhir.exists(context, type, id)
  const hasResourceRow = (type: string, id: string) =>
    fhir.exists(context, type, id, { includeDeleted: true })

  if (!hasResourceRow('Medication', 'medication-surgical-lidocaine')) {
    fhir.create(context, {
      resourceType: 'Medication',
      id: 'medication-surgical-lidocaine',
      status: 'active',
      code: {
        coding: [{
          system: surgicalLidocaineProduct.system,
          version: surgicalLidocaineProduct.version,
          code: surgicalLidocaineProduct.code,
          display: surgicalLidocaineProduct.genericName,
        }],
        text: surgicalLidocaineProduct.genericName,
      },
    })
  }

  for (const account of syntheticAccounts.filter(account =>
    ['inpatient-doctor', 'ward-nurse', 'medical-records', 'medical-insurance'].includes(account.roleCode),
  )) {
    if (!hasResourceRow('Practitioner', account.practitionerId)) {
      fhir.create(context, {
        resourceType: 'Practitioner',
        id: account.practitionerId,
        active: true,
        name: [{ text: account.name }],
      })
    }
    if (['medical-records', 'medical-insurance'].includes(account.roleCode) && !hasResourceRow('Location', `location-${account.roleCode}`)) {
      fhir.create(context, {
        resourceType: 'Location',
        id: `location-${account.roleCode}`,
        status: 'active',
        name: `${account.name}工作区`,
        managingOrganization: { reference: 'Organization/organization-clinmesh' },
      })
    }
    if (['medical-records', 'medical-insurance'].includes(account.roleCode) && !hasResourceRow('PractitionerRole', `practitioner-role-${account.roleCode}`)) {
      fhir.create(context, {
        resourceType: 'PractitionerRole',
        id: `practitioner-role-${account.roleCode}`,
        active: true,
        practitioner: { reference: `Practitioner/${account.practitionerId}` },
        organization: { reference: 'Organization/organization-clinmesh' },
        code: [{ text: account.roleCode }],
        location: [{ reference: `Location/location-${account.roleCode}` }],
      })
    }
  }

  for (const surgicalLocation of SURGICAL_LOCATIONS) {
    if (!hasResourceRow('Location', surgicalLocation.id)) {
      fhir.create(context, {
        resourceType: 'Location',
        id: surgicalLocation.id,
        status: 'active',
        name: surgicalLocation.name,
        managingOrganization: { reference: 'Organization/organization-clinmesh' },
        form: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/location-physical-type', code: 'ro' }] },
      })
    }
  }

  for (const [surgeonId, surgeonName, title] of [
    ['practitioner-surgeon-chief', '林海', '主任医师'],
    ['practitioner-surgeon-attending', '陈铭', '主治医师'],
  ] as const) {
    if (!hasResourceRow('Practitioner', surgeonId)) {
      fhir.create(context, {
        resourceType: 'Practitioner',
        id: surgeonId,
        active: true,
        name: [{ text: surgeonName }],
        qualification: [{ code: { text: title } }],
      })
    }
  }

  for (const ward of wards) {
    const wardId = ward.id
    const suffix = wardId.startsWith('ward-') ? wardId.slice('ward-'.length) : wardId
    if (catalogRepository.findInpatientWard(context.workspaceId, context.epoch, wardId) !== undefined) {
      if (wardId === 'ward-general') {
        // 仅升级原默认显示名；稳定引用、自定义名称和临床事实保持原样。
        const firstRoom = ward.rooms[0]
        const bedNumbers = firstRoom?.bedNumbers ?? [1, 2, 3]
        for (const [type, id, oldName, newName] of [
          ['Organization', ward.organizationId, '合成住院内科', ward.organizationName],
          ['Location', wardId, '内科病区', ward.name],
          ...(firstRoom === undefined ? [] : [['Location', firstRoom.id, '内科病区101室', `${ward.name}101室`] as const]),
          ...bedNumbers.map(number => ['Location', `bed-${suffix}-${number}`, `内科病区${number}床`, `${ward.name}${number}床`] as const),
        ] as const) {
          if (!exists(type, id)) continue
          const resource = fhir.read(context, type, id)
          if (resource.name === oldName) {
            fhir.update(context, { ...resource, name: newName }, resource.meta!.versionId!)
          }
        }
        catalogRepository.updateInpatientWardNameIfMatches(
          context.workspaceId,
          context.epoch,
          wardId,
          '内科病区',
          ward.name,
        )
      }
      continue
    }

    const organizationId = ward.organizationId
    if (!hasResourceRow('Organization', organizationId)) {
      fhir.create(context, {
        resourceType: 'Organization',
        id: organizationId,
        active: true,
        name: ward.organizationName,
        partOf: { reference: 'Organization/organization-clinmesh' },
      })
    }
    fhir.create(context, {
      resourceType: 'Location',
      id: wardId,
      status: 'active',
      name: ward.name,
      managingOrganization: { reference: `Organization/${organizationId}` },
      form: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/location-physical-type', code: 'wa' }] },
    })
    catalogRepository.insertInpatientWard(context.workspaceId, context.epoch, {
      wardId,
      organizationId,
      name: ward.name,
    })

    for (const room of ward.rooms) {
      const roomCode = room.id.split('-').at(-1) ?? '101'
      fhir.create(context, {
        resourceType: 'Location',
        id: room.id,
        status: 'active',
        name: `${ward.name}${roomCode}室`,
        partOf: { reference: `Location/${wardId}` },
        managingOrganization: { reference: `Organization/${organizationId}` },
        form: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/location-physical-type', code: 'ro' }] },
      })
      for (const number of room.bedNumbers) {
        const bedId = `bed-${suffix}-${number}`
        fhir.create(context, {
          resourceType: 'Location',
          id: bedId,
          status: 'active',
          name: `${ward.name}${number}床`,
          partOf: { reference: `Location/${room.id}` },
          managingOrganization: { reference: `Organization/${organizationId}` },
          form: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/location-physical-type', code: 'bd' }] },
        })
        catalogRepository.insertInpatientBed(context.workspaceId, context.epoch, {
          bedId,
          wardId,
          roomId: room.id,
          name: `${number}床`,
          dailyPriceFen: room.bedPriceFen,
        })
      }
    }

    for (const roleCode of ['inpatient-doctor', 'ward-nurse']) {
      const roleId = `practitioner-role-${roleCode}${suffix === 'general' ? '' : `-${suffix}`}`
      if (!hasResourceRow('PractitionerRole', roleId)) {
        fhir.create(context, {
          resourceType: 'PractitionerRole',
          id: roleId,
          active: true,
          practitioner: { reference: `Practitioner/practitioner-${roleCode}` },
          organization: { reference: `Organization/${organizationId}` },
          code: [{ text: roleCode }],
          location: [{ reference: `Location/${wardId}` }],
        })
      }
    }
  }
}
