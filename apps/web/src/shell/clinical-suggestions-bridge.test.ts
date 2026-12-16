import type { ClinicalSuggestionItem } from '@clinmesh/contracts/agent-sessions'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { describe, expect, it } from 'vitest'
import {
  reconcileSuggestionVisualState,
  useClinicalSuggestionsBridgeStore,
  type CenterDraftSnapshot,
} from './clinical-suggestions-bridge.ts'

const NOW = '2026-12-14T10:00:00.000Z'

function makeRecordSuggestion(): Extract<ClinicalSuggestionItem, { domain: 'record' }> {
  return {
    id: 'sug-rec-1',
    domain: 'record',
    source: 'agent',
    sourceLabel: 'AI 助手',
    title: '起草「现病史」',
    status: 'pending',
    field: 'historyOfPresentIllness',
    proposedValue: '咳嗽发热3天，伴黄脓痰。',
    mode: 'replace',
    createdAt: NOW,
    updatedAt: NOW,
  }
}

function makeDiagnosisSuggestion(): Extract<ClinicalSuggestionItem, { domain: 'diagnosis' }> {
  return {
    id: 'sug-dx-1',
    domain: 'diagnosis',
    source: 'agent',
    sourceLabel: 'AI 助手',
    title: '社区获得性肺炎',
    status: 'pending',
    catalogItemId: 'dx-cap',
    code: 'J18.900',
    display: '社区获得性肺炎',
    role: 'primary',
    verificationStatus: 'provisional',
    createdAt: NOW,
    updatedAt: NOW,
  }
}

function makeInvestigationSuggestion(
  subKind: 'laboratory' | 'imaging' | 'pathology' | 'examination',
  catalogItemId: string,
): Extract<ClinicalSuggestionItem, { domain: 'investigation' }> {
  return {
    id: `sug-inv-${subKind}`,
    domain: 'investigation',
    subKind,
    source: 'agent',
    sourceLabel: 'AI 助手',
    title: `检查-${subKind}`,
    status: 'pending',
    catalogItemId,
    display: `检查-${subKind}`,
    actionable: true,
    createdAt: NOW,
    updatedAt: NOW,
  }
}

function makePrescriptionSuggestion(
  sourceTrack: 'hospital' | 'reference' = 'hospital',
): Extract<ClinicalSuggestionItem, { domain: 'prescription' }> {
  return {
    id: 'sug-rx-1',
    domain: 'prescription',
    source: 'agent',
    sourceLabel: 'AI 助手',
    title: '阿奇霉素片',
    status: 'pending',
    catalogItemId: 'med-azith',
    display: '阿奇霉素片',
    sourceTrack,
    doseText: '0.5 g',
    frequencyCode: 'qd',
    routeCode: 'PO',
    courseDays: 3,
    quantity: 1,
    createdAt: NOW,
    updatedAt: NOW,
  }
}

describe('reconcileSuggestionVisualState (4-domain bidirectional linkage)', () => {
  it('reconciles EMR record suggestions across pending, humanEditConflict, accepted, modified, committed, and dismissed', () => {
    const suggestion = makeRecordSuggestion()

    // Pending with manual human edit conflict
    const conflicted = reconcileSuggestionVisualState({
      suggestion,
      caseDetail: undefined,
      centerDraft: { emrFields: { historyOfPresentIllness: '医生自己写了现病史' } },
      undoSnapshot: undefined,
      optimisticStatus: undefined,
      humanEditedFields: ['historyOfPresentIllness'],
    })
    expect(conflicted).toEqual({ status: 'pending', humanEditConflict: true })

    // Accepted and unchanged
    const accepted = reconcileSuggestionVisualState({
      suggestion: { ...suggestion, status: 'accepted' },
      caseDetail: undefined,
      centerDraft: { emrFields: { historyOfPresentIllness: '咳嗽发热3天，伴黄脓痰。' } },
      undoSnapshot: {
        kind: 'record',
        field: 'historyOfPresentIllness',
        previousValue: '',
        appliedValue: '咳嗽发热3天，伴黄脓痰。',
      },
      optimisticStatus: undefined,
      humanEditedFields: [],
    })
    expect(accepted).toEqual({ status: 'accepted', humanEditConflict: false })

    // Accepted then manually modified by clinician in center EMR
    const modified = reconcileSuggestionVisualState({
      suggestion: { ...suggestion, status: 'accepted' },
      caseDetail: undefined,
      centerDraft: { emrFields: { historyOfPresentIllness: '咳嗽发热3天，伴黄脓痰及胸痛。' } },
      undoSnapshot: {
        kind: 'record',
        field: 'historyOfPresentIllness',
        previousValue: '',
        appliedValue: '咳嗽发热3天，伴黄脓痰。',
      },
      optimisticStatus: undefined,
      humanEditedFields: ['historyOfPresentIllness'],
    })
    expect(modified).toEqual({ status: 'modified', humanEditConflict: false })

    // Signed EMR transitions accepted suggestion to committed ONLY when signed content actually contains proposed value
    const signedWithoutProposal = reconcileSuggestionVisualState({
      suggestion: { ...suggestion, status: 'accepted' },
      caseDetail: {
        clinicalDocument: {
          signed: [{
            revisionNumber: 1,
            content: { historyOfPresentIllness: '初版签署内容（尚无新内容）' },
          }],
        },
      } as unknown as DoctorCaseDetail,
      centerDraft: { emrFields: { historyOfPresentIllness: '初版签署内容（尚无新内容）' } },
      undoSnapshot: undefined,
      optimisticStatus: undefined,
      humanEditedFields: [],
    })
    expect(signedWithoutProposal).toEqual({ status: 'pending', humanEditConflict: false, revisionDraft: true })

    // Post-sign revision draft containing proposed value shows accepted + revisionDraft=true (NOT prematurely committed)
    const inRevisionDraft = reconcileSuggestionVisualState({
      suggestion: { ...suggestion, status: 'accepted' },
      caseDetail: {
        clinicalDocument: {
          signed: [{
            revisionNumber: 1,
            content: { historyOfPresentIllness: '初版签署内容' },
          }],
        },
      } as unknown as DoctorCaseDetail,
      centerDraft: { emrFields: { historyOfPresentIllness: '咳嗽发热3天，伴黄脓痰。' } },
      undoSnapshot: {
        kind: 'record',
        field: 'historyOfPresentIllness',
        previousValue: '初版签署内容',
        appliedValue: '咳嗽发热3天，伴黄脓痰。',
      },
      optimisticStatus: undefined,
      humanEditedFields: [],
    })
    expect(inRevisionDraft).toEqual({ status: 'accepted', humanEditConflict: false, revisionDraft: true })

    // Once signed EMR actually contains the proposed text (e.g. v2 signed), status becomes committed
    const committed = reconcileSuggestionVisualState({
      suggestion: { ...suggestion, status: 'accepted' },
      caseDetail: {
        clinicalDocument: {
          signed: [{
            revisionNumber: 2,
            content: { historyOfPresentIllness: '咳嗽发热3天，伴黄脓痰。' },
          }],
        },
      } as unknown as DoctorCaseDetail,
      centerDraft: { emrFields: { historyOfPresentIllness: '咳嗽发热3天，伴黄脓痰。' } },
      undoSnapshot: undefined,
      optimisticStatus: undefined,
      humanEditedFields: [],
    })
    expect(committed).toEqual({ status: 'committed', humanEditConflict: false })

    // Undoing a suggestion moves it to explicit reverted state for 1-click restore
    const reverted = reconcileSuggestionVisualState({
      suggestion,
      caseDetail: undefined,
      centerDraft: { emrFields: { historyOfPresentIllness: '' } },
      undoSnapshot: undefined,
      optimisticStatus: 'pending',
      reverted: true,
      humanEditedFields: [],
    })
    expect(reverted).toEqual({ status: 'reverted', humanEditConflict: false })

    // Dismissed overrides everything
    const dismissed = reconcileSuggestionVisualState({
      suggestion,
      caseDetail: undefined,
      centerDraft: undefined,
      undoSnapshot: undefined,
      optimisticStatus: 'dismissed',
      humanEditedFields: [],
    })
    expect(dismissed).toEqual({ status: 'dismissed', humanEditConflict: false })
  })

  it('reconciles diagnosis suggestions across accepted, modified, reverse-deleted to pending, and confirmed committed', () => {
    const suggestion = makeDiagnosisSuggestion()
    const undoSnapshot = {
      kind: 'diagnosis' as const,
      catalogItemId: 'dx-cap',
      appliedRole: 'primary' as const,
      appliedVerificationStatus: 'provisional',
      appliedNote: '',
    }

    // In center draft matching applied fields -> accepted
    expect(
      reconcileSuggestionVisualState({
        suggestion: { ...suggestion, status: 'accepted' },
        caseDetail: undefined,
        centerDraft: {
          diagnosisEntries: [
            { catalogItemId: 'dx-cap', role: 'primary', verificationStatus: 'provisional', note: '' },
          ],
        },
        undoSnapshot,
        optimisticStatus: 'accepted',
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'accepted', humanEditConflict: false })

    // Clinician changed role/verificationStatus in center -> modified
    expect(
      reconcileSuggestionVisualState({
        suggestion: { ...suggestion, status: 'accepted' },
        caseDetail: undefined,
        centerDraft: {
          diagnosisEntries: [
            { catalogItemId: 'dx-cap', role: 'secondary', verificationStatus: 'confirmed', note: '补充说明' },
          ],
        },
        undoSnapshot,
        optimisticStatus: 'accepted',
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'modified', humanEditConflict: false })

    // Secondary diagnosis temporarily promoted to primary then demoted back to secondary matches its target -> accepted (NOT falsely modified!)
    const secondarySuggestion: Extract<ClinicalSuggestionItem, { domain: 'diagnosis' }> = {
      ...suggestion,
      id: 'sug-dx-sec',
      catalogItemId: 'dx-chol',
      role: 'secondary',
      verificationStatus: 'provisional',
    }
    expect(
      reconcileSuggestionVisualState({
        suggestion: { ...secondarySuggestion, status: 'accepted' },
        caseDetail: undefined,
        centerDraft: {
          diagnosisEntries: [
            { catalogItemId: 'dx-chol', role: 'secondary', verificationStatus: 'provisional', note: '' },
          ],
        },
        undoSnapshot: {
          kind: 'diagnosis',
          catalogItemId: 'dx-chol',
          appliedRole: 'primary',
          appliedVerificationStatus: 'provisional',
          appliedNote: '',
        },
        optimisticStatus: 'accepted',
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'accepted', humanEditConflict: false })

    // Clinician removed it from center draft -> reverse-sync back to pending!
    expect(
      reconcileSuggestionVisualState({
        suggestion: { ...suggestion, status: 'accepted' },
        caseDetail: undefined,
        centerDraft: { diagnosisEntries: [] },
        undoSnapshot,
        optimisticStatus: 'accepted',
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'pending', humanEditConflict: false })

    // Formally confirmed on server -> committed
    expect(
      reconcileSuggestionVisualState({
        suggestion,
        caseDetail: {
          diagnosis: {
            confirmation: {
              entries: [{ catalogItemId: 'dx-cap', role: 'primary', verificationStatus: 'provisional' }],
            },
          },
        } as unknown as DoctorCaseDetail,
        centerDraft: { diagnosisEntries: [] },
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'committed', humanEditConflict: false })

    // Crucial regression: upgrading a recorded provisional primary diagnosis to confirmed stays pending (NOT falsely committed/accepted!)
    const confirmPrimarySuggestion: ClinicalSuggestionItem = {
      ...suggestion,
      id: 'sug-dx-confirm',
      verificationStatus: 'confirmed',
    }
    expect(
      reconcileSuggestionVisualState({
        suggestion: confirmPrimarySuggestion,
        caseDetail: {
          diagnosis: {
            confirmation: {
              entries: [{ catalogItemId: 'dx-cap', role: 'primary', verificationStatus: 'provisional' }],
            },
          },
        } as unknown as DoctorCaseDetail,
        centerDraft: {
          diagnosisEntries: [{ catalogItemId: 'dx-cap', role: 'primary', verificationStatus: 'provisional', note: '' }],
        },
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'pending', humanEditConflict: false })

    // Once upgraded to confirmed in center draft -> accepted; once confirmed on server -> committed
    expect(
      reconcileSuggestionVisualState({
        suggestion: confirmPrimarySuggestion,
        caseDetail: {
          diagnosis: {
            confirmation: {
              entries: [{ catalogItemId: 'dx-cap', role: 'primary', verificationStatus: 'provisional' }],
            },
          },
        } as unknown as DoctorCaseDetail,
        centerDraft: {
          diagnosisEntries: [{ catalogItemId: 'dx-cap', role: 'primary', verificationStatus: 'confirmed', note: '' }],
        },
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'accepted', humanEditConflict: false })

    expect(
      reconcileSuggestionVisualState({
        suggestion: confirmPrimarySuggestion,
        caseDetail: {
          diagnosis: {
            confirmation: {
              entries: [{ catalogItemId: 'dx-cap', role: 'primary', verificationStatus: 'confirmed' }],
            },
          },
        } as unknown as DoctorCaseDetail,
        centerDraft: { diagnosisEntries: [] },
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'committed', humanEditConflict: false })
  })

  it('reconciles all 4 investigation sub-kinds across draft, reverse-delete, cancelled, and issued', () => {
    const centerDraft: CenterDraftSnapshot = {
      investigationIds: {
        laboratory: ['lab-cbc'],
        imaging: ['img-ct'],
        pathology: [],
        examination: ['exam-ecg'],
      },
    }

    expect(
      reconcileSuggestionVisualState({
        suggestion: makeInvestigationSuggestion('laboratory', 'lab-cbc'),
        caseDetail: {
          laboratoryRequests: { requests: [{ catalogItemId: 'lab-cbc', status: 'cancelled' }] },
        } as unknown as DoctorCaseDetail,
        centerDraft,
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'accepted', humanEditConflict: false })

    // Pathology removed from center draft -> pending
    expect(
      reconcileSuggestionVisualState({
        suggestion: makeInvestigationSuggestion('pathology', 'path-1'),
        caseDetail: undefined,
        centerDraft,
        undoSnapshot: undefined,
        optimisticStatus: 'accepted',
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'pending', humanEditConflict: false })

    // Issued imaging request -> committed
    expect(
      reconcileSuggestionVisualState({
        suggestion: makeInvestigationSuggestion('imaging', 'img-ct'),
        caseDetail: {
          imagingRequests: { requests: [{ service: { id: 'img-ct' }, status: 'ordered' }] },
        } as unknown as DoctorCaseDetail,
        centerDraft: { investigationIds: { imaging: [] } },
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'committed', humanEditConflict: false })

    // Issued examination request -> committed
    expect(
      reconcileSuggestionVisualState({
        suggestion: makeInvestigationSuggestion('examination', 'exam-ecg'),
        caseDetail: {
          examinationRequests: { requests: [{ service: { id: 'exam-ecg' }, status: 'active' }] },
        } as unknown as DoctorCaseDetail,
        centerDraft: { investigationIds: { examination: [] } },
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'committed', humanEditConflict: false })
  })

  it('reconciles prescription suggestions including dose modification, reverse-delete, issued Rx, and hospital/reference track conflict', () => {
    const hospitalRx = makePrescriptionSuggestion('hospital')
    const undoSnapshot = {
      kind: 'prescription' as const,
      catalogItemId: 'med-azith',
      appliedDoseText: '0.5 g',
      appliedFrequencyCode: 'qd',
      appliedRouteCode: 'PO',
      appliedCourseDays: 3,
      appliedQuantity: 1,
    }

    // Accepted unchanged
    expect(
      reconcileSuggestionVisualState({
        suggestion: hospitalRx,
        caseDetail: undefined,
        centerDraft: {
          prescriptionItems: [{
            catalogItemId: 'med-azith',
            doseText: '0.5 g',
            frequencyCode: 'qd',
            routeCode: 'PO',
            courseDays: 3,
            quantity: 1,
            sourceTrack: 'hospital',
          }],
        },
        undoSnapshot,
        optimisticStatus: 'accepted',
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'accepted', humanEditConflict: false })

    // Dose modified in center draft -> modified
    expect(
      reconcileSuggestionVisualState({
        suggestion: hospitalRx,
        caseDetail: undefined,
        centerDraft: {
          prescriptionItems: [{
            catalogItemId: 'med-azith',
            doseText: '0.25 g',
            frequencyCode: 'qd',
            routeCode: 'PO',
            courseDays: 5,
            quantity: 2,
            sourceTrack: 'hospital',
          }],
        },
        undoSnapshot,
        optimisticStatus: 'accepted',
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'modified', humanEditConflict: false })

    // Cross-track conflict: center draft has hospital Rx, suggestion is reference track
    const refRx = makePrescriptionSuggestion('reference')
    const conflict = reconcileSuggestionVisualState({
      suggestion: refRx,
      caseDetail: undefined,
      centerDraft: {
        prescriptionItems: [{
          catalogItemId: 'med-other',
          doseText: '1 片',
          frequencyCode: 'qd',
          routeCode: 'PO',
          courseDays: 3,
          quantity: 1,
          sourceTrack: 'hospital',
        }],
      },
      undoSnapshot: undefined,
      optimisticStatus: undefined,
      humanEditedFields: [],
    })
    expect(conflict.status).toBe('pending')
    expect(conflict.trackConflictReason).toContain('本院药房')

    // Active non-withdrawn server prescription -> committed
    expect(
      reconcileSuggestionVisualState({
        suggestion: hospitalRx,
        caseDetail: {
          medicationConclusion: {
            prescription: {
              status: 'issued',
              items: [{ catalogItemId: 'med-azith' }],
            },
          },
        } as unknown as DoctorCaseDetail,
        centerDraft: { prescriptionItems: [] },
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'committed', humanEditConflict: false })
  })

  it('reconciles CDS pack rule-out items strictly against live center draft presence (no false accepted) and tracks autoAcceptedIds per case', () => {
    const cdsExam: ClinicalSuggestionItem = {
      ...makeInvestigationSuggestion('examination', 'exam-ecg'),
      id: 'cds:rule-out-1#ecg',
      source: 'cds',
      status: 'pending',
      autoApplied: true,
    }

    // Not yet staged in center pending list -> pending (so auto-accept stages it into sessionStorage)
    expect(
      reconcileSuggestionVisualState({
        suggestion: cdsExam,
        caseDetail: undefined,
        centerDraft: { investigationIds: { examination: [] } },
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'pending', humanEditConflict: false })

    // Once actually staged into center pending list -> accepted
    expect(
      reconcileSuggestionVisualState({
        suggestion: cdsExam,
        caseDetail: undefined,
        centerDraft: { investigationIds: { examination: ['exam-ecg'] } },
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'accepted', humanEditConflict: false })

    expect(
      reconcileSuggestionVisualState({
        suggestion: cdsExam,
        caseDetail: undefined,
        centerDraft: { investigationIds: { examination: [] } },
        undoSnapshot: undefined,
        optimisticStatus: 'pending',
        reverted: true,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'reverted', humanEditConflict: false })

    const store = useClinicalSuggestionsBridgeStore.getState()
    store.clearCaseBridgeState('case-auto-1')
    store.markAutoAccepted('case-auto-1', ['sug-1', 'sug-2'])
    expect(useClinicalSuggestionsBridgeStore.getState().autoAcceptedIdsByCaseId['case-auto-1']).toEqual({
      'sug-1': true,
      'sug-2': true,
    })
    store.clearCaseBridgeState('case-auto-1')
    expect(useClinicalSuggestionsBridgeStore.getState().autoAcceptedIdsByCaseId['case-auto-1']).toBeUndefined()
  })

  it('flags prescription suggestions when center draft is switched to no-medication mode and reconciles Choice A demoted AI primary diagnosis cleanly after reload', () => {
    const rxSuggestion: ClinicalSuggestionItem = {
      id: 'rx-no-med-check',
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
      createdAt: '2026-12-12T10:00:00+08:00',
      updatedAt: '2026-12-12T10:00:00+08:00',
    }
    const rxReconciled = reconcileSuggestionVisualState({
      suggestion: rxSuggestion,
      caseDetail: undefined,
      centerDraft: { prescriptionItems: [], prescriptionMode: 'no-medication' },
      undoSnapshot: undefined,
      optimisticStatus: undefined,
      humanEditedFields: [],
    })
    expect(rxReconciled.status).toBe('pending')
    expect(rxReconciled.trackConflictReason).toContain('无需用药草稿')

    const aiPrimaryDx: ClinicalSuggestionItem = {
      id: 'dx-ai-primary',
      domain: 'diagnosis',
      source: 'agent',
      sourceLabel: 'AI 助手',
      title: '不稳定型心绞痛',
      status: 'accepted',
      autoApplied: true,
      catalogItemId: 'dx-ua',
      code: 'I20.0',
      display: '不稳定型心绞痛',
      role: 'primary',
      verificationStatus: 'provisional',
      createdAt: '2026-12-12T10:00:00+08:00',
      updatedAt: '2026-12-12T10:00:00+08:00',
    }
    // After reload (undoSnapshot cleared), AI primary staged as secondary beside clinician primary stays accepted
    expect(
      reconcileSuggestionVisualState({
        suggestion: aiPrimaryDx,
        caseDetail: undefined,
        centerDraft: {
          diagnosisEntries: [
            { catalogItemId: 'dx-doc-primary', role: 'primary', verificationStatus: 'provisional', note: '医生主诊断' },
            { catalogItemId: 'dx-ua', role: 'secondary', verificationStatus: 'provisional', note: '' },
          ],
        },
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'accepted', humanEditConflict: false })

    // Exception: confirmed primary upgrade previously demoted beside an UNEDITED preliminary confirmation primary
    // returns pending so auto-apply cleanly upgrades & replaces the superseded preliminary primary (Option A)
    const aiConfirmedPrimary: ClinicalSuggestionItem = {
      ...aiPrimaryDx,
      id: 'dx-ai-nstemi-confirmed',
      catalogItemId: 'dx-nstemi',
      code: 'I21.401',
      display: '急性非ST段抬高型心肌梗死',
      role: 'primary',
      verificationStatus: 'confirmed',
    }
    expect(
      reconcileSuggestionVisualState({
        suggestion: aiConfirmedPrimary,
        caseDetail: {
          diagnosis: {
            confirmation: {
              entries: [
                { catalogItemId: 'dx-ua', role: 'primary', verificationStatus: 'provisional', note: '疑似ACS' },
              ],
            },
          },
        } as unknown as DoctorCaseDetail,
        centerDraft: {
          diagnosisEntries: [
            { catalogItemId: 'dx-ua', role: 'primary', verificationStatus: 'provisional', note: '疑似ACS' },
            { catalogItemId: 'dx-nstemi', role: 'secondary', verificationStatus: 'confirmed', note: '' },
          ],
        },
        undoSnapshot: undefined,
        optimisticStatus: undefined,
        humanEditedFields: [],
      }),
    ).toEqual({ status: 'pending', humanEditConflict: false })
  })

  it('queues, consumes, and cleans up center draft removal events for reverse suggestion sync', () => {
    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.clearCaseBridgeState('case-remove-a')
    bridge.clearCaseBridgeState('case-remove-b')

    bridge.notifyCenterDraftRemoved('case-remove-a', {
      domain: 'prescription',
      catalogItemId: 'medication-oseltamivir',
    })
    bridge.notifyCenterDraftRemoved('case-remove-b', {
      domain: 'prescription',
      catalogItemId: 'medication-acetaminophen',
    })

    const queued = useClinicalSuggestionsBridgeStore.getState().pendingCenterRemovalQueue
    expect(queued.filter(e => e.caseId === 'case-remove-a')).toHaveLength(1)
    expect(queued.filter(e => e.caseId === 'case-remove-b')).toHaveLength(1)

    const eventA = queued.find(e => e.caseId === 'case-remove-a')!
    bridge.consumeCenterRemoval(eventA.nonce)
    expect(useClinicalSuggestionsBridgeStore.getState().pendingCenterRemovalQueue.some(e => e.nonce === eventA.nonce)).toBe(false)

    bridge.clearCaseBridgeState('case-remove-b')
    expect(useClinicalSuggestionsBridgeStore.getState().pendingCenterRemovalQueue.some(e => e.caseId === 'case-remove-b')).toBe(false)
  })
})
