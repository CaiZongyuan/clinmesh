import type { ReferenceMedicationCatalogItem } from '@clinmesh/contracts/reference-data'
import { describe, expect, it } from 'vitest'
import {
  computePrescriptionRegimenQuantity,
  parsePrescriptionShorthand,
  type OutpatientPrescriptionMedication,
} from './prescription-shorthand.ts'

const metoprolol: OutpatientPrescriptionMedication = {
  allowedCombinationIds: ['medication-aspirin'],
  allowedCourseDays: [7, 14, 28, 30],
  allowedDoseTexts: ['47.5 mg'],
  allowedFrequencyCodes: ['QD'],
  allowedQuantities: [1],
  allowedRouteCodes: ['PO'],
  defaultCourseDays: 14,
  defaultDoseText: '47.5 mg',
  defaultFrequencyCode: 'QD',
  defaultQuantity: 1,
  defaultRouteCode: 'PO',
  dosageForm: '片剂',
  id: 'medication-metoprolol',
  nameEn: 'Metoprolol succinate sustained-release tablets',
  nameZh: '琥珀酸美托洛尔缓释片',
  packageDescription: '7片/盒',
  priceFen: 80,
  safety: {
    pharmacologyClasses: ['beta-blocker'],
    indicationPrefixes: ['I10', 'I20', 'I25'],
    doseLimits: { unit: 'mg', minimumSingleDose: 23.75, maximumSingleDose: 190, maximumDailyDose: 190 },
    maximumDailyQuantity: 4,
  },
  strength: '47.5 mg',
  unit: '片',
  version: 1,
}

const aspirin: OutpatientPrescriptionMedication = {
  allowedCombinationIds: ['medication-metoprolol'],
  allowedCourseDays: [7, 14, 28],
  allowedDoseTexts: ['100 mg'],
  allowedFrequencyCodes: ['QD'],
  allowedQuantities: [7, 14, 28],
  allowedRouteCodes: ['PO'],
  defaultCourseDays: 14,
  defaultDoseText: '100 mg',
  defaultFrequencyCode: 'QD',
  defaultQuantity: 14,
  defaultRouteCode: 'PO',
  dosageForm: '片剂',
  id: 'medication-aspirin',
  nameEn: 'Aspirin enteric-coated tablets',
  nameZh: '阿司匹林肠溶片',
  strength: '100 mg',
  unit: '片',
  version: 1,
}

const referenceProd: ReferenceMedicationCatalogItem = {
  allowedRouteCodes: ['PO'],
  approvalNumber: '国药准字H20260001',
  brandName: '合成品牌',
  code: 'ref-oseltamivir',
  defaultRouteCode: 'PO',
  dosageForm: '胶囊',
  genericName: '磷酸奥司他韦胶囊',
  id: 'ref-osel-1',
  manufacturer: '合成制药有限公司',
  packageDescription: '10粒/盒',
  sourceLocator: 'synthetic',
  status: 'active',
  strength: '75 mg',
  system: 'https://example.test/meds',
  version: '1',
}

function baseContext(overrides: Partial<Parameters<typeof parsePrescriptionShorthand>[1]> = {}) {
  return {
    activeSource: 'local' as const,
    atCapacity: false,
    canCombineLocal: () => true,
    excludedIds: new Set<string>(),
    localCatalog: [metoprolol, aspirin],
    locale: 'zh-CN' as const,
    referenceProducts: [referenceProd],
    ...overrides,
  }
}

describe('computePrescriptionRegimenQuantity', () => {
  it('calculates auto quantity from dose strength, scheduled frequency, and course days', () => {
    expect(computePrescriptionRegimenQuantity(metoprolol, {
      doseText: '47.5 mg',
      frequencyCode: 'QD',
      courseDays: 28,
    })).toBe(28)
    expect(computePrescriptionRegimenQuantity(metoprolol, {
      doseText: '95 mg',
      frequencyCode: 'QD',
      courseDays: 14,
    })).toBe(28)
  })
})

describe('parsePrescriptionShorthand', () => {
  it('parses valid Chinese name or pinyin shorthand with auto-calculated quantity', () => {
    const parsed = parsePrescriptionShorthand('美托洛尔 47.5mg qd 28天', baseContext())
    expect(parsed).not.toBeNull()
    expect(parsed?.selection).toEqual({ kind: 'local', medication: metoprolol })
    expect(parsed?.fields).toEqual({
      courseDays: 28,
      doseText: '47.5 mg',
      frequencyCode: 'QD',
      quantity: 28,
      routeCode: 'PO',
    })

    // Pinyin initials + space-separated dose also works
    const pinyin = parsePrescriptionShorthand('aspl 100 mg qd 14天', baseContext())
    expect(pinyin?.selection).toEqual({ kind: 'local', medication: aspirin })
    expect(pinyin?.fields.quantity).toBe(14)
  })

  it('rejects out-of-range dose, disallowed frequency, disallowed course days, or >30 days', () => {
    // 500mg exceeds metoprolol maximumSingleDose (190mg)
    expect(parsePrescriptionShorthand('美托洛尔 500mg qd 14天', baseContext())).toBeNull()
    // BID is not in metoprolol.allowedFrequencyCodes (['QD'])
    expect(parsePrescriptionShorthand('美托洛尔 47.5mg bid 14天', baseContext())).toBeNull()
    // 10天 is not in allowedCourseDays ([7, 14, 28, 30])
    expect(parsePrescriptionShorthand('美托洛尔 47.5mg qd 10天', baseContext())).toBeNull()
    // 60天 exceeds 30-day max
    expect(parsePrescriptionShorthand('美托洛尔 47.5mg qd 60天', baseContext())).toBeNull()
    // Plain single-token query is not a shorthand command
    expect(parsePrescriptionShorthand('美托洛尔', baseContext())).toBeNull()
  })

  it('returns null when ambiguous, at capacity, or non-combinable, and permits mixed-source shorthand without locking', () => {
    const secondAspirin = { ...aspirin, id: 'medication-aspirin-2', nameZh: '阿司匹林泡腾片' }
    expect(parsePrescriptionShorthand('阿司匹林 100mg qd 14天', baseContext({
      localCatalog: [aspirin, secondAspirin],
    }))).toBeNull()

    expect(parsePrescriptionShorthand('美托洛尔 47.5mg qd 28天', baseContext({
      atCapacity: true,
    }))).toBeNull()

    expect(parsePrescriptionShorthand('美托洛尔 47.5mg qd 28天', baseContext({
      canCombineLocal: () => false,
    }))).toBeNull()

    // Mixed-source: even if another reference item is already in excludedIds, local shorthand parses cleanly.
    const mixedLocal = parsePrescriptionShorthand('美托洛尔 47.5mg qd 28天', baseContext({
      excludedIds: new Set([referenceProd.id]),
    }))
    expect(mixedLocal).not.toBeNull()
    expect(mixedLocal?.selection).toEqual({ kind: 'local', medication: metoprolol })
  })

  it('parses national reference product shorthand when explicit dose and frequency are provided', () => {
    const parsed = parsePrescriptionShorthand('奥司他韦 75mg bid 5天', baseContext({
      activeSource: 'reference',
    }))
    expect(parsed).not.toBeNull()
    expect(parsed?.selection).toEqual({ kind: 'reference', product: referenceProd })
    expect(parsed?.fields).toEqual({
      courseDays: 5,
      doseText: '75 mg',
      frequencyCode: 'BID',
      quantity: 1,
      routeCode: 'PO',
    })
  })
})
