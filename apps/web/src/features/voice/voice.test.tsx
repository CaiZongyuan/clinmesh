// @vitest-environment jsdom
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AssistantComposer } from '../assistant/assistant-composer.tsx'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { ConsultationPage } from '../outpatient/consultation-page.tsx'
import { AssistantDictationBanner } from './assistant-voice-dictate-button.tsx'
import { downsampleToPcm16 } from './audio-capture-engine.ts'
import { ConsultationVoiceBar } from './consultation-voice-bar.tsx'
import { restoreWorkspaceVoice, splitIntoSpeechChunks } from './voice-api.ts'
import { VoiceSettingsCard } from './voice-settings-card.tsx'
import {
  DEFAULT_VOICE_SETTINGS,
  bindVoiceSettingsScope,
  readVoiceSettings,
  writeVoiceSettings,
} from './voice-settings-storage.ts'

class MockSpeechRecognition {
  static latest: MockSpeechRecognition | null = null
  lang = 'zh-CN'
  continuous = false
  interimResults = false
  onstart: (() => void) | null = null
  onresult: ((event: { resultIndex: number; results: Array<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null = null
  onerror: ((event: { error: string }) => void) | null = null
  onend: (() => void) | null = null
  started = false
  stopped = false
  aborted = false
  deferEnd = false

  constructor() {
    MockSpeechRecognition.latest = this
  }

  start() {
    this.started = true
    this.onstart?.()
  }

  stop() {
    this.stopped = true
    if (!this.deferEnd) {
      this.onend?.()
    }
  }

  abort() {
    this.aborted = true
  }

  emitResult(transcript: string, isFinal: boolean) {
    this.onresult?.({
      resultIndex: 0,
      results: [{ isFinal, 0: { transcript } }],
    })
  }
}

class MockSpeechSynthesisUtterance {
  text: string
  lang = 'zh-CN'
  rate = 1
  onend: (() => void) | null = null
  onerror: ((event: { error: string }) => void) | null = null
  constructor(text: string) {
    this.text = text
  }
}

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      {ui}
    </QueryClientProvider>,
  )
}

function buildConsultation(
  turns: NonNullable<DoctorCaseDetail['consultation']>['turns'],
): NonNullable<DoctorCaseDetail['consultation']> {
  return {
    turns,
    version: 1,
  }
}

function buildPatientTurn(
  id: string,
  sequence: number,
  messageText: string,
  recordedAt: string,
): NonNullable<DoctorCaseDetail['consultation']>['turns'][number] {
  return {
    id,
    kind: 'text',
    speaker: 'patient',
    messageText,
    recordedAt,
    actorId: null,
    practitionerId: null,
    personaRevision: 1,
    reportReference: null,
    sequence,
    source: 'patient-agent',
  }
}

const spokenUtterances: MockSpeechSynthesisUtterance[] = []
const cancelSpeechMock = vi.fn()

beforeEach(() => {
  MockSpeechRecognition.latest = null
  spokenUtterances.length = 0
  cancelSpeechMock.mockReset()
  writeVoiceSettings(DEFAULT_VOICE_SETTINGS)

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('/api/voice/config')) {
      return new Response(JSON.stringify({
        sttProvider: 'web-speech',
        ttsProvider: 'web-speech',
        bailianConfigured: false,
        serverTokenConfigured: false,
        defaultVoice: 'sambert-zhida-v1',
        sampleRate: 16_000,
        voices: [],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }), { status: 404 })
  }))

  Object.defineProperty(window, 'SpeechRecognition', {
    configurable: true,
    writable: true,
    value: MockSpeechRecognition,
  })
  Object.defineProperty(window, 'SpeechSynthesisUtterance', {
    configurable: true,
    writable: true,
    value: MockSpeechSynthesisUtterance,
  })
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    writable: true,
    value: {
      speak: (utterance: MockSpeechSynthesisUtterance) => {
        spokenUtterances.push(utterance)
      },
      cancel: cancelSpeechMock,
    },
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('Voice audio utilities', () => {
  it('downsamples 48kHz Float32 audio into 16kHz Int16 PCM with bounded RMS', () => {
    const input = new Float32Array(480)
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5
    }
    const { pcm, rms } = downsampleToPcm16(input, 48_000, 16_000)
    expect(pcm.length).toBe(160)
    expect(rms).toBeGreaterThan(0.1)
    expect(rms).toBeLessThanOrEqual(1)
  })

  it('splits long clinical text into natural sentence chunks', () => {
    const longText = '患者主诉反复胸闷三天。活动后加重，休息五分钟可缓解。既往有高血压病史五年，规律服药。'
    const chunks = splitIntoSpeechChunks(longText, 24)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join('')).toBe(longText)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(40)
    }
  })
})

describe('ConsultationPage voice bar & patient TTS playback', () => {
  it('does not auto-play history on mount, auto-plays newly arrived patient turn, and supports barge-in & replay', () => {
    const messages = getWorkspaceMessages('zh-CN')
    const onAsk = vi.fn()
    const initialTurn = buildPatientTurn(
      'turn-1',
      1,
      '历史记录：三天前开始咳嗽。',
      '2026-11-28T08:00:00Z',
    )

    const { rerender, container } = renderWithQuery(
      <ConsultationPage
        action={{ error: null, onAsk, onRetry: vi.fn(), pending: false }}
        caseId="case-voice-1"
        consultation={buildConsultation([initialTurn])}
        locale="zh-CN"
        messages={messages}
        patientBirthDate="1985-03-15"
        patientGender="female"
        patientName="林女士"
        readOnly={false}
      />,
    )

    // Accessible toolbar structure
    const toolbar = screen.getByRole('toolbar', { name: '问诊语音控制' })
    expect(toolbar).toBeTruthy()
    expect(container.querySelector('[role="separator"]')).toBeTruthy()
    // Historical turn must NOT auto-speak on mount
    expect(spokenUtterances).toHaveLength(0)

    // Newly appended patient turn auto-speaks
    const newTurn = buildPatientTurn(
      'turn-2',
      2,
      '昨晚还有点发烧，大概三十八度二。',
      '2026-11-28T08:02:00Z',
    )
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    rerender(
      <QueryClientProvider client={queryClient}>
        <ConsultationPage
          action={{ error: null, onAsk, onRetry: vi.fn(), pending: false }}
          caseId="case-voice-1"
          consultation={buildConsultation([initialTurn, newTurn])}
          locale="zh-CN"
          messages={messages}
          patientBirthDate="1985-03-15"
          patientGender="female"
          patientName="林女士"
          readOnly={false}
        />
      </QueryClientProvider>,
    )
    expect(spokenUtterances).toHaveLength(1)
    expect(spokenUtterances[0]?.text).toBe('昨晚还有点发烧，大概三十八度二。')

    // Per-bubble replay button speaks the selected historical turn on demand
    fireEvent.click(screen.getByTestId('patient-turn-speak-turn-1'))
    expect(spokenUtterances.at(-1)?.text).toBe('历史记录：三天前开始咳嗽。')
  })

  it('integrates click-to-toggle continuous recording and long-press hold-to-talk (with short-hold guard, slide-up cancel, commit, and privacy pause) into one button', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-28T10:00:00Z'))

    const messages = getWorkspaceMessages('zh-CN')
    const onAsk = vi.fn()
    renderWithQuery(
      <ConsultationPage
        action={{ error: null, onAsk, onRetry: vi.fn(), pending: false }}
        caseId="case-voice-2"
        consultation={buildConsultation([])}
        locale="zh-CN"
        messages={messages}
        patientName="张先生"
        readOnly={false}
      />,
    )

    const voiceBtn = screen.getByTestId('voice-continuous-btn')
    expect(screen.queryByTestId('voice-hold-btn')).toBeNull()

    // 1. Short tap (< 280ms) toggles continuous recording ON, and a second short tap stops it
    fireEvent.pointerDown(voiceBtn, { button: 0, pointerId: 10, clientY: 200 })
    act(() => { vi.advanceTimersByTime(100) })
    fireEvent.pointerUp(voiceBtn, { button: 0, pointerId: 10, clientY: 200 })
    expect(voiceBtn.getAttribute('aria-pressed')).toBe('true')
    expect(voiceBtn.getAttribute('data-voice-mode')).toBe('continuous')
    fireEvent.pointerDown(voiceBtn, { button: 0, pointerId: 11, clientY: 200 })
    act(() => { vi.advanceTimersByTime(80) })
    fireEvent.pointerUp(voiceBtn, { button: 0, pointerId: 11, clientY: 200 })
    expect(voiceBtn.getAttribute('aria-pressed')).toBe('false')
    expect(onAsk).not.toHaveBeenCalled()

    // 2. Brief hold (280ms <= duration < 600ms) enters hold mode and discards as too short
    fireEvent.pointerDown(voiceBtn, { button: 0, pointerId: 1, clientY: 200 })
    act(() => { vi.advanceTimersByTime(420) })
    expect(voiceBtn.getAttribute('data-voice-mode')).toBe('hold')
    fireEvent.pointerUp(voiceBtn, { button: 0, pointerId: 1, clientY: 200 })
    expect(onAsk).not.toHaveBeenCalled()
    expect(screen.getByTestId('voice-live-status').textContent).toContain('说话时间过短')

    // 3. Long press + slide up (> 48px) cancels cleanly without sending
    fireEvent.pointerDown(voiceBtn, { button: 0, pointerId: 2, clientY: 200 })
    act(() => { vi.advanceTimersByTime(800) })
    act(() => { MockSpeechRecognition.latest?.emitResult('不想发出的内容', true) })
    fireEvent.pointerMove(voiceBtn, { button: 0, pointerId: 2, clientY: 130 })
    expect(voiceBtn.textContent).toContain('松开取消')
    fireEvent.pointerUp(voiceBtn, { button: 0, pointerId: 2, clientY: 130 })
    expect(onAsk).not.toHaveBeenCalled()

    // 4. Long press >= 600ms commits and sends utterance, then returns to idle
    fireEvent.pointerDown(voiceBtn, { button: 0, pointerId: 3, clientY: 200 })
    act(() => { vi.advanceTimersByTime(900) })
    act(() => { MockSpeechRecognition.latest?.emitResult('请问胸痛会向后背放射吗？', true) })
    fireEvent.pointerUp(voiceBtn, { button: 0, pointerId: 3, clientY: 200 })
    expect(onAsk).toHaveBeenCalledWith('请问胸痛会向后背放射吗？')
    expect(voiceBtn.getAttribute('aria-pressed')).toBe('false')

    // 5. Privacy pause stops capture and displays explicit banner
    fireEvent.click(screen.getByTestId('voice-pause-btn'))
    expect(screen.getByTestId('voice-privacy-paused-banner').textContent).toContain('麦克风采集已完全关闭')
  })
})

describe('AssistantComposer voice dictation & VoiceSettingsCard', () => {
  it('dictates speech into AssistantComposer with live interim banner and appends final transcript', () => {
    const onChange = vi.fn()
    renderWithQuery(
      <AssistantComposer
        attachedEntities={[]}
        catalog={undefined}
        catalogFetching={false}
        clinicalEntities={[]}
        contextInspectorOpen={false}
        isRunning={false}
        onAttachEntity={vi.fn()}
        onChange={onChange}
        onClearQuote={vi.fn()}
        onCompact={vi.fn()}
        onExport={vi.fn()}
        onOpenContextInspector={vi.fn()}
        onOpenInstructions={vi.fn()}
        onOpenSideChat={vi.fn()}
        onRecallQueuedInput={vi.fn()}
        onRefreshCatalog={vi.fn()}
        onRemoveEntity={vi.fn()}
        onReset={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        queuedInputs={[]}
        quotedText={null}
        recallPending={false}
        sendPending={false}
        stopPending={false}
        value="请帮我"
        zh
      />,
    )

    const dictateBtn = screen.getByTestId('assistant-voice-dictate-btn')
    expect(dictateBtn.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(dictateBtn)
    expect(dictateBtn.getAttribute('aria-pressed')).toBe('true')

    act(() => {
      MockSpeechRecognition.latest?.emitResult('起草门诊病历', false)
    })
    expect(screen.getByTestId('assistant-voice-listening-banner').textContent).toContain('起草门诊病历')

    act(() => {
      MockSpeechRecognition.latest?.emitResult('起草门诊病历并配好检查', true)
    })
    expect(onChange).toHaveBeenCalledWith('请帮我 起草门诊病历并配好检查')

    // Web Speech network failure shows clear Bailian guidance and settings link
    act(() => {
      MockSpeechRecognition.latest?.onerror?.({ error: 'network' })
    })
    expect(screen.getByTestId('assistant-voice-error').textContent).toContain('阿里云百炼')
    expect(screen.getByTestId('assistant-voice-open-settings-link')).toBeTruthy()
  })

  it('marks BYOK BAILIAN_TOKEN input with data-agent-secret, previews speech, and persists local voice settings', async () => {
    const syncCalls: Array<{ apiKey: string | null; workspace: string | null }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/voice/config')) {
        return new Response(JSON.stringify({
          sttProvider: 'web-speech',
          ttsProvider: 'web-speech',
          bailianConfigured: false,
          serverTokenConfigured: false,
          defaultVoice: 'sambert-zhida-v1',
          sampleRate: 16_000,
          voices: [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/voice/active') && init?.method === 'POST') {
        const reqHeaders = new Headers(init.headers)
        const apiKey = reqHeaders.get('x-clinmesh-voice-api-key')
        const workspace = reqHeaders.get('x-clinmesh-voice-workspace')
        syncCalls.push({ apiKey, workspace })
        return new Response(JSON.stringify({
          synced: true,
          bailianConfigured: Boolean(apiKey),
          source: apiKey ? 'workspace-byok' : 'unconfigured',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }), { status: 404 })
    }))

    renderWithQuery(<VoiceSettingsCard locale="zh-CN" />)
    const tokenInput = screen.getByLabelText(/阿里云百炼 API Key/i)
    expect(tokenInput.hasAttribute('data-agent-secret')).toBe(true)

    // Without token configured, preview falls back cleanly to browser Web Speech synthesis
    fireEvent.click(screen.getByTestId('voice-test-tts-btn'))
    expect(spokenUtterances.length).toBeGreaterThanOrEqual(1)

    // Persists browser-local BYOK token cleanly and syncs on blur & save click
    fireEvent.change(tokenInput, { target: { value: 'sk-local-voice-test' } })
    expect(readVoiceSettings().apiKey).toBe('sk-local-voice-test')
    fireEvent.blur(tokenInput)
    await waitFor(() => {
      expect(syncCalls).toContainEqual({ apiKey: 'sk-local-voice-test', workspace: null })
    })

    const countBeforeSave = syncCalls.length
    fireEvent.click(screen.getByTestId('voice-save-sync-btn'))
    expect(screen.getByText('已保存并同步至当前工作台与诊前预问诊（本地加密保存，服务重启不丢失，密钥不入库且不暴露给患者端）。')).toBeTruthy()
    await waitFor(() => {
      expect(syncCalls.length).toBeGreaterThan(countBeforeSave)
    })
  })

  it('auto-restores saved voice BYOK settings to /api/voice/active only for matching bound ownerScope', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/voice/active') && init?.method === 'POST') {
        const apiKey = new Headers(init.headers).get('x-clinmesh-voice-api-key')
        return new Response(JSON.stringify({
          synced: true,
          bailianConfigured: Boolean(apiKey),
          source: apiKey ? 'workspace-byok' : 'unconfigured',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    // Legacy unscoped settings must not auto-restore
    writeVoiceSettings({ ...DEFAULT_VOICE_SETTINGS, apiKey: 'sk-unscoped-legacy-key', workspace: 'ws-legacy' })
    await restoreWorkspaceVoice('user-1', 'ws-1')
    expect(fetchMock).not.toHaveBeenCalled()

    const release = bindVoiceSettingsScope('user-1', 'ws-1')
    writeVoiceSettings(DEFAULT_VOICE_SETTINGS)
    await restoreWorkspaceVoice('user-1', 'ws-1')
    expect(fetchMock).not.toHaveBeenCalled()

    writeVoiceSettings({ ...DEFAULT_VOICE_SETTINGS, apiKey: 'sk-restored-voice-key', workspace: 'ws-restored' })
    // Different user or workspace must not inherit stored BYOK key
    await restoreWorkspaceVoice('user-2', 'ws-1')
    expect(fetchMock).not.toHaveBeenCalled()

    await restoreWorkspaceVoice('user-1', 'ws-1')
    release()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!
    expect(String(calledUrl)).toBe('/api/voice/active')
    const headers = new Headers(calledInit?.headers)
    expect(headers.get('x-clinmesh-voice-api-key')).toBe('sk-restored-voice-key')
    expect(headers.get('x-clinmesh-voice-workspace')).toBe('ws-restored')
    expect(headers.get('x-clinmesh-voice-restore')).toBe('1')
    expect(headers.get('x-clinmesh-restore-user')).toBe('user-1')
    expect(headers.get('x-clinmesh-restore-workspace')).toBe('ws-1')
  })

  it('gracefully stops continuous dictation via recognition.stop() and preserves pending or trailing speech', () => {
    const onChange = vi.fn()
    renderWithQuery(
      <AssistantComposer
        attachedEntities={[]}
        catalog={undefined}
        catalogFetching={false}
        clinicalEntities={[]}
        contextInspectorOpen={false}
        isRunning={false}
        onAttachEntity={vi.fn()}
        onChange={onChange}
        onClearQuote={vi.fn()}
        onCompact={vi.fn()}
        onExport={vi.fn()}
        onOpenContextInspector={vi.fn()}
        onOpenInstructions={vi.fn()}
        onOpenSideChat={vi.fn()}
        onRecallQueuedInput={vi.fn()}
        onRefreshCatalog={vi.fn()}
        onRemoveEntity={vi.fn()}
        onReset={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        queuedInputs={[]}
        quotedText={null}
        recallPending={false}
        sendPending={false}
        stopPending={false}
        value=""
        zh
      />,
    )

    const dictateBtn = screen.getByTestId('assistant-voice-dictate-btn')

    // Case 1: User stops while an interim utterance is pending and browser flushes final before onend
    fireEvent.click(dictateBtn)
    const firstRec = MockSpeechRecognition.latest!
    firstRec.deferEnd = true
    act(() => { firstRec.emitResult('安排血常规', false) })
    fireEvent.click(dictateBtn)
    expect(firstRec.stopped).toBe(true)
    expect(firstRec.aborted).toBe(false)

    act(() => {
      firstRec.emitResult('安排血常规和心肌酶', true)
      firstRec.onend?.()
    })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('安排血常规和心肌酶')
    expect(dictateBtn.getAttribute('aria-pressed')).toBe('false')

    // Case 2: Browser ends without emitting isFinal -> trailing interim utterance is flushed once
    onChange.mockClear()
    fireEvent.click(dictateBtn)
    const secondRec = MockSpeechRecognition.latest!
    secondRec.deferEnd = true
    act(() => { secondRec.emitResult('三天前出现低热', false) })
    fireEvent.click(dictateBtn)
    expect(secondRec.stopped).toBe(true)
    expect(secondRec.aborted).toBe(false)

    act(() => { secondRec.onend?.() })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('三天前出现低热')
    expect(dictateBtn.getAttribute('aria-pressed')).toBe('false')
  })

  it('ignores global Space and M voice shortcuts when focus is inside a Select listbox or option', () => {
    const messages = getWorkspaceMessages('zh-CN')
    const { unmount } = renderWithQuery(
      <ConsultationPage
        action={{ error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false }}
        caseId="case-voice-select-kbd"
        consultation={buildConsultation([])}
        locale="zh-CN"
        messages={messages}
        patientName="李女士"
        readOnly={false}
      />,
    )

    const portalListbox = document.createElement('div')
    portalListbox.setAttribute('role', 'listbox')
    const option = document.createElement('div')
    option.setAttribute('role', 'option')
    option.tabIndex = 0
    portalListbox.appendChild(option)
    document.body.appendChild(portalListbox)
    option.focus()

    try {
      const spaceEvent = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true })
      option.dispatchEvent(spaceEvent)
      expect(spaceEvent.defaultPrevented).toBe(false)

      const mEvent = new KeyboardEvent('keydown', { code: 'KeyM', key: 'm', bubbles: true, cancelable: true })
      option.dispatchEvent(mEvent)
      expect(mEvent.defaultPrevented).toBe(false)
    } finally {
      portalListbox.remove()
      unmount()
    }
  })

  it('ignores global Space and M voice shortcuts on checkboxes, switches, radios, and whenever a dialog is open', () => {
    const messages = getWorkspaceMessages('zh-CN')
    const { unmount } = renderWithQuery(
      <ConsultationPage
        action={{ error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false }}
        caseId="case-voice-dialog-kbd"
        consultation={buildConsultation([])}
        locale="zh-CN"
        messages={messages}
        patientName="王女士"
        readOnly={false}
      />,
    )

    const host = document.createElement('div')
    const customCheckbox = document.createElement('span')
    customCheckbox.setAttribute('role', 'checkbox')
    customCheckbox.tabIndex = 0
    const customSwitch = document.createElement('span')
    customSwitch.setAttribute('role', 'switch')
    customSwitch.tabIndex = 0
    const customRadio = document.createElement('span')
    customRadio.setAttribute('role', 'radio')
    customRadio.tabIndex = 0
    host.append(customCheckbox, customSwitch, customRadio)
    document.body.appendChild(host)

    try {
      for (const control of [customCheckbox, customSwitch, customRadio]) {
        control.focus()
        const spaceEvent = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true })
        control.dispatchEvent(spaceEvent)
        expect(spaceEvent.defaultPrevented).toBe(false)

        const mEvent = new KeyboardEvent('keydown', { code: 'KeyM', key: 'm', bubbles: true, cancelable: true })
        control.dispatchEvent(mEvent)
        expect(mEvent.defaultPrevented).toBe(false)
      }
      expect(screen.queryByTestId('voice-privacy-paused-banner')).toBeNull()

      // When a modal dialog is open, Space and M must not be intercepted even from dialog body or document.body
      const modal = document.createElement('div')
      modal.setAttribute('role', 'dialog')
      modal.setAttribute('aria-modal', 'true')
      modal.tabIndex = -1
      document.body.appendChild(modal)
      modal.focus()
      try {
        for (const target of [modal, document.body]) {
          const spaceEvent = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true })
          target.dispatchEvent(spaceEvent)
          expect(spaceEvent.defaultPrevented).toBe(false)

          const mEvent = new KeyboardEvent('keydown', { code: 'KeyM', key: 'm', bubbles: true, cancelable: true })
          target.dispatchEvent(mEvent)
          expect(mEvent.defaultPrevented).toBe(false)
        }
        expect(screen.queryByTestId('voice-privacy-paused-banner')).toBeNull()
      } finally {
        modal.remove()
      }

      // After modal closes, M shortcut on non-interactive body works normally
      const resumeM = new KeyboardEvent('keydown', { code: 'KeyM', key: 'm', bubbles: true, cancelable: true })
      act(() => {
        document.body.dispatchEvent(resumeM)
      })
      expect(resumeM.defaultPrevented).toBe(true)
      expect(screen.getByTestId('voice-privacy-paused-banner')).toBeTruthy()
      // Unpause before checking Space push-to-talk blur cleanup
      fireEvent.click(screen.getByTestId('voice-pause-btn'))
      expect(screen.queryByTestId('voice-privacy-paused-banner')).toBeNull()

      // Holding Space and losing window focus cancels the hold cleanly without getting stuck
      const holdSpaceDown = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true })
      act(() => {
        document.body.dispatchEvent(holdSpaceDown)
      })
      expect(holdSpaceDown.defaultPrevented).toBe(true)
      act(() => {
        window.dispatchEvent(new Event('blur'))
      })
      const straySpaceUp = new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true, cancelable: true })
      act(() => {
        document.body.dispatchEvent(straySpaceUp)
      })
      expect(straySpaceUp.defaultPrevented).toBe(false)
    } finally {
      host.remove()
      unmount()
    }
  })

  it('navigates voice settings error links via TanStack Router without full-page hard reload', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const rootRoute = createRootRoute({ component: Outlet })
    const homeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/',
      component: () => (
        <div>
          <AssistantDictationBanner
            error="浏览器语音服务网络不可达"
            interimText=""
            isListening={false}
            level={0}
            needsBailianConfig
            onDismissError={vi.fn()}
            onStop={vi.fn()}
            zh
          />
          <ConsultationVoiceBar
            caseId="case-spa-link"
            disabled={false}
            isSpeaking={false}
            locale="zh-CN"
            onFinalTranscript={vi.fn()}
            onInterruptSpeech={vi.fn()}
            onSpeechStart={vi.fn()}
            speechError={null}
            sttProvider="web-speech"
            ttsProvider="web-speech"
          />
        </div>
      ),
    })
    const settingsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/settings/models',
      component: () => <div data-testid="models-settings-arrived">模型设置页</div>,
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([homeRoute, settingsRoute]),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    })

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    )

    try {
      // 1. AssistantDictationBanner link uses SPA router navigation (defaultPrevented on click)
      const assistantLink = await screen.findByTestId('assistant-voice-open-settings-link')
      const click1 = new MouseEvent('click', { bubbles: true, cancelable: true })
      act(() => {
        assistantLink.dispatchEvent(click1)
      })
      expect(click1.defaultPrevented).toBe(true)
      await waitFor(() => {
        expect(screen.getByTestId('models-settings-arrived')).toBeTruthy()
        expect(router.state.location.pathname).toBe('/settings/models')
      })

      // 2. ConsultationVoiceBar link also uses SPA router navigation when Bailian config error appears
      await act(async () => {
        await router.navigate({ to: '/' })
      })
      const continuousBtn = await screen.findByTestId('voice-continuous-btn')
      fireEvent.click(continuousBtn)
      act(() => {
        MockSpeechRecognition.latest?.onerror?.({ error: 'network' })
      })
      const voiceBarLink = await screen.findByTestId('voice-open-settings-link')
      const click2 = new MouseEvent('click', { bubbles: true, cancelable: true })
      act(() => {
        voiceBarLink.dispatchEvent(click2)
      })
      expect(click2.defaultPrevented).toBe(true)
      await waitFor(() => {
        expect(screen.getByTestId('models-settings-arrived')).toBeTruthy()
        expect(router.state.location.pathname).toBe('/settings/models')
      })
    } finally {
      unmount()
      queryClient.clear()
    }
  })
})
