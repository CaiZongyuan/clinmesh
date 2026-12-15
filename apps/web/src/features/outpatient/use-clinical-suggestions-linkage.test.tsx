// @vitest-environment jsdom
import type { ClinicalSuggestionItem } from '@clinmesh/contracts/agent-sessions'
import type { ClinicalCatalog, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useClinicalSuggestionsBridgeStore } from '../../shell/clinical-suggestions-bridge.ts'
import { useClinicalSuggestionsLinkage } from './use-clinical-suggestions-linkage.ts'

const NOW = '2026-12-15T02:00:00.000Z'

function resetStores() {
  window.sessionStorage.clear()
  useClinicalSuggestionsBridgeStore.setState({
    headerStatus: { pendingSuggestionCount: 0, pendingApprovalCount: 0 },
    centerDraftByCaseId: {},
    undoSnapshotsByCaseId: {},
    optimisticStatusByCaseId: {},
    revertedIdsByCaseId: {},
    flashingCenterTarget: null,
    pendingApplyQueue: [],
    pendingUndoQueue: [],
    pendingLocateRequest: null,
    pendingServerResolveQueue: [],
  })
}

describe('useClinicalSuggestionsLinkage', () => {
  beforeEach(() => {
    resetStores()
  })

  afterEach(() => {
    cleanup()
    resetStores()
  })

  it('upgrades a recorded provisional primary diagnosis to confirmed in place while preserving secondary diagnoses, and restores provisional on undo', () => {
    const saveCaseDiagnosis = vi.fn()
    const savePrescription = vi.fn()

    const detail = {
      caseId: 'case-acs-1',
      status: 'in-progress',
      encounter: { id: 'enc-acs-1', status: 'in-progress', versionId: '3' },
      diagnosis: {
        draftVersion: 2,
        confirmation: {
          id: 'conf-1',
          confirmedAt: NOW,
          provenanceId: 'prov-1',
          revisionNumber: 1,
          entries: [
            {
              catalogItemId: 'dx-ua',
              code: 'I20.000',
              display: '不稳定型心绞痛',
              system: 'urn:clinmesh:reference:icd10',
              conditionId: 'cond-1',
              conditionVersion: '1',
              role: 'primary',
              verificationStatus: 'provisional',
              note: '初诊待排 NSTEMI',
            },
            {
              catalogItemId: 'dx-htn',
              code: 'I10',
              display: '原发性高血压',
              system: 'urn:clinmesh:reference:icd10',
              conditionId: 'cond-2',
              conditionVersion: '1',
              role: 'secondary',
              verificationStatus: 'confirmed',
            },
          ],
        },
      },
      medicationConclusion: {},
    } as unknown as DoctorCaseDetail

    const catalog = {
      prescriptionConclusionSupported: true,
      diagnoses: [
        { id: 'dx-ua', code: 'I20.000', nameZh: '不稳定型心绞痛', nameEn: 'Unstable angina', version: 1, system: 'urn:clinmesh:reference:icd10' },
        { id: 'dx-htn', code: 'I10', nameZh: '原发性高血压', nameEn: 'Hypertension', version: 1, system: 'urn:clinmesh:reference:icd10' },
      ],
      laboratory: [],
      medications: [
        {
          id: 'medication-nitroglycerin',
          nameZh: '硝酸甘油片',
          nameEn: 'Nitroglycerin',
          version: 1,
          allowedCombinationIds: [],
          allowedDoseTexts: ['0.5 mg'],
          allowedFrequencyCodes: ['PRN'],
          allowedRouteCodes: ['SL', 'PO'],
          allowedCourseDays: [3],
          allowedQuantities: [1],
          defaultDoseText: '0.5 mg',
          defaultFrequencyCode: 'PRN',
          defaultRouteCode: 'SL',
          defaultCourseDays: 3,
          defaultQuantity: 1,
        },
      ],
    } as unknown as ClinicalCatalog

    function Harness() {
      useClinicalSuggestionsLinkage({
        activeCaseId: 'case-acs-1',
        detail,
        catalog,
        pageScope: 'test-scope',
        currentClinicalDocument: undefined,
        setWorkingClinicalDocuments: vi.fn(),
        saveDocumentDraft: vi.fn(),
        saveCaseDiagnosis,
        savePrescription,
        removePrescriptionDraft: vi.fn(),
        setActiveCaseSection: vi.fn(),
        selectInvestigation: vi.fn(),
      })
      return null
    }

    render(<Harness />)

    const confirmPrimarySug: ClinicalSuggestionItem = {
      id: 'dx-lifecycle:confirm-primary',
      domain: 'diagnosis',
      source: 'cds',
      sourceLabel: '主诊断确证',
      title: '将主诊断「不稳定型心绞痛」更新为「确诊」',
      status: 'pending',
      catalogItemId: 'dx-ua',
      code: 'I20.000',
      display: '不稳定型心绞痛',
      role: 'primary',
      verificationStatus: 'confirmed',
      createdAt: NOW,
      updatedAt: NOW,
    }

    // Accept -> upgrades primary in place to confirmed AND preserves secondary hypertension!
    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestApplySuggestion('case-acs-1', confirmPrimarySug)
    })

    expect(saveCaseDiagnosis).toHaveBeenCalledTimes(1)
    expect(saveCaseDiagnosis).toHaveBeenLastCalledWith({
      caseId: 'case-acs-1',
      entries: [
        expect.objectContaining({
          catalogItemId: 'dx-ua',
          role: 'primary',
          verificationStatus: 'confirmed',
          note: '初诊待排 NSTEMI',
        }),
        expect.objectContaining({
          catalogItemId: 'dx-htn',
          role: 'secondary',
          verificationStatus: 'confirmed',
        }),
      ],
    })

    // Undo -> restores primary back to provisional in place instead of deleting it!
    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestUndoSuggestion('case-acs-1', confirmPrimarySug)
    })

    expect(saveCaseDiagnosis).toHaveBeenCalledTimes(2)
    expect(saveCaseDiagnosis).toHaveBeenLastCalledWith({
      caseId: 'case-acs-1',
      entries: [
        expect.objectContaining({
          catalogItemId: 'dx-ua',
          role: 'primary',
          verificationStatus: 'provisional',
        }),
        expect.objectContaining({
          catalogItemId: 'dx-htn',
          role: 'secondary',
          verificationStatus: 'confirmed',
        }),
      ],
    })

    // Prescriptions: refuses stale unhydrated NHSA ID not in hospital catalog, accepts valid hospital medication with instructions!
    const brokenRx: ClinicalSuggestionItem = {
      id: 'rx-broken',
      domain: 'prescription',
      source: 'agent',
      sourceLabel: 'AI 助手',
      title: '硝酸甘油片',
      status: 'pending',
      catalogItemId: 'nhsa-medication-product:fake:XC01',
      display: '硝酸甘油片',
      sourceTrack: 'hospital',
      doseText: '0.5 mg',
      frequencyCode: 'PRN',
      routeCode: 'SL',
      courseDays: 3,
      quantity: 1,
      createdAt: NOW,
      updatedAt: NOW,
    }
    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestApplySuggestion('case-acs-1', brokenRx)
    })
    expect(savePrescription).not.toHaveBeenCalled()

    const validHospitalRx: ClinicalSuggestionItem = {
      ...brokenRx,
      id: 'rx-valid',
      catalogItemId: 'medication-nitroglycerin',
      instructions: '胸痛发作时舌下含服 1 片',
    }
    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestApplySuggestion('case-acs-1', validHospitalRx)
    })
    expect(savePrescription).toHaveBeenCalledTimes(1)
    expect(savePrescription).toHaveBeenLastCalledWith({
      caseId: 'case-acs-1',
      items: [
        expect.objectContaining({
          catalogItemId: 'medication-nitroglycerin',
          doseText: '0.5 mg',
          frequencyCode: 'PRN',
          routeCode: 'SL',
          courseDays: 3,
          quantity: 1,
          instructions: '胸痛发作时舌下含服 1 片',
        }),
      ],
    })

    // Functional examination suggestion stages into the unified multi-item examination pending list & mirrors into centerDraft
    const examSug: ClinicalSuggestionItem = {
      id: 'exam-ecg-1',
      domain: 'investigation',
      subKind: 'examination',
      source: 'ambient',
      sourceLabel: '随问诊 · 第2轮',
      title: '12导联心电图',
      status: 'pending',
      catalogItemId: 'examination-ecg-12-lead',
      display: '12导联心电图',
      indication: '急性胸痛排查心肌梗死',
      reviewedService: {
        id: 'examination-ecg-12-lead',
        version: 2,
        outpatientBilling: {
          id: 'price-ecg',
          version: 1,
          priceFen: 3000,
          currency: 'CNY',
          unit: '次',
          source: 'hospital-fee-schedule',
          effectiveOn: '2026-08-24',
        },
      },
      createdAt: NOW,
      updatedAt: NOW,
    }
    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestApplySuggestion('case-acs-1', examSug)
    })
    expect(
      useClinicalSuggestionsBridgeStore.getState().centerDraftByCaseId['case-acs-1']?.investigationIds?.examination,
    ).toContain('examination-ecg-12-lead')

    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestUndoSuggestion('case-acs-1', examSug)
    })
    expect(
      useClinicalSuggestionsBridgeStore.getState().centerDraftByCaseId['case-acs-1']?.investigationIds?.examination,
    ).not.toContain('examination-ecg-12-lead')
  })

  it('never fires savePrescription or removePrescriptionDraft when a formal prescription is active or server draft is already absent', () => {
    const savePrescription = vi.fn()
    const removePrescriptionDraft = vi.fn()

    const issuedDetail = {
      caseId: 'case-rx-locked',
      status: 'in-progress',
      encounter: { id: 'enc-rx-locked', status: 'in-progress', versionId: '5' },
      medicationConclusion: {
        draftVersion: 2,
        prescription: {
          id: 'rx-1',
          number: 'RX-001',
          status: 'signed',
          authoredAt: NOW,
          version: '1',
          items: [{
            catalogItemId: 'medication-nitroglycerin',
            display: '硝酸甘油片',
            doseText: '0.5 mg',
            frequencyCode: 'PRN',
            routeCode: 'SL',
            courseDays: 3,
            quantity: 1,
            medicationRequestId: 'mr-1',
            medicationRequestVersion: '1',
          }],
        },
      },
    } as unknown as DoctorCaseDetail

    const catalog = {
      prescriptionConclusionSupported: true,
      diagnoses: [],
      laboratory: [],
      medications: [{
        id: 'medication-nitroglycerin',
        nameZh: '硝酸甘油片',
        nameEn: 'Nitroglycerin',
        version: 1,
        allowedCombinationIds: [],
        allowedDoseTexts: ['0.5 mg'],
        allowedFrequencyCodes: ['PRN'],
        allowedRouteCodes: ['SL'],
        allowedCourseDays: [3],
        allowedQuantities: [1],
        defaultDoseText: '0.5 mg',
        defaultFrequencyCode: 'PRN',
        defaultRouteCode: 'SL',
        defaultCourseDays: 3,
        defaultQuantity: 1,
      }],
    } as unknown as ClinicalCatalog

    function Harness() {
      useClinicalSuggestionsLinkage({
        activeCaseId: 'case-rx-locked',
        detail: issuedDetail,
        catalog,
        pageScope: 'test-scope-locked',
        currentClinicalDocument: undefined,
        setWorkingClinicalDocuments: vi.fn(),
        saveDocumentDraft: vi.fn(),
        saveCaseDiagnosis: vi.fn(),
        savePrescription,
        removePrescriptionDraft,
        setActiveCaseSection: vi.fn(),
        selectInvestigation: vi.fn(),
      })
      return null
    }

    render(<Harness />)

    const rxSug: ClinicalSuggestionItem = {
      id: 'rx-nitro-1',
      domain: 'prescription',
      source: 'agent',
      sourceLabel: 'AI 助手',
      title: '硝酸甘油片',
      status: 'pending',
      catalogItemId: 'medication-nitroglycerin',
      display: '硝酸甘油片',
      sourceTrack: 'hospital',
      doseText: '0.5 mg',
      frequencyCode: 'PRN',
      routeCode: 'SL',
      courseDays: 3,
      quantity: 1,
      createdAt: NOW,
      updatedAt: NOW,
    }

    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestApplySuggestion('case-rx-locked', rxSug)
      useClinicalSuggestionsBridgeStore.getState().requestUndoSuggestion('case-rx-locked', rxSug)
    })

    expect(savePrescription).not.toHaveBeenCalled()
    expect(removePrescriptionDraft).not.toHaveBeenCalled()
  })
})
