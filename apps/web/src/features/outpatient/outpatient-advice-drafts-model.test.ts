import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import { describe, expect, it } from 'vitest'
import { createMockChangesetGroup } from '../../shell/role-workspaces.fixture.ts'
import { buildOutpatientAdviceDraftCards } from './outpatient-advice-drafts-model.ts'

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
})
