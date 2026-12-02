import type {
  AgentSessionDetail,
  AgentSessionMessage,
  AgentSessionSseEvent,
} from '@clinmesh/contracts/agent-sessions'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyAgentSessionSseEvent, subscribeAgentSessionEvents } from '../features/assistant/agent-sessions-api.ts'

function makeBaseDetail(overrides: Partial<AgentSessionDetail> = {}): AgentSessionDetail {
  return {
    session: {
      sessionId: 'asess-sse-1',
      conversationId: 1,
      kind: 'clinician-assistant',
      title: '胸痛诊疗助手',
      scope: {
        workspaceId: 'ws-1',
        epoch: 'ep-1',
        roleCode: 'doctor',
        encounterId: 'enc-1',
        caseId: 'case-1',
        patientId: 'pat-1',
      },
      forkedFromSessionId: null,
      status: 'running',
      lastError: null,
      messageCount: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:01.000Z',
    },
    messages: [
      {
        id: 'entry-1',
        entryId: 1,
        role: 'user',
        createdAt: '2026-12-01T00:00:00.000Z',
        blocks: [{ type: 'text', text: '请生成心电图风险看板' }],
        stopReason: null,
        errorMessage: null,
        streaming: false,
      },
    ],
    canRetryLatest: false,
    latestContextCall: null,
    queuedInputs: [],
    retryState: null,
    compactionState: { active: false },
    pendingApprovals: [],
    pendingUiRequests: [],
    devReflections: [],
    pendingOpenArtifactWakes: [],
    mutationVersion: 0,
    ...overrides,
  }
}

function makeStreamingWidgetMessage(html: string): AgentSessionMessage {
  return {
    id: 'live-10-1',
    entryId: null,
    role: 'assistant',
    createdAt: '2026-12-01T00:00:02.000Z',
    blocks: [
      { type: 'text', text: '正在渲染风险评分看板…' },
      {
        type: 'widget',
        callId: 'call-widget-1',
        title: 'GRACE 风险看板',
        status: 'streaming',
        runtimeVersion: '1.0',
        previewHtml: html,
        revision: 1,
        sources: [],
      },
    ],
    stopReason: 'pending',
    errorMessage: null,
    streaming: true,
    model: 'mock-clinmesh-v1',
    provider: 'Mock',
    durationMs: null,
    usage: null,
    modelCallId: null,
  }
}

class MockEventSource extends EventTarget {
  static instances: MockEventSource[] = []
  readonly url: string
  closed = false

  constructor(url: string) {
    super()
    this.url = url
    MockEventSource.instances.push(this)
  }

  emitEvent(type: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(type, { data: typeof data === 'string' ? data : JSON.stringify(data) }))
  }

  emitOpen() {
    this.dispatchEvent(new Event('open'))
  }

  close() {
    this.closed = true
  }
}

describe('agent-sessions-api SSE incremental projection', () => {
  const originalEventSource = globalThis.EventSource

  afterEach(() => {
    MockEventSource.instances = []
    globalThis.EventSource = originalEventSource
    vi.restoreAllMocks()
  })

  it('merges live-delta (including streaming GenUI widget blocks & patchedMessages) and status-patch onto local detail', () => {
    const initial = makeBaseDetail({
      messages: [
        {
          id: 'entry-1',
          entryId: 1,
          role: 'user',
          createdAt: '2026-12-01T00:00:00.000Z',
          blocks: [{ type: 'text', text: '查看检验' }],
          stopReason: null,
          errorMessage: null,
          streaming: false,
        },
        {
          id: 'entry-2',
          entryId: 2,
          role: 'assistant',
          createdAt: '2026-12-01T00:00:01.000Z',
          blocks: [
            {
              type: 'tool-call',
              callId: 'call-lab-1',
              name: 'doctor_read_labs',
              argumentsJson: '{}',
              status: 'pending',
              isError: false,
            },
          ],
          stopReason: 'toolUse',
          errorMessage: null,
          streaming: false,
        },
      ],
    })

    const delta1: AgentSessionSseEvent = {
      type: 'live-delta',
      seq: 2,
      sessionId: 'asess-sse-1',
      status: 'running',
      lastError: null,
      updatedAt: '2026-12-01T00:00:03.000Z',
      messageCount: 3,
      canRetryLatest: false,
      patchedMessages: [
        {
          ...initial.messages[1]!,
          blocks: [
            {
              type: 'tool-call',
              callId: 'call-lab-1',
              name: 'doctor_read_labs',
              argumentsJson: '{}',
              status: 'running',
              output: '正在读取检验...',
              isError: false,
            },
          ],
        },
      ],
      liveMessage: makeStreamingWidgetMessage('<div>GRACE: 112</div>'),
    }

    const afterDelta1 = applyAgentSessionSseEvent(initial, delta1)
    expect(afterDelta1).not.toBeNull()
    expect(afterDelta1?.messages).toHaveLength(3)
    expect(afterDelta1?.messages[1]?.blocks[0]).toMatchObject({
      type: 'tool-call',
      status: 'running',
      output: '正在读取检验...',
    })
    expect(afterDelta1?.messages[2]?.blocks[1]).toMatchObject({
      type: 'widget',
      status: 'streaming',
      previewHtml: '<div>GRACE: 112</div>',
    })

    // Next live-delta replaces the streaming liveMessage cleanly without duplicating it
    const delta2: AgentSessionSseEvent = {
      type: 'live-delta',
      seq: 3,
      sessionId: 'asess-sse-1',
      status: 'running',
      lastError: null,
      updatedAt: '2026-12-01T00:00:04.000Z',
      messageCount: 3,
      canRetryLatest: false,
      liveMessage: makeStreamingWidgetMessage('<div>GRACE: 112 (高危)</div>'),
    }
    const afterDelta2 = applyAgentSessionSseEvent(afterDelta1, delta2)
    expect(afterDelta2?.messages).toHaveLength(3)
    expect(afterDelta2?.messages[2]?.blocks[1]).toMatchObject({
      type: 'widget',
      previewHtml: '<div>GRACE: 112 (高危)</div>',
    })

    // status-patch updates approvals & mutationVersion while keeping messages intact
    const patch: AgentSessionSseEvent = {
      type: 'status-patch',
      seq: 4,
      sessionId: 'asess-sse-1',
      mutationVersion: 7,
      pendingApprovals: [
        {
          approvalId: 'appr-1',
          taskId: 99,
          callId: 'call-rx-1',
          operationId: 'doctor.prescription.create',
          toolName: 'doctor_create_prescription',
          title: '开立处方',
          summary: '阿司匹林 100mg qd',
          risk: 'high-risk-write',
          argumentsPreview: '{"drug":"aspirin"}',
          createdAt: '2026-12-01T00:00:05.000Z',
          expiresAt: '2026-12-01T00:10:05.000Z',
        },
      ],
    }
    const afterPatch = applyAgentSessionSseEvent(afterDelta2, patch)
    expect(afterPatch?.messages).toHaveLength(3)
    expect(afterPatch?.mutationVersion).toBe(7)
    expect(afterPatch?.pendingApprovals).toHaveLength(1)
  })

  it('auto-resyncs via getAgentSession on seq gap, malformed frame, and EventSource reconnect', async () => {
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource
    const initial = makeBaseDetail()
    const resynced = makeBaseDetail({
      session: { ...initial.session, status: 'idle', title: '权威回补快照' },
      canRetryLatest: true,
    })

    const received: AgentSessionDetail[] = []
    const resyncSnapshot = vi.fn(async () => resynced)

    const unsub = subscribeAgentSessionEvents('asess-sse-1', {
      onSnapshot: detail => received.push(detail),
      resyncSnapshot,
    })
    const source = MockEventSource.instances[0]!

    // First open does not trigger resync
    source.emitOpen()
    expect(resyncSnapshot).toHaveBeenCalledTimes(0)

    // Initial snapshot seq=1
    source.emitEvent('snapshot', { type: 'snapshot', seq: 1, detail: initial })
    expect(received).toHaveLength(1)

    // Contiguous live-delta seq=2 applies locally without resync
    source.emitEvent('live-delta', {
      type: 'live-delta',
      seq: 2,
      sessionId: 'asess-sse-1',
      status: 'running',
      lastError: null,
      updatedAt: '2026-12-01T00:00:02.000Z',
      messageCount: 2,
      canRetryLatest: false,
      liveMessage: makeStreamingWidgetMessage('<div>step 1</div>'),
    })
    expect(received).toHaveLength(2)
    expect(resyncSnapshot).toHaveBeenCalledTimes(0)

    // Seq gap (2 -> 5) triggers resync
    source.emitEvent('live-delta', {
      type: 'live-delta',
      seq: 5,
      sessionId: 'asess-sse-1',
      status: 'running',
      lastError: null,
      updatedAt: '2026-12-01T00:00:05.000Z',
      messageCount: 2,
      canRetryLatest: false,
      liveMessage: makeStreamingWidgetMessage('<div>gap</div>'),
    })
    await vi.waitFor(() => expect(resyncSnapshot).toHaveBeenCalledTimes(1))
    expect(received.at(-1)?.session.title).toBe('权威回补快照')

    // Malformed frame triggers resync
    source.emitEvent('live-delta', '{invalid-json')
    await vi.waitFor(() => expect(resyncSnapshot).toHaveBeenCalledTimes(2))

    // Second open (EventSource reconnect) triggers resync
    source.emitOpen()
    await vi.waitFor(() => expect(resyncSnapshot).toHaveBeenCalledTimes(3))

    unsub()
    expect(source.closed).toBe(true)
  })

  it('drops mid-resync deltas after a seq gap and aborts slower reconnect resync when authoritative snapshot arrives', async () => {
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource
    const initial = makeBaseDetail({
      session: { ...makeBaseDetail().session, title: '初始快照' },
    })
    const staleHttpDetail = makeBaseDetail({
      session: { ...makeBaseDetail().session, title: '慢 HTTP 陈旧回包' },
    })
    const newerSseSnapshot = makeBaseDetail({
      session: { ...makeBaseDetail().session, title: '重连权威 SSE 快照', status: 'idle' },
      canRetryLatest: true,
    })

    const received: AgentSessionDetail[] = []
    let abortedSignals = 0
    const deferred: { resolve: ((detail: AgentSessionDetail) => void) | null } = { resolve: null }
    const resyncSnapshot = vi.fn((_sessionId: string, signal: AbortSignal) => new Promise<AgentSessionDetail>((resolve, reject) => {
      signal.addEventListener('abort', () => {
        abortedSignals += 1
        reject(new DOMException('Aborted', 'AbortError'))
      }, { once: true })
      deferred.resolve = resolve
    }))

    const unsub = subscribeAgentSessionEvents('asess-sse-1', {
      onSnapshot: detail => received.push(detail),
      resyncSnapshot,
    })
    const source = MockEventSource.instances[0]!

    source.emitOpen()
    source.emitEvent('snapshot', { type: 'snapshot', seq: 1, detail: initial })
    expect(received).toHaveLength(1)

    // Seq gap (1 -> 3) opens awaitingResync gate
    source.emitEvent('live-delta', {
      type: 'live-delta',
      seq: 3,
      sessionId: 'asess-sse-1',
      status: 'running',
      lastError: null,
      updatedAt: '2026-12-01T00:00:03.000Z',
      messageCount: 2,
      canRetryLatest: false,
      liveMessage: makeStreamingWidgetMessage('<div>gap-3</div>'),
    })
    expect(resyncSnapshot).toHaveBeenCalledTimes(1)

    // Subsequent delta seq=4 arriving BEFORE resync finishes must NOT merge onto stale pre-gap state
    source.emitEvent('live-delta', {
      type: 'live-delta',
      seq: 4,
      sessionId: 'asess-sse-1',
      status: 'running',
      lastError: null,
      updatedAt: '2026-12-01T00:00:04.000Z',
      messageCount: 2,
      canRetryLatest: false,
      liveMessage: makeStreamingWidgetMessage('<div>corrupt-4</div>'),
    })
    expect(received).toHaveLength(1)

    // Authoritative SSE snapshot arrives before deferred HTTP resync finishes -> aborts HTTP GET & wins cleanly
    source.emitEvent('snapshot', { type: 'snapshot', seq: 5, detail: newerSseSnapshot })
    expect(abortedSignals).toBe(1)
    expect(received).toHaveLength(2)
    expect(received.at(-1)?.session.title).toBe('重连权威 SSE 快照')

    // Even if deferred promise tried to resolve later, aborted signal keeps state clean
    deferred.resolve?.(staleHttpDetail)
    await Promise.resolve()
    expect(received).toHaveLength(2)
    expect(received.at(-1)?.session.title).toBe('重连权威 SSE 快照')

    unsub()
  })

  it('retries resync automatically after transient GET failures so the stream does not freeze', async () => {
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource
    const initial = makeBaseDetail({
      session: { ...makeBaseDetail().session, title: '初始' },
    })
    const recovered = makeBaseDetail({
      session: { ...makeBaseDetail().session, title: '重试恢复成功' },
    })

    const received: AgentSessionDetail[] = []
    const onError = vi.fn()
    let attempts = 0
    const resyncSnapshot = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) {
        throw new Error('transient 502')
      }
      return recovered
    })

    const unsub = subscribeAgentSessionEvents('asess-sse-1', {
      onSnapshot: detail => received.push(detail),
      onError,
      resyncSnapshot,
      resyncRetryBaseMs: 10,
    })
    const source = MockEventSource.instances[0]!

    source.emitOpen()
    source.emitEvent('snapshot', { type: 'snapshot', seq: 1, detail: initial })

    // Trigger gap -> first resync rejects, bounded backoff retry succeeds on attempt 2
    source.emitEvent('live-delta', {
      type: 'live-delta',
      seq: 4,
      sessionId: 'asess-sse-1',
      status: 'running',
      lastError: null,
      updatedAt: '2026-12-01T00:00:04.000Z',
      messageCount: 2,
      canRetryLatest: false,
      liveMessage: makeStreamingWidgetMessage('<div>gap</div>'),
    })

    await vi.waitFor(() => expect(resyncSnapshot).toHaveBeenCalledTimes(2))
    expect(onError).toHaveBeenCalledTimes(1)
    expect(received.at(-1)?.session.title).toBe('重试恢复成功')

    // Subsequent contiguous delta seq=5 merges cleanly again
    source.emitEvent('live-delta', {
      type: 'live-delta',
      seq: 5,
      sessionId: 'asess-sse-1',
      status: 'running',
      lastError: null,
      updatedAt: '2026-12-01T00:00:05.000Z',
      messageCount: 2,
      canRetryLatest: false,
      liveMessage: makeStreamingWidgetMessage('<div>after-retry-5</div>'),
    })
    expect(received.at(-1)?.messages.at(-1)?.blocks[1]).toMatchObject({
      type: 'widget',
      previewHtml: '<div>after-retry-5</div>',
    })

    unsub()
  })

  it('emits authoritative GET verbatim without replaying stale pre-GET deltas and coalesces follow-up resyncs behind a bounded cooldown', async () => {
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource
    const initial = makeBaseDetail({
      session: { ...makeBaseDetail().session, title: '流式会话' },
    })
    // Simulate server completing turn & clearing approval BEFORE HTTP GET was served
    const authoritativeIdleFromGet = makeBaseDetail({
      session: { ...makeBaseDetail().session, title: '流式会话', status: 'idle', messageCount: 2 },
      canRetryLatest: true,
      pendingApprovals: [],
      messages: [
        ...initial.messages,
        {
          id: 'entry-2',
          entryId: 2,
          role: 'assistant',
          createdAt: '2026-12-01T00:00:08.000Z',
          blocks: [{ type: 'text', text: '最终权威结论' }],
          stopReason: 'stop',
          errorMessage: null,
          streaming: false,
        },
      ],
    })

    const received: AgentSessionDetail[] = []
    const deferred: { resolve: ((detail: AgentSessionDetail) => void) | null } = { resolve: null }
    const resyncSnapshot = vi.fn(() => new Promise<AgentSessionDetail>((resolve) => {
      deferred.resolve = resolve
    }))

    const unsub = subscribeAgentSessionEvents('asess-sse-1', {
      onSnapshot: detail => received.push(detail),
      resyncSnapshot,
      resyncRetryBaseMs: 10,
      resyncCooldownMs: 250,
    })
    const source = MockEventSource.instances[0]!

    source.emitOpen()
    source.emitEvent('snapshot', { type: 'snapshot', seq: 1, detail: initial })

    // Gap 1 -> 4 starts ONE GET
    source.emitEvent('live-delta', {
      type: 'live-delta',
      seq: 4,
      sessionId: 'asess-sse-1',
      status: 'running',
      lastError: null,
      updatedAt: '2026-12-01T00:00:04.000Z',
      messageCount: 2,
      canRetryLatest: false,
      liveMessage: makeStreamingWidgetMessage('<div>stale-delta-4</div>'),
    })
    expect(resyncSnapshot).toHaveBeenCalledTimes(1)

    // While GET is in flight, older streaming delta & status-patch with an old approval arrive
    source.emitEvent('live-delta', {
      type: 'live-delta',
      seq: 5,
      sessionId: 'asess-sse-1',
      status: 'running',
      lastError: null,
      updatedAt: '2026-12-01T00:00:05.000Z',
      messageCount: 2,
      canRetryLatest: false,
      liveMessage: makeStreamingWidgetMessage('<div>stale-delta-5-should-not-resurrect</div>'),
    })
    source.emitEvent('status-patch', {
      type: 'status-patch',
      seq: 6,
      sessionId: 'asess-sse-1',
      pendingApprovals: [{
        approvalId: 'appr-stale-old',
        taskId: 12,
        callId: 'call-old',
        operationId: 'doctor.prescription.create',
        toolName: 'doctor_create_prescription',
        title: '旧审批',
        summary: '不应被回放复活',
        risk: 'high-risk-write',
        argumentsPreview: '{}',
        createdAt: '2026-12-01T00:00:05.000Z',
        expiresAt: '2026-12-01T00:10:05.000Z',
      }],
    })

    // Resolve GET with authoritative idle state -> MUST NOT resurrect stale streaming block or old approval,
    // AND MUST NOT immediately fire a 2nd GET during the cooldown window!
    deferred.resolve?.(authoritativeIdleFromGet)
    await vi.waitFor(() => {
      expect(received.at(-1)?.session.status).toBe('idle')
    })
    expect(received.at(-1)?.pendingApprovals).toEqual([])
    expect(received.at(-1)?.messages.some(m => m.streaming)).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(resyncSnapshot).toHaveBeenCalledTimes(1)

    // Authoritative SSE snapshot cancels the pending cooldown timer completely
    source.emitEvent('snapshot', { type: 'snapshot', seq: 7, detail: authoritativeIdleFromGet })
    await new Promise(resolve => setTimeout(resolve, 280))
    expect(resyncSnapshot).toHaveBeenCalledTimes(1)

    unsub()
  })
})
