import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import { describe, expect, it } from 'vitest'
import { createMockChangesetGroup } from '../../shell/role-workspaces.fixture.ts'
import { buildOutpatientAdviceDraftCards, buildOutpatientDismissedDraftCards, formatFenPrice } from './outpatient-advice-drafts-model.ts'

describe('buildOutpatientAdviceDraftCards', () => {
  it('按四域投影单轨 Changeset 中的待采纳、冲突、阻塞与已入草稿项，并解析目录显示名与出处', () => {
    const changeset: ClinicalChangesetView = {
      changesetId: 'cs-1',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      patientId: 'patient-1',
      rev: 3,
      status: 'open',
      attentionReason: null,
      closedReason: null,
      lastPreviewRev: null,
      lastPreviewAt: null,
      openedByActorId: 'actor-doctor',
      closedAt: null,
      createdAt: '2026-12-23T14:00:00+08:00',
      updatedAt: '2026-12-23T14:10:00+08:00',
      groups: [
        {
          ...createMockChangesetGroup({
            groupId: 'grp-note',
            groupKind: 'clinical-note',
          }),
          lockedFieldPaths: ['clinicalNote.auxiliaryExamination'],
          agentDrafts: [
            {
              draftId: 'd-note-1',
              turnId: 'turn-1',
              fieldPath: 'clinicalNote.auxiliaryExamination',
              kind: 'suggestion',
              value: '本院检验 LDL-C 5.20 mmol/L',
              sourceReferences: [{ reference: 'DiagnosticReport/rep-1', versionId: '1' }],
              stale: false,
              staleReason: null,
              staleDetectedAt: null,
              precheck: { status: 'passed', cdsEvaluated: true, checkedAt: '2026-12-23T14:10:00+08:00', issues: [] },
              proposedByActorId: 'actor-clinician-assistant',
              proposedByPractitionerRoleId: null,
              proposedAt: '2026-12-23T14:10:00+08:00',
            },
          ],
        },
        {
          ...createMockChangesetGroup({
            groupId: 'grp-dx',
            groupKind: 'diagnosis-set',
            payload: {
              items: [{ rowId: 'dx-r1', catalogItemId: 'dx-1', role: 'primary', verificationStatus: 'provisional' }],
            },
          }),
          agentDrafts: [
            {
              draftId: 'd-dx-2',
              turnId: 'turn-1',
              fieldPath: 'diagnosis.items',
              kind: 'list-add',
              value: { rowId: 'dx-r2', catalogItemId: 'dx-2', role: 'secondary', verificationStatus: 'unconfirmed' },
              sourceReferences: [],
              stale: false,
              staleReason: null,
              staleDetectedAt: null,
              precheck: { status: 'passed', cdsEvaluated: true, checkedAt: '2026-12-23T14:10:00+08:00', issues: [] },
              proposedByActorId: 'actor-clinician-assistant',
              proposedByPractitionerRoleId: null,
              proposedAt: '2026-12-23T14:10:00+08:00',
            },
          ],
        },
        {
          ...createMockChangesetGroup({
            groupId: 'grp-rx',
            groupKind: 'prescription-sheet',
          }),
          agentDrafts: [
            {
              draftId: 'd-rx-blocked',
              turnId: 'turn-1',
              fieldPath: 'prescription.items',
              kind: 'list-add',
              value: {
                rowId: 'rx-1',
                catalogItemId: 'med-asp',
                doseText: '100mg',
                frequencyCode: 'qd',
                routeCode: 'oral',
                courseDays: 28,
                quantity: 1,
              },
              sourceReferences: [],
              stale: false,
              staleReason: null,
              staleDetectedAt: null,
              precheck: {
                status: 'blocked',
                cdsEvaluated: true,
                checkedAt: '2026-12-23T14:10:00+08:00',
                issues: [{ severity: 'hard-block', source: 'cds', code: 'ALLERGY', message: '命中阿司匹林过敏禁忌' }],
              },
              proposedByActorId: 'actor-clinician-assistant',
              proposedByPractitionerRoleId: null,
              proposedAt: '2026-12-23T14:10:00+08:00',
            },
          ],
        },
      ],
    }

    const cards = buildOutpatientAdviceDraftCards(changeset, {
      adviceCitations: new Map([['d-dx-2', '冠心病专病包 · v2.4 · 鉴别']]),
      catalog: {
        diagnoses: [
          { id: 'dx-1', code: 'I20.800', nameZh: '劳力性心绞痛' },
          { id: 'dx-2', code: 'I25.103', nameZh: '冠状动脉粥样硬化性心脏病' },
        ],
        laboratory: [],
        medications: [
          { id: 'med-asp', nameZh: '阿司匹林肠溶片' },
        ],
        prescriptionConclusionSupported: true,
      } as never,
      locale: 'zh-CN',
    })

    expect(cards.find(item => item.draftId === 'd-note-1')).toMatchObject({
      domain: 'record',
      status: 'conflict',
      canAdopt: false,
      canDismiss: true,
      sourceLabel: '报告修订建议',
    })
    expect(cards.find(item => item.draftId === 'd-dx-2')).toMatchObject({
      domain: 'diagnosis',
      title: '冠状动脉粥样硬化性心脏病',
      code: 'I25.103',
      status: 'pending',
      canAdopt: true,
      citation: '冠心病专病包 · v2.4 · 鉴别',
    })
    expect(cards.find(item => item.id === 'adopted:grp-dx:dx-r1')).toMatchObject({
      domain: 'diagnosis',
      title: '劳力性心绞痛',
      status: 'adopted',
      canAdopt: false,
    })
    expect(cards.find(item => item.draftId === 'd-rx-blocked')).toMatchObject({
      domain: 'prescription',
      title: '阿司匹林肠溶片',
      status: 'blocked',
      canAdopt: false,
      alertText: '命中阿司匹林过敏禁忌',
    })
  })

  it('投影 medication-conclusion 的待采纳智能体草稿与已选无需用药结论', () => {
    const changeset: ClinicalChangesetView = {
      changesetId: 'cs-med',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      patientId: 'patient-1',
      rev: 1,
      status: 'open',
      attentionReason: null,
      closedReason: null,
      lastPreviewRev: null,
      lastPreviewAt: null,
      openedByActorId: 'actor-doctor',
      closedAt: null,
      createdAt: '2026-12-23T14:00:00+08:00',
      updatedAt: '2026-12-23T14:10:00+08:00',
      groups: [
        {
          ...createMockChangesetGroup({
            groupId: 'grp-med-conc',
            groupKind: 'medication-conclusion',
            payload: { decision: 'no-medication', reason: '症状已缓解且检查阴性' },
          }),
          agentDrafts: [
            {
              draftId: 'd-med-conc-1',
              turnId: 'turn-1',
              fieldPath: 'medicationConclusion.decision',
              kind: 'suggestion',
              value: 'no-medication',
              sourceReferences: [],
              stale: false,
              staleReason: null,
              staleDetectedAt: null,
              precheck: { status: 'passed', cdsEvaluated: true, checkedAt: '2026-12-23T14:10:00+08:00', issues: [] },
              proposedByActorId: 'actor-clinician-assistant',
              proposedByPractitionerRoleId: null,
              proposedAt: '2026-12-23T14:10:00+08:00',
            },
          ],
        },
      ],
    }

    const cards = buildOutpatientAdviceDraftCards(changeset, { locale: 'zh-CN' })
    expect(cards).toHaveLength(2)
    expect(cards[0]).toMatchObject({
      domain: 'prescription',
      draftId: 'd-med-conc-1',
      status: 'pending',
      canAdopt: true,
    })
    expect(cards[1]).toMatchObject({
      domain: 'prescription',
      status: 'adopted',
      preview: '症状已缓解且检查阴性',
    })
  })

  it('S1/S3 扩展：投影价格与目录可用性、冲突双栏值、互斥轨道、三段依据、撤销快照与已忽略历史', () => {
    expect(formatFenPrice(1250)).toBe('¥12.50')
    expect(formatFenPrice(undefined)).toBeUndefined()

    const changeset: ClinicalChangesetView = {
      changesetId: 'cs-rich',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      patientId: 'patient-1',
      rev: 4,
      status: 'open',
      attentionReason: null,
      closedReason: null,
      lastPreviewRev: null,
      lastPreviewAt: null,
      openedByActorId: 'doc-1',
      closedAt: null,
      createdAt: '2026-12-23T14:00:00+08:00',
      updatedAt: '2026-12-23T14:10:00+08:00',
      groups: [
        {
          ...createMockChangesetGroup({
            groupId: 'grp-note-c',
            groupKind: 'clinical-note',
            payload: { assessment: '医生手写初步评估', plan: '已采纳的随访计划' },
          }),
          lockedFieldPaths: ['clinicalNote.assessment'],
          fieldOrigins: {
            'clinicalNote.plan': {
              sourceKind: 'assistant-chat',
              adoptionMode: 'ai-adopted',
              updatedAt: '2026-12-23T14:05:00+08:00',
              actorId: 'doc-1',
            },
          },
          agentDrafts: [
            {
              draftId: 'd-note-c',
              turnId: 'turn-1',
              fieldPath: 'clinicalNote.assessment',
              kind: 'suggestion',
              value: '建议排查冠心病并复查肌钙蛋白',
              rationale: '结合劳力性胸闷症状',
              sourceReferences: [{ reference: 'Observation/obs-1', versionId: '2' }],
              stale: false,
              staleReason: null,
              staleDetectedAt: null,
              precheck: { status: 'passed', cdsEvaluated: true, checkedAt: '2026-12-23T14:10:00+08:00', issues: [] },
              proposedByActorId: 'agent-1',
              proposedByPractitionerRoleId: null,
              proposedAt: '2026-12-23T14:10:00+08:00',
            },
          ],
          dismissedAgentDrafts: [
            {
              draftId: 'd-note-old',
              turnId: 'turn-0',
              fieldPath: 'clinicalNote.followUp',
              kind: 'fill',
              value: '1 周后心内科复诊',
              sourceReferences: [],
              stale: false,
              staleReason: null,
              staleDetectedAt: null,
              precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-12-23T14:00:00+08:00', issues: [] },
              proposedByActorId: 'agent-1',
              proposedByPractitionerRoleId: null,
              proposedAt: '2026-12-23T14:00:00+08:00',
            },
          ],
        },
        {
          ...createMockChangesetGroup({
            groupId: 'grp-rx-rich',
            groupKind: 'prescription-sheet',
            payload: {
              items: [
                { rowId: 'rx-r1', catalogItemId: 'med-atorva', doseText: '20mg', frequencyCode: 'QN', routeCode: 'PO', quantity: 1, courseDays: 28 },
              ],
            },
          }),
          lockedFieldPaths: ['prescription.items[rx-r1]'],
          agentDrafts: [
            {
              draftId: 'd-rx-missing',
              turnId: 'turn-1',
              fieldPath: 'prescription.items',
              kind: 'list-add',
              value: { rowId: 'rx-r2', catalogItemId: 'med-unknown', doseText: '10mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 1 },
              sourceReferences: [],
              stale: false,
              staleReason: null,
              staleDetectedAt: null,
              precheck: { status: 'passed', cdsEvaluated: true, checkedAt: '2026-12-23T14:10:00+08:00', issues: [] },
              proposedByActorId: 'agent-1',
              proposedByPractitionerRoleId: null,
              proposedAt: '2026-12-23T14:10:00+08:00',
            },
          ],
        },
        {
          ...createMockChangesetGroup({
            groupId: 'grp-nomed-conflict',
            groupKind: 'medication-conclusion',
            payload: { decision: 'no-medication', reason: '暂不给药' },
          }),
        },
        {
          ...createMockChangesetGroup({
            groupId: 'grp-dx-discarded',
            groupKind: 'diagnosis-set',
          }),
          status: 'discarded' as const,
          dismissedAgentDrafts: [
            {
              draftId: 'd-dx-disc',
              turnId: 'turn-0',
              fieldPath: 'diagnosis.items',
              kind: 'list-add',
              value: { rowId: 'dx-9', catalogItemId: 'dx-1', role: 'secondary', verificationStatus: 'unconfirmed' },
              sourceReferences: [],
              stale: false,
              staleReason: null,
              staleDetectedAt: null,
              precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-12-23T14:00:00+08:00', issues: [] },
              proposedByActorId: 'agent-1',
              proposedByPractitionerRoleId: null,
              proposedAt: '2026-12-23T14:00:00+08:00',
            },
          ],
        },
      ],
    }

    const ctx = {
      adviceCitations: new Map([['d-note-c', '冠心病指南 2026 §3.2']]),
      catalog: {
        diagnoses: [{ id: 'dx-1', code: 'I20.800', nameZh: '劳力性心绞痛' }],
        laboratory: [],
        medications: [{ id: 'med-atorva', nameZh: '阿托伐他汀钙片', priceFen: 3680 }],
        prescriptionConclusionSupported: true,
      } as never,
      locale: 'zh-CN' as const,
    }
    const cards = buildOutpatientAdviceDraftCards(changeset, ctx)
    const noteCard = cards.find(c => c.draftId === 'd-note-c')!
    expect(noteCard.conflictResolution).toMatchObject({
      currentValue: '医生手写初步评估',
      proposedValue: '建议排查冠心病并复查肌钙蛋白',
      canAppend: true,
    })
    expect(noteCard.evidenceSections).toMatchObject({
      rationale: '结合劳力性胸闷症状',
      caseBasis: ['Observation/obs-1 (v2)'],
      guidelineRef: '冠心病指南 2026 §3.2',
    })

    const adoptedNoteCard = cards.find(c => c.id === 'adopted:grp-note-c:plan')!
    expect(adoptedNoteCard).toMatchObject({
      domain: 'record',
      status: 'adopted',
      fieldPath: 'clinicalNote.plan',
      undoInfo: {
        kind: 'clear-note-field',
        groupKind: 'clinical-note',
        fieldPath: 'clinicalNote.plan',
        previousNoteValue: '已采纳的随访计划',
        wasDoctorEdited: false,
      },
    })

    const rxAdopted = cards.find(c => c.id === 'adopted:grp-rx-rich:rx-r1')!
    expect(rxAdopted.referencePriceText).toBe('¥36.80')
    expect(rxAdopted.sourceCatalogLabel).toBe('本院药房')
    expect(rxAdopted.trackConflictText).toContain('无需用药结论')
    expect(rxAdopted.undoInfo).toMatchObject({
      kind: 'delete-row',
      fieldPath: 'prescription.items',
      rowId: 'rx-r1',
      wasDoctorEdited: true,
    })

    const rxMissing = cards.find(c => c.draftId === 'd-rx-missing')!
    expect(rxMissing.catalogUnavailableHint).toContain('本院药房目录暂未匹配')

    const dismissed = buildOutpatientDismissedDraftCards(changeset, ctx)
    expect(dismissed.map(item => item.draftId)).toEqual(['d-note-old', 'd-dx-disc'])
    expect(dismissed[1]?.title).toBe('劳力性心绞痛')
  })

  it('冷启动解析已发布的 hospital-laboratory-service-* 检验草稿：加载中不裸露代码，就绪后展示中文名与价格', () => {
    const labId = 'hospital-laboratory-service-electrolytes-001'
    const changeset: ClinicalChangesetView = {
      changesetId: 'cs-lab-cold',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      patientId: 'patient-1',
      rev: 1,
      status: 'open',
      attentionReason: null,
      closedReason: null,
      lastPreviewRev: null,
      lastPreviewAt: null,
      openedByActorId: 'doc-1',
      closedAt: null,
      createdAt: '2026-12-25T09:00:00+08:00',
      updatedAt: '2026-12-25T09:00:00+08:00',
      groups: [
        {
          ...createMockChangesetGroup({
            groupId: 'grp-lab-1',
            groupKind: 'investigation-batch',
            investigationKind: 'laboratory',
            payload: {
              items: [{ rowId: 'lab-1', catalogItemId: labId, indicationCode: 'clinical-evaluation' }],
            },
          }),
        },
      ],
    }

    const baseCatalog = {
      diagnoses: [],
      laboratory: [{ id: 'lab-blood-routine', nameZh: '血常规', nameEn: 'CBC', priceFen: 2000 }],
      medications: [],
      prescriptionConclusionSupported: true,
    } as never

    // 1. 加载中：显示中性加载文案，不裸露 hospital-laboratory-service-* 且不误报目录未匹配
    const pendingCards = buildOutpatientAdviceDraftCards(changeset, {
      catalog: baseCatalog,
      locale: 'zh-CN',
      serviceLookupPending: { laboratory: true },
    })
    expect(pendingCards).toHaveLength(1)
    expect(pendingCards[0]?.title).toBe('正在加载检验名称…')
    expect(pendingCards[0]?.title).not.toContain('hospital-laboratory-service')
    expect(pendingCards[0]?.catalogUnavailableHint).toBeUndefined()

    // 2. 已水合 published laboratory service：显示本院检验目录名称与门诊价格
    const resolvedCards = buildOutpatientAdviceDraftCards(changeset, {
      catalog: baseCatalog,
      locale: 'zh-CN',
      resolvedLaboratoryItems: [
        {
          id: labId,
          nameZh: '电解质组合',
          nameEn: 'Electrolytes panel',
          priceFen: 3500,
          outpatientBilling: { priceFen: 3500 },
        } as never,
      ],
    })
    expect(resolvedCards[0]).toMatchObject({
      title: '电解质组合',
      referencePriceText: '¥35.00',
      sourceCatalogLabel: '本院检验目录',
    })
    expect(resolvedCards[0]?.catalogUnavailableHint).toBeUndefined()

    // 3. 查询结束后仍未匹配：隐藏内部 hospital-* 哈希代码，仅提示检验项目
    const missingCards = buildOutpatientAdviceDraftCards(changeset, {
      catalog: baseCatalog,
      locale: 'zh-CN',
      serviceLookupPending: { laboratory: false },
    })
    expect(missingCards[0]?.title).toBe('检验项目')
    expect(missingCards[0]?.title).not.toContain('hospital-laboratory-service')
  })
})
