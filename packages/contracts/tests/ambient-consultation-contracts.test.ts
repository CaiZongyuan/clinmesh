import { describe, expect, it } from 'vitest'
import {
  agentSessionDetailSchema,
  agentSessionMessageSchema,
  agentSessionSseStatusPatchEventSchema,
  ambientClinicalDocumentFieldKeySchema,
  ambientConsultationStateSchema,
  ambientFieldProvenanceSchema,
  ambientSuggestedActionSchema,
  ambientTriggerMetaSchema,
  resolveAmbientFieldProvenanceRequestSchema,
  resolveAmbientFieldProvenanceResponseSchema,
  triggerAmbientConsultationRequestSchema,
  triggerAmbientConsultationResponseSchema,
} from '@clinmesh/contracts/agent-sessions'

describe('Ambient consultation contracts', () => {
  it('validates all 12 clinical document field keys and field provenance entries', () => {
    expect(ambientClinicalDocumentFieldKeySchema.options).toHaveLength(12)
    expect(ambientClinicalDocumentFieldKeySchema.options).toContain('historyOfPresentIllness')
    expect(ambientClinicalDocumentFieldKeySchema.options).toContain('physicalExamination')

    const parsed = ambientFieldProvenanceSchema.parse({
      field: 'historyOfPresentIllness',
      sourceTurnId: 'turn-patient-3',
      sourceTurnSequence: 3,
      roundNumber: 2,
      previousValue: '头晕待查',
      appliedValue: '患者近3天阵发性头晕，体位改变时加重。',
      updatedAt: '2026-12-08T09:00:00.000Z',
      status: 'active',
    })
    expect(parsed.status).toBe('active')
  })

  it('validates discriminated ambient suggested actions (ask-patient, assistant-action, inspect-record)', () => {
    const ask = ambientSuggestedActionSchema.parse({
      id: 'act-ask-1',
      kind: 'ask-patient',
      label: '追问伴随视物旋转与耳鸣',
      question: '头晕发作时有没有看东西旋转、耳鸣或恶心想吐的感觉？',
      reason: '鉴别前庭性与体位性头晕',
    })
    const assist = ambientSuggestedActionSchema.parse({
      id: 'act-assist-1',
      kind: 'assistant-action',
      label: '起草初步诊断与血常规申请',
      prompt: '请根据当前问诊整理初步诊断草稿，并检查是否需要血常规检查草稿。',
      requiresConfirmationHint: false,
    })
    const inspect = ambientSuggestedActionSchema.parse({
      id: 'act-inspect-1',
      kind: 'inspect-record',
      label: '核对现病史草稿',
      target: 'record',
      field: 'historyOfPresentIllness',
    })

    expect(ask.kind).toBe('ask-patient')
    expect(assist.kind).toBe('assistant-action')
    expect(inspect.kind).toBe('inspect-record')
    if (inspect.kind === 'inspect-record') {
      expect(inspect.field).toBe('historyOfPresentIllness')
    }

    expect(() => ambientSuggestedActionSchema.parse({
      id: 'bad-1',
      kind: 'ask-patient',
      label: 'Missing question',
    })).toThrow()
  })

  it('validates ambient trigger metadata, request/response envelopes, and SSE status-patch ambientState', () => {
    const triggerMeta = ambientTriggerMetaSchema.parse({
      kind: 'ambient-consultation',
      turnSequenceFrom: 1,
      turnSequenceTo: 3,
      roundNumber: 2,
      previewText: '一阵一阵的，站起来更明显。',
    })
    expect(triggerMeta.kind).toBe('ambient-consultation')
    if (triggerMeta.kind === 'ambient-consultation') {
      expect(triggerMeta.turnSequenceTo).toBe(3)
    }

    const milestoneMeta = ambientTriggerMetaSchema.parse({
      kind: 'ambient-milestone',
      milestone: 'reports-acknowledged',
      eventKey: 'reports-acknowledged:lab:1:v1',
      labelZh: '已阅读检查报告',
      previewText: '医生已阅读全部 1 份已回报检查报告',
    })
    expect(milestoneMeta.kind).toBe('ambient-milestone')
    if (milestoneMeta.kind === 'ambient-milestone') {
      expect(milestoneMeta.milestone).toBe('reports-acknowledged')
    }

    const milestoneReq = triggerAmbientConsultationRequestSchema.parse({
      caseId: 'case-1',
      encounterId: 'enc-1',
      milestone: {
        kind: 'emr-signed',
        eventKey: 'emr-signed:v1',
        summary: '医生已签署首版病历',
      },
    })
    expect(milestoneReq.milestone?.kind).toBe('emr-signed')
    expect(() => triggerAmbientConsultationRequestSchema.parse({
      caseId: 'case-1',
      encounterId: 'enc-1',
    })).toThrow()

    const triggerReq = triggerAmbientConsultationRequestSchema.parse({
      caseId: 'case-1',
      encounterId: 'enc-1',
      latestTurnSequence: 3,
      humanEditedFields: ['allergyHistory'],
      unsavedFieldPreviews: { allergyHistory: '青霉素过敏' },
    })
    expect(triggerReq.humanEditedFields).toEqual(['allergyHistory'])

    const provReq = resolveAmbientFieldProvenanceRequestSchema.parse({
      field: 'historyOfPresentIllness',
      action: 'revert',
    })
    expect(provReq.action).toBe('revert')

    const ambientState = ambientConsultationStateSchema.parse({
      active: false,
      lastProcessedTurnSequence: 3,
      pendingTurnSequence: null,
      lastSyncedAt: '2026-12-08T09:01:00.000Z',
      recordLockedAfterSign: false,
      fieldProvenance: {
        historyOfPresentIllness: {
          field: 'historyOfPresentIllness',
          sourceTurnId: 'turn-3',
          sourceTurnSequence: 3,
          roundNumber: 2,
          previousValue: '',
          appliedValue: '体位变化时头晕加重。',
          updatedAt: '2026-12-08T09:01:00.000Z',
          status: 'active',
        },
      },
      latestSuggestedActions: [
        {
          id: 'sug-1',
          kind: 'ask-patient',
          label: '追问黑矇晕厥',
          question: '有没有眼前发黑或摔倒过？',
        },
      ],
    })

    const msg = agentSessionMessageSchema.parse({
      id: 'msg-1',
      entryId: 1,
      role: 'user',
      createdAt: '2026-12-08T09:00:00.000Z',
      blocks: [{ type: 'text', text: '同步第 2 轮患者回答并更新病历建议' }],
      stopReason: null,
      errorMessage: null,
      streaming: false,
      triggerMeta,
    })
    expect(msg.triggerMeta?.kind).toBe('ambient-consultation')

    const patch = agentSessionSseStatusPatchEventSchema.parse({
      type: 'status-patch',
      seq: 2,
      sessionId: 'sess-1',
      mutationVersion: 1,
      pendingApprovals: [],
      pendingUiRequests: [],
      ambientState,
    })
    expect(patch.ambientState?.lastProcessedTurnSequence).toBe(3)

    const sampleSessionDetail = agentSessionDetailSchema.parse({
      session: {
        sessionId: 'sess-1',
        conversationId: 1,
        kind: 'clinician-assistant',
        title: '张琴 · 门诊伴随记录',
        status: 'idle',
        messageCount: 1,
        lastError: null,
        forkedFromSessionId: null,
        createdAt: '2026-12-08T09:00:00.000Z',
        updatedAt: '2026-12-08T09:01:00.000Z',
        scope: {
          workspaceId: 'ws-1',
          epoch: '1',
          roleCode: 'outpatient-doctor',
          encounterId: 'enc-1',
          caseId: 'case-1',
          patientId: 'pat-1',
        },
      },
      canRetryLatest: false,
      messages: [msg],
      pendingApprovals: [],
      pendingUiRequests: [],
      mutationVersion: 1,
      ambientState,
    })

    expect(triggerAmbientConsultationResponseSchema.parse({
      outcome: 'submitted',
      lastProcessedTurnSequence: 3,
      detail: sampleSessionDetail,
    }).outcome).toBe('submitted')

    expect(resolveAmbientFieldProvenanceResponseSchema.parse({
      field: 'historyOfPresentIllness',
      action: 'revert',
      revertedValue: '头晕待查',
      detail: sampleSessionDetail,
    }).revertedValue).toBe('头晕待查')
  })
})
