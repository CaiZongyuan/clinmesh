import {
  clinicalChangesetViewSchema,
  type ChangesetAgentDraftEntry,
  type ClinicalChangesetGroupView,
  type ClinicalChangesetView,
} from '@clinmesh/contracts/clinical-proposal'
import {
  clinicalCatalogSchema,
  doctorCaseDetailSchema,
  type ClinicalCatalog,
  type DoctorCaseDetail,
} from '@clinmesh/contracts/his'
import { describe, expect, it } from 'vitest'
import { buildOutpatientTabPendingTooltip } from './outpatient-tab-pending.ts'

function makeDetail(overrides: Partial<DoctorCaseDetail> = {}): DoctorCaseDetail {
  return doctorCaseDetailSchema.parse({
    allergies: [],
    caseId: 'case-1',
    consultation: { turns: [], version: 1 },
    encounter: { id: 'enc-1', status: 'in-progress', versionId: '1' },
    patient: {
      id: 'pat-1',
      identifier: 'SYNTHETIC-001',
      name: '合成患者',
      gender: 'male',
      synthetic: true,
      versionId: '1',
    },
    presentation: null,
    priorFacts: [],
    registrationNumber: 'CM-OP-20261222-001',
    status: 'first-visit',
    taskId: 'task-1',
    taskVersion: '1',
    ...overrides,
  })
}

function makeCatalog(): ClinicalCatalog {
  return clinicalCatalogSchema.parse({
    diagnoses: [
      { id: 'diag-cad', code: 'I25.1', nameZh: '冠状动脉粥样硬化性心脏病', nameEn: 'Coronary artery disease', system: 'http://hl7.org/fhir/sid/icd-10', version: 1 },
      { id: 'diag-htn', code: 'I10', nameZh: '原发性高血压', nameEn: 'Essential hypertension', system: 'http://hl7.org/fhir/sid/icd-10', version: 1 },
    ],
    laboratory: [
      {
        id: 'lab-cbc',
        code: 'CBC',
        nameZh: '血常规',
        nameEn: 'Complete blood count',
        specimenType: '全血',
        priceFen: 2500,
        version: 1,
        contraindicatedAllergyCodes: [],
        allowedIndicationCodes: ['clinical-evaluation'],
      },
      {
        id: 'lab-tni',
        code: 'TNI',
        nameZh: '肌钙蛋白 I',
        nameEn: 'Troponin I',
        specimenType: '血清',
        priceFen: 8000,
        version: 1,
        contraindicatedAllergyCodes: [],
        allowedIndicationCodes: ['chest-pain'],
      },
    ],
    medications: [
      {
        id: 'med-aspirin',
        nameZh: '阿司匹林肠溶片',
        nameEn: 'Aspirin enteric-coated tablet',
        priceFen: 1500,
        version: 1,
        allowedCombinationIds: [],
        allowedDoseTexts: ['100mg'],
        allowedFrequencyCodes: ['QD'],
        allowedRouteCodes: ['PO'],
        allowedCourseDays: [30],
        allowedQuantities: [1],
        defaultDoseText: '100mg',
        defaultFrequencyCode: 'QD',
        defaultRouteCode: 'PO',
        defaultCourseDays: 30,
        defaultQuantity: 1,
      },
    ],
    prescriptionConclusionSupported: true,
  })
}

const NOW = '2026-12-22T09:00:00+08:00'

function makeDraft(overrides: Partial<ChangesetAgentDraftEntry>): ChangesetAgentDraftEntry {
  return {
    draftId: 'draft-1',
    turnId: 'turn-1',
    fieldPath: 'clinicalNote.chiefComplaint',
    kind: 'fill',
    value: '快走或上坡时胸闷三周',
    proposedByActorId: 'agent-1',
    proposedByPractitionerRoleId: null,
    proposedAt: NOW,
    sourceReferences: [{ reference: 'Encounter/enc-1', versionId: '1' }],
    stale: false,
    staleReason: null,
    staleDetectedAt: null,
    precheck: {
      status: 'passed',
      cdsEvaluated: true,
      checkedAt: NOW,
      issues: [],
    },
    ...overrides,
  }
}

function makeGroup(overrides: Partial<ClinicalChangesetGroupView>): ClinicalChangesetGroupView {
  return {
    groupId: 'grp-1',
    groupKind: 'clinical-note',
    investigationKind: null,
    orderAction: null,
    stepNo: 1,
    createdSeq: 1,
    status: 'draft',
    executionBinding: 'internal-command',
    payload: {},
    lockedFieldPaths: [],
    agentDrafts: [],
    executionIdempotencyKey: null,
    attemptActorId: null,
    attemptPractitionerRoleId: null,
    leaseVersion: 0,
    reconciliationState: null,
    supersededByGroupId: null,
    directiveReceipt: null,
    error: null,
    downstreamStatus: null,
    downstreamSource: null,
    downstreamReason: null,
    returnResolution: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function makeChangeset(
  groups: readonly ClinicalChangesetGroupView[],
  overrides: Partial<ClinicalChangesetView> = {},
): ClinicalChangesetView {
  return clinicalChangesetViewSchema.parse({
    changesetId: 'cs-1',
    subjectKind: 'outpatient',
    subjectId: 'case-1',
    patientId: 'pat-1',
    status: 'open',
    rev: 1,
    attentionReason: null,
    lastPreviewRev: null,
    lastPreviewAt: null,
    openedByActorId: 'doc-1',
    closedReason: null,
    createdAt: NOW,
    updatedAt: NOW,
    closedAt: null,
    groups: [...groups],
    ...overrides,
  })
}

describe('buildOutpatientTabPendingTooltip', () => {
  it('无草稿、变更集已关闭或跨病例时返回 undefined', () => {
    const detail = makeDetail()
    expect(buildOutpatientTabPendingTooltip({
      changeset: null,
      detail,
      isActive: true,
      locale: 'zh-CN',
      section: 'record',
      sectionLabel: '病历',
    })).toBeUndefined()

    expect(buildOutpatientTabPendingTooltip({
      changeset: makeChangeset([makeGroup({ payload: { chiefComplaint: '胸闷' } })], { status: 'closed' }),
      detail,
      isActive: true,
      locale: 'zh-CN',
      section: 'record',
      sectionLabel: '病历',
    })).toBeUndefined()

    expect(buildOutpatientTabPendingTooltip({
      changeset: makeChangeset([makeGroup({ payload: { chiefComplaint: '胸闷' } })], { subjectId: 'other-case' }),
      detail,
      isActive: true,
      locale: 'zh-CN',
      section: 'record',
      sectionLabel: '病历',
    })).toBeUndefined()
  })

  it('病历页签逐项列出已编辑待签病历草稿与未采纳助手字段建议', () => {
    const group = makeGroup({
      groupKind: 'clinical-note',
      payload: { chiefComplaint: '胸闷三周', presentIllness: '活动后胸闷' },
      lockedFieldPaths: ['clinicalNote.assessment'],
      agentDrafts: [
        makeDraft({ draftId: 'd1', fieldPath: 'clinicalNote.assessment', value: '考虑稳定性心绞痛' }),
        makeDraft({ draftId: 'd2', fieldPath: 'clinicalNote.familyHistory', value: '父亲有冠心病史', stale: true }),
      ],
    })
    const tooltip = buildOutpatientTabPendingTooltip({
      changeset: makeChangeset([group]),
      detail: makeDetail(),
      isActive: true,
      locale: 'zh-CN',
      section: 'record',
      sectionLabel: '病历',
    })

    expect(tooltip?.title).toBe('病历 · 待处理')
    expect(tooltip?.items).toEqual([
      { label: '门诊病历草稿待签署', detail: '已编辑：主诉、现病史，核对后正式签署', tone: 'warning' },
      { label: '评估 · 待采纳建议', detail: '「考虑稳定性心绞痛」待采纳或忽略', tone: 'warning' },
      { label: '家族史 · 待核对', detail: '「父亲有冠心病史」来源已更新，请核对后采纳或忽略', tone: 'warning' },
    ])
    expect(tooltip?.hint).toBeUndefined()
  })

  it('诊断页签区分已采纳待签诊断草稿与助手诊断新增／状态更新建议', () => {
    const group = makeGroup({
      groupId: 'grp-dx',
      groupKind: 'diagnosis-set',
      payload: {
        items: [
          { rowId: 'r1', catalogItemId: 'diag-cad', role: 'primary', verificationStatus: 'provisional' },
          { rowId: 'r2', catalogItemId: 'diag-htn', role: 'secondary', verificationStatus: 'confirmed' },
        ],
      },
      agentDrafts: [
        makeDraft({
          draftId: 'dx-add',
          fieldPath: 'diagnosis.items',
          kind: 'list-add',
          value: { rowId: 'r3', catalogItemId: 'diag-htn', role: 'secondary', verificationStatus: 'unconfirmed' },
        }),
        makeDraft({
          draftId: 'dx-status',
          fieldPath: 'diagnosis.items[r1].verificationStatus',
          kind: 'suggestion',
          value: 'confirmed',
        }),
      ],
    })
    const tooltip = buildOutpatientTabPendingTooltip({
      catalog: makeCatalog(),
      changeset: makeChangeset([group]),
      detail: makeDetail(),
      isActive: false,
      locale: 'zh-CN',
      section: 'diagnosis',
      sectionLabel: '诊断',
    })

    expect(tooltip?.title).toBe('诊断 · 待处理')
    expect(tooltip?.items).toEqual([
      {
        label: '待签署诊断草稿（2 项）',
        detail: '主诊断：冠状动脉粥样硬化性心脏病（初步诊断）；次诊断：原发性高血压（确诊）',
        tone: 'warning',
      },
      {
        label: '建议新增诊断 · 原发性高血压',
        detail: '次诊断 · 疑似/待查，待采纳或忽略',
        tone: 'info',
      },
      {
        label: '建议更新诊断 · 冠状动脉粥样硬化性心脏病',
        detail: '建议状态改为「确诊」，待采纳或忽略',
        tone: 'info',
      },
    ])
    expect(tooltip?.hint).toContain('点击页签')
  })

  it('检验页签按子分类汇总待签发检查并在禁用病理时过滤病理草稿', () => {
    const labGroup = makeGroup({
      groupId: 'grp-lab',
      groupKind: 'investigation-batch',
      investigationKind: 'laboratory',
      payload: {
        items: [
          { rowId: 'l1', catalogItemId: 'lab-cbc', indicationCode: 'clinical-evaluation' },
          { rowId: 'l2', catalogItemId: 'lab-tni', indicationCode: 'chest-pain' },
        ],
      },
    })
    const pathologyGroup = makeGroup({
      groupId: 'grp-path',
      groupKind: 'investigation-batch',
      investigationKind: 'pathology',
      payload: {
        items: [
          { rowId: 'p1', serviceId: 'path-biopsy', purpose: '明确性质', sourceProcedureReference: 'Procedure/1' },
        ],
      },
    })
    const catalog = makeCatalog()
    const tooltip = buildOutpatientTabPendingTooltip({
      catalog,
      changeset: makeChangeset([labGroup, pathologyGroup]),
      detail: makeDetail(),
      isActive: false,
      laboratoryCatalog: catalog.laboratory,
      locale: 'zh-CN',
      pathologyDisabled: true,
      section: 'laboratory',
      sectionLabel: '检验',
    })

    expect(tooltip?.title).toBe('检验 · 待处理')
    expect(tooltip?.items).toEqual([
      {
        label: '检验申请待签发（2 项）',
        detail: '血常规、肌钙蛋白 I，待核对并签发',
        tone: 'warning',
      },
    ])
  })

  it('处方页签支持仅助手建议与中英文无用药结论', () => {
    const suggestionOnlyGroup = makeGroup({
      groupId: 'grp-rx',
      groupKind: 'prescription-sheet',
      payload: { items: [] },
      agentDrafts: [
        makeDraft({
          draftId: 'rx-1',
          fieldPath: 'prescription.items',
          kind: 'list-add',
          value: {
            rowId: 'm1',
            catalogItemId: 'med-aspirin',
            doseText: '100mg',
            frequencyCode: 'QD',
            routeCode: 'PO',
            quantity: 1,
            courseDays: 30,
          },
        }),
      ],
    })
    const suggestionTooltip = buildOutpatientTabPendingTooltip({
      catalog: makeCatalog(),
      changeset: makeChangeset([suggestionOnlyGroup]),
      detail: makeDetail(),
      isActive: false,
      locale: 'zh-CN',
      section: 'prescription',
      sectionLabel: '处方',
    })
    expect(suggestionTooltip?.title).toBe('处方 · 助手建议')
    expect(suggestionTooltip?.items).toEqual([
      {
        label: '处方建议 · 阿司匹林肠溶片',
        detail: '100mg · QD · 30 天，待采纳或忽略',
        tone: 'info',
      },
    ])

    const noMedGroup = makeGroup({
      groupId: 'grp-nomed',
      groupKind: 'medication-conclusion',
      payload: { decision: 'no-medication', reason: 'Await troponin result first' },
    })
    const enTooltip = buildOutpatientTabPendingTooltip({
      changeset: makeChangeset([noMedGroup]),
      detail: makeDetail(),
      isActive: true,
      locale: 'en-US',
      section: 'prescription',
      sectionLabel: 'Prescription',
    })
    expect(enTooltip?.title).toBe('Prescription · Pending')
    expect(enTooltip?.items).toEqual([
      {
        label: 'No-medication conclusion awaiting sign',
        detail: 'Await troponin result first',
        tone: 'warning',
      },
    ])
  })

  it('通过 serviceNames 解析未签发放射检查名称，并区分检验与处方的行内字段修改建议', () => {
    const imagingGroup = makeGroup({
      groupId: 'grp-img',
      groupKind: 'investigation-batch',
      investigationKind: 'imaging',
      payload: {
        items: [{ rowId: 'img-1', serviceId: 'svc-ct-chest', indication: '胸痛排查' }],
      },
      agentDrafts: [
        makeDraft({
          draftId: 'img-indication',
          fieldPath: 'investigation.items[img-1].indication',
          kind: 'suggestion',
          value: '快走胸闷三周，排查冠脉病变',
        }),
      ],
    })
    const imgTooltip = buildOutpatientTabPendingTooltip({
      changeset: makeChangeset([imagingGroup]),
      detail: makeDetail(),
      isActive: false,
      locale: 'zh-CN',
      section: 'laboratory',
      sectionLabel: '检验',
      serviceNames: new Map([['svc-ct-chest', '胸部CT平扫']]),
    })
    expect(imgTooltip?.items).toEqual([
      { label: '放射检查待签发（1 项）', detail: '胸部CT平扫，待核对并签发', tone: 'warning' },
      { label: '放射检查修改建议 · 胸部CT平扫', detail: '建议更新为「快走胸闷三周，排查冠脉病变」，待采纳或忽略', tone: 'info' },
    ])

    const rxUpdateGroup = makeGroup({
      groupId: 'grp-rx-update',
      groupKind: 'prescription-sheet',
      payload: {
        items: [{
          rowId: 'm1',
          catalogItemId: 'med-aspirin',
          doseText: '100mg',
          frequencyCode: 'QD',
          routeCode: 'PO',
          quantity: 1,
        }],
      },
      agentDrafts: [
        makeDraft({
          draftId: 'rx-freq',
          fieldPath: 'prescription.items[m1].frequencyCode',
          kind: 'suggestion',
          value: 'BID',
        }),
      ],
    })
    const rxTooltip = buildOutpatientTabPendingTooltip({
      catalog: makeCatalog(),
      changeset: makeChangeset([rxUpdateGroup]),
      detail: makeDetail(),
      isActive: false,
      locale: 'zh-CN',
      section: 'prescription',
      sectionLabel: '处方',
    })
    expect(rxTooltip?.items).toEqual([
      { label: '处方草稿待签发（1 种药）', detail: '阿司匹林肠溶片，待核对并签发', tone: 'warning' },
      { label: '处方修改建议 · 阿司匹林肠溶片', detail: '建议修改用法为「BID」，待采纳或忽略', tone: 'info' },
    ])
  })
})
