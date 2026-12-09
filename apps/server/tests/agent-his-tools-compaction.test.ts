import { describe, expect, it } from 'vitest'
import { compactHisOperationOutput } from '../src/modules/agent-runtime/application/agent-his-tools.ts'

describe('agent-his-tools compactHisOperationOutput', () => {
  it('retains outpatientPackage, unit, priceFen, and all 22+ medications in catalog.clinical.read', () => {
    const rawMedications = Array.from({ length: 24 }, (_, idx) => ({
      id: `medication-synth-${idx + 1}`,
      nameZh: `合成药品${idx + 1}`,
      strength: '75 mg',
      packageDescription: '14片/盒',
      unit: '盒',
      baseUnit: '片',
      outpatientPackage: { unit: '盒', packSize: 14, priceFen: 1400 },
      priceFen: 1400,
      defaultCourseDays: 14,
      defaultQuantity: 1,
      allowedDoseTexts: ['75 mg'],
      allowedFrequencyCodes: ['QD'],
      allowedRouteCodes: ['PO'],
      packageInsert: { disclaimer: '合成教学参考，非真实上市产品法定说明书' },
    }))
    const compacted = compactHisOperationOutput('catalog.clinical.read', {
      diagnoses: [{ id: 'diag-1', code: 'I25.1', nameZh: '冠状动脉粥样硬化性心脏病' }],
      medications: rawMedications,
    }) as { diagnoses: unknown[]; medications: Array<Record<string, unknown>> }

    expect(compacted.medications).toHaveLength(24)
    expect(compacted.medications[23]).toEqual({
      id: 'medication-synth-24',
      nameZh: '合成药品24',
      strength: '75 mg',
      packageDescription: '14片/盒',
      unit: '盒',
      outpatientPackage: { unit: '盒', packSize: 14, priceFen: 1400 },
      priceFen: 1400,
      defaultCourseDays: 14,
      defaultQuantity: 1,
      allowedDoseTexts: ['75 mg'],
      allowedFrequencyCodes: ['QD'],
      allowedRouteCodes: ['PO'],
    })
  })

  it('projects real reference medication fields in reference.medications.search', () => {
    const compacted = compactHisOperationOutput('reference.medications.search', {
      total: 1,
      items: [{
        id: 'nhsa-med-1',
        genericName: '阿司匹林肠溶片',
        brandName: '拜阿司匹灵',
        dosageForm: '片剂',
        strength: '100mg',
        packageDescription: '铝塑包装；30片/盒',
        manufacturer: '示例药企',
        defaultRouteCode: 'PO',
        allowedRouteCodes: ['PO'],
      }],
    }) as { total: number; items: Array<Record<string, unknown>> }

    expect(compacted).toEqual({
      total: 1,
      items: [{
        id: 'nhsa-med-1',
        genericName: '阿司匹林肠溶片',
        brandName: '拜阿司匹灵',
        dosageForm: '片剂',
        strength: '100mg',
        packageDescription: '铝塑包装；30片/盒',
        manufacturer: '示例药企',
        defaultRouteCode: 'PO',
        allowedRouteCodes: ['PO'],
      }],
    })
  })
})
