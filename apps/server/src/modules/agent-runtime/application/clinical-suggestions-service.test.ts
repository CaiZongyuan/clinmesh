import type { ClinicalSuggestionItem } from '@clinmesh/contracts/agent-sessions'
import { describe, expect, it } from 'vitest'
import {
  applyClinicalSuggestionResolution,
  mergeClinicalSuggestionsList,
  normalizeAndEnrichClinicalSuggestions,
  normalizeAndMergeClinicalOverview,
  toPublicClinicalOverview,
  toPublicClinicalSuggestions,
  toStoredClinicalOverview,
  toStoredClinicalSuggestionItems,
} from './clinical-suggestions-service.ts'

describe('clinical-suggestions-service', () => {
  const NOW = '2026-12-14T10:00:00.000Z'

  it('normalizes and enriches all 4 clinical domains, blocking physicalExamination and flagging allergy/duplicate/gate safety rules', async () => {
    const mockExecutor = async (
      _convId: number,
      opId: string,
    ): Promise<unknown> => {
      if (opId === 'catalog.clinical.read') {
        return {
          diagnoses: [
            { id: 'dx-cap', code: 'J18.900', nameZh: '社区获得性肺炎', nameEn: 'Community-acquired pneumonia' },
          ],
          laboratory: [
            {
              id: 'lab-cbc',
              nameZh: '血常规 + CRP',
              version: 3,
              allowedIndicationCodes: ['infection-screening', 'clinical-evaluation'],
              outpatientBilling: {
                id: 'bill-cbc',
                version: 1,
                priceFen: 3500,
                currency: 'CNY',
                unit: '项',
                source: 'hospital-fee-schedule',
                effectiveOn: '2026-01-01',
              },
            },
          ],
          medications: [
            {
              id: 'med-amox',
              nameZh: '阿莫西林胶囊',
              allowedDoseTexts: ['0.5 g'],
              allowedFrequencyCodes: ['TID'],
              allowedRouteCodes: ['PO'],
              allowedCourseDays: [3, 5, 7],
              allowedQuantities: [1, 2],
              defaultDoseText: '0.5 g',
              defaultFrequencyCode: 'TID',
              defaultRouteCode: 'PO',
              defaultCourseDays: 5,
              defaultQuantity: 2,
            },
            {
              id: 'med-azith',
              nameZh: '阿奇霉素片',
              allowedDoseTexts: ['0.5 g'],
              allowedFrequencyCodes: ['QD'],
              allowedRouteCodes: ['PO'],
              allowedCourseDays: [3, 5],
              allowedQuantities: [1, 2],
              defaultDoseText: '0.5 g',
              defaultFrequencyCode: 'QD',
              defaultRouteCode: 'PO',
              defaultCourseDays: 3,
              defaultQuantity: 1,
            },
          ],
        }
      }
      if (opId === 'doctor.case.get') {
        return {
          allergies: [{ substance: '青霉素', display: '青霉素过敏' }],
          diagnosis: { confirmation: { entries: [] } },
          laboratoryRequests: {
            requests: [{ catalogItemId: 'lab-cbc', status: 'ordered' }],
          },
          imagingRequests: { requests: [] },
          pathologyRequests: { requests: [] },
          examinationRequests: { requests: [] },
        }
      }
      if (opId === 'doctor.case.imaging-services.list') {
        return {
          items: [
            {
              id: 'img-chest-ct',
              name: '胸部CT平扫',
              version: 2,
              outpatientBilling: {
                id: 'bill-ct',
                version: 1,
                priceFen: 24000,
                currency: 'CNY',
                unit: '次',
                source: 'hospital-fee-schedule',
                effectiveOn: '2026-01-01',
              },
            },
          ],
        }
      }
      if (opId === 'doctor.case.examination-services.list') {
        return {
          items: [{ id: 'exam-ecg', name: '12导联心电图', version: 1 }],
        }
      }
      return { items: [] }
    }

    const result = await normalizeAndEnrichClinicalSuggestions({
      rawSuggestions: [
        {
          id: 'rec-hpi',
          domain: 'record',
          field: 'historyOfPresentIllness',
          proposedValue: '患者近3天发热伴咳嗽、黄痰，最高体温38.6℃。',
          rationale: '整合问诊主诉与现病史关键时序',
        },
        {
          id: 'rec-pe-blocked',
          domain: 'record',
          field: 'physicalExamination',
          proposedValue: '双肺呼吸音粗',
        },
        {
          id: 'dx-1',
          domain: 'diagnosis',
          code: 'J18.900',
          role: 'primary',
          verificationStatus: 'refuted', // primary + refuted is coerced to provisional
          rationale: '发热咳嗽伴肺部感染表现',
        },
        {
          id: 'lab-1',
          domain: 'investigation',
          subKind: 'laboratory',
          catalogItemId: 'lab-cbc',
          indication: '评估感染炎症指标',
        },
        {
          id: 'img-1',
          domain: 'investigation',
          subKind: 'imaging',
          catalogItemId: 'img-chest-ct',
          indication: '明确肺部渗出病灶',
        },
        {
          id: 'img-missing',
          domain: 'investigation',
          subKind: 'imaging',
          catalogItemId: 'img-nonexistent',
          display: '不存在的影像项',
        },
        {
          id: 'rx-allergy',
          domain: 'prescription',
          catalogItemId: 'med-amox',
        },
        {
          id: 'rx-safe',
          domain: 'prescription',
          catalogItemId: 'med-azith',
          courseDays: 5,
        },
      ],
      defaultSource: 'agent',
      defaultSourceLabel: 'AI 助手',
      nowIso: NOW,
      conversationId: 1,
      caseId: 'case-1',
      executeHisOperation: mockExecutor,
    })

    // physicalExamination is hard-blocked and dropped
    expect(result.dropped).toHaveLength(1)
    expect(result.dropped[0]?.id).toBe('rec-pe-blocked')
    expect(result.dropped[0]?.reason).toContain('PHYSICAL_EXAM_SOURCE_NOT_ALLOWED')

    expect(result.valid).toHaveLength(7)

    // 1. Record suggestion
    const rec = result.valid.find(item => item.id === 'rec-hpi')
    expect(rec?.domain).toBe('record')
    if (rec?.domain === 'record') {
      expect(rec.field).toBe('historyOfPresentIllness')
      expect(rec.title).toContain('现病史')
    }

    // 2. Diagnosis matched by ICD code and coerced from primary+refuted -> provisional
    const dx = result.valid.find(item => item.id === 'dx-1')
    expect(dx?.domain).toBe('diagnosis')
    if (dx?.domain === 'diagnosis') {
      expect(dx.catalogItemId).toBe('dx-cap')
      expect(dx.display).toBe('社区获得性肺炎')
      expect(dx.role).toBe('primary')
      expect(dx.verificationStatus).toBe('provisional')
    }

    // 3. Laboratory enriched with reviewedService, priceText, indicationCode, and duplicate warning
    const lab = result.valid.find(item => item.id === 'lab-1')
    expect(lab?.domain).toBe('investigation')
    if (lab?.domain === 'investigation') {
      expect(lab.actionable).toBe(true)
      expect(lab.priceText).toBe('¥ 35.00')
      expect(lab.indicationCode).toBe('clinical-evaluation')
      expect(lab.reviewedService?.version).toBe(3)
      expect(lab.safetyWarning).toContain('防重复检查提醒')
    }

    // 4. Imaging matched and enriched
    const img = result.valid.find(item => item.id === 'img-1')
    expect(img?.domain).toBe('investigation')
    if (img?.domain === 'investigation') {
      expect(img.actionable).toBe(true)
      expect(img.priceText).toBe('¥ 240.00')
      expect(img.reviewedService?.id).toBe('img-chest-ct')
      expect(img.safetyWarning).toBeUndefined()
    }

    // 5. Missing catalog imaging item degrades cleanly to actionable=false
    const missingImg = result.valid.find(item => item.id === 'img-missing')
    expect(missingImg?.domain).toBe('investigation')
    if (missingImg?.domain === 'investigation') {
      expect(missingImg.actionable).toBe(false)
      expect(missingImg.unavailableReason).toContain('未匹配')
    }

    // 6. Penicillin cross-reactivity triggers deterministic safetyBlocker on Amoxicillin
    const rxAllergy = result.valid.find(item => item.id === 'rx-allergy')
    expect(rxAllergy?.domain).toBe('prescription')
    if (rxAllergy?.domain === 'prescription') {
      expect(rxAllergy.safetyBlocker).toContain('过敏红线')
      expect(rxAllergy.safetyBlocker).toContain('青霉素')
      expect(rxAllergy.routeCode).toBe('PO')
      expect(rxAllergy.safetyWarning).toContain('主诊断确诊')
    }

    // 7. Azithromycin has no allergy blocker, keeps custom courseDays=5, gets primary dx gate warning
    const rxSafe = result.valid.find(item => item.id === 'rx-safe')
    expect(rxSafe?.domain).toBe('prescription')
    if (rxSafe?.domain === 'prescription') {
      expect(rxSafe.safetyBlocker).toBeUndefined()
      expect(rxSafe.courseDays).toBe(5)
      expect(rxSafe.routeCode).toBe('PO')
      expect(rxSafe.safetyWarning).toContain('前置门禁提示')
    }
  })

  it('merges by clinical identity key, transitions resolution statuses, and round-trips through JSON persistence cleanly', () => {
    const first: ClinicalSuggestionItem = {
      id: 'sug-dx-1',
      domain: 'diagnosis',
      source: 'agent',
      sourceLabel: 'AI 助手',
      title: '上呼吸道感染',
      status: 'pending',
      catalogItemId: 'dx-uri',
      display: '上呼吸道感染',
      role: 'primary',
      verificationStatus: 'provisional',
      createdAt: NOW,
      updatedAt: NOW,
    }
    const updatedSameKey: ClinicalSuggestionItem = {
      ...first,
      id: 'sug-dx-2',
      verificationStatus: 'confirmed',
      rationale: '补充新证据',
      createdAt: '2026-12-14T10:05:00.000Z',
      updatedAt: '2026-12-14T10:05:00.000Z',
    }

    const merged = mergeClinicalSuggestionsList([first], [updatedSameKey])
    expect(merged).toHaveLength(1)
    expect(merged[0]?.id).toBe('sug-dx-1')
    expect(merged[0]?.createdAt).toBe(NOW)
    if (merged[0]?.domain === 'diagnosis') {
      expect(merged[0].verificationStatus).toBe('confirmed')
    }

    const accepted = applyClinicalSuggestionResolution(merged[0]!, 'accept', '2026-12-14T10:06:00.000Z')
    expect(accepted.status).toBe('accepted')
    const undone = applyClinicalSuggestionResolution(accepted, 'undo', '2026-12-14T10:07:00.000Z')
    expect(undone.status).toBe('pending')
    const dismissed = applyClinicalSuggestionResolution(undone, 'dismiss', '2026-12-14T10:08:00.000Z')
    expect(dismissed.status).toBe('dismissed')
    const restored = applyClinicalSuggestionResolution(dismissed, 'restore', '2026-12-14T10:09:00.000Z')
    expect(restored.status).toBe('pending')

    const stored = toStoredClinicalSuggestionItems([restored])
    const publicItems = toPublicClinicalSuggestions({ items: stored })
    expect(publicItems).toHaveLength(1)
    expect(publicItems[0]).toEqual(restored)
  })

  it('remaps NHSA reference IDs to hospital formulary, normalizes dosages/quantities, hydrates true reference meds/ICD-10, and drops unverified IDs', async () => {
    const mockExecutor = async (
      _convId: number,
      opId: string,
      rawArgs: unknown,
    ): Promise<unknown> => {
      const args = (rawArgs ?? {}) as Record<string, unknown>
      if (opId === 'catalog.clinical.read') {
        return {
          diagnoses: [
            { id: 'dx-ua', code: 'I20.000', nameZh: '不稳定型心绞痛' },
          ],
          laboratory: [],
          medications: [
            {
              id: 'medication-nitroglycerin',
              nameZh: '硝酸甘油片',
              strength: '0.5 mg',
              outpatientPackage: { unit: '瓶', packSize: 100, priceFen: 3000 },
              safety: {
                maximumDailyQuantity: 8,
                pharmacologyClasses: ['nitrate'],
                indicationPrefixes: ['I20', 'I21'],
                doseLimits: { unit: 'mg', minimumSingleDose: 0.5, maximumSingleDose: 1, maximumDailyDose: 4 },
              },
              allowedDoseTexts: ['0.5 mg'],
              allowedFrequencyCodes: ['PRN'],
              allowedRouteCodes: ['SL', 'PO'],
              allowedCourseDays: [1, 3, 7, 14, 30],
              allowedQuantities: [1],
              defaultDoseText: '0.5 mg',
              defaultFrequencyCode: 'PRN',
              defaultRouteCode: 'SL',
              defaultCourseDays: 3,
              defaultQuantity: 1,
            },
            {
              id: 'medication-pci-aspirin',
              nameZh: '阿司匹林肠溶片',
              strength: '100 mg',
              outpatientPackage: { unit: '盒', packSize: 30, priceFen: 1500 },
              safety: {
                maximumDailyQuantity: 3,
                pharmacologyClasses: ['antiplatelet-aspirin'],
                indicationPrefixes: ['I20', 'I21'],
                doseLimits: { unit: 'mg', minimumSingleDose: 50, maximumSingleDose: 300, maximumDailyDose: 300 },
              },
              allowedDoseTexts: ['100 mg'],
              allowedFrequencyCodes: ['QD'],
              allowedRouteCodes: ['PO'],
              allowedCourseDays: [1, 7, 14, 30],
              allowedQuantities: [1],
              defaultDoseText: '100 mg',
              defaultFrequencyCode: 'QD',
              defaultRouteCode: 'PO',
              defaultCourseDays: 14,
              defaultQuantity: 1,
            },
          ],
        }
      }
      if (opId === 'doctor.case.get') {
        return {
          allergies: [],
          diagnosis: {
            confirmation: {
              entries: [{ catalogItemId: 'dx-ua', role: 'primary', verificationStatus: 'confirmed' }],
            },
          },
          medicationConclusion: {},
        }
      }
      if (opId === 'reference.medications.search') {
        const q = String(args.query ?? '')
        if (q.includes('XC01DAX') || q.includes('硝酸甘油')) {
          return {
            items: [{
              id: 'nhsa-medication-product:nhsa-drugs@2026-01-09.r4:XC01DAX072A001010100202',
              code: 'XC01DAX072A001010100202',
              genericName: '硝酸甘油片',
              brandName: null,
              dosageForm: '片剂',
              strength: '0.5mg',
              packageDescription: '100片/瓶',
              manufacturer: '参考药厂',
              approvalNumber: '国药准字H0001',
              sourceLocator: 'nhsa.csv:1',
              status: 'active',
              system: 'urn:clinmesh:reference:nhsa-medication-product',
              version: 'nhsa-drugs@2026-01-09.r4',
              defaultRouteCode: 'SL',
              allowedRouteCodes: ['SL', 'PO'],
            }],
          }
        }
        if (q.includes('依折麦布') || q.includes('XREF999')) {
          return {
            items: [{
              id: 'nhsa-medication-product:nhsa-drugs@2026-01-09.r4:XREF999',
              code: 'XREF999',
              genericName: '依折麦布片',
              brandName: null,
              dosageForm: '片剂',
              strength: '10mg',
              packageDescription: '10片/盒',
              manufacturer: '参考药厂',
              approvalNumber: '国药准字H0002',
              sourceLocator: 'nhsa.csv:2',
              status: 'active',
              system: 'urn:clinmesh:reference:nhsa-medication-product',
              version: 'nhsa-drugs@2026-01-09.r4',
              defaultRouteCode: 'PO',
              allowedRouteCodes: ['PO'],
            }],
          }
        }
        return { items: [] }
      }
      if (opId === 'reference.diagnoses.search') {
        const q = String(args.query ?? '')
        if (q.includes('I21.4') || q.includes('心肌梗死')) {
          return {
            items: [{
              id: 'icd10:cn-clinical-2.0:I21.401',
              code: 'I21.401',
              display: '急性非ST段抬高型心肌梗死',
              system: 'urn:clinmesh:reference:icd10-cn-clinical-2.0',
              version: '2.0',
              sourceLocator: 'icd10.csv:42',
              status: 'active',
            }],
          }
        }
        return { items: [] }
      }
      return { items: [] }
    }

    const result = await normalizeAndEnrichClinicalSuggestions({
      rawSuggestions: [
        // Exact broken inputs observed in screenshot -> remapped to hospital formulary & normalized!
        {
          id: 'rx-ntg',
          domain: 'prescription',
          catalogItemId: 'nhsa-medication-product:nhsa-drugs@2026-01-09.r4:XC01DAX072A001010100202',
          title: '硝酸甘油片舌下含服（prn）',
          doseText: '0.5mg',
          frequencyCode: 'prn',
          routeCode: 'SL',
          courseDays: 3,
          quantity: 15,
        },
        {
          id: 'rx-asa',
          domain: 'prescription',
          catalogItemId: 'nhsa-medication-product:nhsa-drugs@2026-01-09.r4:XN02BAA056A001010100454',
          title: '阿司匹林负荷量 300mg（待排除禁忌）',
          doseText: '0.3g (负荷量)',
          frequencyCode: 'qd',
          routeCode: 'PO',
          courseDays: 1,
          quantity: 1,
        },
        // Reference-only medication not stocked in hospital -> hydrated with full referenceProduct!
        {
          id: 'rx-ref-only',
          domain: 'prescription',
          catalogItemId: 'nhsa-medication-product:nhsa-drugs@2026-01-09.r4:XREF999',
          title: '依折麦布片',
          doseText: '10 mg',
          frequencyCode: 'qd',
          routeCode: 'SL', // invalid for oral tablet -> snapped to defaultRouteCode PO
          courseDays: 45, // clamped to <= 30
          quantity: 1,
        },
        // Completely fabricated medication -> dropped!
        {
          id: 'rx-fake',
          domain: 'prescription',
          catalogItemId: 'nhsa-medication-product:fake:ZZZZ999',
          title: '神仙救心丹',
          doseText: '1 粒',
          frequencyCode: 'qd',
          routeCode: 'PO',
          courseDays: 3,
          quantity: 1,
        },
        // Reference ICD-10 diagnosis -> hydrated with full referenceConcept!
        {
          id: 'dx-nstemi',
          domain: 'diagnosis',
          code: 'I21.4',
          display: '急性非 ST 段抬高型心肌梗死',
          role: 'primary',
          verificationStatus: 'confirmed',
        },
        // Fabricated diagnosis -> dropped!
        {
          id: 'dx-fake',
          domain: 'diagnosis',
          code: 'Z99.999',
          display: '不存在的编造诊断',
          role: 'secondary',
          verificationStatus: 'provisional',
        },
      ],
      defaultSource: 'agent',
      defaultSourceLabel: 'AI 助手',
      nowIso: NOW,
      conversationId: 2,
      caseId: 'case-acs',
      executeHisOperation: mockExecutor,
    })

    expect(result.dropped.map(d => d.id)).toEqual(['rx-fake', 'dx-fake'])
    expect(result.valid).toHaveLength(4)

    const ntg = result.valid.find(item => item.id === 'rx-ntg')
    expect(ntg?.domain).toBe('prescription')
    if (ntg?.domain === 'prescription') {
      expect(ntg.catalogItemId).toBe('medication-nitroglycerin')
      expect(ntg.sourceTrack).toBe('hospital')
      expect(ntg.title).toBe('硝酸甘油片')
      expect(ntg.display).toBe('硝酸甘油片')
      expect(ntg.doseText).toBe('0.5 mg')
      expect(ntg.frequencyCode).toBe('PRN')
      expect(ntg.routeCode).toBe('SL')
      expect(ntg.quantity).toBe(1) // Whole-bottle count instead of 15!
    }

    const asa = result.valid.find(item => item.id === 'rx-asa')
    expect(asa?.domain).toBe('prescription')
    if (asa?.domain === 'prescription') {
      expect(asa.catalogItemId).toBe('medication-pci-aspirin')
      expect(asa.sourceTrack).toBe('hospital')
      expect(asa.title).toBe('阿司匹林肠溶片')
      expect(asa.doseText).toBe('300 mg')
      expect(asa.frequencyCode).toBe('QD')
      expect(asa.instructions).toContain('负荷量')
      expect(asa.safetyWarning).toContain('待排除禁忌')
    }

    const refOnly = result.valid.find(item => item.id === 'rx-ref-only')
    expect(refOnly?.domain).toBe('prescription')
    if (refOnly?.domain === 'prescription') {
      expect(refOnly.sourceTrack).toBe('reference')
      expect(refOnly.referenceProduct?.id).toBe('nhsa-medication-product:nhsa-drugs@2026-01-09.r4:XREF999')
      expect(refOnly.routeCode).toBe('PO')
      expect(refOnly.courseDays).toBe(30)
    }

    const nstemi = result.valid.find(item => item.id === 'dx-nstemi')
    expect(nstemi?.domain).toBe('diagnosis')
    if (nstemi?.domain === 'diagnosis') {
      expect(nstemi.catalogItemId).toBe('icd10:cn-clinical-2.0:I21.401')
      expect(nstemi.code).toBe('I21.401')
      expect(nstemi.referenceConcept?.id).toBe('icd10:cn-clinical-2.0:I21.401')
    }
  })

  it('drops premature prescriptions during passive ambient rounds when primary diagnosis is not yet confirmed', async () => {
    const result = await normalizeAndEnrichClinicalSuggestions({
      rawSuggestions: [
        {
          id: 'rx-premature',
          domain: 'prescription',
          catalogItemId: 'medication-pci-aspirin',
          title: '阿司匹林肠溶片',
        },
      ],
      defaultSource: 'ambient',
      defaultSourceLabel: '随问诊 · 第1轮',
      nowIso: NOW,
      conversationId: 3,
      caseId: 'case-early',
      executeHisOperation: async (_convId, opId) => {
        if (opId === 'catalog.clinical.read') {
          return {
            diagnoses: [],
            laboratory: [],
            medications: [{ id: 'medication-pci-aspirin', nameZh: '阿司匹林肠溶片', defaultDoseText: '100 mg', defaultFrequencyCode: 'QD', defaultRouteCode: 'PO', defaultCourseDays: 7, defaultQuantity: 1 }],
          }
        }
        if (opId === 'doctor.case.get') {
          return { diagnosis: { confirmation: { entries: [{ catalogItemId: 'dx-1', role: 'primary', verificationStatus: 'provisional' }] } } }
        }
        return {}
      },
    })

    expect(result.valid).toHaveLength(0)
    expect(result.dropped).toHaveLength(1)
    expect(result.dropped[0]?.reason).toContain('主诊断尚未确诊')
  })

  it('unwraps nested { available, service } investigation lists and fuzzy-matches lab/exam suggestions with full reviewedService pricing', async () => {
    const billing = (id: string, priceFen: number) => ({
      id,
      version: 1,
      priceFen,
      currency: 'CNY' as const,
      unit: '次',
      source: 'hospital-fee-schedule',
      effectiveOn: '2026-08-24',
    })

    const result = await normalizeAndEnrichClinicalSuggestions({
      rawSuggestions: [
        { id: 'lab-cbc', domain: 'investigation', subKind: 'laboratory', title: '血常规', display: '血常规' },
        { id: 'lab-dd', domain: 'investigation', subKind: 'laboratory', title: 'D-二聚体', display: 'D-二聚体' },
        { id: 'lab-ctni', domain: 'investigation', subKind: 'laboratory', title: '高敏心肌肌钙蛋白 I（动态 ≥2 次）', display: '高敏心肌肌钙蛋白 I（动态 ≥2 次）' },
        { id: 'exam-ecg', domain: 'investigation', subKind: 'examination', title: '立即 12 导联心电图', display: '立即 12 导联心电图', indication: '急性胸痛排查心肌梗死' },
        { id: 'img-ct', domain: 'investigation', subKind: 'imaging', catalogItemId: 'img-cta', display: '冠脉CTA', indication: '排查冠脉狭窄' },
      ],
      defaultSource: 'ambient',
      defaultSourceLabel: '随问诊 · 第2轮',
      nowIso: NOW,
      conversationId: 4,
      caseId: 'case-chest-pain',
      executeHisOperation: async (_convId, opId) => {
        if (opId === 'catalog.clinical.read') {
          return { diagnoses: [], laboratory: [], medications: [] }
        }
        if (opId === 'doctor.case.get') {
          return { laboratoryRequests: { requests: [] }, examinationRequests: { requests: [] }, imagingRequests: { requests: [] } }
        }
        if (opId === 'doctor.case.laboratory-catalog.search') {
          return {
            items: [
              { id: 'lab-svc-cbc', nameZh: '血常规（五分类）', version: 2, allowedIndicationCodes: ['clinical-evaluation'], outpatientBilling: billing('p-cbc', 2500) },
              { id: 'lab-svc-ddimer', nameZh: 'D-二聚体检测', version: 2, allowedIndicationCodes: ['clinical-evaluation'], outpatientBilling: billing('p-dd', 6800) },
              { id: 'lab-svc-ctni', nameZh: '高敏心肌肌钙蛋白I测定', version: 2, allowedIndicationCodes: ['clinical-evaluation'], outpatientBilling: billing('p-ctni', 9500) },
            ],
          }
        }
        if (opId === 'doctor.case.examination-services.list') {
          return {
            items: [{
              available: true,
              service: { id: 'examination-ecg-12-lead', name: '12导联心电图', version: 3, outpatientBilling: billing('p-ecg', 3000) },
            }],
          }
        }
        if (opId === 'doctor.case.imaging-services.list') {
          return {
            items: [{
              available: true,
              service: { id: 'img-cta', name: '冠脉CTA', version: 2, outpatientBilling: billing('p-cta', 68000) },
            }],
          }
        }
        return { items: [] }
      },
    })

    expect(result.dropped).toHaveLength(0)
    expect(result.valid).toHaveLength(5)

    for (const sug of result.valid) {
      expect(sug.domain).toBe('investigation')
      if (sug.domain === 'investigation') {
        expect(sug.actionable).toBe(true)
        expect(sug.reviewedService?.outpatientBilling?.priceFen).toBeGreaterThan(0)
        expect(sug.priceText).toMatch(/^¥ \d+\.\d{2}$/)
      }
    }

    const ctni = result.valid.find(item => item.id === 'lab-ctni')
    if (ctni?.domain === 'investigation') {
      expect(ctni.catalogItemId).toBe('lab-svc-ctni')
      expect(ctni.display).toBe('高敏心肌肌钙蛋白I测定')
      expect(ctni.priceText).toBe('¥ 95.00')
    }

    const ecg = result.valid.find(item => item.id === 'exam-ecg')
    if (ecg?.domain === 'investigation') {
      expect(ecg.catalogItemId).toBe('examination-ecg-12-lead')
      expect(ecg.display).toBe('12导联心电图')
      expect(ecg.reviewedService?.version).toBe(3)
      expect(ecg.priceText).toBe('¥ 30.00')
    }
  })

  it('strictly prefers modern caseLabCatalog (血常规（五分类）) over legacy lab-cbc (血常规 · 发热) when both catalogs exist', async () => {
    const billing = (id: string, priceFen: number) => ({
      id,
      version: 1,
      priceFen,
      currency: 'CNY' as const,
      unit: '项',
      source: 'hospital-fee-schedule',
      effectiveOn: '2026-08-24',
    })

    const result = await normalizeAndEnrichClinicalSuggestions({
      rawSuggestions: [
        { id: 'sug-cbc-shorthand', domain: 'investigation', subKind: 'laboratory', title: '血常规', display: '血常规' },
        { id: 'sug-cbc-legacy-id', domain: 'investigation', subKind: 'laboratory', catalogItemId: 'lab-cbc', display: '血常规' },
      ],
      defaultSource: 'agent',
      defaultSourceLabel: 'AI 助手',
      nowIso: NOW,
      conversationId: 9,
      caseId: 'case-modern-lab',
      executeHisOperation: async (_convId, opId) => {
        if (opId === 'catalog.clinical.read') {
          return {
            diagnoses: [],
            laboratory: [
              {
                id: 'lab-cbc',
                nameZh: '血常规',
                version: 1,
                allowedIndicationCodes: ['fever'],
                outpatientBilling: billing('legacy-cbc', 2000),
              },
            ],
            medications: [],
          }
        }
        if (opId === 'doctor.case.get') {
          return { laboratoryRequests: { requests: [] } }
        }
        if (opId === 'doctor.case.laboratory-catalog.search') {
          return {
            items: [
              {
                id: 'lab-modern-cbc-5part',
                nameZh: '血常规（五分类）',
                version: 4,
                allowedIndicationCodes: ['clinical-evaluation'],
                outpatientBilling: billing('modern-cbc', 2500),
              },
            ],
          }
        }
        return { items: [] }
      },
    })

    expect(result.dropped).toHaveLength(0)
    expect(result.valid).toHaveLength(2)
    for (const item of result.valid) {
      expect(item.domain).toBe('investigation')
      if (item.domain === 'investigation') {
        expect(item.catalogItemId).toBe('lab-modern-cbc-5part')
        expect(item.display).toBe('血常规（五分类）')
        expect(item.indicationCode).toBe('clinical-evaluation')
        expect(item.priceText).toBe('¥ 25.00')
        expect(item.actionable).toBe(true)
      }
    }
  })

  it('normalizes, incrementally merges, and round-trips 4-card clinicalOverview payloads cleanly', () => {
    const round1 = normalizeAndMergeClinicalOverview({
      existing: null,
      nowIso: NOW,
      roundNumber: 1,
      rawPatch: {
        keyInfo: {
          summary: '67 岁男性，间断胸骨后压榨样闷痛 6 小时伴出汗。',
          missingInfo: '尚缺乏既往过敏史及心电图/心肌标志物结果。',
        },
        diagnosis: {
          summary: '典型急性胸痛伴出汗，高度警惕急性冠脉综合征。',
          items: [
            {
              name: '急性冠脉综合征',
              roleLabel: '主诊断（待查）',
              tone: 'danger',
              rationale: '老年男性胸骨后压榨样痛伴大汗。',
              missingEvidence: '12 导联心电图及高敏肌钙蛋白 I',
            },
            {
              name: '', // invalid empty name should be dropped safely
              rationale: 'ignored',
            },
          ],
        },
      },
    })

    expect(round1.updatedSections).toEqual(['keyInfo', 'diagnosis'])
    expect(round1.overview?.keyInfo?.summary).toContain('67 岁男性')
    expect(round1.overview?.diagnosis?.items).toHaveLength(1)
    expect(round1.overview?.workup).toBeUndefined()
    expect(round1.overview?.roundNumber).toBe(1)

    // Round 2 incrementally adds workup & treatment without overwriting keyInfo/diagnosis
    const later = '2026-12-14T10:15:00.000Z'
    const round2 = normalizeAndMergeClinicalOverview({
      existing: round1.overview,
      nowIso: later,
      roundNumber: 2,
      rawPatch: {
        workup: {
          goal: '明确心肌坏死并排除肺栓塞',
          strategy: '优先心电图与高敏肌钙蛋白 I，同步 D-二聚体排查。',
          items: [
            { name: '12 导联心电图', statusLabel: '优先急查', tone: 'info', purpose: '捕捉 ST-T 缺血变化' },
          ],
        },
        treatment: {
          goal: '确证主诊断后启动双联抗血小板与强化他汀',
          items: [
            { name: '阿司匹林肠溶片 + 氯吡格雷', statusLabel: '待确证后启用', tone: 'info', purpose: 'ACS 核心抗栓基石' },
          ],
        },
      },
    })

    expect(round2.updatedSections).toEqual(['workup', 'treatment'])
    expect(round2.overview?.keyInfo?.summary).toContain('67 岁男性')
    expect(round2.overview?.diagnosis?.items).toHaveLength(1)
    expect(round2.overview?.workup?.items).toHaveLength(1)
    expect(round2.overview?.treatment?.items).toHaveLength(1)
    expect(round2.overview?.updatedAt).toBe(later)
    expect(round2.overview?.roundNumber).toBe(2)

    // Round-trip through ClinMeshClinicalSuggestionsDoc serializer/parser
    const stored = toStoredClinicalOverview(round2.overview)
    const publicOverview = toPublicClinicalOverview({ items: [], overview: stored })
    expect(publicOverview).toEqual(round2.overview)
    // Backwards-compatible legacy doc without overview field returns null
    expect(toPublicClinicalOverview({ items: [] })).toBeNull()
  })

  it('preserves autoApplied=true on accept, sets autoApplied=false on undo, and strictly sanitizes outpatientBilling passthrough fields', async () => {
    const mockExecutor = async (_convId: number, opId: string): Promise<unknown> => {
      if (opId === 'doctor.case.laboratory-catalog.search') {
        return {
          items: [
            {
              id: 'lab-glu',
              nameZh: '空腹血糖',
              version: 2,
              allowedIndicationCodes: ['clinical-evaluation'],
              outpatientBilling: {
                id: 'bill-glu',
                version: 1,
                priceFen: 1500,
                currency: 'CNY',
                unit: '项',
                source: 'hospital-fee-schedule',
                effectiveOn: '2026-01-01',
                extraUnsupportedKey: 'must-be-stripped',
              },
            },
            {
              id: 'lab-zero-price',
              nameZh: '零元未定价检验',
              version: 1,
              allowedIndicationCodes: ['clinical-evaluation'],
              outpatientBilling: {
                id: 'bill-zero',
                version: 1,
                priceFen: 0,
                currency: 'CNY',
                unit: '项',
                source: 'hospital-fee-schedule',
                effectiveOn: '2026-01-01',
              },
            },
          ],
        }
      }
      if (opId === 'doctor.case.get') {
        return {
          allergies: [],
          diagnosis: { confirmation: { entries: [] } },
          laboratoryRequests: { requests: [] },
        }
      }
      return { items: [] }
    }

    const res = await normalizeAndEnrichClinicalSuggestions({
      rawSuggestions: [
        { id: 'sug-glu', domain: 'investigation', subKind: 'laboratory', catalogItemId: 'lab-glu', display: '空腹血糖' },
        { id: 'sug-zero', domain: 'investigation', subKind: 'laboratory', catalogItemId: 'lab-zero-price', display: '零元未定价检验' },
      ],
      defaultSource: 'agent',
      defaultSourceLabel: 'AI 助手',
      nowIso: NOW,
      conversationId: 1,
      caseId: 'case-1',
      executeHisOperation: mockExecutor,
    })

    const glu = res.valid.find(item => item.id === 'sug-glu')
    expect(glu?.domain).toBe('investigation')
    if (glu?.domain === 'investigation') {
      expect(glu.actionable).toBe(true)
      expect(glu.reviewedService?.outpatientBilling).toEqual({
        id: 'bill-glu',
        version: 1,
        priceFen: 1500,
        currency: 'CNY',
        unit: '项',
        source: 'hospital-fee-schedule',
        effectiveOn: '2026-01-01',
      })
    }

    const zero = res.valid.find(item => item.id === 'sug-zero')
    expect(zero?.domain).toBe('investigation')
    if (zero?.domain === 'investigation') {
      expect(zero.actionable).toBe(false)
      expect(zero.unavailableReason).toContain('未配置本院门诊价格')
    }

    const accepted = applyClinicalSuggestionResolution(glu!, 'accept', '2026-12-14T10:05:00.000Z')
    expect(accepted.status).toBe('accepted')
    expect(accepted.autoApplied).toBe(true)

    const undone = applyClinicalSuggestionResolution(accepted, 'undo', '2026-12-14T10:06:00.000Z')
    expect(undone.status).toBe('pending')
    expect(undone.autoApplied).toBe(false)
  })

  it('sets safetyBlocker on off-indication hospital medication suggestions when a confirmed primary diagnosis exists', async () => {
    const result = await normalizeAndEnrichClinicalSuggestions({
      rawSuggestions: [
        {
          id: 'rx-off-indication',
          domain: 'prescription',
          catalogItemId: 'medication-oseltamivir',
          title: '磷酸奥司他韦胶囊',
          doseText: '75 mg',
          frequencyCode: 'BID',
          routeCode: 'PO',
          courseDays: 5,
          quantity: 1,
        },
        {
          id: 'rx-on-indication',
          domain: 'prescription',
          catalogItemId: 'medication-amlodipine',
          title: '苯磺酸氨氯地平片',
          doseText: '5 mg',
          frequencyCode: 'QD',
          routeCode: 'PO',
          courseDays: 14,
          quantity: 1,
        },
      ],
      defaultSource: 'agent',
      defaultSourceLabel: 'AI 助手',
      nowIso: NOW,
      conversationId: 12,
      caseId: 'case-htn-indication',
      executeHisOperation: async (_convId, opId) => {
        if (opId === 'catalog.clinical.read') {
          return {
            diagnoses: [],
            laboratory: [],
            medications: [
              {
                id: 'medication-oseltamivir',
                nameZh: '磷酸奥司他韦胶囊',
                defaultDoseText: '75 mg',
                defaultFrequencyCode: 'BID',
                defaultRouteCode: 'PO',
                allowedRouteCodes: ['PO'],
                defaultCourseDays: 5,
                allowedCourseDays: [5],
                defaultQuantity: 1,
                safety: {
                  pharmacologyClasses: ['antiviral-neuraminidase-inhibitor'],
                  indicationPrefixes: ['J09', 'J10', 'J11'],
                  doseLimits: { unit: 'mg', minimumSingleDose: 75, maximumSingleDose: 75, maximumDailyDose: 150 },
                  maximumDailyQuantity: 2,
                },
              },
              {
                id: 'medication-amlodipine',
                nameZh: '苯磺酸氨氯地平片',
                defaultDoseText: '5 mg',
                defaultFrequencyCode: 'QD',
                defaultRouteCode: 'PO',
                allowedRouteCodes: ['PO'],
                defaultCourseDays: 14,
                allowedCourseDays: [7, 14, 30],
                defaultQuantity: 1,
                safety: {
                  pharmacologyClasses: ['calcium-channel-blocker'],
                  indicationPrefixes: ['I10', 'I11', 'I20'],
                  doseLimits: { unit: 'mg', minimumSingleDose: 2.5, maximumSingleDose: 10, maximumDailyDose: 10 },
                  maximumDailyQuantity: 2,
                },
              },
            ],
          }
        }
        if (opId === 'doctor.case.get') {
          return {
            allergies: [],
            diagnosis: {
              confirmation: {
                entries: [
                  { catalogItemId: 'dx-htn', code: 'I10', role: 'primary', verificationStatus: 'confirmed' },
                ],
              },
            },
          }
        }
        return {}
      },
    })

    expect(result.dropped).toHaveLength(0)
    const offIndication = result.valid.find(item => item.id === 'rx-off-indication')
    expect(offIndication?.domain).toBe('prescription')
    if (offIndication?.domain === 'prescription') {
      expect(offIndication.safetyBlocker).toContain('磷酸奥司他韦胶囊')
      expect(offIndication.safetyBlocker).toContain('I10')
      expect(offIndication.safetyBlocker).toContain('J09、J10、J11')
    }

    const onIndication = result.valid.find(item => item.id === 'rx-on-indication')
    expect(onIndication?.domain).toBe('prescription')
    if (onIndication?.domain === 'prescription') {
      expect(onIndication.safetyBlocker).toBeUndefined()
    }
  })
})
