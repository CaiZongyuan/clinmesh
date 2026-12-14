import type { ClinicalSuggestionItem } from '@clinmesh/contracts/agent-sessions'
import { describe, expect, it } from 'vitest'
import {
  applyClinicalSuggestionResolution,
  mergeClinicalSuggestionsList,
  normalizeAndEnrichClinicalSuggestions,
  toPublicClinicalSuggestions,
  toStoredClinicalSuggestionItems,
} from './clinical-suggestions-service.ts'

describe('clinical-suggestions-service', () => {
  const NOW = '2026-12-14T10:00:00.000Z'

  it('normalizes and enriches all 4 clinical domains, blocking physicalExamination and flagging allergy/duplicate/gate safety rules', async () => {
    const mockExecutor = async (
      _convId: number,
      opId: string,
    ): Promise<unknown> => {
      if (opId === 'doctor.catalog.get') {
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
              defaultDoseText: '0.5 g',
              defaultFrequencyCode: 'tid',
              defaultRouteCode: 'PO',
              defaultCourseDays: 5,
              defaultQuantity: 2,
            },
            {
              id: 'med-azith',
              nameZh: '阿奇霉素片',
              defaultDoseText: '0.5 g',
              defaultFrequencyCode: 'qd',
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
})
