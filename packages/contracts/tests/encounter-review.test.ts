import { getHisOperation } from '../src/his-operations-runtime.ts'
import { describe, expect, it } from 'vitest'
import {
  ambientModelOutputSchema,
  ambientNoteFields,
  ambientTriggerRunSchema,
  encounterReviewResponseSchema,
} from '../src/encounter-review.ts'

describe('encounter-review contracts', () => {
  it('supports all 12 clinical note fields including menstrualHistory and obstetricHistory', () => {
    expect(ambientNoteFields).toHaveLength(12)
    expect(ambientNoteFields).toContain('menstrualHistory')
    expect(ambientNoteFields).toContain('obstetricHistory')
  })

  it('keeps legacy 5-status ambient runs backward-compatible without new optional fields', () => {
    const parsed = ambientTriggerRunSchema.parse({
      runId: 'run-legacy-1',
      caseId: 'case-1',
      source: 'ambient-trigger',
      triggerKind: 'consultation-answer',
      triggerLabel: '医患问诊 · 增量病历整理',
      status: 'completed',
      startedAt: '2026-12-20T09:00:00.000Z',
      finishedAt: '2026-12-20T09:00:02.000Z',
      toolCalls: [],
      affectedFields: ['presentIllness'],
      summary: '已完成整理',
      canRetry: true,
    })
    expect(parsed.status).toBe('completed')
    expect(parsed.outcome).toBeUndefined()
  })

  it('accepts up to 12 proposals and extended deferred/outcome/coverage/telemetry fields', () => {
    const proposals = ambientNoteFields.map(field => ({
      field,
      value: `${field} 内容`,
      rationale: '有明确原话支持',
      sourceQuote: '患者原话',
      sourceKind: field === 'physicalExamination' ? ('ambient-exam' as const) : ('consultation' as const),
    }))
    const output = ambientModelOutputSchema.parse({
      summaryZh: '十二字段完整整理',
      proposals,
    })
    expect(output.proposals).toHaveLength(12)

    const run = ambientTriggerRunSchema.parse({
      runId: 'run-new-1',
      caseId: 'case-1',
      source: 'ambient-trigger',
      triggerKind: 'consultation-answer',
      triggerLabel: '医患问诊 · 增量病历整理',
      status: 'deferred',
      stage: 'done',
      outcome: 'deferred-doctor-edit',
      startedAt: '2026-12-20T09:00:00.000Z',
      finishedAt: '2026-12-20T09:00:02.000Z',
      toolCalls: [],
      affectedFields: [],
      summary: '医生正在编辑，已暂缓写入',
      turnProgress: { completed: 1, total: 2, pending: 0, failed: 1, failedTurnIndices: [2] },
      candidateOutcomes: [{ field: 'presentIllness', status: 'deferred', reason: 'deferred-doctor-edit' }],
      coverage: {
        totalProposalsGenerated: 12,
        proposalsProcessed: 12,
        truncatedProposals: false,
        totalSpeechSegments: 24,
        speechSegmentsIncluded: 24,
        totalExternalFacts: 15,
        externalFactsIncluded: 15,
        batchesRun: 2,
        truncated: false,
      },
      telemetry: [{
        stage: 'background_draft',
        elapsedMs: 1234,
        attempts: 1,
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        finishReason: 'stop',
        stopKind: 'succeeded',
      }],
      canRetry: true,
    })
    expect(run.status).toBe('deferred')

    const review = encounterReviewResponseSchema.parse({
      caseId: 'case-1',
      encounterId: 'enc-1',
      patientName: '合成患者',
      paused: false,
      activeTriggerStatus: 'deferred',
      turnProgress: run.turnProgress,
      timeline: [],
      recordChanges: [],
      agentWorkLog: [run],
      adviceHistory: [],
    })
    expect(review.activeTriggerStatus).toBe('deferred')
    expect(review.turnProgress?.failedTurnIndices).toEqual([2])
  })

  it('CLI 与 Operation Catalog 的重试操作透传可选 turnId', () => {
    const operation = getHisOperation('doctor.case.ambient-trigger.retry')
    const encode = (input: unknown) => operation.http.encodeBody!(operation.input.parse(input))
    expect(encode({ caseId: 'case-1' })).toEqual({})
    expect(encode({ caseId: 'case-1', turnId: 'turn-2' })).toEqual({ turnId: 'turn-2' })
    expect(operation.input.safeParse({ caseId: 'case-1', turnId: '' }).success).toBe(false)
  })

  it('rejects empty summary or empty toolCall summary', () => {
    expect(ambientTriggerRunSchema.safeParse({
      runId: 'run-bad',
      caseId: 'case-1',
      source: 'ambient-trigger',
      triggerKind: 'consultation-answer',
      triggerLabel: '问诊整理',
      status: 'failed',
      startedAt: '2026-12-20T09:00:00.000Z',
      toolCalls: [{ name: 'ambient_trigger', status: 'error', summary: '' }],
      affectedFields: [],
      summary: '失败',
      canRetry: true,
    }).success).toBe(false)
  })
})
