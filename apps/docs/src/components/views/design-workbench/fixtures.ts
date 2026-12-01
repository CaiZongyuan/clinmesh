import { useCallback, useEffect, useRef, useState } from 'react'
import type { DoctorCaseDetail, EncounterCompletionPreview } from '@clinmesh/contracts/his'
import type { TimelineStatus } from '@clinmesh/ui/components/timeline'
import type { WaterfallData } from '@clinmesh/ui/components/waterfall'

export type CompletionPreset = 'blocked' | 'ready' | 'empty-draft'
export type GatePreset = 'unsigned-and-unconfirmed' | 'signed-only' | 'ready'

export const CLINICAL_SUITE_SLUG = 'outpatient-suite'

/**
 * SSR-safe copy feedback helper. Only touches `navigator` / `window` inside
 * event handlers and `useEffect` cleanup.
 */
export function useCopyFeedback(): {
  readonly copiedKey: string | null
  readonly copy: (key: string, text: string) => void
} {
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const timerRef = useRef<number | null>(null)

  useEffect(() => () => {
    if (timerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(timerRef.current)
    }
  }, [])

  const copy = useCallback((key: string, text: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      void navigator.clipboard.writeText(text).catch(() => undefined)
    }
    setCopiedKey(key)
    if (typeof window !== 'undefined') {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        setCopiedKey(prev => (prev === key ? null : prev))
      }, 1600)
    }
  }, [])

  return { copiedKey, copy }
}

export function makeCompletionFixture(preset: CompletionPreset): EncounterCompletionPreview {
  if (preset === 'ready') {
    return {
      canComplete: true,
      encounterId: 'enc-syn-001',
      encounterVersion: '3',
      items: [
        { code: 'clinical-document-signed', status: 'complete', target: 'clinical-document', statusText: '首版门诊病历已电子签名（v1）' },
        { code: 'primary-diagnosis-confirmed', status: 'complete', target: 'diagnosis', statusText: '主诊断已确认：I20.0 不稳定型心绞痛' },
        { code: 'required-reports-acknowledged', status: 'complete', target: 'laboratory', statusText: '全部 2 份检验与心电报告已查阅确认' },
        { code: 'medication-conclusion-recorded', status: 'complete', target: 'medication-conclusion', statusText: '已签发本院处方（阿司匹林肠溶片等）' },
        { code: 'no-pending-drafts', status: 'complete', target: 'diagnosis', statusText: '无待提交草稿' },
        { code: 'disposition-complete', status: 'complete', target: 'clinical-document', statusText: '门诊随访与急诊警示处置完整' },
        { code: 'follow-up-complete', status: 'complete', target: 'clinical-document', statusText: '3 日内门诊复查肌钙蛋白与心电图' },
      ],
    }
  }
  if (preset === 'empty-draft') {
    return {
      canComplete: false,
      encounterId: 'enc-syn-001',
      encounterVersion: '2',
      items: [
        { code: 'clinical-document-signed', status: 'incomplete', target: 'clinical-document', statusText: '尚无已签署门诊病历' },
        { code: 'primary-diagnosis-confirmed', status: 'incomplete', target: 'diagnosis', statusText: '尚未确认有效主诊断' },
        { code: 'required-reports-acknowledged', status: 'complete', target: 'laboratory', statusText: '当前无待查阅医技报告' },
        { code: 'medication-conclusion-recorded', status: 'incomplete', target: 'medication-conclusion', statusText: '尚未记录处方或无需用药结论' },
        { code: 'no-pending-drafts', status: 'incomplete', target: 'clinical-document', statusText: '存在未签署的 12 字段病历草稿' },
        { code: 'disposition-complete', status: 'incomplete', target: 'clinical-document', statusText: '尚未填写处置方案' },
        { code: 'follow-up-complete', status: 'incomplete', target: 'clinical-document', statusText: '尚未填写随访安排' },
      ],
    }
  }
  return {
    canComplete: false,
    encounterId: 'enc-syn-001',
    encounterVersion: '3',
    items: [
      { code: 'clinical-document-signed', status: 'complete', target: 'clinical-document', statusText: '首版门诊病历已电子签名（v1）' },
      { code: 'primary-diagnosis-confirmed', status: 'complete', target: 'diagnosis', statusText: '主诊断已确认：I20.0 不稳定型心绞痛' },
      { code: 'required-reports-acknowledged', status: 'incomplete', target: 'laboratory', statusText: '高敏肌钙蛋白 I 报告已签发，待负责医生点击已阅' },
      { code: 'medication-conclusion-recorded', status: 'incomplete', target: 'medication-conclusion', statusText: '尚未开立有效处方或确认无需用药结论' },
      { code: 'no-pending-drafts', status: 'complete', target: 'diagnosis', statusText: '无待提交草稿' },
      { code: 'disposition-complete', status: 'complete', target: 'clinical-document', statusText: '处置方案已填写' },
      { code: 'follow-up-complete', status: 'complete', target: 'clinical-document', statusText: '随访安排已填写' },
    ],
  }
}

export function makeBannerDetail(gatePreset: GatePreset): DoctorCaseDetail {
  const signed = gatePreset === 'unsigned-and-unconfirmed'
    ? []
    : [{
        compositionId: 'comp-syn-v1',
        versionId: '1',
        revisionNumber: 1,
        status: 'final',
        signedAt: '2026-11-29T09:20:00Z',
        signedBy: { practitionerId: 'prac-doc-01', practitionerRoleId: 'role-doc-01', display: '陈明 副主任医师' },
        title: '普通门诊首诊病历',
        content: {
          chiefComplaint: '阵发性胸闷伴胸骨后压榨感 2 小时',
          historyOfPresentIllness: '患者 2 小时前活动后出现胸骨后压榨样不适，休息 10 分钟后稍缓解，无明显放射痛。',
          priorMedicalHistory: '高血压病史 6 年，规律口服氨氯地平。',
          menstrualHistory: '',
          obstetricHistory: '',
          familyHistory: '父亲 58 岁时有冠心病史。',
          allergyHistory: '青霉素类药物皮疹史。',
          physicalExamination: '神志清，双肺呼吸音清，心律齐，未闻及明显病理性杂音。',
          auxiliaryExamination: '床旁 12 导联心电图及高敏肌钙蛋白 I 已开立。',
          assessment: '考虑不稳定型心绞痛可能，待回报心肌损伤标志物进一步分层。',
          disposition: '完善心肌损伤标志物与心电图复查，必要时转心内科进一步诊治。',
          followUp: '报告回报后立即复诊，如胸痛加重立即急诊就诊。',
        },
      }]

  const confirmation = gatePreset === 'ready'
    ? {
        confirmationId: 'diag-conf-1',
        revision: 1,
        confirmedAt: '2026-11-29T09:24:00Z',
        confirmedBy: { practitionerId: 'prac-doc-01', practitionerRoleId: 'role-doc-01', display: '陈明 副主任医师' },
        entries: [
          { code: 'I20.0', display: '不稳定型心绞痛', role: 'primary' as const, clinicalNote: '结合典型症状与高危因素' },
          { code: 'I10', display: '原发性高血压', role: 'secondary' as const },
        ],
      }
    : undefined

  return {
    caseId: 'case-syn-001',
    registrationNumber: 'GH-20261129-0018',
    allergies: [
      { code: 'PENICILLIN', display: '青霉素过敏' },
    ],
    priorFacts: [
      { code: 'I10', display: '原发性高血压（既往 6 年）' },
    ],
    encounter: {
      id: 'enc-syn-001',
      versionId: '3',
      status: 'in-progress',
      identifier: 'OP-20261129-0018',
      startedAt: '2026-11-29T09:05:00Z',
      departmentName: '心内科普通门诊',
      roomName: '心内科 2 诊室',
      serviceName: '普通门诊号',
    },
    patient: {
      id: 'pat-syn-001',
      identifier: 'P-SYN-00018',
      name: '林建国（合成样例）',
      gender: 'male',
      birthDate: '1968-05-14',
    },
    triage: {
      recordedAt: '2026-11-29T08:58:00Z',
      acuityCode: 'level-3',
    },
    presentation: {
      chiefComplaint: '阵发性胸闷伴胸骨后压榨感 2 小时',
      summary: '患者 2 小时前活动后出现胸骨后压榨样不适。',
      vitalSigns: {
        temperatureC: 36.6,
        pulseBpm: 84,
        respirationBpm: 18,
        bloodPressure: { systolicMmHg: 146, diastolicMmHg: 88 },
        oxygenSaturationPct: 98,
        weightKg: 74,
        heightCm: 173,
      },
    },
    consultation: {
      id: 'cons-syn-001',
      status: 'active',
      turns: [],
    },
    clinicalDocument: {
      draft: undefined,
      signed,
    },
    diagnosis: {
      draft: undefined,
      confirmation,
    },
  } as unknown as DoctorCaseDetail
}

export const SYNTHETIC_TIMELINE_EVENTS: readonly {
  readonly id: string
  readonly dateTime: string
  readonly date: string
  readonly title: string
  readonly detail: string
  readonly status: TimelineStatus
}[] = [
  { id: 't1', dateTime: '2026-11-29 08:58', date: '08:58', title: '分诊建档', detail: '分诊 3 级，BP 146/88 mmHg，主诉阵发性胸闷 2 小时。', status: 'complete' },
  { id: 't2', dateTime: '2026-11-29 09:20', date: '09:20', title: '签署首版病历', detail: '12 字段结构化病历 v1 已签署，记录青霉素过敏史。', status: 'complete' },
  { id: 't3', dateTime: '2026-11-29 09:24', date: '09:24', title: '确认主诊断', detail: 'I20.0 不稳定型心绞痛；解锁医技申请与处方开具门禁。', status: 'current' },
  { id: 't4', dateTime: '2026-11-29 09:45', date: '09:45', title: '待阅检验完诊', detail: '待高敏肌钙蛋白 I 回报并由负责医生确认已阅。', status: 'upcoming' },
]

export const SYNTHETIC_WATERFALL_SPANS: WaterfallData = [
  { value: 'turn', label: 'clinician_assistant.turn', start: 0, duration: 1180 },
  {
    value: 'context',
    label: 'build_clinical_context',
    start: 18,
    duration: 210,
    children: [
      { value: 'case', label: 'read_visible_case_summary', start: 24, duration: 82 },
      { value: 'labs', label: 'read_lab_results', start: 112, duration: 96 },
    ],
  },
  { value: 'reasoning', label: 'model.thinking', start: 235, duration: 480 },
  { value: 'gate', label: 'agent.allow(data-agent-confirm)', start: 720, duration: 115 },
  { value: 'stream', label: 'model.text_delta', start: 840, duration: 325 },
]
