// @vitest-environment jsdom
import type { PrevisitMonitorContextResponse, PrevisitMonitorSessionDetail, PrevisitMonitorSessionSummary } from '@clinmesh/contracts/previsit-monitor'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatSessionList, resolveVisibleChatTabs } from './chat-session-list.tsx'
import { PrevisitChat } from './previsit-chat.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      {ui}
    </QueryClientProvider>,
  )
}

const sampleFormalSummary: PrevisitMonitorSessionSummary = {
  sessionId: 'visit-formal-1',
  kind: 'formal',
  status: 'active',
  title: '左耳耳鸣三天',
  departmentName: '耳鼻喉科',
  patientLabel: '患者 p1234567',
  visitDate: '2026-12-22',
  visitId: 'visit-formal-1',
  caseId: 'case-1',
  slotNumber: null,
  rounds: 1,
  factCount: 1,
  organized: true,
  hasTrace: true,
  createdAt: '2026-12-22T09:00:00.000Z',
  updatedAt: '2026-12-22T09:05:00.000Z',
  snippet: '左耳耳鸣三天',
}

const sampleTrialSummary: PrevisitMonitorSessionSummary = {
  sessionId: 'trial-1',
  kind: 'trial',
  status: 'trial-active',
  title: '试诊 · 耳科 #1',
  departmentName: '耳科',
  patientLabel: '试诊槽位 #1',
  visitDate: '2026-12-22',
  visitId: null,
  caseId: null,
  slotNumber: 1,
  rounds: 1,
  factCount: 0,
  organized: false,
  hasTrace: false,
  createdAt: '2026-12-22T09:01:00.000Z',
  updatedAt: '2026-12-22T09:06:00.000Z',
}

const sampleDetail: PrevisitMonitorSessionDetail = {
  session: sampleFormalSummary,
  readOnly: true,
  chiefComplaint: '左耳耳鸣三天',
  summary: '患者自述左耳耳鸣三天。',
  authorizedContext: {
    captured: true,
    registrationSummary: 'ClinMesh 门诊 · 耳鼻喉科 · 2026-12-22',
    authorizedRecordCount: 1,
    authorizedRecordLabels: ['外院血常规摘录'],
    attachmentSummaries: [{ documentId: 'doc-1', mediaType: 'application/pdf', status: 'pending', sizeBytes: 1024 }],
    note: null,
  },
  turns: [{
    turnIndex: 1,
    callId: 'call-1',
    at: '2026-12-22T09:05:00.000Z',
    patientText: '左耳耳鸣三天',
    assistantReply: '请问是突然出现还是慢慢加重的？',
    mode: 'model',
    guides: ['突然出现', '慢慢加重'],
    widgetKind: 'single_choice',
    skills: ['skill.ent-ear'],
    toolsUsed: ['stage_visit_fact', 'select_question_widget'],
    toolResults: [{ toolName: 'stage_visit_fact', ok: true, summary: '{"ok":true}' }],
    factChanges: [{
      factId: 'fact-1',
      concept: 'symptom.tinnitus',
      conceptName: '耳鸣',
      subject: 'self',
      status: 'present',
      version: 1,
      time: '三天',
      quote: '左耳耳鸣三天',
    }],
    provider: 'synthetic-provider',
    model: 'synthetic-model',
    durationMs: 420,
    usage: { captured: true, inputTokens: 200, outputTokens: 50, totalTokens: 250, source: 'provider' },
    fallbackReason: null,
    rejectionReasons: [],
    stepsUsed: 2,
    toolCallsUsed: 2,
  }],
  supplements: [],
  factsVersion: 1,
  facts: [{
    factId: 'fact-1',
    concept: 'symptom.tinnitus',
    conceptName: '耳鸣',
    subject: 'self',
    status: 'present',
    version: 1,
    time: '三天',
    quote: '左耳耳鸣三天',
  }],
  totalUsage: { captured: true, inputTokens: 200, outputTokens: 50, totalTokens: 250, source: 'provider' },
  totalDurationMs: 420,
  calls: [{
    id: 'call-1',
    seq: 1,
    purpose: 'TURN',
    provider: 'synthetic-provider',
    model: 'synthetic-model',
    contextWindow: 128_000,
    maxOutputTokens: 4_096,
    startedAt: '2026-12-22T09:05:00.000Z',
    endedAt: '2026-12-22T09:05:00.420Z',
    durationMs: 420,
    status: 'COMPLETED',
    usage: {
      promptTokens: 200,
      inputTokens: 200,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 250,
      source: 'PROVIDER',
    },
    estimate: {
      byKind: {
        INSTRUCTIONS: 20,
        CLINICAL_CONTEXT: 30,
        COMPACTED_SUMMARY: 0,
        TOOL_DEFINITION: 10,
        USER_MESSAGE: 40,
        ASSISTANT_MESSAGE: 20,
        REASONING: 0,
        TOOL_CALL: 0,
        TOOL_RESULT: 20,
      },
      inputTokens: 120,
      outputTokens: 20,
      excludedTokens: 0,
    },
    includedCount: 3,
    excludedCount: 0,
    responseToolNames: ['stage_visit_fact'],
    hasDetail: true,
    assistantEntryId: null,
  }],
}

const sampleContextResponse: PrevisitMonitorContextResponse = {
  sessionId: 'visit-formal-1',
  readOnly: true,
  captured: true,
  defaultContextWindow: 128_000,
  modelCalls: sampleDetail.calls,
  contextEvents: [],
  latestCall: sampleDetail.calls[0]!,
  selectedCallDetail: {
    ...sampleDetail.calls[0]!,
    included: [{
      kind: 'CLINICAL_CONTEXT',
      blobId: 'b1',
      content: '耳鼻喉科 · 2026-12-22',
      tokens: 10,
      label: 'Authorized Context',
    }],
    excluded: [],
    response: [{
      kind: 'ASSISTANT_MESSAGE',
      blobId: 'r1',
      content: '请问是突然出现还是慢慢加重的？',
      tokens: 12,
      label: 'Assistant reply',
    }],
  },
}

describe('PrevisitChat and ChatSessionList monitor tabs (#1064 / #1093)', () => {
  it('places previsit tab to the right of inpatient when monitoring is enabled', () => {
    expect(resolveVisibleChatTabs({
      actorRoleCode: 'outpatient-doctor',
      availableRoleCodes: ['outpatient-doctor', 'inpatient-doctor'],
      hasOutpatientSessions: false,
      hasInpatientSessions: false,
      canMonitorPrevisit: true,
    })).toEqual(['all', 'general', 'outpatient', 'inpatient', 'previsit'])

    expect(resolveVisibleChatTabs({
      actorRoleCode: 'administrator',
      availableRoleCodes: ['administrator'],
      hasOutpatientSessions: false,
      hasInpatientSessions: false,
      canMonitorPrevisit: true,
    })).toEqual(['all', 'general', 'previsit'])
  })

  it('shows formal and trial previsit sessions with read-only status badges and no edit/delete controls', async () => {
    const user = userEvent.setup()
    const onSelectPrevisitSession = vi.fn()

    render(
      <ChatSessionList
        deletePending={false}
        filter="all"
        onCreateNew={vi.fn()}
        onDeleteSession={vi.fn()}
        onExportSession={vi.fn()}
        onFilterChange={vi.fn()}
        onRenameSession={vi.fn()}
        onSearchTextChange={vi.fn()}
        onSelectPrevisitSession={onSelectPrevisitSession}
        onSelectSession={vi.fn()}
        ongoingIndicator="breathe"
        previsitRows={[sampleFormalSummary, sampleTrialSummary]}
        renamePending={false}
        rows={[]}
        searchText=""
        selectedPrevisitSessionId={null}
        selectedSessionId={null}
        tabStats={{
          all: { count: 2, runningCount: 2 },
          general: { count: 0, runningCount: 0 },
          outpatient: { count: 0, runningCount: 0 },
          inpatient: { count: 0, runningCount: 0 },
          previsit: { count: 2, runningCount: 2 },
        }}
        visibleTabs={['all', 'general', 'outpatient', 'inpatient', 'previsit']}
        zh
      />,
    )

    expect(screen.getByTestId('chat-care-tab-previsit').textContent).toContain('预问诊')
    const rows = screen.getAllByTestId('previsit-session-row')
    expect(rows).toHaveLength(2)
    expect(screen.getByText('进行中')).toBeTruthy()
    expect(screen.getByText('试诊中')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /重命名|删除/ })).toBeNull()

    await user.click(rows[1]!)
    expect(onSelectPrevisitSession).toHaveBeenCalledWith('visit-formal-1')
  })

  it('renders read-only replay and opens ContextInspectorOverlay without auto-compact/compact/reset/composer controls', async () => {
    const user = userEvent.setup()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/previsit/monitor/sessions/visit-formal-1') {
        return Response.json(sampleDetail)
      }
      if (url.pathname === '/api/his/v1/previsit/monitor/sessions/visit-formal-1/context') {
        return Response.json(sampleContextResponse)
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`)
    }))

    renderWithQuery(<PrevisitChat id="visit-formal-1" scope="ws:e" zh />)

    expect(await screen.findByTestId('previsit-chat-viewer')).toBeTruthy()
    expect(screen.getByText('耳鼻喉科 · 2026-12-22', { exact: false })).toBeTruthy()
    expect(screen.getByText('skill.ent-ear')).toBeTruthy()
    expect(screen.getByTestId('previsit-tool-results').textContent).toContain('stage_visit_fact')
    expect(screen.getByTestId('previsit-facts').textContent).toContain('耳鸣')
    expect(screen.getAllByText(/420ms/).length).toBeGreaterThan(0)
    expect(screen.queryByRole('textbox')).toBeNull()

    await user.click(screen.getByTestId('previsit-open-context-btn'))
    expect(await screen.findByTestId('context-inspector-overlay')).toBeTruthy()
    expect(screen.getByTestId('context-call-timeline')).toBeTruthy()
    expect(screen.getByTestId('context-browser')).toBeTruthy()
    await waitFor(() => expect(screen.getByTestId('context-browser').textContent).toContain('Authorized Context'))

    // 隐藏自动压缩、压缩、重置按钮
    expect(screen.queryByTestId('context-auto-compact-switch')).toBeNull()
    expect(screen.queryByTestId('context-compact-now-btn')).toBeNull()
    expect(screen.queryByTestId('context-reset-btn')).toBeNull()
  })

  it('explicitly labels missing capture fields as 未采集 instead of fabricating 0', async () => {
    const uncaptured: PrevisitMonitorSessionDetail = {
      ...sampleDetail,
      totalUsage: { captured: false, inputTokens: null, outputTokens: null, totalTokens: null, source: 'not-captured' },
      totalDurationMs: null,
      calls: [],
      turns: [{
        ...sampleDetail.turns[0]!,
        callId: null,
        skills: null,
        toolsUsed: null,
        toolResults: null,
        provider: null,
        model: null,
        durationMs: null,
        usage: { captured: false, inputTokens: null, outputTokens: null, totalTokens: null, source: 'not-captured' },
      }],
    }
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(uncaptured)))

    renderWithQuery(<PrevisitChat id="visit-formal-1" scope="ws:e" zh />)
    expect(await screen.findByTestId('previsit-chat-viewer')).toBeTruthy()
    expect(screen.getAllByText(/未采集/).length).toBeGreaterThanOrEqual(4)
    expect(screen.queryByTestId('previsit-open-context-btn')).toBeNull()
  })
})
