import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { OutpatientAdviceCandidate, OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import { describe, expect, it } from 'vitest'
import { deriveOutpatientAdviceOverview } from './outpatient-advice-overview-model.ts'

const AT = '2026-12-23T14:15:00+08:00'

function baseDetail(overrides?: Partial<DoctorCaseDetail>): DoctorCaseDetail {
  return {
    caseId: 'case-1',
    registrationNumber: 'CM-OP-001',
    status: 'in-consultation',
    encounter: {
      id: 'enc-1',
      status: 'in-progress',
      periodStart: AT,
      versionId: '1',
    },
    patient: {
      id: 'patient-1',
      identifier: 'PT-001',
      name: '陈明远',
      gender: 'male',
      birthDate: '1968-05-01',
    },
    allergies: [],
    presentation: {
      chiefComplaint: '劳力性胸闷 3 周',
      vitalSigns: {
        temperatureC: 36.6,
        pulseBpm: 78,
        respirationBpm: 18,
        bloodPressure: { systolicMmHg: 146, diastolicMmHg: 88 },
        oxygenSaturationPct: 98,
      },
    },
    consultation: {
      turns: [{ id: 't1', sequence: 1, speaker: 'patient', kind: 'text', messageText: '快走胸闷', recordedAt: AT, source: 'patient' }],
    },
    ...overrides,
  } as DoctorCaseDetail
}

function generalRevision(overrides?: Partial<OutpatientAdviceRevision>): OutpatientAdviceRevision {
  return {
    patientId: 'patient-1',
    encounterId: 'enc-1',
    revision: 1,
    recordedAt: AT,
    general: {
      judgment: '劳力性胸闷 3 周，血压偏高。',
      questions: ['近一周发作是否加重？'],
      missing: ['尚缺本次体格检查'],
    },
    guidance: { title: '通用判断', explanation: '已采集主诉', clause: '就诊事实', limitation: '待补问' },
    evidence: [],
    candidates: [],
    factVersion: 2,
    updatedSections: [],
    ...overrides,
  }
}

describe('deriveOutpatientAdviceOverview', () => {
  it('普通号未启用专病包且无已录诊断/报告时，仅默认展开关键信息分析，不越界输出诊断或处置', () => {
    const model = deriveOutpatientAdviceOverview({
      detail: baseDetail(),
      differentialCandidates: [],
      hasActiveSpecialtyPack: false,
      investigationCandidates: [],
      locale: 'zh-CN',
      managementCandidates: [],
      prescriptionDraftCount: 0,
      revision: generalRevision(),
    })

    expect(model.stage).toBe('sign-first-emr')
    expect(model.defaultOpen).toEqual({
      keyInfo: true,
      diagnosis: false,
      workup: false,
      treatment: false,
    })
    expect(model.keyInfo.judgment).toBe('劳力性胸闷 3 周，血压偏高。')
    expect(model.keyInfo.questions).toEqual(['近一周发作是否加重？'])
    expect(model.keyInfo.missing).toEqual(['尚缺本次体格检查'])
    expect(model.diagnosis.confirmedEntries).toEqual([])
    expect(model.diagnosis.collapsedHint).toContain('普通号')
    expect(model.nextActions[0]?.target).toBe('record')
  })

  it('已启用专病包并携带鉴别/检查/排危候选时自动展开对应总览卡片', () => {
    const dxCand: OutpatientAdviceCandidate = {
      id: 'd1', kind: 'differential', label: '冠心病', source: 'cad@1#d1',
    }
    const invCand: OutpatientAdviceCandidate = {
      id: 'i1', kind: 'investigation', label: '心电图', source: 'cad@1#i1',
    }
    const mgmtCand: OutpatientAdviceCandidate = {
      id: 'm1', kind: 'management', label: '核实静息胸痛红线', source: 'cad@1#m1',
    }
    const model = deriveOutpatientAdviceOverview({
      detail: baseDetail({
        allergies: [{ code: 'aspirin', display: '阿司匹林不耐受' }] as DoctorCaseDetail['allergies'],
        clinicalDocument: {
          signed: [{ revisionNumber: 1, content: { chiefComplaint: '劳力性胸闷 3 周' } }],
        } as DoctorCaseDetail['clinicalDocument'],
        diagnosis: {
          confirmation: {
            entries: [{ catalogItemId: 'dx-1', code: 'I20.800', display: '劳力性心绞痛', role: 'primary', verificationStatus: 'provisional' }],
          },
        } as DoctorCaseDetail['diagnosis'],
      }),
      differentialCandidates: [dxCand],
      hasActiveSpecialtyPack: true,
      investigationCandidates: [invCand],
      locale: 'zh-CN',
      managementCandidates: [mgmtCand],
      prescriptionDraftCount: 0,
      revision: generalRevision({ updatedSections: ['judgment', 'investigation'] }),
    })

    expect(model.stage).toBe('order-investigations')
    expect(model.defaultOpen).toEqual({
      keyInfo: true,
      diagnosis: true,
      workup: true,
      treatment: true,
    })
    expect(model.keyInfo.updated).toBe(true)
    expect(model.workup.updated).toBe(true)
    expect(model.diagnosis.confirmedEntries[0]).toMatchObject({
      code: 'I20.800',
      display: '劳力性心绞痛',
      roleLabel: '主诊断',
      statusLabel: '初步诊断',
    })
    expect(model.treatment.allergyLabels).toEqual(['阿司匹林不耐受'])
    expect(model.nextActions[0]?.target).toBe('laboratory')
  })

  it('异步建议尚未返回时，由确定性 HIS 数据支撑关键信息分析摘要不空屏', () => {
    const model = deriveOutpatientAdviceOverview({
      detail: baseDetail(),
      differentialCandidates: [],
      hasActiveSpecialtyPack: false,
      investigationCandidates: [],
      locale: 'zh-CN',
      managementCandidates: [],
      prescriptionDraftCount: 0,
      revision: undefined,
    })

    expect(model.keyInfo.judgment).toBeUndefined()
    expect(model.keyInfo.deterministicSummary).toContain('劳力性胸闷 3 周')
    expect(model.keyInfo.deterministicSummary).toContain('BP 146/88 mmHg')
    expect(model.workingPhrases.length).toBeGreaterThanOrEqual(2)
  })
})
