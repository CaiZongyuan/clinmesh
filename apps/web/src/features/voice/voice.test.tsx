// @vitest-environment jsdom
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import {
  CAPABILITY_PORT_KEYS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_KEYS,
  DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  DEFAULT_REFERENCE_DATA_LEVEL,
  type CapabilityMatrixResponse,
} from '@clinmesh/contracts/runtime-assembly'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runtimeCapabilityQueryKeys } from '../../shell/runtime-capabilities.ts'
import { AssistantComposer } from '../assistant/assistant-composer.tsx'
import { getWorkspaceMessages } from '../../shell/workspace-catalogs.ts'
import { ConsultationPageHarness as ConsultationPage } from '../outpatient/consultation-page.fixture.tsx'
import { AssistantDictationBanner } from './assistant-voice-dictate-button.tsx'
import { downsampleToPcm16 } from './audio-capture-engine.ts'
import { useVoiceCapture } from './use-voice-capture.ts'
import { useSpeechPlayback } from './use-speech-playback.ts'
import { ConsultationVoiceBar } from './consultation-voice-bar.tsx'
import { splitIntoSpeechChunks } from './voice-api.ts'
import { useVoiceConfig } from './use-voice-config.ts'
import { VoiceSettingsCard } from './voice-settings-card.tsx'
import { DEFAULT_VOICE_SETTINGS, writeVoiceSettings } from './voice-settings-storage.ts'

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

function buildAllowedCapabilities(): CapabilityMatrixResponse {
  return {
    items: CAPABILITY_PORT_KEYS.map(portKey => ({
      portKey,
      provider: 'internal',
      accessLevel: 'full-internal',
      readOnly: false,
      sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
    })),
    plugins: [
      { moduleId: 'drg-cn', enabled: true },
      { moduleId: 'remote-distribution', enabled: false },
      { moduleId: 'voice', enabled: true },
      { moduleId: 'fhir-interop', enabled: true },
      { moduleId: 'collaboration-canvas', enabled: false },
      { moduleId: 'imaging-viewer', enabled: true },
      { moduleId: 'lakehouse', enabled: false },
      { moduleId: 'agent-mirage', enabled: false },
    ],
    deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({ item, allowed: true })),
    launchSignature: 'disabled',
    referenceDataLevel: DEFAULT_REFERENCE_DATA_LEVEL,
    guidelineVerificationLevel: DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
    agentWriteApproval: [],
  }
}

function createVoiceTestQueryClient() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  queryClient.setQueryData(['voice-config', '', true], {
    sttProvider: 'web-speech', ttsProvider: 'web-speech', sttAvailable: false, ttsAvailable: false,
    browserFallbackAllowed: true, ttsOptions: [], voices: [], defaultVoice: null, sampleRate: 16_000, serverTokenConfigured: false,
  })
  queryClient.setQueryData(runtimeCapabilityQueryKeys.capabilities, buildAllowedCapabilities())
  return queryClient
}

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = createVoiceTestQueryClient()
  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        {ui}
      </QueryClientProvider>,
    ),
    queryClient,
  }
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

describe('on-prem capabilities with browser egress closed', () => {
  it('blocks browser speech while capabilities are unknown, revokes fresh cached permission, and reloads on-prem capability', async () => {
    const capabilities = buildAllowedCapabilities()
    let resolveCapabilities!: (response: Response) => void
    let resolveRevokedConfig!: (response: Response) => void
    let configRequests = 0
    const allowedConfig = { sttProvider: 'web-speech', ttsProvider: 'web-speech', sttAvailable: false, ttsAvailable: false,
      browserFallbackAllowed: true, policyDisabled: false, serverTokenConfigured: false, defaultVoice: null, sampleRate: 16_000, voices: [], ttsOptions: [] }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/assembly/v1/capabilities')) return new Promise<Response>(resolve => { resolveCapabilities = resolve })
      configRequests += 1
      if (configRequests >= 3) return new Promise<Response>(resolve => { resolveRevokedConfig = resolve })
      return Response.json(allowedConfig)
    }))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onFinal = vi.fn()
    const { result, unmount } = renderHook(() => {
      const voice = useVoiceConfig()
      const capture = useVoiceCapture({ sttProvider: voice.config.sttProvider, browserFallbackAllowed: voice.config.browserFallbackAllowed,
        policyDisabled: voice.policyDisabled, locale: 'zh-CN', onFinal })
      const playback = useSpeechPlayback({ ttsProvider: voice.config.ttsProvider, browserFallbackAllowed: voice.config.browserFallbackAllowed,
        policyDisabled: voice.policyDisabled, locale: 'zh-CN' })
      return { voice, capture, playback }
    }, { wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> })
    try {
      await waitFor(() => expect(result.current.voice.isSuccess).toBe(true))
      expect(configRequests).toBe(1)
      expect(result.current.voice.config.browserFallbackAllowed).toBe(false)
      await act(async () => { await result.current.capture.startContinuous(); await result.current.playback.speak('unknown', '未知策略') })
      expect(MockSpeechRecognition.latest).toBeNull()
      expect(spokenUtterances).toEqual([])
      act(() => resolveCapabilities(Response.json(capabilities)))
      await waitFor(() => expect(result.current.voice.config.sttProvider).toBe('web-speech'))
      expect(configRequests).toBe(2)
      await act(async () => { await result.current.capture.startContinuous() })
      const recognition = MockSpeechRecognition.latest!
      expect(recognition.started).toBe(true)
      let speaking!: Promise<void>
      act(() => { speaking = result.current.playback.speak('allowed', '允许播放') })
      expect(spokenUtterances).toHaveLength(1)
      const cancelledBeforeRevoke = cancelSpeechMock.mock.calls.length
      act(() => queryClient.setQueryData(runtimeCapabilityQueryKeys.capabilities, {
        ...capabilities, deploymentPolicy: capabilities.deploymentPolicy.map(item => ({ ...item, allowed: item.item !== 'cloud-and-browser-voice' })),
      }))
      await waitFor(() => expect(configRequests).toBe(3))
      expect(result.current.voice.config.browserFallbackAllowed).toBe(false)
      expect(result.current.voice.config.sttProvider).toBe('unavailable')
      expect(recognition.aborted).toBe(true)
      expect(cancelSpeechMock.mock.calls.length).toBeGreaterThan(cancelledBeforeRevoke)
      await act(async () => { await result.current.capture.startContinuous(); await result.current.playback.speak('revoked', '禁止播放') })
      expect(MockSpeechRecognition.latest).toBe(recognition)
      expect(spokenUtterances).toHaveLength(1)
      expect(onFinal).not.toHaveBeenCalled()
      await act(async () => { spokenUtterances[0]!.onend?.(); await speaking })
      act(() => resolveRevokedConfig(Response.json({ ...allowedConfig, sttProvider: 'server', ttsProvider: 'server',
        sttAvailable: true, ttsAvailable: true, browserFallbackAllowed: false })))
      await waitFor(() => expect(result.current.voice.config.sttProvider).toBe('server'))
      expect(result.current.voice.config.ttsProvider).toBe('server')
      expect(result.current.voice.policyDisabled).toBe(false)
      expect(result.current.voice.config.browserFallbackAllowed).toBe(false)
    } finally {
      unmount()
      queryClient.clear()
    }
  })

  it('keeps server STT/TTS usable in settings and never falls back to browser speech', async () => {
    const capabilities = buildAllowedCapabilities()
    capabilities.deploymentPolicy = capabilities.deploymentPolicy.map(item => ({ ...item, allowed: item.item !== 'cloud-and-browser-voice' }))
    const config = { sttProvider: 'server', ttsProvider: 'server', sttAvailable: true, ttsAvailable: true,
      browserFallbackAllowed: false, policyDisabled: false, serverTokenConfigured: false, defaultVoice: 'warm-female', sampleRate: 16_000,
      voices: [{ id: 'warm-female', nameZh: '中文女声', nameEn: 'Chinese female', gender: 'female', ageGroup: 'adult' }], ttsOptions: [] }
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input); requests.push(url)
      if (url.includes('/api/assembly/v1/capabilities')) return Response.json(capabilities)
      if (url.includes('/api/voice/config')) return Response.json(config)
      if (url.includes('/api/voice/tts')) return new Response(null, { status: 502 })
      return new Response(null, { status: 404 })
    }))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    queryClient.setQueryData(runtimeCapabilityQueryKeys.capabilities, capabilities)
    render(<QueryClientProvider client={queryClient}><VoiceSettingsCard locale="zh-CN" /></QueryClientProvider>)
    await screen.findByText('服务端能力：识别可用 · 合成可用')
    expect(screen.queryByTestId('voice-policy-disabled-alert')).toBeNull()
    expect(screen.getByTestId('voice-test-tts-btn').hasAttribute('disabled')).toBe(false)
    fireEvent.click(screen.getByTestId('voice-test-tts-btn'))
    await waitFor(() => expect(requests.filter(url => url.includes('/api/voice/tts'))).toHaveLength(1))
    expect(spokenUtterances).toEqual([])
    expect(MockSpeechRecognition.latest).toBeNull()
    queryClient.clear()
  })

  it.each(['zh-CN', 'en-US'] as const)('clears a legacy local workspace under live on-prem policy and recovers capabilities in %s', async locale => {
    const capabilities = buildAllowedCapabilities()
    capabilities.deploymentPolicy = capabilities.deploymentPolicy.map(item => ({ ...item, allowed: false }))
    const savedSettings = { ...DEFAULT_VOICE_SETTINGS, workspace: 'legacy-cloud-workspace', autoSpeakPatient: false, speechRate: 1.15, preferredVoice: 'warm-female', selectedDeviceId: 'synthetic-microphone' }
    writeVoiceSettings(savedSettings)
    const configWorkspaces: Array<string | null> = []
    const writes: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method && init.method !== 'GET') writes.push(url)
      if (url.includes('/api/assembly/v1/capabilities')) return Response.json(capabilities)
      if (url.includes('/api/voice/config')) {
        const workspace = new Headers(init?.headers).get('x-clinmesh-voice-workspace')
        configWorkspaces.push(workspace)
        if (workspace) return Response.json({ error: { code: 'DEPLOYMENT_POLICY_DISABLED', message: 'Live client workspace overrides are forbidden' } }, { status: 403 })
        return Response.json({ sttProvider: 'server', ttsProvider: 'server', sttAvailable: true, ttsAvailable: true,
          browserFallbackAllowed: false, policyDisabled: false, serverTokenConfigured: false, defaultVoice: null, sampleRate: 16_000, voices: [], ttsOptions: [] })
      }
      return new Response(null, { status: 404 })
    }))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    queryClient.setQueryData(runtimeCapabilityQueryKeys.capabilities, capabilities)
    const view = render(<QueryClientProvider client={queryClient}><VoiceSettingsCard locale={locale} /></QueryClientProvider>)
    try {
      await waitFor(() => expect(configWorkspaces).toEqual(['legacy-cloud-workspace']))
      const workspaceInput = screen.getByLabelText(locale === 'zh-CN' ? '百炼业务空间 ID（可选，X-DashScope-WorkSpace）' : 'Bailian Workspace ID (Optional)')
      expect(workspaceInput.hasAttribute('disabled')).toBe(true)
      expect(screen.getByTestId('voice-test-tts-btn').hasAttribute('disabled')).toBe(true)
      const clear = screen.getByRole('button', { name: locale === 'zh-CN' ? '清除本地业务空间' : 'Clear local workspace' })
      expect(clear.hasAttribute('disabled')).toBe(false)
      fireEvent.click(clear)
      await screen.findByText(locale === 'zh-CN' ? '服务端能力：识别可用 · 合成可用' : 'Server capabilities: STT true · TTS true')
      expect(configWorkspaces).toEqual(['legacy-cloud-workspace', null])
      expect(JSON.parse(window.localStorage.getItem('clinmesh.voice-settings:v1')!)).toEqual({ ...savedSettings, workspace: '' })
      expect((workspaceInput as HTMLInputElement).value).toBe('')
      expect(workspaceInput.hasAttribute('disabled')).toBe(true)
      expect(screen.getByTestId('voice-save-credential-btn').hasAttribute('disabled')).toBe(true)
      expect(screen.getByTestId('voice-test-tts-btn').hasAttribute('disabled')).toBe(false)
      expect(writes).toEqual([])
      expect(spokenUtterances).toEqual([])
      expect(MockSpeechRecognition.latest).toBeNull()
    } finally {
      view.unmount()
      queryClient.clear()
    }
  })

  it('invalidates a previously allowed cloud configuration when the policy is revoked', async () => {
    let allowed = true
    const capabilities = buildAllowedCapabilities()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).includes('/api/voice/config')
      ? Response.json({ sttProvider: allowed ? 'server' : 'unavailable', ttsProvider: allowed ? 'server' : 'unavailable', sttAvailable: allowed, ttsAvailable: allowed,
        browserFallbackAllowed: allowed, policyDisabled: !allowed, serverTokenConfigured: true, defaultVoice: null, sampleRate: 16_000, voices: [], ttsOptions: [] })
      : Response.json(capabilities)))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    queryClient.setQueryData(runtimeCapabilityQueryKeys.capabilities, capabilities)
    const { result } = renderHook(() => useVoiceConfig(), { wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> })
    await waitFor(() => expect(result.current.config.sttAvailable).toBe(true))
    allowed = false
    act(() => { queryClient.setQueryData(runtimeCapabilityQueryKeys.capabilities, { ...capabilities, deploymentPolicy: capabilities.deploymentPolicy.map(item => ({ ...item, allowed: item.item !== 'cloud-and-browser-voice' })) }) })
    await waitFor(() => expect(result.current.config.sttProvider).toBe('unavailable'))
    expect(result.current.config.browserFallbackAllowed).toBe(false)
    queryClient.clear()
  })
})

const spokenUtterances: MockSpeechSynthesisUtterance[] = []
const cancelSpeechMock = vi.fn()

beforeEach(() => {
  MockSpeechRecognition.latest = null
  spokenUtterances.length = 0
  cancelSpeechMock.mockReset()
  writeVoiceSettings(DEFAULT_VOICE_SETTINGS)

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('/api/assembly/v1/capabilities')) {
      return new Response(JSON.stringify(buildAllowedCapabilities()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.includes('/api/voice/config')) {
      return new Response(JSON.stringify({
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
  it('preserves browser stop fallback as an unfinalized segment with unknown time', async () => {
    vi.useFakeTimers()
    const onFinal = vi.fn()
    const { result } = renderHook(() => useVoiceCapture({ sttProvider: 'web-speech', locale: 'zh-CN', onFinal }))
    await act(async () => { await result.current.startContinuous() })
    const recognition = MockSpeechRecognition.latest!
    recognition.deferEnd = true
    act(() => { recognition.emitResult('停止时尚未定稿', false) })
    act(() => { result.current.stop() })
    act(() => { vi.advanceTimersByTime(2_000) })
    expect(onFinal).toHaveBeenCalledExactlyOnceWith('停止时尚未定稿', [
      { id: 'browser-1-0', text: '停止时尚未定稿', finalized: false, timing: { status: 'unknown' } },
    ])
    expect(recognition.aborted).toBe(true)
  })

  it.each(['hold', 'continuous'] as const)('removes withdrawn browser interim results before %s submission', async mode => {
    vi.useFakeTimers()
    const onFinal = vi.fn()
    const { result } = renderHook(() => useVoiceCapture({ sttProvider: 'web-speech', locale: 'zh-CN', onFinal }))
    await act(async () => { await (mode === 'hold' ? result.current.beginHold() : result.current.startContinuous()) })
    const recognition = MockSpeechRecognition.latest!
    act(() => recognition.emitResult('已撤回尾句', false))
    expect(result.current.interimText).toBe('已撤回尾句')
    act(() => recognition.onresult?.({ resultIndex: 0, results: [] }))
    expect(result.current.interimText).toBe('')
    expect(result.current.segments).toEqual([])
    act(() => {
      vi.advanceTimersByTime(700)
      if (mode === 'hold') result.current.commitHold()
      else result.current.stop()
    })
    expect(onFinal).not.toHaveBeenCalled()
  })

  it('removes empty browser interim text before the local stop timeout', async () => {
    vi.useFakeTimers()
    const onFinal = vi.fn()
    const { result } = renderHook(() => useVoiceCapture({ sttProvider: 'web-speech', locale: 'zh-CN', onFinal }))
    await act(async () => { await result.current.startContinuous() })
    const recognition = MockSpeechRecognition.latest!
    recognition.deferEnd = true
    act(() => recognition.emitResult('撤回的口述', false))
    act(() => recognition.emitResult('   ', false))
    expect(result.current.interimText).toBe('')
    act(() => { result.current.stop(); vi.advanceTimersByTime(1_500) })
    expect(onFinal).not.toHaveBeenCalled()
  })

  it('merges only the current browser results after the list shrinks and a new final arrives', async () => {
    vi.useFakeTimers()
    const onFinal = vi.fn()
    const { result } = renderHook(() => useVoiceCapture({ sttProvider: 'web-speech', locale: 'zh-CN', onFinal }))
    await act(async () => { await result.current.beginHold() })
    const recognition = MockSpeechRecognition.latest!
    act(() => recognition.onresult?.({ resultIndex: 0, results: [
      { isFinal: true, 0: { transcript: '保留定稿。' } },
      { isFinal: false, 0: { transcript: '临时句' } },
      { isFinal: false, 0: { transcript: '被撤回尾部' } },
    ] }))
    act(() => recognition.onresult?.({ resultIndex: 1, results: [
      { isFinal: true, 0: { transcript: '保留定稿。' } },
      { isFinal: true, 0: { transcript: '修订定稿。' } },
    ] }))
    expect(result.current.interimText).toBe('保留定稿。修订定稿。')
    act(() => { vi.advanceTimersByTime(700); result.current.commitHold() })
    expect(onFinal).toHaveBeenCalledExactlyOnceWith('保留定稿。修订定稿。', [
      { id: 'browser-1-0', text: '保留定稿。', finalized: true, timing: { status: 'unknown' } },
      { id: 'browser-1-1', text: '修订定稿。', finalized: true, timing: { status: 'unknown' } },
    ])
  })

  it('keeps browser submitted sentence deduplication after interim results are withdrawn', async () => {
    const onFinal = vi.fn()
    const { result } = renderHook(() => useVoiceCapture({ sttProvider: 'web-speech', locale: 'zh-CN', onFinal }))
    await act(async () => { await result.current.startContinuous() })
    const recognition = MockSpeechRecognition.latest!
    act(() => recognition.emitResult('已提交。', true))
    act(() => recognition.onresult?.({ resultIndex: 0, results: [] }))
    act(() => recognition.emitResult('已提交。', true))
    act(() => result.current.stop())
    expect(onFinal).toHaveBeenCalledTimes(1)
  })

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
    expect(screen.getByRole('group', { name: '医生语音输入' })).toBeTruthy()
    expect(screen.getByRole('group', { name: '患者语音朗读与设备' })).toBeTruthy()
    expect(container.querySelector('[role="separator"]')).toBeNull()
    // Historical turn must NOT auto-speak on mount
    expect(spokenUtterances).toHaveLength(0)

    // Newly appended patient turn auto-speaks
    const newTurn = buildPatientTurn(
      'turn-2',
      2,
      '昨晚还有点发烧，大概三十八度二。',
      '2026-11-28T08:02:00Z',
    )
    const queryClient = createVoiceTestQueryClient()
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

  it('guards push-to-talk against short taps, supports slide-up cancel, commits >= 600ms speech, and shows privacy pause banner', async () => {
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

    const holdBtn = screen.getByTestId('voice-continuous-btn')

    // 1. Short hold (280–599ms) is discarded without calling onAsk
    fireEvent.pointerDown(holdBtn, { button: 0, pointerId: 1, clientY: 200 })
    act(() => { vi.advanceTimersByTime(599) })
    fireEvent.pointerUp(holdBtn, { button: 0, pointerId: 1, clientY: 200 })
    expect(onAsk).not.toHaveBeenCalled()
    expect(screen.getByTestId('voice-live-status').textContent).toContain('说话时间过短')

    // 2. Slide up (> 48px) cancels cleanly without sending
    fireEvent.pointerDown(holdBtn, { button: 0, pointerId: 2, clientY: 200 })
    act(() => { vi.advanceTimersByTime(800) })
    act(() => { MockSpeechRecognition.latest?.emitResult('不想发出的内容', true) })
    fireEvent.pointerMove(holdBtn, { button: 0, pointerId: 2, clientY: 130 })
    expect(holdBtn.textContent).toContain('松开取消')
    fireEvent.pointerUp(holdBtn, { button: 0, pointerId: 2, clientY: 130 })
    expect(onAsk).not.toHaveBeenCalled()

    // 3. Hold >= 600ms commits and sends utterance
    fireEvent.pointerDown(holdBtn, { button: 0, pointerId: 3, clientY: 200 })
    act(() => { vi.advanceTimersByTime(900) })
    act(() => { MockSpeechRecognition.latest?.emitResult('请问胸痛会向后背放射吗？', true) })
    fireEvent.pointerUp(holdBtn, { button: 0, pointerId: 3, clientY: 200 })
    expect(onAsk).toHaveBeenCalledWith('请问胸痛会向后背放射吗？')

    // 4. Privacy pause stops capture and displays explicit banner
    fireEvent.click(screen.getByTestId('voice-pause-btn'))
    expect(screen.getByTestId('voice-privacy-paused-banner').textContent).toContain('麦克风采集已完全关闭')
  })
})

describe('AssistantComposer voice dictation & VoiceSettingsCard', () => {
  it.each([
    { locale: 'zh-CN', demographics: false, label: '患者合成音色', automatic: '使用服务默认音色', unsupported: '自动按患者性别与年龄匹配（推荐）' },
    { locale: 'en-US', demographics: false, label: 'Patient TTS Voice', automatic: 'Use service default voice', unsupported: 'Auto-match patient gender & age (Recommended)' },
    { locale: 'zh-CN', demographics: true, label: '患者合成音色', automatic: '自动按患者性别与年龄匹配（推荐）', unsupported: '使用服务默认音色' },
    { locale: 'en-US', demographics: true, label: 'Patient TTS Voice', automatic: 'Auto-match patient gender & age (Recommended)', unsupported: 'Use service default voice' },
  ] as const)('shows the declared automatic voice behavior for $locale with demographics=$demographics', async ({ locale, demographics, label, automatic, unsupported }) => {
    const queryClient = createVoiceTestQueryClient()
    queryClient.setQueryData(['voice-config', '', true], {
      sttProvider: 'server', ttsProvider: 'server', sttAvailable: true, ttsAvailable: true,
      browserFallbackAllowed: false, ttsOptions: demographics ? ['patient-demographics'] : [],
      voices: [{ id: 'neutral', nameZh: '通用音色', nameEn: 'Neutral voice', gender: 'unknown', ageGroup: 'adult' }],
      defaultVoice: 'neutral', sampleRate: 16_000, serverTokenConfigured: true,
    })
    const view = render(<QueryClientProvider client={queryClient}><VoiceSettingsCard locale={locale} /></QueryClientProvider>)
    try {
      const select = screen.getByLabelText(label)
      expect(select.textContent).toBe(automatic)
      await userEvent.setup().click(select)
      expect((await screen.findByRole('option', { name: automatic })).textContent).toBe(automatic)
      expect(screen.queryByRole('option', { name: unsupported })).toBeNull()
      expect(screen.getByRole('option', { name: locale === 'zh-CN' ? '通用音色' : 'Neutral voice' })).toBeTruthy()
    } finally {
      view.unmount()
      queryClient.clear()
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    }
  })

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
        voiceScopeKey="composer-test"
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
    expect(screen.getByTestId('assistant-voice-error').textContent).toContain('服务端语音')
    expect(screen.getByTestId('assistant-voice-open-settings-link')).toBeTruthy()
  })

  it('marks BYOK BAILIAN_TOKEN input with data-agent-secret, previews speech, and submits voice keys to server without browser storage', async () => {
    const savedBodies: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/settings/v1/credentials/voice') && init?.method === 'PUT') {
        savedBodies.push(JSON.parse(String(init.body ?? '{}')))
        return new Response(JSON.stringify({
          credential: {
            configured: true,
            keyPreview: '****test',
            workspace: null,
            updatedAt: '2026-12-08T01:00:00.000Z',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/api/settings/v1/credentials')) {
        return new Response(JSON.stringify({
          llm: {
            'openai-compatible': { provider: 'openai-compatible', configured: false, keyPreview: null, baseUrl: null, updatedAt: null },
            anthropic: { provider: 'anthropic', configured: false, keyPreview: null, baseUrl: null, updatedAt: null },
            gemini: { provider: 'gemini', configured: false, keyPreview: null, baseUrl: null, updatedAt: null },
          },
          voice: {
            configured: savedBodies.length > 0,
            keyPreview: savedBodies.length > 0 ? '****test' : null,
            workspace: null,
            updatedAt: savedBodies.length > 0 ? '2026-12-08T01:00:00.000Z' : null,
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/api/assembly/v1/capabilities')) {
        return new Response(JSON.stringify(buildAllowedCapabilities()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({
        sttProvider: 'web-speech',
        ttsProvider: 'web-speech',
        sttAvailable: false,
        ttsAvailable: false,
        browserFallbackAllowed: true,
        ttsOptions: [],
        serverTokenConfigured: false,
        defaultVoice: null,
        sampleRate: 16000,
        voices: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    renderWithQuery(<VoiceSettingsCard locale="zh-CN" />)
    const tokenInput = screen.getByLabelText(/阿里云百炼 API Key/i)
    expect(tokenInput.hasAttribute('data-agent-secret')).toBe(true)
    expect(tokenInput.hasAttribute('data-agent-hidden')).toBe(true)
    expect(screen.getByTestId('voice-credential-form').hasAttribute('data-agent-hidden')).toBe(true)
    const saveBtn = screen.getByTestId('voice-save-credential-btn')
    expect(saveBtn.hasAttribute('data-agent-hidden')).toBe(true)
    expect(saveBtn.hasAttribute('data-agent-confirm')).toBe(true)
    const snapshot = createAgent().snapshot()
    expect(
      snapshot.some(entry => entry.label?.includes('加密保存到服务端') === true || entry.label?.includes('清除密钥') === true),
    ).toBe(false)

    // Without token configured, preview falls back cleanly to browser Web Speech synthesis
    fireEvent.click(screen.getByTestId('voice-test-tts-btn'))
    expect(spokenUtterances.length).toBeGreaterThanOrEqual(1)

    // Typing and submitting sends key to server credential store and never writes to localStorage
    fireEvent.change(tokenInput, { target: { value: 'sk-local-voice-test' } })
    expect(window.localStorage.getItem('clinmesh.voice-settings:v1') ?? '').not.toContain('sk-local-voice-test')
    fireEvent.click(saveBtn)
    await waitFor(() => expect(savedBodies).toEqual([{ apiKey: 'sk-local-voice-test' }]))
    expect(await screen.findByText(/百炼 API Key 已加密写入服务端独立凭据文件/)).toBeTruthy()
    const deleteBtn = await screen.findByTestId('voice-delete-credential-btn')
    expect(deleteBtn.hasAttribute('data-agent-hidden')).toBe(true)
    expect(deleteBtn.hasAttribute('data-agent-confirm')).toBe(true)
    expect(window.localStorage.getItem('clinmesh.voice-settings:v1') ?? '').not.toContain('sk-local-voice-test')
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
        voiceScopeKey="composer-test"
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
    const queryClient = createVoiceTestQueryClient()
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
            needsVoiceConfig
            onDismissError={vi.fn()}
            onStop={vi.fn()}
            zh
          />
          <ConsultationVoiceBar
            capture={useVoiceCapture({ sttProvider: 'web-speech', locale: 'zh-CN', resetKey: 'case-spa-link', onFinal: vi.fn() })}
            disabled={false}
            isSpeaking={false}
            locale="zh-CN"
            onInterruptSpeech={vi.fn()}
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
