// @vitest-environment jsdom
import type { AgentSessionMessage } from '@clinmesh/contracts/agent-sessions'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { useClinicalProposalLocatorStore } from '../clinical-proposal/index.ts'
import { AssistantTurnView } from './assistant-turn-components.tsx'

afterEach(() => {
  cleanup()
  const req = useClinicalProposalLocatorStore.getState().request
  if (req !== null) {
    useClinicalProposalLocatorStore.getState().clear(req.nonce)
  }
})

describe('右栏助手回复与中栏起草回执联动', () => {
  it('AssistantTurnView 在回复底部渲染一行带定位链接的中栏起草回执并触发定位请求', () => {
    const message: AgentSessionMessage = {
      id: 'msg-1',
      entryId: 1,
      role: 'assistant',
      createdAt: '2026-12-09T09:30:00+08:00',
      streaming: false,
      stopReason: 'stop',
      errorMessage: null,
      blocks: [
        {
          type: 'tool-call',
          callId: 'call-1',
          name: 'clinical_changeset_propose',
          status: 'done',
          argumentsJson: JSON.stringify({
            input: {
              subjectKind: 'outpatient', subjectId: 'case-1', expectedRev: 0, turnId: 'turn-1',
              proposals: [
                {
                  groupKind: 'diagnosis-set',
                  entries: [{ fieldPath: 'diagnosis.items[dx-1]', operation: 'list-add', value: { catalogItemId: 'icd-1', role: 'primary' } }],
                },
              ],
            },
          }),
        },
        {
          type: 'text',
          text: '已根据当前病史整理了初步诊断草稿，请在中栏核对。',
        },
      ],
    }

    render(
      <AssistantTurnView
        canRetry={false}
        forkPending={false}
        isEditingBranch={false}
        isLatestAssistant
        isRunning={false}
        message={message}
        onForkAtEntry={() => {}}
        onInspectCall={() => {}}
        onQuoteText={() => {}}
        onRetry={() => {}}
        onSideChatQuote={() => {}}
        retryPending={false}
        showLiveThinking={false}
        zh
      />,
    )

    expect(screen.getByTestId('assistant-proposal-receipt-clinical-draft').textContent).toContain('已在中栏起草：诊断 1 条')
    fireEvent.click(screen.getByTestId('assistant-proposal-locate-clinical-draft'))
    expect(useClinicalProposalLocatorStore.getState().request?.target.section).toBe('diagnosis')
  })

  it('助手起草超过 5 味处方药品时，起草回执展示预计拆方张数且不含代签按钮', () => {
    const rxEntries = Array.from({ length: 6 }, (_, index) => ({
      fieldPath: `prescription.items[rx-${index + 1}]`,
      operation: 'list-add' as const,
      value: {
        catalogItemId: `med-${index + 1}`,
        doseText: '10 mg',
        frequencyCode: 'QD',
        routeCode: 'PO',
        courseDays: 7,
        quantity: 7,
      },
    }))
    const message: AgentSessionMessage = {
      id: 'msg-rx-split',
      entryId: 2,
      role: 'assistant',
      createdAt: '2026-12-09T09:35:00+08:00',
      streaming: false,
      stopReason: 'stop',
      errorMessage: null,
      blocks: [
        {
          type: 'tool-call',
          callId: 'call-rx-split',
          name: 'clinical_changeset_propose',
          status: 'done',
          argumentsJson: JSON.stringify({
            input: {
              subjectKind: 'outpatient',
              subjectId: 'case-1',
              expectedRev: 1,
              turnId: 'turn-2',
              proposals: [{ groupKind: 'prescription-sheet', entries: rxEntries }],
            },
          }),
        },
        { type: 'text', text: '已起草 6 味处方药品，请在中栏核对并由医生本人确认签发。' },
      ],
    }

    render(
      <AssistantTurnView
        canRetry={false}
        forkPending={false}
        isEditingBranch={false}
        isLatestAssistant
        isRunning={false}
        message={message}
        onForkAtEntry={() => {}}
        onInspectCall={() => {}}
        onQuoteText={() => {}}
        onRetry={() => {}}
        onSideChatQuote={() => {}}
        retryPending={false}
        showLiveThinking={false}
        zh
      />,
    )

    const receipt = screen.getByTestId('assistant-proposal-receipt-clinical-draft')
    expect(receipt.textContent).toContain('处方 6 项（预计拆 2 张）')
    expect(screen.queryByRole('button', { name: /签发|签署|批准/ })).toBeNull()
  })
})
