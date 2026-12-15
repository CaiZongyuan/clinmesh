// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { documentQualityFetch } from '../../shell/role-workspaces.fixture.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { ConsultationPageHarness as ConsultationPage } from './consultation-page.fixture.tsx'

const clients: QueryClient[] = []

function renderConsultation(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

beforeEach(() => {
  vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('/api/voice/config')) {
      return Response.json({
        sttProvider: 'web-speech',
        ttsProvider: 'web-speech',
        sttAvailable: false,
        ttsAvailable: false,
        browserFallbackAllowed: true,
        ttsOptions: [],
        serverTokenConfigured: false,
        defaultVoice: null,
        sampleRate: 16_000,
        voices: [],
      })
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 })
  }))
})

afterEach(() => {
  cleanup()
  for (const client of clients.splice(0)) client.clear()
  vi.unstubAllGlobals()
})

it.each(['executing', 'blocked', 'failed', 'unknown'] as const)('shows a persisted %s patient reply after returning to the page', status => {
  renderConsultation(<ConsultationPage action={{ error: null, pending: false, onAsk: vi.fn(), onRetry: vi.fn() }}
    consultation={{ turns: [{
      actorId: 'synthetic-doctor', practitionerId: 'synthetic-practitioner', id: 'synthetic-doctor-turn',
      kind: 'text', speaker: 'doctor', source: 'doctor-typed', messageText: '什么时候晕？', sequence: 2,
      personaRevision: null, reportReference: null, recordedAt: '2026-10-20T00:00:00.000Z',
    }], version: 3, replyAttempt: {
      doctorTurnId: 'synthetic-doctor-turn', status,
      startedAt: '2026-10-20T00:00:00.000Z', deadlineAt: '2026-10-20T00:00:30.000Z',
      ...(status === 'executing' ? {} : { errorCode: status === 'blocked' ? 'MODEL_CONTROL_BLOCKED' : status === 'unknown' ? 'CONSULTATION_REPLY_UNKNOWN' : 'AI_AUTH_FAILED' }),
    } }} locale="zh-CN" messages={getWorkspaceMessages('zh-CN')} patientName="合成患者" readOnly={false} />)
  if (status === 'executing') {
    expect(screen.getByRole('status').textContent).toBe('患者正在输入…')
    expect(screen.getByRole('button', { name: '等待当前回答' })).toBeDefined()
    expect(screen.getByText('患者回答仍在生成，等待将复用本次回答。')).toBeDefined()
  } else if (status === 'blocked') {
    expect(screen.getByRole('button', { name: '等待恢复' })).toHaveProperty('disabled', true)
    expect(screen.getByText('问题已保存，等待恢复回答。')).toBeDefined()
  } else {
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('button', { name: '重试患者回答' })).toBeDefined()
    expect(screen.getByText(status === 'unknown'
      ? '上次回复未完成，请重试。'
      : '患者暂未回复，请重试。')).toBeDefined()
  }
})

it('sends the consultation input only to the patient and clears the submitted question', async () => {
  const onAsk = vi.fn()
  renderConsultation(<ConsultationPage action={{ error: null, pending: false, onAsk, onRetry: vi.fn() }}
    consultation={{ turns: [], version: 1 }} locale="zh-CN" messages={getWorkspaceMessages('zh-CN')}
    patientName="合成患者" readOnly={false} />)
  const user = userEvent.setup()
  await user.type(screen.getByRole('textbox', { name: '向患者提问' }), '最近两周服用了哪些药物？')
  expect(screen.queryByRole('button', { name: '交给助手代问' })).toBeNull()
  await user.click(screen.getByRole('button', { name: '向患者提问' }))
  expect(onAsk).toHaveBeenCalledWith('最近两周服用了哪些药物？')
  expect(screen.getByRole('textbox', { name: '向患者提问' })).toHaveProperty('value', '')
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('手动文字提问与语音听写发送后均立即滚动对话区至最底部且不使用顶部锚点截留', async () => {
  class MockSpeechRecognition {
    static latest: MockSpeechRecognition | null = null
    lang = 'zh-CN'
    continuous = false
    interimResults = false
    onstart: (() => void) | null = null
    onresult: ((event: { resultIndex: number; results: Array<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null = null
    onerror: ((event: { error: string }) => void) | null = null
    onend: (() => void) | null = null
    constructor() { MockSpeechRecognition.latest = this }
    start() { this.onstart?.() }
    stop() { this.onend?.() }
    abort() {}
    emitFinal(transcript: string) {
      this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript } }] })
    }
  }
  vi.stubGlobal('SpeechRecognition', MockSpeechRecognition)

  const onAsk = vi.fn()
  const turns = Array.from({ length: 12 }, (_, index) => ({
    actorId: index % 2 === 0 ? 'doc-1' : 'pat-1',
    id: `turn-${index + 1}`,
    kind: 'text' as const,
    messageText: index % 2 === 0 ? `医生提问 ${index + 1}` : `患者回复 ${index + 1}`,
    personaRevision: index % 2 === 0 ? null : 1,
    practitionerId: index % 2 === 0 ? 'prac-1' : null,
    recordedAt: `2026-10-20T09:${String(index).padStart(2, '0')}:00.000Z`,
    reportReference: null,
    sequence: index + 1,
    source: index % 2 === 0 ? 'doctor-typed' as const : 'patient-agent' as const,
    speaker: index % 2 === 0 ? 'doctor' as const : 'patient' as const,
  }))
  const { container } = renderConsultation(
    <ConsultationPage
      action={{ error: null, pending: false, onAsk, onRetry: vi.fn() }}
      consultation={{ turns, version: 13 }}
      locale="zh-CN"
      messages={getWorkspaceMessages('zh-CN')}
      patientName="合成患者"
      readOnly={false}
    />,
  )

  expect(container.querySelectorAll('[data-scroll-anchor="true"]')).toHaveLength(0)

  const viewport = container.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 240 })
  Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1440 })
  const scrollToSpy = vi.fn(({ top }: { top?: number }) => {
    if (typeof top === 'number') viewport.scrollTop = top
  })
  viewport.scrollTo = scrollToSpy as unknown as typeof viewport.scrollTo

  // 模拟用户先向上滚动查看历史记录，再手动发送文字消息
  viewport.scrollTop = 0
  scrollToSpy.mockClear()
  const user = userEvent.setup()
  await user.type(screen.getByRole('textbox', { name: '向患者提问' }), '今天头晕加重了吗？')
  await user.click(screen.getByRole('button', { name: '向患者提问' }))
  expect(onAsk).toHaveBeenLastCalledWith('今天头晕加重了吗？')
  expect(scrollToSpy).toHaveBeenCalledWith({ top: 1200, behavior: 'auto' })
  expect(viewport.scrollTop).toBe(1200)

  // 再次滚回顶部，模拟语音听写发送后同样定位到底部
  viewport.scrollTop = 0
  scrollToSpy.mockClear()
  await user.click(screen.getByTestId('voice-continuous-btn'))
  MockSpeechRecognition.latest?.emitFinal('最近睡眠怎么样？')
  expect(onAsk).toHaveBeenLastCalledWith('最近睡眠怎么样？')
  expect(scrollToSpy).toHaveBeenCalledWith({ top: 1200, behavior: 'auto' })
  expect(viewport.scrollTop).toBe(1200)
})

it('真人面对面仅由医生确认回答，切换到独立设备需再次确认', async () => {
  const submit = vi.fn().mockResolvedValue(undefined)
  const user = userEvent.setup()
  renderConsultation(<ConsultationPage action={{ error: null, pending: false, onAsk: vi.fn(), onRetry: vi.fn(), participate: submit }}
    consultation={{ mode: 'face-to-face', awaitingHuman: true, version: 4, turns: [{
      actorId: 'doctor', practitionerId: 'practitioner', id: 'doctor-turn',
      kind: 'text', speaker: 'doctor', source: 'doctor-typed', messageText: '什么时候晕？', sequence: 3,
      personaRevision: null, reportReference: null, recordedAt: '2026-10-20T00:00:00.000Z',
    }] }} locale="zh-CN" messages={getWorkspaceMessages('zh-CN')} patientName="合成患者" readOnly={false} />)
  await user.type(screen.getByRole('textbox', { name: '患者原话' }), '昨天开始')
  await user.click(screen.getByRole('button', { name: '确认记录回答' }))
  expect(submit).toHaveBeenCalledWith('face-to-face', 4, { doctorTurnId: 'doctor-turn', message: '昨天开始' })
  await user.click(screen.getByRole('button', { name: '独立设备' }))
  expect(submit).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('button', { name: '确认切换' }))
  expect(submit).toHaveBeenLastCalledWith('human-roleplay', 4, undefined)
})
