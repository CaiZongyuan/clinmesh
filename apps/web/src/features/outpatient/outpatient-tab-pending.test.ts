import {
  clinicalDocumentContentSchema,
  doctorCaseDetailSchema,
  type ClinicalDocumentContent,
  type DoctorCaseDetail,
  type EncounterCompletionItem,
} from '@clinmesh/contracts/his'
import { describe, expect, it } from 'vitest'
import { buildOutpatientTabPendingTooltip } from './outpatient-tab-pending.ts'

function baseDetail(overrides: Partial<DoctorCaseDetail> = {}): DoctorCaseDetail {
  return doctorCaseDetailSchema.parse({
    allergies: [],
    caseId: 'case-1',
    consultation: { turns: [], version: 1 },
    encounter: { id: 'enc-1', status: 'in-progress', versionId: '1' },
    patient: {
      id: 'pat-1',
      identifier: 'SYNTHETIC-001',
      name: '测试患者',
      gender: 'female',
      synthetic: true,
      versionId: '1',
    },
    presentation: null,
    priorFacts: [],
    registrationNumber: 'CM-OP-20261215-001',
    status: 'first-visit',
    taskId: 'task-1',
    taskVersion: '1',
    ...overrides,
  })
}

function emptyDocument(overrides: Partial<ClinicalDocumentContent> = {}): ClinicalDocumentContent {
  return clinicalDocumentContentSchema.parse({
    chiefComplaint: '咳嗽三天',
    historyOfPresentIllness: '三天前受凉后出现咳嗽。',
    priorMedicalHistory: '既往体健',
    menstrualHistory: '',
    obstetricHistory: '',
    familyHistory: '',
    allergyHistory: '',
    physicalExamination: '双肺呼吸音粗',
    auxiliaryExamination: '',
    assessment: '上呼吸道感染待查',
    disposition: '',
    followUp: '',
    ...overrides,
  })
}

describe('buildOutpatientTabPendingTooltip', () => {
  it('returns undefined when a tab has no incomplete items', () => {
    const tooltip = buildOutpatientTabPendingTooltip({
      detail: baseDetail(),
      incompleteItems: [],
      isActive: true,
      locale: 'zh-CN',
      sectionLabel: '病历记录',
      workingClinicalDocument: emptyDocument(),
    })
    expect(tooltip).toBeUndefined()
  })

  it('explains medical record items and distinguishes editor text awaiting signature', () => {
    const items: EncounterCompletionItem[] = [
      { code: 'clinical-document-signed', status: 'incomplete', statusText: '待签署结构化病历', target: 'clinical-document' },
      { code: 'disposition-complete', status: 'incomplete', statusText: '待完善处置', target: 'clinical-document' },
      { code: 'follow-up-complete', status: 'incomplete', statusText: '待完善随访安排', target: 'clinical-document' },
    ]
    const tooltip = buildOutpatientTabPendingTooltip({
      detail: baseDetail({
        clinicalDocument: {
          draft: { ...emptyDocument({ disposition: '多饮水、休息观察' }), updatedAt: '2026-12-15T10:00:00Z', version: 1 },
          signed: [],
        },
      }),
      incompleteItems: items,
      isActive: true,
      locale: 'zh-CN',
      sectionLabel: '病历记录',
      workingClinicalDocument: emptyDocument({ disposition: '多饮水、休息观察', followUp: '' }),
    })

    expect(tooltip?.title).toBe('病历记录 · 待完成')
    expect(tooltip?.items).toEqual([
      { label: '门诊病历签署', detail: '已保存病历草稿，尚未完成电子签名' },
      { label: '处置方案', detail: '已在编辑区填写，完成病历签署后生效' },
      { label: '随访安排', detail: '待完善随访安排' },
    ])
    expect(tooltip?.hint).toContain('当前页签')
  })

  it('explains provisional primary diagnosis vs diagnosis draft clearly', () => {
    const item: EncounterCompletionItem = {
      code: 'primary-diagnosis-confirmed',
      status: 'incomplete',
      statusText: '待确认主诊断',
      target: 'diagnosis',
    }
    const provisional = buildOutpatientTabPendingTooltip({
      detail: baseDetail({
        diagnosis: {
          confirmation: {
            confirmedAt: '2026-12-15T10:00:00+08:00',
            entries: [
              {
                catalogItemId: 'diag-cap',
                code: 'J18.9',
                conditionId: 'cond-1',
                conditionVersion: '1',
                display: '社区获得性肺炎',
                role: 'primary',
                system: 'http://hl7.org/fhir/sid/icd-10',
                verificationStatus: 'provisional',
              },
            ],
            id: 'diag-conf-1',
            provenanceId: 'prov-1',
            revisionNumber: 1,
          },
          draftVersion: 1,
        },
      }),
      incompleteItems: [item],
      isActive: false,
      locale: 'zh-CN',
      sectionLabel: '诊断',
      workingClinicalDocument: emptyDocument(),
    })

    expect(provisional?.items).toEqual([
      { label: '主诊断确诊', detail: '当前主诊断（社区获得性肺炎）为「初步诊断」，需更新为确诊' },
    ])
    expect(provisional?.hint).toContain('点击页签')
  })

  it('summarizes unacknowledged investigation reports by status and category', () => {
    const items: EncounterCompletionItem[] = [
      { code: 'required-reports-acknowledged', status: 'incomplete', statusText: '待确认必要报告已阅', target: 'laboratory' },
      { code: 'no-pending-drafts', status: 'incomplete', statusText: '存在未处理临床草稿', target: 'imaging' },
    ]
    const detail = baseDetail({
      laboratoryRequests: {
        draftVersion: 0,
        reportingSupported: true,
        requests: [
          {
            catalogItemId: 'lab-cbc',
            id: 'lab-req-1',
            indicationCode: 'clinical-evaluation',
            previousReports: [],
            report: {
              conclusion: '白细胞轻度升高',
              diagnosticReportId: 'dr-1',
              diagnosticReportVersion: '1',
              issuedAt: '2026-12-15T10:10:00+08:00',
              results: [
                {
                  code: 'WBC',
                  display: '白细胞计数',
                  interpretation: 'high',
                  observationId: 'obs-1',
                  referenceRange: { high: 9.5, low: 3.5, text: '3.5-9.5' },
                  unit: { code: '10*9/L', display: '10^9/L', system: 'http://unitsofmeasure.org' },
                  value: 11.2,
                },
              ],
              revisionNumber: 1,
              specimenId: 'spec-1',
              status: 'final',
            },
            serviceRequestId: 'sr-1',
            serviceRequestVersion: '1',
            status: 'reported',
            taskId: 't-1',
            taskVersion: '1',
            version: 1,
          },
        ],
      },
      imagingRequests: {
        draftVersion: 1,
        requests: [
          {
            id: 'img-req-1',
            indication: '排除肺部感染',
            previousReports: [],
            service: {
              applicability: '门诊常规',
              bodySite: '胸部',
              code: 'CT-CHEST',
              department: '放射科',
              examCode: 'chest-ct-plain',
              id: 'img-ct-chest',
              method: '平扫',
              modality: 'CT',
              name: '胸部CT平扫',
              reportSections: ['findings', 'impression'],
              version: 1,
            },
            serviceRequestId: 'sr-2',
            serviceRequestVersion: '1',
            status: 'in-progress',
            taskId: 't-2',
            taskVersion: '1',
            version: 1,
          },
        ],
      },
    })

    const tooltip = buildOutpatientTabPendingTooltip({
      detail,
      incompleteItems: items,
      isActive: false,
      locale: 'zh-CN',
      sectionLabel: '检验检查',
      workingClinicalDocument: emptyDocument(),
    })

    expect(tooltip?.items).toEqual([
      { label: '必需报告查阅', detail: '1 份报告已出待查阅（检验）；1 项等待出报告（放射检查）' },
      { label: '待提交草稿处理', detail: '存在未开具的放射检查申请草稿，请正式开具或删除' },
    ])
  })

  it('explains prescription pending states in both zh-CN and en-US', () => {
    const item: EncounterCompletionItem = {
      code: 'medication-conclusion-recorded',
      status: 'incomplete',
      statusText: '待记录用药结论',
      target: 'medication-conclusion',
    }
    const zhEmpty = buildOutpatientTabPendingTooltip({
      detail: baseDetail(),
      incompleteItems: [item],
      isActive: false,
      locale: 'zh-CN',
      sectionLabel: '处方',
      workingClinicalDocument: emptyDocument(),
    })
    expect(zhEmpty?.items).toEqual([
      { label: '用药结论记录', detail: '尚未开具正式处方，也未确认「无需用药」' },
    ])

    const enWithDraft = buildOutpatientTabPendingTooltip({
      detail: baseDetail({
        medicationConclusion: {
          draft: {
            items: [
              {
                catalogItemId: 'med-1',
                courseDays: 3,
                doseText: '0.5g',
                frequencyCode: 'TID',
                quantity: 1,
                routeCode: 'PO',
              },
            ],
          },
          draftVersion: 1,
        },
      }),
      incompleteItems: [item],
      isActive: true,
      locale: 'en-US',
      sectionLabel: 'Prescription',
      workingClinicalDocument: emptyDocument(),
    })
    expect(enWithDraft?.title).toBe('Prescription · Incomplete')
    expect(enWithDraft?.items).toEqual([
      { label: 'Medication plan', detail: 'Prescription draft saved; issue it or confirm no medication' },
    ])
  })
})
