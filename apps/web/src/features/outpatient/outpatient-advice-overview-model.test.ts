import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalPromptRuleOutItem, OutpatientAdviceCandidate, OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import { describe, expect, it } from 'vitest'
import { deriveOutpatientAdviceOverview, isDiagnosisAlreadySigned, ruleOutHeadline } from './outpatient-advice-overview-model.ts'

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
  it('普通号未启用专病包且无已录诊断/报告时，不越界输出诊断或处置', () => {
    const model = deriveOutpatientAdviceOverview({
      detail: baseDetail(),
      differentialCandidates: [],
      hasActiveSpecialtyPack: false,
      investigationCandidates: [],
      locale: 'zh-CN',
      managementCandidates: [],
      revision: generalRevision(),
    })

    expect(model.stage).toBe('sign-first-emr')
    expect(model.keyInfo.judgment).toBe('劳力性胸闷 3 周，血压偏高。')
    expect(model.keyInfo.questions).toEqual(['近一周发作是否加重？'])
    expect(model.keyInfo.missing).toEqual(['尚缺本次体格检查'])
    expect(model.diagnosis.confirmedEntries).toEqual([])
    expect(model.diagnosis.hint).toBe('未录入')
    expect(model.nextAction?.target).toBe('record')
  })

  it('已启用专病包并携带鉴别/检查/排危候选时给出诊断、过敏与下一步', () => {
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
      revision: generalRevision({ updatedSections: ['judgment', 'investigation'] }),
    })

    expect(model.stage).toBe('order-investigations')
    expect(model.diagnosis.confirmedEntries[0]).toMatchObject({
      code: 'I20.800',
      display: '劳力性心绞痛',
      roleLabel: '主诊断',
      statusLabel: '初步诊断',
    })
    expect(model.treatment.allergyLabels).toEqual(['阿司匹林不耐受'])
    expect(model.nextAction?.target).toBe('laboratory')
  })

  it('异步建议尚未返回时，由确定性 HIS 数据支撑关键信息分析摘要不空屏', () => {
    const model = deriveOutpatientAdviceOverview({
      detail: baseDetail(),
      differentialCandidates: [],
      hasActiveSpecialtyPack: false,
      investigationCandidates: [],
      locale: 'zh-CN',
      managementCandidates: [],
      revision: undefined,
    })

    expect(model.keyInfo.judgment).toBeUndefined()
    expect(model.keyInfo.deterministicSummary).toContain('劳力性胸闷 3 周')
    expect(model.keyInfo.deterministicSummary).toContain('BP 146/88 mmHg')
  })

  it('S1 深度字段：在专病包/待签草稿/客观检验/急危分诊下投影完整依据与待签条目，同时普通号零越界', () => {
    // 普通号无专病包且无已录/待签诊断时，不泄漏诊断依据或缺失证据
    const generalOnly = deriveOutpatientAdviceOverview({
      detail: baseDetail(),
      differentialCandidates: [],
      hasActiveSpecialtyPack: false,
      investigationCandidates: [],
      locale: 'zh-CN',
      managementCandidates: [],
      revision: generalRevision({
        guidance: {
          title: '通用判断',
          explanation: '说明',
          clause: '事实',
          limitation: '仍缺少进一步检查',
          rationale: '不应在普通号卡片2泄漏',
          attention: '不应在普通号卡片4泄漏',
        },
      }),
    })
    expect(generalOnly.diagnosis.rationale).toBeUndefined()
    expect(generalOnly.diagnosis.missingEvidence).toBeUndefined()
    expect(generalOnly.treatment.attentionNote).toBeUndefined()

    // 专病激活 + 检验指标 + 待签诊断/处方 + 急危分诊时，深度字段全部投影
    const model = deriveOutpatientAdviceOverview({
      catalog: {
        diagnoses: [{ id: 'dx-2', code: 'I20.000', nameZh: '不稳定型心绞痛', nameEn: 'Unstable angina', system: 'http://hl7.org/fhir/sid/icd-10', version: 1 }],
        laboratory: [],
        medications: [{ id: 'med-1', nameZh: '氯吡格雷片', nameEn: 'Clopidogrel', version: 1 }],
        prescriptionConclusionSupported: true,
      } as never,
      changeset: {
        changesetId: 'cs-1',
        subjectKind: 'outpatient',
        subjectId: 'case-1',
        patientId: 'patient-1',
        rev: 2,
        status: 'open',
        attentionReason: null,
        closedReason: null,
        lastPreviewRev: null,
        lastPreviewAt: null,
        openedByActorId: 'doc-1',
        closedAt: null,
        createdAt: AT,
        updatedAt: AT,
        groups: [
          {
            groupId: 'g-dx',
            groupKind: 'diagnosis-set',
            investigationKind: null,
            orderAction: null,
            stepNo: 2,
            createdSeq: 1,
            status: 'draft',
            payload: { items: [{ rowId: 'r-dx', catalogItemId: 'dx-2', role: 'primary', verificationStatus: 'confirmed' }] },
            lockedFieldPaths: [],
            agentDrafts: [],
            executionBinding: null,
            downstreamStatus: null,
            downstreamSource: null,
            downstreamReason: null,
            returnResolution: null,
            createdAt: AT,
            updatedAt: AT,
          },
          {
            groupId: 'g-rx',
            groupKind: 'prescription-sheet',
            investigationKind: null,
            orderAction: null,
            stepNo: 4,
            createdSeq: 2,
            status: 'draft',
            payload: { items: [{ rowId: 'r-rx', catalogItemId: 'med-1', doseText: '75mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 1, courseDays: 14 }] },
            lockedFieldPaths: [],
            agentDrafts: [],
            executionBinding: null,
            downstreamStatus: null,
            downstreamSource: null,
            downstreamReason: null,
            returnResolution: null,
            createdAt: AT,
            updatedAt: AT,
          },
        ],
      },
      detail: baseDetail({
        triage: { acuityCode: '2', chiefComplaint: '静息胸痛' } as DoctorCaseDetail['triage'],
        clinicalDocument: { signed: [{ revisionNumber: 1, content: { chiefComplaint: '胸痛' } }] } as DoctorCaseDetail['clinicalDocument'],
        diagnosis: {
          confirmation: {
            entries: [{ catalogItemId: 'dx-1', code: 'I20.800', display: '劳力性心绞痛', role: 'primary', verificationStatus: 'provisional' }],
          },
        } as DoctorCaseDetail['diagnosis'],
        examinationRequests: {
          draftVersion: 1,
          requests: [{ id: 'ex-1', status: 'issued', indication: '排查心肌缺血', service: { id: 'svc-ecg', name: '十二导联心电图' } }],
        } as unknown as DoctorCaseDetail['examinationRequests'],
      }),
      differentialCandidates: [],
      hasActiveSpecialtyPack: true,
      investigationCandidates: [],
      locale: 'zh-CN',
      managementCandidates: [],
      revision: generalRevision({
        guidance: {
          title: '冠心病路径评估',
          explanation: '说明',
          clause: '冠心病指南',
          limitation: '尚缺复查肌钙蛋白动态变化',
          rationale: '结合 LDL-C 显著升高及劳力性胸闷支持缺血评估',
          attention: '若静息胸痛持续超过 15 分钟需立即急诊处理',
        },
        evidence: [
          {
            factId: 'f-dx-local',
            recordId: 'Condition/cond-1',
            version: '1',
            external: false,
            label: '冠状动脉粥样硬化性心脏病',
            value: '冠状动脉粥样硬化性心脏病',
            sourceLabel: '本院本次诊断',
          },
          {
            factId: 'f-ldl',
            recordId: 'obs-1',
            version: '1',
            external: false,
            label: 'LDL-C',
            value: '5.20',
            unit: 'mmol/L',
            abnormal: true,
            comparisonSummary: '较外院升高',
            sourceLabel: '本院检验',
          },
          {
            factId: 'f-hr',
            recordId: 'obs-2',
            version: '1',
            external: false,
            label: '心室率',
            value: '76 /min',
            unit: '/min',
            abnormal: false,
            sourceLabel: '本院本次检查',
          },
        ],
      }),
    })

    expect(model.diagnosis.supersededNote).toContain('劳力性心绞痛')
    expect(model.diagnosis.draftEntries[0]).toMatchObject({ display: '不稳定型心绞痛', code: 'I20.000' })
    expect(model.diagnosis.rationale).toContain('LDL-C')
    expect(model.diagnosis.missingEvidence).toContain('肌钙蛋白')
    expect(model.workup.goal).toBeUndefined()
    expect(model.nextAction?.label).toBe('查看检查进度')
    expect(model.workup.evidenceHighlights).toHaveLength(2)
    expect(model.workup.evidenceHighlights[0]).toMatchObject({ label: 'LDL-C', value: '5.20', unit: 'mmol/L', abnormal: true, comparisonSummary: '较外院升高' })
    expect(model.workup.evidenceHighlights[1]).toMatchObject({ label: '心室率', value: '76 /min', abnormal: false })
    expect(model.workup.evidenceHighlights[1]?.unit).toBeUndefined()
    expect(model.workup.orderedPending[0]).toMatchObject({ name: '十二导联心电图', purpose: '排查心肌缺血' })
    expect(model.treatment.attentionNote).toContain('15 分钟')
    expect(model.treatment.admissionAssessmentHint).toContain('急诊转运或开具住院证')
  })

  it('S4 clinicalOverview 优先呈现结构化内容，局部缺失不补模板套话，普通号严格零越界', () => {
    const richOverview = {
      keyInfo: {
        summary: '模型精炼摘要：58岁男性，劳力性胸闷3周，休息缓解，血压偏高。',
        infoGaps: ['模型补充缺口：需确认近 48 小时发作频次'],
      },
      diagnosis: {
        intro: '模型鉴别引导：优先核实劳力性心绞痛，同时排查主动脉夹层与肺栓塞。',
        items: [
          {
            code: 'I20.800',
            label: '劳力性心绞痛',
            rationale: '典型劳力诱发胸闷、休息数分钟缓解，合并血压偏高。',
            missingEvidence: '尚缺 12 导联心电图与肌钙蛋白。',
          },
          {
            candidateId: 'cand-pe',
            code: 'I26.9',
            label: '急性肺栓塞',
            rationale: '突发胸闷需排查肺血管事件。',
            missingEvidence: '尚缺 D-二聚体与下肢深静脉超声。',
          },
          {
            code: 'I71.0',
            label: '主动脉夹层',
            rationale: '高血压伴胸闷需警惕大血管病变。',
            missingEvidence: '尚缺双上肢血压对比与 CTA。',
          },
        ],
      },
      workup: {
        goal: '模型检查目标：尽快排除急性心肌损伤并评估冠脉缺血。',
        strategy: '模型排查策略：优先 12 导联心电图及高敏肌钙蛋白，其次空腹血脂。',
      },
      treatment: {
        goal: '模型治疗目标：明确诊断后缓解症状并启动二级预防。',
        strategy: '模型安全策略：核实阿司匹林耐受性与既往出血史后再拟定抗血小板方案。',
        medicationNotes: ['未除外急性冠脉综合征前避免剧烈活动', '启动他汀前核对基线肝酶'],
        dispositionAlert: '模型危重提醒：若出现静息持续胸痛伴低血压，请立即评估急诊转运或开具住院证收治。',
      },
    }

    // 1. 专病启用态：优先消费 clinicalOverview；已录诊断挂载依据，匹配候选的待排项挂入 candidateAnnotations（不重复进 assessmentItems），未匹配纯鉴别项进 assessmentItems
    const specialtyModel = deriveOutpatientAdviceOverview({
      detail: baseDetail({
        clinicalDocument: {
          signed: [{ revisionNumber: 1, content: { chiefComplaint: '劳力性胸闷 3 周' } }],
        } as DoctorCaseDetail['clinicalDocument'],
        diagnosis: {
          confirmation: {
            entries: [{ catalogItemId: 'dx-1', code: 'I20.800', display: '劳力性心绞痛', role: 'primary', verificationStatus: 'provisional' }],
          },
        } as DoctorCaseDetail['diagnosis'],
      }),
      differentialCandidates: [{ id: 'cand-pe', kind: 'differential', label: '急性肺栓塞（I26.9）', source: 'cad@1#cand-pe' }],
      hasActiveSpecialtyPack: true,
      investigationCandidates: [],
      locale: 'zh-CN',
      managementCandidates: [],
      revision: generalRevision({ clinicalOverview: richOverview }),
    })

    expect(specialtyModel.keyInfo.judgment).toBe(richOverview.keyInfo.summary)
    expect(specialtyModel.keyInfo.missing).toEqual(richOverview.keyInfo.infoGaps)
    expect(specialtyModel.diagnosis.confirmedEntries[0]).toMatchObject({
      code: 'I20.800',
      rationale: '典型劳力诱发胸闷、休息数分钟缓解，合并血压偏高。',
      missingEvidence: '尚缺 12 导联心电图与肌钙蛋白。',
    })
    expect(specialtyModel.diagnosis.candidateAnnotations['cand-pe']).toEqual({
      rationale: '突发胸闷需排查肺血管事件。',
      missingEvidence: '尚缺 D-二聚体与下肢深静脉超声。',
    })
    expect(specialtyModel.diagnosis.assessmentItems).toEqual([
      expect.objectContaining({
        code: 'I71.0',
        label: '主动脉夹层',
        rationale: '高血压伴胸闷需警惕大血管病变。',
        missingEvidence: '尚缺双上肢血压对比与 CTA。',
      }),
    ])
    expect(specialtyModel.workup.goal).toBe(richOverview.workup.goal)
    expect(specialtyModel.treatment.strategy).toBe(richOverview.treatment.strategy)
    expect(specialtyModel.treatment.medicationNotes).toEqual(richOverview.treatment.medicationNotes)
    expect(specialtyModel.treatment.admissionAssessmentHint).toBe(richOverview.treatment.dispositionAlert)

    // 2. 部分字段缺失时逐项无缝回退 S1 确定性模板
    const partialModel = deriveOutpatientAdviceOverview({
      detail: baseDetail({
        clinicalDocument: {
          signed: [{ revisionNumber: 1, content: { chiefComplaint: '劳力性胸闷 3 周' } }],
        } as DoctorCaseDetail['clinicalDocument'],
      }),
      differentialCandidates: [],
      hasActiveSpecialtyPack: true,
      investigationCandidates: [],
      locale: 'zh-CN',
      managementCandidates: [],
      revision: generalRevision({
        clinicalOverview: {
          workup: { goal: '仅覆盖检查目标，策略回退 S1' },
        },
      }),
    })
    expect(partialModel.keyInfo.judgment).toBe('劳力性胸闷 3 周，血压偏高。')
    expect(partialModel.keyInfo.missing).toEqual(['尚缺本次体格检查'])
    expect(partialModel.workup.goal).toBe('仅覆盖检查目标，策略回退 S1')
    expect(partialModel.treatment.medicationNotes).toEqual([])

    // 3. 普通号兜底隔离：即使 revision 意外携带诊断/检查/治疗字段，前端也严禁透出
    const generalIsolated = deriveOutpatientAdviceOverview({
      detail: baseDetail(),
      differentialCandidates: [],
      hasActiveSpecialtyPack: false,
      investigationCandidates: [],
      locale: 'zh-CN',
      managementCandidates: [],
      revision: generalRevision({ clinicalOverview: richOverview }),
    })
    expect(generalIsolated.keyInfo.judgment).toBe(richOverview.keyInfo.summary)
    expect(generalIsolated.keyInfo.missing).toEqual(richOverview.keyInfo.infoGaps)
    expect(generalIsolated.diagnosis.assessmentItems).toEqual([])
    expect(generalIsolated.workup.goal).toBeUndefined()
    expect(generalIsolated.treatment.strategy).toBeUndefined()
    expect(generalIsolated.treatment.medicationNotes).toEqual([])
    expect(generalIsolated.treatment.admissionAssessmentHint).toBeUndefined()
  })
})

function ruleOutItem(overrides: Partial<ClinicalPromptRuleOutItem>): ClinicalPromptRuleOutItem {
  return { basedOnFactVersions: [], id: 'item', itemCodes: [], labelZh: '项目', purposeZh: '排查', status: 'not-ordered', ...overrides }
}
const TROPONIN = ruleOutItem({
  id: 'troponin', labelZh: '动态心肌肌钙蛋白', catalogItemId: 'lab-tn', catalogItemKind: 'laboratory', allowedIndicationCodes: ['clinical-evaluation'],
  // 首份报告已回时，开立事实仍在，规则状态停在 ordered。
  status: 'ordered', latestResult: { abnormal: false, count: 1, requiredCount: 2, factId: 'f1', observedAt: AT, summaryZh: '第 1 次 6 ng/L 正常', valueText: '6 ng/L' },
})
const DDIMER = ruleOutItem({ id: 'd-dimer', labelZh: 'D-二聚体', catalogItemId: 'lab-dd', catalogItemKind: 'laboratory', allowedIndicationCodes: ['clinical-evaluation'] })
const ECG_ABNORMAL = ruleOutItem({
  id: 'ecg', labelZh: '12 导联心电图', catalogItemId: 'exam-ecg', catalogItemKind: 'examination', status: 'ordered',
  latestResult: { abnormal: true, count: 1, factId: 'f2', observedAt: AT, summaryZh: 'ST 段压低 异常', valueText: 'ST 段压低' },
})

const signedNote = { signed: [{ revisionNumber: 1, content: { chiefComplaint: '胸闷' } }] } as DoctorCaseDetail['clinicalDocument']
const provisional = { confirmation: { entries: [{ catalogItemId: 'dx-1', code: 'I25.1', display: '冠心病', role: 'primary', verificationStatus: 'provisional' }] } } as DoctorCaseDetail['diagnosis']
const report = { diagnosticReportId: 'rep-1', diagnosticReportVersion: '1', revisionNumber: 1, issuedAt: AT, conclusion: '6 ng/L' }
const labs = (...requests: object[]) => ({ requests }) as unknown as DoctorCaseDetail['laboratoryRequests']

function derive(detail: Partial<DoctorCaseDetail>, extra: Partial<Parameters<typeof deriveOutpatientAdviceOverview>[0]> = {}) {
  return deriveOutpatientAdviceOverview({
    detail: baseDetail(detail), differentialCandidates: [], hasActiveSpecialtyPack: true, investigationCandidates: [],
    locale: 'zh-CN', managementCandidates: [], revision: generalRevision(), ...extra,
  })
}
function staged(group: object): ClinicalChangesetView {
  return { groups: [{ groupId: 'g', status: 'draft', agentDrafts: [], ...group }] } as unknown as ClinicalChangesetView
}

describe('分行版：排危缺项与唯一下一步', () => {
  const returned = { clinicalDocument: signedNote, diagnosis: provisional, laboratoryRequests: labs({ id: 'r1', status: 'completed', catalogItemId: 'lab-tn', report }),
    sameVisitReportViews: [{ reportId: 'rep-1', version: '1' }] } as unknown as Partial<DoctorCaseDetail>

  it('报告已回后，次数不够与未开的项目仍缺；已回但异常的项目不要求重开', () => {
    const model = derive(returned, { ruleOutItems: [ECG_ABNORMAL, TROPONIN, DDIMER] })
    expect(model.workup.gaps.map(item => [item.id, item.state])).toEqual([['troponin', 'repeat'], ['d-dimer', 'missing']])
    expect(model.workup.gaps[0]?.note).toBe('至少查 2 次，已查 1 次')
    expect(model.workup.hint).toBe('还缺：动态心肌肌钙蛋白、D-二聚体')
  })

  it('只回一次且异常时仍提示复查，次数已够但异常时不再催开', () => {
    const abnormal = (count: number) => ({ ...TROPONIN, latestResult: { ...TROPONIN.latestResult!, abnormal: true, count, requiredCount: 2 } })
    expect(derive(returned, { ruleOutItems: [abnormal(1)] }).workup.gaps).toMatchObject([{ state: 'repeat' }])
    expect(derive(returned, { ruleOutItems: [abnormal(2)] }).workup.gaps).toEqual([])
  })

  it('复查已加入待签或已开未回时不再算缺项，补齐后提示消失', () => {
    const model = derive({ ...returned, laboratoryRequests: labs(
      { id: 'r1', status: 'completed', catalogItemId: 'lab-tn', report }, { id: 'r2', status: 'issued', catalogItemId: 'lab-dd' },
    ) }, {
      ruleOutItems: [TROPONIN, DDIMER],
      changeset: staged({ groupKind: 'investigation-batch', investigationKind: 'laboratory', payload: { items: [{ rowId: 'x', catalogItemId: 'lab-tn', indicationCode: 'clinical-evaluation' }] } }),
    })
    expect(model.workup.gaps).toEqual([])
    expect(derive(returned, { ruleOutItems: [{ ...TROPONIN, status: 'resulted' }] }).workup.gaps).toEqual([])
  })

  it('首轮未开检查、普通号或医生已逐项不采纳时不显示缺项', () => {
    expect(derive({ clinicalDocument: signedNote, diagnosis: provisional }, { ruleOutItems: [DDIMER] }).workup.gaps).toEqual([])
    expect(derive(returned, { ruleOutItems: [DDIMER], hasActiveSpecialtyPack: false }).workup.gaps).toEqual([])
    const dismissed = { ...DDIMER, dismissal: { note: '已排除' } } as unknown as ClinicalPromptRuleOutItem
    expect(derive(returned, { ruleOutItems: [dismissed] }).workup.gaps).toEqual([])
  })

  it('已加入未签时提示去签批，先补排危检查再确证主诊断', () => {
    const dx = staged({ groupKind: 'diagnosis-set', payload: { items: [{ rowId: 'd', catalogItemId: 'dx-1', role: 'primary', verificationStatus: 'provisional' }] } })
    const lab = staged({ groupKind: 'investigation-batch', investigationKind: 'laboratory', payload: { items: [{ rowId: 'x', catalogItemId: 'lab-tn', indicationCode: 'clinical-evaluation' }] } })
    expect(derive({ clinicalDocument: signedNote }).nextAction).toMatchObject({ target: 'diagnosis', label: '去录入初步诊断' })
    expect(derive({ clinicalDocument: signedNote }, { changeset: dx }).nextAction).toMatchObject({ target: 'diagnosis', label: '去核对并签批诊断' })
    expect(derive({ clinicalDocument: signedNote, diagnosis: provisional }, { changeset: lab }).nextAction).toMatchObject({ target: 'laboratory', label: '去核对并签批检查' })
    expect(derive(returned, { ruleOutItems: [DDIMER] }).nextAction).toMatchObject({ target: 'laboratory', label: '去补齐排危检查' })
    expect(derive(returned).nextAction).toMatchObject({ target: 'diagnosis', label: '去确证主诊断' })
  })

  it('需排除标题只列急症名称，识别不出时保留原文', () => {
    expect(ruleOutHeadline('急性胸痛须重点排查三大高危致命病因：急性心肌梗死、急性肺栓塞、主动脉夹层，并完成 12 导联心电图')).toBe('急性心肌梗死、急性肺栓塞、主动脉夹层')
    expect(ruleOutHeadline('核实静息胸痛红线')).toBe('核实静息胸痛红线')
  })

  it('同一诊断已签时不再列出同结论候选，建议确诊或排除时仍列出', () => {
    const candidate: OutpatientAdviceCandidate = { id: 'd1', kind: 'differential', label: '冠心病（I25.1，待核实）', source: 'cad@1#d1', draftId: 'draft-dx' }
    const signed = (verificationStatus: string) => baseDetail({
      diagnosis: { confirmation: { entries: [{ catalogItemId: 'dx-cad', code: 'I25.1', display: '冠心病', role: 'primary', verificationStatus }] } } as DoctorCaseDetail['diagnosis'],
    })
    const suggests = (verificationStatus: string) => ({
      groups: [{ groupId: 'g1', groupKind: 'diagnosis-set', status: 'draft', payload: { items: [] }, agentDrafts: [{
        draftId: 'draft-dx', value: { rowId: 'dx-row', catalogItemId: 'dx-cad', role: 'secondary', verificationStatus },
      }] }],
    }) as unknown as ClinicalChangesetView
    expect(isDiagnosisAlreadySigned(candidate, signed('provisional'), suggests('unconfirmed'))).toBe(true)
    expect(isDiagnosisAlreadySigned(candidate, signed('confirmed'), suggests('confirmed'))).toBe(true)
    expect(isDiagnosisAlreadySigned(candidate, signed('provisional'), suggests('confirmed'))).toBe(false)
    expect(isDiagnosisAlreadySigned(candidate, signed('provisional'), suggests('refuted'))).toBe(false)
    expect(isDiagnosisAlreadySigned(candidate, signed('refuted'), suggests('unconfirmed'))).toBe(false)
    expect(isDiagnosisAlreadySigned(candidate, baseDetail(), suggests('unconfirmed'))).toBe(false)
    const secondary = baseDetail({ diagnosis: { confirmation: { entries: [{ catalogItemId: 'dx-cad', code: 'I25.1', display: '冠心病', role: 'secondary', verificationStatus: 'provisional' }] } } as DoctorCaseDetail['diagnosis'] })
    const asPrimary = suggests('provisional')
    Object.assign(asPrimary.groups[0]!.agentDrafts[0]!.value as object, { role: 'primary' })
    expect(isDiagnosisAlreadySigned(candidate, secondary, asPrimary)).toBe(false)
  })

  it('报告条目已写明的结果不再逐条列出，保留外院所见、对比和报告未写明的异常', () => {
    const fact = (label: string, value: string, extra: object = {}) => ({ factId: label, recordId: 'obs-' + label, version: '1', external: false, label, value, ...extra })
    const model = deriveOutpatientAdviceOverview({
      detail: baseDetail({
        examinationRequests: { draftVersion: 0, requests: [{ id: 'ecg', status: 'reported', service: { id: 'ecg', name: '心电图' }, report: {
          diagnosticReportId: 'r1', diagnosticReportVersion: '1', revisionNumber: 1, issuedAt: AT, conclusion: '窦性心律，T 波低平。', measurements: [],
        } }] } as unknown as DoctorCaseDetail['examinationRequests'],
      }),
      differentialCandidates: [], hasActiveSpecialtyPack: true, investigationCandidates: [], managementCandidates: [], locale: 'zh-CN',
      revision: generalRevision({ guidance: { title: '判断', explanation: '说明', clause: '就诊事实', limitation: '尚缺本次体格检查' }, evidence: [
        fact('十二导联心电图', '窦性心律，T 波低平。', { abnormal: true }),
        fact('PR 间期', '162 ms', { abnormal: false }),
        fact('心率', '76 /min'),
        fact('QTc', '480 ms', { abnormal: true }),
        fact('LDL-C', '5.2', { comparisonSummary: '较上次升高' }),
        fact('外院 CTA', '前降支狭窄', { external: true }),
      ] }),
    })
    expect(model.workup.evidenceHighlights.map(item => item.label)).toEqual(['QTc', 'LDL-C', '外院 CTA'])
    expect(model.workup.abnormalValues).toEqual(['窦性心律，T 波低平。', '480 ms'])
    expect(model.keyInfo.missing).toEqual(['尚缺本次体格检查'])
    expect(model.diagnosis.missingEvidence).toBeUndefined()
  })

  it('摘要去掉只复述报告结果的句子，保留带判断的句子；全是复述时改用病情事实', () => {
    const summary = (judgment: string, reported = true) => {
      const { keyInfo } = deriveOutpatientAdviceOverview({
        detail: baseDetail(reported ? { examinationRequests: { draftVersion: 0, requests: [{ id: 'ecg', status: 'reported', service: { id: 'ecg', name: '心电图' }, report: {
          diagnosticReportId: 'r1', diagnosticReportVersion: '1', revisionNumber: 1, issuedAt: AT, conclusion: '窦性心律。T 波低平。', measurements: [],
        } }] } as unknown as DoctorCaseDetail['examinationRequests'] } : {}),
        differentialCandidates: [], hasActiveSpecialtyPack: true, investigationCandidates: [], managementCandidates: [], locale: 'zh-CN',
        revision: generalRevision({ general: { judgment, questions: [], missing: [] }, evidence: [
          { factId: 'ecg', recordId: 'o1', version: '1', external: false, label: '心电图', value: '窦性心律。T 波低平。' },
          { factId: 'tn', recordId: 'o2', version: '1', external: false, label: 'hs-cTnI', value: '3', unit: 'ng/L' },
        ] }),
      })
      return keyInfo.judgment ?? keyInfo.deterministicSummary
    }
    const repeated = '心电图 · 窦性心律。T 波低平。；hs-cTnI · 3 ng/L 正常'
    expect(summary('劳力性胸闷 3 周；' + repeated)).toBe('劳力性胸闷 3 周。')
    expect(summary('hs-cTnI 3 ng/L，仍需复查以排除心梗。')).toBe('hs-cTnI 3 ng/L，仍需复查以排除心梗。')
    expect(summary(repeated)).toContain('58 岁')
    expect(summary(repeated, false)).toBe(repeated)
  })
})
