// @vitest-environment jsdom
import type { ClinicalSuggestionItem } from '@clinmesh/contracts/agent-sessions'
import type { ClinicalCatalog, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useClinicalSuggestionsBridgeStore } from '../../shell/clinical-suggestions-bridge.ts'
import { useConsultationAmbientStore } from '../../shell/consultation-ambient-store.ts'
import { investigationDraftPrefix } from './investigation-draft-storage.ts'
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
    autoAcceptedIdsByCaseId: {},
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

  it('batches multi-item auto-accept apply requests per domain into single server draft saves without draftVersion collisions', () => {
    const saveDocumentDraft = vi.fn()
    const saveCaseDiagnosis = vi.fn()
    const savePrescription = vi.fn()
    const removePrescriptionDraft = vi.fn()

    const detail = {
      caseId: 'case-batch-1',
      status: 'in-progress',
      encounter: { id: 'enc-batch-1', status: 'in-progress', versionId: '2' },
      clinicalDocument: {
        signed: [],
        draft: {
          version: 1,
          chiefComplaint: '',
          historyOfPresentIllness: '',
          priorMedicalHistory: '',
          menstrualHistory: '',
          obstetricHistory: '',
          familyHistory: '',
          allergyHistory: '',
          physicalExamination: '',
          auxiliaryExamination: '',
          assessment: '',
          disposition: '',
          followUp: '',
        },
      },
      diagnosis: { draftVersion: 0 },
      medicationConclusion: { draftVersion: 0 },
    } as unknown as DoctorCaseDetail

    const catalog = {
      prescriptionConclusionSupported: true,
      diagnoses: [
        { id: 'dx-ua', code: 'I20.000', nameZh: '不稳定型心绞痛', nameEn: 'UA', version: 1, system: 'urn:clinmesh:reference:icd10' },
        { id: 'dx-htn', code: 'I10', nameZh: '原发性高血压', nameEn: 'HTN', version: 1, system: 'urn:clinmesh:reference:icd10' },
      ],
      laboratory: [
        { id: 'lab-cbc', nameZh: '血常规', version: 1 },
        { id: 'lab-trop', nameZh: '高敏肌钙蛋白', version: 1 },
      ],
      medications: [
        { id: 'med-aspirin', nameZh: '阿司匹林肠溶片' },
        { id: 'med-clopi', nameZh: '硫酸氢氯吡格雷片' },
      ],
    } as unknown as ClinicalCatalog

    function Harness() {
      useClinicalSuggestionsLinkage({
        activeCaseId: 'case-batch-1',
        detail,
        catalog,
        pageScope: 'test-batch',
        currentClinicalDocument: detail.clinicalDocument?.draft,
        setWorkingClinicalDocuments: vi.fn(),
        saveDocumentDraft,
        saveCaseDiagnosis,
        savePrescription,
        removePrescriptionDraft,
        setActiveCaseSection: vi.fn(),
        selectInvestigation: vi.fn(),
      })
      return null
    }

    render(<Harness />)

    const items: ClinicalSuggestionItem[] = [
      {
        id: 'dx-1',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '不稳定型心绞痛',
        status: 'pending',
        catalogItemId: 'dx-ua',
        code: 'I20.000',
        display: '不稳定型心绞痛',
        role: 'primary',
        verificationStatus: 'provisional',
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: 'dx-2',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '原发性高血压',
        status: 'pending',
        catalogItemId: 'dx-htn',
        code: 'I10',
        display: '原发性高血压',
        role: 'secondary',
        verificationStatus: 'confirmed',
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: 'lab-1',
        domain: 'investigation',
        subKind: 'laboratory',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '血常规',
        status: 'pending',
        catalogItemId: 'lab-cbc',
        display: '血常规',
        actionable: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: 'lab-2',
        domain: 'investigation',
        subKind: 'laboratory',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '高敏肌钙蛋白',
        status: 'pending',
        catalogItemId: 'lab-trop',
        display: '高敏肌钙蛋白',
        actionable: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: 'exam-1',
        domain: 'investigation',
        subKind: 'examination',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '常规十二导联心电图',
        status: 'pending',
        catalogItemId: 'exam-ecg-12',
        display: '常规十二导联心电图',
        actionable: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: 'rx-1',
        domain: 'prescription',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '阿司匹林肠溶片',
        status: 'pending',
        catalogItemId: 'med-aspirin',
        display: '阿司匹林肠溶片',
        sourceTrack: 'hospital',
        doseText: '100mg',
        frequencyCode: 'QD',
        routeCode: 'PO',
        courseDays: 14,
        quantity: 1,
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: 'rx-2',
        domain: 'prescription',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '硫酸氢氯吡格雷片',
        status: 'pending',
        catalogItemId: 'med-clopi',
        display: '硫酸氢氯吡格雷片',
        sourceTrack: 'hospital',
        doseText: '75mg',
        frequencyCode: 'QD',
        routeCode: 'PO',
        courseDays: 14,
        quantity: 2,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]

    act(() => {
      const bridge = useClinicalSuggestionsBridgeStore.getState()
      for (const item of items) {
        bridge.requestApplySuggestion('case-batch-1', item, { silentToast: true })
      }
    })

    // Single atomic server save per domain (no expectedDraftVersion race)
    expect(saveCaseDiagnosis).toHaveBeenCalledTimes(1)
    expect(saveCaseDiagnosis).toHaveBeenCalledWith(expect.objectContaining({
      caseId: 'case-batch-1',
      entries: expect.arrayContaining([
        expect.objectContaining({ catalogItemId: 'dx-ua', role: 'primary' }),
        expect.objectContaining({ catalogItemId: 'dx-htn', role: 'secondary' }),
      ]),
    }))

    expect(savePrescription).toHaveBeenCalledTimes(1)
    expect(savePrescription).toHaveBeenCalledWith(expect.objectContaining({
      caseId: 'case-batch-1',
      items: expect.arrayContaining([
        expect.objectContaining({ catalogItemId: 'med-aspirin' }),
        expect.objectContaining({ catalogItemId: 'med-clopi' }),
      ]),
    }))

    const mirror = useClinicalSuggestionsBridgeStore.getState().centerDraftByCaseId['case-batch-1']
    expect(mirror?.investigationIds?.laboratory).toEqual(['lab-cbc', 'lab-trop'])
    expect(mirror?.investigationIds?.examination).toEqual(['exam-ecg-12'])
    expect(mirror?.diagnosisEntries).toHaveLength(2)
    expect(mirror?.prescriptionItems).toHaveLength(2)
  })

  it('applies primary diagnosis before secondary diagnoses when secondary items arrive first in a batch so snapshots match final roles', () => {
    const saveCaseDiagnosis = vi.fn()

    const detail = {
      caseId: 'case-dx-order',
      status: 'in-progress',
      encounter: { id: 'enc-dx-order', status: 'in-progress', versionId: '1' },
      diagnosis: { draftVersion: 0 },
      medicationConclusion: { draftVersion: 0 },
    } as unknown as DoctorCaseDetail

    const catalog = {
      prescriptionConclusionSupported: true,
      diagnoses: [
        { id: 'dx-chol', code: 'E78.000', nameZh: '纯高胆固醇血症', nameEn: 'Pure hypercholesterolaemia', version: 1, system: 'urn:clinmesh:reference:icd10' },
        { id: 'dx-fh', code: 'E78.001', nameZh: '家族性高胆固醇血症', nameEn: 'Familial hypercholesterolaemia', version: 1, system: 'urn:clinmesh:reference:icd10' },
        { id: 'dx-angina', code: 'I20.800', nameZh: '稳定劳力性心绞痛', nameEn: 'Stable angina', version: 1, system: 'urn:clinmesh:reference:icd10' },
      ],
      laboratory: [],
      medications: [],
    } as unknown as ClinicalCatalog

    function Harness() {
      useClinicalSuggestionsLinkage({
        activeCaseId: 'case-dx-order',
        detail,
        catalog,
        pageScope: 'test-dx-order',
        currentClinicalDocument: undefined,
        setWorkingClinicalDocuments: vi.fn(),
        saveDocumentDraft: vi.fn(),
        saveCaseDiagnosis,
        savePrescription: vi.fn(),
        removePrescriptionDraft: vi.fn(),
        setActiveCaseSection: vi.fn(),
        selectInvestigation: vi.fn(),
      })
      return null
    }

    render(<Harness />)

    const secondaryFirstBatch: ClinicalSuggestionItem[] = [
      {
        id: 'dx-sec-1',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '纯高胆固醇血症',
        status: 'pending',
        catalogItemId: 'dx-chol',
        code: 'E78.000',
        display: '纯高胆固醇血症',
        role: 'secondary',
        verificationStatus: 'provisional',
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: 'dx-sec-2',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '家族性高胆固醇血症',
        status: 'pending',
        catalogItemId: 'dx-fh',
        code: 'E78.001',
        display: '家族性高胆固醇血症',
        role: 'secondary',
        verificationStatus: 'provisional',
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: 'dx-pri-1',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '稳定劳力性心绞痛',
        status: 'pending',
        catalogItemId: 'dx-angina',
        code: 'I20.800',
        display: '稳定劳力性心绞痛',
        role: 'primary',
        verificationStatus: 'provisional',
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]

    act(() => {
      const bridge = useClinicalSuggestionsBridgeStore.getState()
      for (const item of secondaryFirstBatch) {
        bridge.requestApplySuggestion('case-dx-order', item, { silentToast: true })
      }
    })

    expect(saveCaseDiagnosis).toHaveBeenCalledTimes(1)
    const snapshots = useClinicalSuggestionsBridgeStore.getState().undoSnapshotsByCaseId['case-dx-order']
    expect(snapshots?.['dx-pri-1']).toMatchObject({ kind: 'diagnosis', catalogItemId: 'dx-angina', appliedRole: 'primary' })
    expect(snapshots?.['dx-sec-1']).toMatchObject({ kind: 'diagnosis', catalogItemId: 'dx-chol', appliedRole: 'secondary' })
    expect(snapshots?.['dx-sec-2']).toMatchObject({ kind: 'diagnosis', catalogItemId: 'dx-fh', appliedRole: 'secondary' })
    expect(snapshots?.['dx-pri-1']?.kind === 'diagnosis' && snapshots['dx-pri-1'].demotedPrimaryCatalogItemId).toBeUndefined()
  })

  it('never downgrades an already-confirmed diagnosis entry back to provisional when a stale suggestion arrives', () => {
    const saveCaseDiagnosis = vi.fn()
    const detail = {
      caseId: 'case-no-downgrade',
      status: 'in-progress',
      encounter: { id: 'enc-no-downgrade', status: 'in-progress', versionId: '2' },
      diagnosis: {
        draftVersion: 1,
        draft: {
          entries: [{
            catalogItemId: 'dx-htn',
            role: 'primary',
            verificationStatus: 'confirmed',
            note: '既往确诊',
          }],
        },
      },
      medicationConclusion: { draftVersion: 0 },
    } as unknown as DoctorCaseDetail

    const catalog = {
      prescriptionConclusionSupported: true,
      diagnoses: [
        { id: 'dx-htn', code: 'I10', nameZh: '原发性高血压', nameEn: 'HTN', version: 1, system: 'urn:clinmesh:reference:icd10' },
      ],
      laboratory: [],
      medications: [],
    } as unknown as ClinicalCatalog

    function Harness() {
      useClinicalSuggestionsLinkage({
        activeCaseId: 'case-no-downgrade',
        detail,
        catalog,
        pageScope: 'test-no-downgrade',
        currentClinicalDocument: undefined,
        setWorkingClinicalDocuments: vi.fn(),
        saveDocumentDraft: vi.fn(),
        saveCaseDiagnosis,
        savePrescription: vi.fn(),
        removePrescriptionDraft: vi.fn(),
        setActiveCaseSection: vi.fn(),
        selectInvestigation: vi.fn(),
      })
      return null
    }

    render(<Harness />)

    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestApplySuggestion('case-no-downgrade', {
        id: 'dx-stale-prov',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '原发性高血压',
        status: 'pending',
        catalogItemId: 'dx-htn',
        code: 'I10',
        display: '原发性高血压',
        role: 'secondary',
        verificationStatus: 'provisional',
        createdAt: NOW,
        updatedAt: NOW,
      })
    })

    expect(saveCaseDiagnosis).toHaveBeenCalledWith(expect.objectContaining({
      caseId: 'case-no-downgrade',
      entries: [expect.objectContaining({ catalogItemId: 'dx-htn', verificationStatus: 'confirmed' })],
    }))
    const mirror = useClinicalSuggestionsBridgeStore.getState().centerDraftByCaseId['case-no-downgrade']
    expect(mirror?.diagnosisEntries?.[0]?.verificationStatus).toBe('confirmed')
  })

  it('retains pendingApplyQueue while case is awaiting-doctor and sanitizes long investigation rationale cleanly when writable', () => {
    const waitingDetail = {
      caseId: 'case-race',
      status: 'awaiting-doctor',
      encounter: { id: 'enc-race', status: 'in-progress', versionId: '1' },
      clinicalDocument: { signed: [] },
      diagnosis: { draftVersion: 1 },
      laboratoryRequests: { requests: [] },
      imagingRequests: { requests: [] },
      pathologyRequests: { requests: [] },
      examinationRequests: { requests: [] },
      medicationConclusion: { draftVersion: 1 },
    } as unknown as DoctorCaseDetail

    const activeDetail = {
      ...waitingDetail,
      status: 'in-consultation',
    } as unknown as DoctorCaseDetail

    const catalog = {
      prescriptionConclusionSupported: true,
      diagnoses: [],
      laboratory: [],
      medications: [],
    } as unknown as ClinicalCatalog

    function Harness({ detail }: { detail: DoctorCaseDetail }) {
      useClinicalSuggestionsLinkage({
        activeCaseId: 'case-race',
        detail,
        catalog,
        pageScope: 'test-race',
        currentClinicalDocument: undefined,
        setWorkingClinicalDocuments: vi.fn(),
        saveDocumentDraft: vi.fn(),
        saveCaseDiagnosis: vi.fn(),
        savePrescription: vi.fn(),
        removePrescriptionDraft: vi.fn(),
        setActiveCaseSection: vi.fn(),
        selectInvestigation: vi.fn(),
      })
      return null
    }

    const { rerender } = render(<Harness detail={waitingDetail} />)

    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestApplySuggestion('case-race', {
        id: 'img-long-rationale',
        domain: 'investigation',
        subKind: 'imaging',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '胸部DR正侧位',
        status: 'pending',
        catalogItemId: 'img-cxr',
        display: '胸部DR正侧位',
        rationale: '排除主动脉夹层与肺部感染。'.repeat(50),
        actionable: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
    })

    // Queue must NOT be silently dropped while awaiting-doctor
    expect(useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue).toHaveLength(1)

    // Once case becomes writable, the queued suggestion is sanitized (indication <= 500) and applied into center drafts
    rerender(<Harness detail={activeDetail} />)
    expect(useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue).toHaveLength(0)
    const mirror = useClinicalSuggestionsBridgeStore.getState().centerDraftByCaseId['case-race']
    expect(mirror?.investigationIds?.imaging).toContain('img-cxr')
  })

  it('protects manual EMR edits, clinician primary diagnosis/notes (Choice A), and no-medication draft mode during autoApply', () => {
    const saveDocumentDraft = vi.fn()
    const saveCaseDiagnosis = vi.fn()
    const savePrescription = vi.fn()
    const setWorkingClinicalDocuments = vi.fn()

    const detail = {
      caseId: 'case-guard-1',
      status: 'in-consultation',
      encounter: { id: 'enc-guard-1', status: 'in-progress', versionId: '2' },
      clinicalDocument: { signed: [] },
      diagnosis: {
        draftVersion: 1,
        draft: {
          entries: [{
            catalogItemId: 'dx-doc-primary',
            role: 'primary',
            verificationStatus: 'provisional',
            note: '医生手写主诊断备注',
          }],
        },
      },
      laboratoryRequests: { requests: [] },
      imagingRequests: { requests: [] },
      pathologyRequests: { requests: [] },
      examinationRequests: { requests: [] },
      medicationConclusion: { draftVersion: 1 },
    } as unknown as DoctorCaseDetail

    const catalog = {
      prescriptionConclusionSupported: true,
      diagnoses: [
        { id: 'dx-doc-primary', code: 'I10', nameZh: '原发性高血压', nameEn: 'HTN', version: 1, system: 'urn:clinmesh:reference:icd10' },
        { id: 'dx-ai-new-primary', code: 'I20.0', nameZh: '不稳定型心绞痛', nameEn: 'UA', version: 1, system: 'urn:clinmesh:reference:icd10' },
      ],
      laboratory: [],
      medications: [
        { id: 'med-aspirin', nameZh: '阿司匹林肠溶片', nameEn: 'Aspirin', defaultRouteCode: 'PO', allowedRouteCodes: ['PO'] },
      ],
    } as unknown as ClinicalCatalog

    const rxScope = JSON.stringify(['test-guard', 'case-guard-1', 'enc-guard-1', 'prescription'])
    window.sessionStorage.setItem(
      `${investigationDraftPrefix}prescription:v1:${rxScope}`,
      JSON.stringify({ version: 1, mode: 'no-medication', items: [], dirty: true }),
    )
    useConsultationAmbientStore.getState().markHumanEditedField('case-guard-1', 'chiefComplaint', '医生手写主诉')

    function Harness() {
      useClinicalSuggestionsLinkage({
        activeCaseId: 'case-guard-1',
        detail,
        catalog,
        pageScope: 'test-guard',
        currentClinicalDocument: {
          chiefComplaint: '医生手写主诉',
          historyOfPresentIllness: '',
          priorMedicalHistory: '',
          menstrualHistory: '',
          obstetricHistory: '',
          familyHistory: '',
          allergyHistory: '',
          physicalExamination: '',
          auxiliaryExamination: '',
          assessment: '',
          disposition: '',
          followUp: '',
        },
        setWorkingClinicalDocuments,
        saveDocumentDraft,
        saveCaseDiagnosis,
        savePrescription,
        removePrescriptionDraft: vi.fn(),
        setActiveCaseSection: vi.fn(),
        selectInvestigation: vi.fn(),
      })
      return null
    }

    render(<Harness />)

    act(() => {
      const bridge = useClinicalSuggestionsBridgeStore.getState()
      // 1. Auto-apply EMR suggestion targeting human-edited field -> MUST be skipped
      bridge.requestApplySuggestion('case-guard-1', {
        id: 'rec-cc-guard',
        domain: 'record',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '主诉',
        status: 'pending',
        field: 'chiefComplaint',
        proposedValue: 'AI 试图覆盖主诉',
        mode: 'replace',
        createdAt: NOW,
        updatedAt: NOW,
      }, { silentToast: true, autoApply: true })

      // 2. Auto-apply same diagnosis with AI note + confirmed status -> MUST keep doctor's note & status
      bridge.requestApplySuggestion('case-guard-1', {
        id: 'dx-same-guard',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '原发性高血压',
        status: 'pending',
        catalogItemId: 'dx-doc-primary',
        code: 'I10',
        display: '原发性高血压',
        role: 'primary',
        verificationStatus: 'confirmed',
        note: 'AI 备注不应覆盖',
        createdAt: NOW,
        updatedAt: NOW,
      }, { silentToast: true, autoApply: true })

      // 3. Auto-apply NEW AI primary diagnosis -> Choice A: keep doctor primary, append AI as secondary!
      bridge.requestApplySuggestion('case-guard-1', {
        id: 'dx-new-primary-guard',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '不稳定型心绞痛',
        status: 'pending',
        catalogItemId: 'dx-ai-new-primary',
        code: 'I20.0',
        display: '不稳定型心绞痛',
        role: 'primary',
        verificationStatus: 'provisional',
        note: 'AI 新主诊备注',
        createdAt: NOW,
        updatedAt: NOW,
      }, { silentToast: true, autoApply: true })

      // 4. Auto-apply prescription while draft is in no-medication mode -> MUST NOT flip mode back
      bridge.requestApplySuggestion('case-guard-1', {
        id: 'rx-no-med-guard',
        domain: 'prescription',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '阿司匹林肠溶片',
        status: 'pending',
        catalogItemId: 'med-aspirin',
        display: '阿司匹林肠溶片',
        doseText: '100 mg',
        frequencyCode: 'QD',
        routeCode: 'PO',
        courseDays: 14,
        quantity: 1,
        sourceTrack: 'hospital',
        createdAt: NOW,
        updatedAt: NOW,
      }, { silentToast: true, autoApply: true })
    })

    // EMR untouched
    expect(saveDocumentDraft).not.toHaveBeenCalled()
    expect(setWorkingClinicalDocuments).not.toHaveBeenCalled()

    // Diagnosis: doctor primary preserved with original note & status; AI primary appended as secondary
    expect(saveCaseDiagnosis).toHaveBeenCalledTimes(1)
    const savedDxEntries = saveCaseDiagnosis.mock.calls[0]![0].entries
    expect(savedDxEntries).toEqual([
      expect.objectContaining({
        catalogItemId: 'dx-doc-primary',
        role: 'primary',
        verificationStatus: 'provisional',
        note: '医生手写主诊断备注',
      }),
      expect.objectContaining({
        catalogItemId: 'dx-ai-new-primary',
        role: 'secondary',
        verificationStatus: 'provisional',
        note: 'AI 新主诊备注',
      }),
    ])

    // Prescription: untouched, still in no-medication mode
    expect(savePrescription).not.toHaveBeenCalled()
    expect(
      useClinicalSuggestionsBridgeStore.getState().centerDraftByCaseId['case-guard-1']?.prescriptionMode,
    ).toBe('no-medication')

    // Manual accept (autoApply omitted) CAN switch out of no-medication mode when doctor explicitly clicks
    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestApplySuggestion('case-guard-1', {
        id: 'rx-no-med-manual',
        domain: 'prescription',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '阿司匹林肠溶片',
        status: 'pending',
        catalogItemId: 'med-aspirin',
        display: '阿司匹林肠溶片',
        doseText: '100 mg',
        frequencyCode: 'QD',
        routeCode: 'PO',
        courseDays: 14,
        quantity: 1,
        sourceTrack: 'hospital',
        createdAt: NOW,
        updatedAt: NOW,
      })
    })
    expect(savePrescription).toHaveBeenCalledTimes(1)
    expect(
      useClinicalSuggestionsBridgeStore.getState().centerDraftByCaseId['case-guard-1']?.prescriptionMode,
    ).toBe('prescription')

    useConsultationAmbientStore.getState().clearHumanEditedFields('case-guard-1')
  })

  it('replaces an unedited preliminary primary diagnosis with a post-report confirmed primary (Option A), removes the old preliminary, and restores it on undo', () => {
    const saveCaseDiagnosis = vi.fn()
    const detail = {
      caseId: 'case-nstemi-upgrade',
      status: 'in-consultation',
      encounter: { id: 'enc-nstemi-upgrade', status: 'in-progress', versionId: '4' },
      clinicalDocument: { signed: [{ revisionNumber: 1 }] },
      diagnosis: {
        draftVersion: 2,
        confirmation: {
          id: 'conf-v1',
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
              note: '疑似ACS，待排NSTEMI',
            },
            {
              catalogItemId: 'dx-hld',
              code: 'E78.500',
              display: '高脂血症',
              system: 'urn:clinmesh:reference:icd10',
              conditionId: 'cond-2',
              conditionVersion: '1',
              role: 'secondary',
              verificationStatus: 'provisional',
            },
            {
              catalogItemId: 'dx-htn',
              code: 'I10',
              display: '高血压',
              system: 'urn:clinmesh:reference:icd10',
              conditionId: 'cond-3',
              conditionVersion: '1',
              role: 'secondary',
              verificationStatus: 'provisional',
            },
          ],
        },
      },
      medicationConclusion: { draftVersion: 1 },
    } as unknown as DoctorCaseDetail

    const catalog = {
      prescriptionConclusionSupported: true,
      diagnoses: [
        { id: 'dx-ua', code: 'I20.000', nameZh: '不稳定型心绞痛', nameEn: 'UA', version: 1, system: 'urn:clinmesh:reference:icd10' },
        { id: 'dx-hld', code: 'E78.500', nameZh: '高脂血症', nameEn: 'HLD', version: 1, system: 'urn:clinmesh:reference:icd10' },
        { id: 'dx-htn', code: 'I10', nameZh: '高血压', nameEn: 'HTN', version: 1, system: 'urn:clinmesh:reference:icd10' },
        { id: 'dx-nstemi', code: 'I21.401', nameZh: '急性非ST段抬高型心肌梗死', nameEn: 'NSTEMI', version: 1, system: 'urn:clinmesh:reference:icd10' },
        { id: 'dx-ckd', code: 'N18.900x005', nameZh: '慢性肾功能不全', nameEn: 'CKD', version: 1, system: 'urn:clinmesh:reference:icd10' },
      ],
      laboratory: [],
      medications: [],
    } as unknown as ClinicalCatalog

    function Harness() {
      useClinicalSuggestionsLinkage({
        activeCaseId: 'case-nstemi-upgrade',
        detail,
        catalog,
        pageScope: 'test-nstemi-upgrade',
        currentClinicalDocument: undefined,
        setWorkingClinicalDocuments: vi.fn(),
        saveDocumentDraft: vi.fn(),
        saveCaseDiagnosis,
        savePrescription: vi.fn(),
        removePrescriptionDraft: vi.fn(),
        setActiveCaseSection: vi.fn(),
        selectInvestigation: vi.fn(),
      })
      return null
    }

    render(<Harness />)

    const nstemiSug: ClinicalSuggestionItem = {
      id: 'dx-nstemi-confirmed',
      domain: 'diagnosis',
      source: 'agent',
      sourceLabel: 'AI 助手',
      title: '急性非ST段抬高型心肌梗死',
      status: 'pending',
      catalogItemId: 'dx-nstemi',
      code: 'I21.401',
      display: '急性非ST段抬高型心肌梗死',
      role: 'primary',
      verificationStatus: 'confirmed',
      note: '替代原初步诊断不稳定型心绞痛',
      createdAt: NOW,
      updatedAt: NOW,
    }
    const ckdSug: ClinicalSuggestionItem = {
      id: 'dx-ckd-secondary',
      domain: 'diagnosis',
      source: 'agent',
      sourceLabel: 'AI 助手',
      title: '慢性肾功能不全',
      status: 'pending',
      catalogItemId: 'dx-ckd',
      code: 'N18.900x005',
      display: '慢性肾功能不全',
      role: 'secondary',
      verificationStatus: 'provisional',
      note: '肌酐 118 μmol/L',
      createdAt: NOW,
      updatedAt: NOW,
    }

    // Auto-apply post-report confirmed primary + secondary: NSTEMI becomes primary confirmed, UA is removed (Option A)
    act(() => {
      const bridge = useClinicalSuggestionsBridgeStore.getState()
      bridge.requestApplySuggestion('case-nstemi-upgrade', ckdSug, { silentToast: true, autoApply: true })
      bridge.requestApplySuggestion('case-nstemi-upgrade', nstemiSug, { silentToast: true, autoApply: true })
    })

    expect(saveCaseDiagnosis).toHaveBeenCalledTimes(1)
    const entriesAfterUpgrade = saveCaseDiagnosis.mock.calls[0]![0].entries
    expect(entriesAfterUpgrade[0]).toMatchObject({
      catalogItemId: 'dx-nstemi',
      role: 'primary',
      verificationStatus: 'confirmed',
    })
    expect(entriesAfterUpgrade.some((e: { catalogItemId: string }) => e.catalogItemId === 'dx-ua')).toBe(false)
    expect(entriesAfterUpgrade.map((e: { catalogItemId: string }) => e.catalogItemId)).toEqual([
      'dx-nstemi',
      'dx-hld',
      'dx-htn',
      'dx-ckd',
    ])

    // Undo NSTEMI cleanly restores the superseded preliminary primary UA back to #1
    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestUndoSuggestion('case-nstemi-upgrade', nstemiSug)
    })
    expect(saveCaseDiagnosis).toHaveBeenCalledTimes(2)
    const entriesAfterUndo = saveCaseDiagnosis.mock.calls[1]![0].entries
    expect(entriesAfterUndo[0]).toMatchObject({
      catalogItemId: 'dx-ua',
      role: 'primary',
      verificationStatus: 'provisional',
      note: '疑似ACS，待排NSTEMI',
    })
    expect(entriesAfterUndo.some((e: { catalogItemId: string }) => e.catalogItemId === 'dx-nstemi')).toBe(false)
  })

  it('self-heals an existing revision draft where confirmed NSTEMI was previously demoted to secondary beside an unedited preliminary primary UA', () => {
    const saveCaseDiagnosis = vi.fn()
    const detail = {
      caseId: 'case-nstemi-heal',
      status: 'in-consultation',
      encounter: { id: 'enc-nstemi-heal', status: 'in-progress', versionId: '5' },
      clinicalDocument: { signed: [{ revisionNumber: 1 }] },
      diagnosis: {
        draftVersion: 3,
        confirmation: {
          id: 'conf-v1',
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
              note: '疑似ACS',
            },
            {
              catalogItemId: 'dx-htn',
              code: 'I10',
              display: '高血压',
              system: 'urn:clinmesh:reference:icd10',
              conditionId: 'cond-2',
              conditionVersion: '1',
              role: 'secondary',
              verificationStatus: 'provisional',
            },
          ],
        },
        draft: {
          entries: [
            { catalogItemId: 'dx-ua', role: 'primary', verificationStatus: 'provisional', note: '疑似ACS' },
            { catalogItemId: 'dx-htn', role: 'secondary', verificationStatus: 'provisional' },
            { catalogItemId: 'dx-nstemi', role: 'secondary', verificationStatus: 'confirmed', note: '替代原初步诊断不稳定型心绞痛' },
          ],
        },
      },
      medicationConclusion: { draftVersion: 1 },
    } as unknown as DoctorCaseDetail

    const catalog = {
      prescriptionConclusionSupported: true,
      diagnoses: [
        { id: 'dx-ua', code: 'I20.000', nameZh: '不稳定型心绞痛', nameEn: 'UA', version: 1, system: 'urn:clinmesh:reference:icd10' },
        { id: 'dx-htn', code: 'I10', nameZh: '高血压', nameEn: 'HTN', version: 1, system: 'urn:clinmesh:reference:icd10' },
        { id: 'dx-nstemi', code: 'I21.401', nameZh: '急性非ST段抬高型心肌梗死', nameEn: 'NSTEMI', version: 1, system: 'urn:clinmesh:reference:icd10' },
      ],
      laboratory: [],
      medications: [],
    } as unknown as ClinicalCatalog

    function Harness() {
      useClinicalSuggestionsLinkage({
        activeCaseId: 'case-nstemi-heal',
        detail,
        catalog,
        pageScope: 'test-nstemi-heal',
        currentClinicalDocument: undefined,
        setWorkingClinicalDocuments: vi.fn(),
        saveDocumentDraft: vi.fn(),
        saveCaseDiagnosis,
        savePrescription: vi.fn(),
        removePrescriptionDraft: vi.fn(),
        setActiveCaseSection: vi.fn(),
        selectInvestigation: vi.fn(),
      })
      return null
    }

    render(<Harness />)

    act(() => {
      useClinicalSuggestionsBridgeStore.getState().requestApplySuggestion('case-nstemi-heal', {
        id: 'dx-nstemi-confirmed',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '急性非ST段抬高型心肌梗死',
        status: 'accepted',
        autoApplied: true,
        catalogItemId: 'dx-nstemi',
        code: 'I21.401',
        display: '急性非ST段抬高型心肌梗死',
        role: 'primary',
        verificationStatus: 'confirmed',
        note: '替代原初步诊断不稳定型心绞痛',
        createdAt: NOW,
        updatedAt: NOW,
      }, { silentToast: true, autoApply: true })
    })

    expect(saveCaseDiagnosis).toHaveBeenCalledTimes(1)
    const healed = saveCaseDiagnosis.mock.calls[0]![0].entries
    expect(healed).toEqual([
      expect.objectContaining({
        catalogItemId: 'dx-nstemi',
        role: 'primary',
        verificationStatus: 'confirmed',
      }),
      expect.objectContaining({
        catalogItemId: 'dx-htn',
        role: 'secondary',
        verificationStatus: 'provisional',
      }),
    ])
  })
})
