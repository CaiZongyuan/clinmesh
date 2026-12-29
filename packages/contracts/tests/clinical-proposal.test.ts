import { describe, expect, it } from 'vitest'
import {
  CHANGESET_GROUP_STEP_NO,
  PRESCRIPTION_ITEM_SUBFIELDS,
  acknowledgeClinicalDirectiveInputSchema,
  changesetGroupSlotKey,
  hasDraftClinicianContent,
  inspectDownstreamReturnOccupancy,
  isEmptyDraftGroup,
  isEnabledChangesetGroupKind,
  isEnabledChangesetSubjectKind,
  isPhysicalExamFindingFieldPath,
  isPhysicalExamMeasurementFieldPath,
  parseChangesetFieldPath,
  recoverClinicalChangesetInputSchema,
  suggestChangesetFieldPath,
  validateChangesetGroupPayload,
  type ClinicalChangesetGroupKind,
} from '../src/clinical-proposal.ts'
import { isHardBlacklistedHisOperation } from '../src/agent-capabilities.ts'
import { getHisOperation, isHumanOnlyNoAgentGrantOperation } from '../src/his-operations.ts'
import { ASSEMBLY_PRESET_DEFINITIONS, CONTRACT_MODULE_IDS } from '../src/module-ids.ts'

describe('clinical-proposal contracts', () => {
  it('默认启用门诊、住院或纵向照护时装配 clinical-proposal', () => {
    expect(CONTRACT_MODULE_IDS).toContain('clinical-proposal')
    expect(Object.values(ASSEMBLY_PRESET_DEFINITIONS).map(preset => [
      preset.id, preset.defaultEnabledModules.filter(id => id === 'clinical-proposal'),
    ])).toEqual([
      ['previsit-only', []],
      ['full-hospital', ['clinical-proposal']],
      ['specialist-lite', ['clinical-proposal']],
      ['p-01', ['clinical-proposal']],
      ['p-02', ['clinical-proposal']],
      ['p-03', ['clinical-proposal']],
    ])
  })

  it('registers all 10 clinical-changeset operations with strict identity, mode, role, and world metadata', () => {
    const read = getHisOperation('clinical-changeset.read')
    expect(read.ownerModule).toBe('clinical-proposal')
    expect(read.mode).toBe('query')
    expect(read.risk).toBe('read')
    expect(read.identities).toEqual(['agent', 'human'])
    expect(read.roles).toEqual(['outpatient-doctor', 'inpatient-doctor'])
    expect(read.worlds).toEqual(['sandbox', 'live'])
    expect(read.requirements.idempotency).toBe('none')

    const propose = getHisOperation('clinical-changeset.propose')
    expect(propose.ownerModule).toBe('clinical-proposal')
    expect(propose.mode).toBe('propose')
    expect(propose.risk).toBe('write')
    expect(propose.identities).toEqual(['agent'])
    expect(propose.roles).toEqual(['outpatient-doctor', 'inpatient-doctor'])
    expect(propose.worlds).toEqual(['sandbox', 'live'])
    expect(propose.requirements.idempotency).toBe('required')

    for (const id of ['clinical-changeset.edit', 'clinical-changeset.adopt', 'clinical-changeset.dismiss', 'clinical-changeset.restore'] as const) {
      const op = getHisOperation(id)
      expect(op.ownerModule).toBe('clinical-proposal')
      expect(op.mode).toBe('draft')
      expect(op.risk).toBe('write')
      expect(op.identities).toEqual(['human'])
      expect(op.roles).toEqual(['outpatient-doctor', 'inpatient-doctor'])
      expect(op.worlds).toEqual(['sandbox', 'live'])
      expect(op.requirements.idempotency).toBe('required')
    }

    const signPreview = getHisOperation('clinical-changeset.sign.preview')
    expect(signPreview.ownerModule).toBe('clinical-proposal')
    expect(signPreview.mode).toBe('preview')
    expect(signPreview.risk).toBe('read')
    expect(signPreview.identities).toEqual(['human'])
    expect(signPreview.roles).toEqual(['outpatient-doctor', 'inpatient-doctor'])
    expect(signPreview.worlds).toEqual(['sandbox', 'live'])
    expect(signPreview.requirements.idempotency).toBe('none')
    expect(signPreview.cliPath).toEqual(['clinical-changeset', 'sign', 'preview'])

    const sign = getHisOperation('clinical-changeset.sign')
    expect(sign.ownerModule).toBe('clinical-proposal')
    expect(sign.mode).toBe('command')
    expect(sign.risk).toBe('high-risk-write')
    expect(sign.identities).toEqual(['human'])
    expect(sign.roles).toEqual(['outpatient-doctor', 'inpatient-doctor'])
    expect(sign.worlds).toEqual(['sandbox', 'live'])
    expect(sign.requirements.idempotency).toBe('required')
    expect(sign.cliPath).toEqual(['clinical-changeset', 'sign', 'commit'])

    const recover = getHisOperation('clinical-changeset.recover')
    expect(recover.ownerModule).toBe('clinical-proposal')
    expect(recover.mode).toBe('command')
    expect(recover.risk).toBe('high-risk-write')
    expect(recover.identities).toEqual(['human'])
    expect(recover.roles).toEqual(['outpatient-doctor', 'inpatient-doctor'])
    expect(recover.worlds).toEqual(['sandbox', 'live'])
    expect(recover.requirements.idempotency).toBe('required')
    expect(recover.cliPath).toEqual(['clinical-changeset', 'recover'])
    expect(recoverClinicalChangesetInputSchema.safeParse({
      subjectKind: 'inpatient',
      subjectId: 'adm-1',
      groupId: 'grp-1',
      expectedGroupStatus: 'failed',
      action: 'retry-original-key',
    }).success).toBe(true)
    expect(recoverClinicalChangesetInputSchema.safeParse({
      subjectKind: 'inpatient',
      subjectId: 'adm-1',
      groupId: 'grp-1',
      expectedGroupStatus: 'failed',
      action: 'colleague-takeover',
      expectedAttemptActorId: 'actor-doc-1',
      reason: '同病区值班同事接手继续处理',
    }).success).toBe(true)
    expect(recoverClinicalChangesetInputSchema.safeParse({
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      groupId: 'grp-ext-1',
      expectedGroupStatus: 'ambiguous',
      action: 'reconcile-verdict',
      reconciliationVerdict: 'confirmed-applied',
      externalReceiptId: 'ext-rx-001',
      reason: '人工核实院方系统已落盘',
    }).success).toBe(true)
    expect(recoverClinicalChangesetInputSchema.safeParse({
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      groupId: 'grp-ext-1',
      expectedGroupStatus: 'ambiguous',
      action: 'reconcile-verdict',
    }).success).toBe(false)
    expect(recoverClinicalChangesetInputSchema.safeParse({
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      groupId: 'grp-ext-1',
      expectedGroupStatus: 'failed',
      action: 'discard',
      reconciliationVerdict: 'confirmed-not-applied',
    }).success).toBe(false)

    const directiveAck = getHisOperation('clinical-changeset.directive.acknowledge')
    expect(directiveAck.ownerModule).toBe('clinical-proposal')
    expect(directiveAck.mode).toBe('command')
    expect(directiveAck.risk).toBe('high-risk-write')
    expect(directiveAck.identities).toEqual(['human'])
    expect(directiveAck.roles).toEqual(['outpatient-doctor'])
    expect(directiveAck.worlds).toEqual(['sandbox', 'live'])
    expect(directiveAck.requirements.idempotency).toBe('required')
    expect(directiveAck.cliPath).toEqual(['clinical-changeset', 'directive', 'acknowledge'])
    expect(isHumanOnlyNoAgentGrantOperation('clinical-changeset.directive.acknowledge')).toBe(true)
    expect(isHardBlacklistedHisOperation(directiveAck)).toBe(true)
    expect(acknowledgeClinicalDirectiveInputSchema.safeParse({
      subjectId: 'case-1',
      directiveId: 'dir-1',
      expectedStatus: 'pending-copy-acknowledgement',
    }).success).toBe(true)
    expect(acknowledgeClinicalDirectiveInputSchema.safeParse({
      subjectId: 'case-1',
      directiveId: 'dir-1',
    }).success).toBe(false)
  })

  it('parses canonical field paths and classifies physical exam finding vs objective measurement paths', () => {
    expect(parseChangesetFieldPath('clinical-note', 'clinicalNote.presentIllness')).toEqual({
      kind: 'scalar',
      root: 'clinicalNote',
      field: 'presentIllness',
      canonicalPath: 'clinicalNote.presentIllness',
    })
    expect(parseChangesetFieldPath('prescription-sheet', 'prescription.items[row-1].doseText')).toEqual({
      kind: 'list-row-field',
      root: 'prescription',
      listField: 'items',
      rowId: 'row-1',
      subField: 'doseText',
      canonicalPath: 'prescription.items[row-1].doseText',
    })
    expect(
      parseChangesetFieldPath('investigation-batch', 'investigation.items[lab-1].indicationCode', {
        investigationKind: 'laboratory',
      }),
    ).toEqual({
      kind: 'list-row-field',
      root: 'investigation',
      listField: 'items',
      rowId: 'lab-1',
      subField: 'indicationCode',
      canonicalPath: 'investigation.items[lab-1].indicationCode',
    })
    expect(
      parseChangesetFieldPath('inpatient-order', 'inpatientOrder.doseText', { orderAction: 'issue' }),
    ).toEqual({
      kind: 'scalar',
      root: 'inpatientOrder',
      field: 'doseText',
      canonicalPath: 'inpatientOrder.doseText',
    })
    expect(parseChangesetFieldPath('clinical-note', 'clinicalNote.unknownField')).toBeUndefined()

    expect(isPhysicalExamFindingFieldPath('clinicalNote.physicalExamination')).toBe(true)
    expect(isPhysicalExamFindingFieldPath('clinicalNote.physicalExamination.heart')).toBe(true)
    expect(isPhysicalExamFindingFieldPath('clinicalNote.physicalExamMeasurements[v1]')).toBe(false)
    expect(isPhysicalExamMeasurementFieldPath('clinicalNote.physicalExamMeasurements[v1]')).toBe(true)
  })

  it('enforces slot sharing, step numbers, W4 subject/group guards, and payload validation for all 7 kinds', () => {
    expect(CHANGESET_GROUP_STEP_NO['clinical-note']).toBe(0)
    expect(CHANGESET_GROUP_STEP_NO['diagnosis-set']).toBe(1)
    expect(CHANGESET_GROUP_STEP_NO['investigation-batch']).toBe(2)
    expect(CHANGESET_GROUP_STEP_NO['prescription-sheet']).toBe(3)
    expect(CHANGESET_GROUP_STEP_NO['medication-conclusion']).toBe(3)
    expect(CHANGESET_GROUP_STEP_NO['inpatient-order']).toBe(5)
    expect(CHANGESET_GROUP_STEP_NO['inpatient-discharge']).toBe(6)
    expect(CHANGESET_GROUP_STEP_NO['longitudinal-action']).toBe(7)

    expect(changesetGroupSlotKey('prescription-sheet')).toBe('medication:')
    expect(changesetGroupSlotKey('medication-conclusion')).toBe('medication:')
    expect(changesetGroupSlotKey('investigation-batch', 'laboratory')).toBe('investigation-batch:laboratory')
    expect(changesetGroupSlotKey('inpatient-order')).toBeNull()

    expect(isEnabledChangesetSubjectKind('outpatient')).toBe(true)
    expect(isEnabledChangesetSubjectKind('inpatient')).toBe(true)
    expect(isEnabledChangesetSubjectKind('patient')).toBe(false)
    expect(isEnabledChangesetSubjectKind('care-plan')).toBe(false)
    expect(isEnabledChangesetSubjectKind('diagnostic-closure')).toBe(false)
    expect(isEnabledChangesetGroupKind('longitudinal-action')).toBe(false)

    expect(validateChangesetGroupPayload('clinical-note', { presentIllness: '咳嗽3天' }).success).toBe(true)
    expect(
      validateChangesetGroupPayload('diagnosis-set', {
        items: [{ rowId: 'dx-1', catalogItemId: 'diag-1', role: 'primary' }],
      }).success,
    ).toBe(true)
    expect(
      validateChangesetGroupPayload(
        'investigation-batch',
        { items: [{ rowId: 'lab-1', catalogItemId: 'lab-cbc', indicationCode: 'fever' }] },
        { investigationKind: 'laboratory' },
      ).success,
    ).toBe(true)
    expect(
      validateChangesetGroupPayload('prescription-sheet', {
        items: [{
          rowId: 'rx-1',
          catalogItemId: 'med-1',
          doseText: '100 mg',
          frequencyCode: 'qd',
          routeCode: 'PO',
          quantity: 14,
        }],
      }).success,
    ).toBe(true)
    expect(
      validateChangesetGroupPayload('medication-conclusion', { decision: 'no-medication' }).success,
    ).toBe(true)
    expect(
      validateChangesetGroupPayload(
        'inpatient-order',
        { kind: 'medication', duration: 'long', catalogItemId: 'med-1', doseText: '10 mg' },
        { orderAction: 'issue' },
      ).success,
    ).toBe(true)
    expect(
      validateChangesetGroupPayload('inpatient-discharge', { reason: '病情好转出院' }).success,
    ).toBe(true)
  })

  it('independently detects doctor draft content and empty draft groups across all 8 group kinds and unifies downstream-return occupancy', () => {
    const emptyCases: ReadonlyArray<readonly [ClinicalChangesetGroupKind, Record<string, unknown>]> = [
      ['clinical-note', {}],
      ['clinical-note', { chiefComplaint: '   ', physicalExamMeasurements: [] }],
      ['diagnosis-set', {}],
      ['diagnosis-set', { items: [] }],
      ['investigation-batch', {}],
      ['investigation-batch', { items: [] }],
      ['prescription-sheet', {}],
      ['prescription-sheet', { items: [] }],
      ['medication-conclusion', {}],
      ['medication-conclusion', { reason: '   ' }],
      ['inpatient-order', {}],
      ['inpatient-order', { reason: '   ' }],
      ['inpatient-discharge', {}],
      ['inpatient-discharge', { reason: '   ', followUpPlan: '' }],
      ['longitudinal-action', {}],
    ]
    for (const [kind, payload] of emptyCases) {
      expect(hasDraftClinicianContent(kind, payload), `${kind} empty payload`).toBe(false)
      expect(isEmptyDraftGroup(kind, payload, 0), `${kind} empty draft`).toBe(true)
      expect(isEmptyDraftGroup(kind, payload, 1), `${kind} with unadopted agent draft`).toBe(false)
    }

    const nonEmptyCases: ReadonlyArray<readonly [ClinicalChangesetGroupKind, Record<string, unknown>]> = [
      ['clinical-note', { followUp: '一周后复诊' }],
      ['clinical-note', {
        physicalExamMeasurements: [{
          rowId: 'm-1',
          code: 'temperature',
          value: 37.8,
          unit: '°C',
          sourceReference: 'Observation/obs-1',
        }],
      }],
      ['diagnosis-set', { items: [{ rowId: 'dx-1', catalogItemId: 'diag-1', role: 'primary' }] }],
      ['investigation-batch', { items: [{ rowId: 'lab-1', catalogItemId: 'lab-cbc', indicationCode: 'fever' }] }],
      ['prescription-sheet', {
        items: [{
          rowId: 'rx-1',
          catalogItemId: 'med-1',
          doseText: '100 mg',
          frequencyCode: 'qd',
          routeCode: 'PO',
          quantity: 14,
        }],
      }],
      ['medication-conclusion', { reason: '症状轻微，观察随访' }],
      ['medication-conclusion', { decision: 'no-medication' }],
      ['inpatient-order', { reason: '拟调整剂量' }],
      ['inpatient-order', { kind: 'medication' }],
      ['inpatient-order', { orderId: 'ord-1' }],
      ['inpatient-order', { catalogItemId: 'lab-cbc' }],
      ['inpatient-discharge', { reason: '病情好转出院' }],
      ['inpatient-discharge', { medicationsNote: '带药 7 天' }],
      ['longitudinal-action', { patientId: 'pat-1', actions: [] }],
    ]
    for (const [kind, payload] of nonEmptyCases) {
      expect(hasDraftClinicianContent(kind, payload), `${kind} non-empty payload`).toBe(true)
      expect(isEmptyDraftGroup(kind, payload, 0), `${kind} non-empty draft`).toBe(false)
    }

    // 统一退回占位判定：medication-conclusion 仅含 reason 阻断同槽处方重签；inpatient-order 空关联草稿可自动清理
    const rxReturnTarget = {
      groupId: 'rx-orig',
      groupKind: 'prescription-sheet' as const,
      investigationKind: null,
      downstreamStatusSeq: 1,
    }
    const mcOccupancy = inspectDownstreamReturnOccupancy(rxReturnTarget, [{
      groupId: 'mc-reason',
      groupKind: 'medication-conclusion',
      investigationKind: null,
      status: 'draft',
      payload: { reason: '症状轻微，观察随访' },
      agentDraftCount: 0,
    }])
    expect(mcOccupancy.blockingDraft?.groupId).toBe('mc-reason')
    expect(mcOccupancy.autoDiscardableEmptyDrafts).toEqual([])

    const ipReturnTarget = {
      groupId: 'ip-orig',
      groupKind: 'inpatient-order' as const,
      investigationKind: null,
      downstreamStatusSeq: 1,
    }
    const ipEmptyOccupancy = inspectDownstreamReturnOccupancy(ipReturnTarget, [
      {
        groupId: 'ip-unrelated-draft',
        groupKind: 'inpatient-order',
        investigationKind: null,
        status: 'draft',
        payload: { reason: '其他医嘱草稿' },
        agentDraftCount: 0,
      },
      {
        groupId: 'ip-linked-empty',
        groupKind: 'inpatient-order',
        investigationKind: null,
        status: 'draft',
        payload: {},
        agentDraftCount: 0,
        returnSource: { groupId: 'ip-orig', downstreamStatusSeq: 1 },
      },
    ])
    expect(ipEmptyOccupancy.blockingGroups).toEqual([])
    expect(ipEmptyOccupancy.blockingDraft).toBeUndefined()
    expect(ipEmptyOccupancy.autoDiscardableEmptyDrafts.map(g => g.groupId)).toEqual(['ip-linked-empty'])

    const ipPartialOccupancy = inspectDownstreamReturnOccupancy(ipReturnTarget, [{
      groupId: 'ip-linked-partial',
      groupKind: 'inpatient-order',
      investigationKind: null,
      status: 'draft',
      payload: { reason: '仅写了理由' },
      agentDraftCount: 0,
      returnSource: { groupId: 'ip-orig', downstreamStatusSeq: 1 },
    }])
    expect(ipPartialOccupancy.blockingDraft?.groupId).toBe('ip-linked-partial')
    expect(ipPartialOccupancy.autoDiscardableEmptyDrafts).toEqual([])
  })

  it('B1 PRESCRIPTION_ITEM_SUBFIELDS 包含 instructions 且 suggestChangesetFieldPath 覆盖各组纠错建议', () => {
    expect(PRESCRIPTION_ITEM_SUBFIELDS).toContain('instructions')

    expect(suggestChangesetFieldPath('clinical-note', 'chiefComplaint').suggestedPath).toBe('clinicalNote.chiefComplaint')
    expect(suggestChangesetFieldPath('clinical-note', 'hpi').suggestedPath).toBe('clinicalNote.presentIllness')
    expect(suggestChangesetFieldPath('diagnosis-set', 'diagnosis').validPathsSummary).toContain('diagnosis.')
    expect(suggestChangesetFieldPath('diagnosis-set', 'clinicalNote.chiefComplaint').hint).toContain('diagnosis.')
    expect(suggestChangesetFieldPath('prescription-sheet', 'instructions').validPathsSummary).toContain('instructions')
    expect(suggestChangesetFieldPath('prescription-sheet', 'prescription.items[r1].instructions').validPathsSummary).toContain('instructions')
    expect(suggestChangesetFieldPath('investigation-batch', 'catalogItemId').hint).toContain('investigationKind')
    expect(suggestChangesetFieldPath('inpatient-order', 'reason').hint).toContain('inpatientOrder.')
    expect(suggestChangesetFieldPath('inpatient-discharge', 'summary').hint).toContain('inpatientDischarge.')
  })
})
