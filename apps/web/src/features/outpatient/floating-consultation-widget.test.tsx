// @vitest-environment jsdom
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { markModuleDisabled, resetRuntimeDisabledModules } from '../../shell/module-availability.ts'
import { documentQualityFetch, openRoleConsultationWindow } from '../../shell/role-workspaces.fixture.ts'
import { runSignOutCleanups } from '../../shell/sign-out-cleanup.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { DEFAULT_VOICE_SETTINGS, writeVoiceSettings } from '../voice/voice-settings-storage.ts'
import {
  clampFloatingConsultationRect,
  computeFloatingConsultationSnapRect,
  CONSULTATION_PIP_PREFS_STORAGE_KEY,
  readConsultationPipPreferences,
  resetConsultationPipPreferences,
  resetFloatingConsultationView,
  resolveFloatingConsultationSize,
  setConsultationDefaultSnap,
  setConsultationPeekOpacityPct,
} from './floating-consultation-store.ts'
import { FloatingConsultationWidget } from './floating-consultation-widget.tsx'

const clients: QueryClient[] = []
let voicePolicyDisabled = false
const spokenUtterances: MockSpeechSynthesisUtterance[] = []
const cancelSpeech = vi.fn()

class MockSpeechSynthesisUtterance {
  lang = 'zh-CN'
  rate = 1
  onend: (() => void) | null = null
  onerror: ((event: { error: string }) => void) | null = null
  constructor(public text: string) {}
}

class MockSpeechRecognition {
  static latest: MockSpeechRecognition | null = null
  onstart: (() => void) | null = null
  onend: (() => void) | null = null
  onresult: ((event: { resultIndex: number; results: Array<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null = null
  constructor() { MockSpeechRecognition.latest = this }
  start() { this.onstart?.() }
  stop() { this.onend?.() }
  abort = vi.fn()
  emitFinal(transcript: string) {
    this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript } }] })
  }
}

function renderWidget(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  return { ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>), client }
}

function makeConsultation(turnCount = 4): NonNullable<DoctorCaseDetail['consultation']> {
  const turns: NonNullable<DoctorCaseDetail['consultation']>['turns'] = []
  for (let index = 0; index < turnCount; index += 1) {
    const isDoctor = index % 2 === 0
    turns.push({
      actorId: isDoctor ? 'doc-1' : 'pat-1',
      id: `turn-${index + 1}`,
      kind: 'text',
      messageText: isDoctor ? `医生追问 ${index + 1}` : `患者回复内容 ${index + 1}`,
      personaRevision: isDoctor ? null : 1,
      practitionerId: isDoctor ? 'prac-1' : null,
      recordedAt: `2026-08-24T09:0${index}:00+08:00`,
      reportReference: null,
      sequence: index + 1,
      source: isDoctor ? 'doctor-typed' : 'patient-agent',
      speaker: isDoctor ? 'doctor' : 'patient',
    })
  }
  return { turns, version: turnCount + 1 }
}

beforeEach(() => {
  localStorage.clear()
  resetRuntimeDisabledModules()
  voicePolicyDisabled = false
  spokenUtterances.length = 0
  cancelSpeech.mockReset()
  MockSpeechRecognition.latest = null
  writeVoiceSettings(DEFAULT_VOICE_SETTINGS)
  vi.stubGlobal('SpeechSynthesisUtterance', MockSpeechSynthesisUtterance)
  vi.stubGlobal('speechSynthesis', {
    speak: (utterance: MockSpeechSynthesisUtterance) => spokenUtterances.push(utterance),
    cancel: cancelSpeech,
  })
  resetFloatingConsultationView()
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
        policyDisabled: voicePolicyDisabled,
        defaultVoice: null,
        sampleRate: 16_000,
        voices: [],
      })
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 })
  }))
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  resetRuntimeDisabledModules()
  localStorage.clear()
  resetFloatingConsultationView()
  for (const client of clients.splice(0)) client.clear()
  vi.unstubAllGlobals()
})

describe('floating-consultation-store 几何约束', () => {
  it('桌面端按贴边预设计算位置并严格钳位在视口内', () => {
    const viewport = { width: 1280, height: 800 }
    const size = resolveFloatingConsultationSize({ w: 400, h: 468 }, false, viewport)
    expect(size).toEqual({ w: 400, h: 468 })
    const left = computeFloatingConsultationSnapRect('left-bottom', size, viewport)
    const mid = computeFloatingConsultationSnapRect('mid-bottom', size, viewport)
    const right = computeFloatingConsultationSnapRect('right-bottom', size, viewport)
    expect(left.x).toBe(64)
    expect(mid.x).toBeGreaterThan(left.x)
    expect(right.x).toBeGreaterThan(mid.x)
    expect(right.x + right.w).toBeLessThanOrEqual(viewport.width - 8)
    expect(left.y + left.h).toBeLessThanOrEqual(viewport.height - 16)

    const clamped = clampFloatingConsultationRect({ x: -120, y: 10, w: 999, h: 999 }, viewport)
    expect(clamped.x).toBe(8)
    expect(clamped.y).toBe(52)
    expect(clamped.w).toBe(640)
    expect(clamped.h).toBe(720)
  })

  it('窄屏视口自动占满安全宽度不溢出', () => {
    const viewport = { width: 390, height: 844 }
    const size = resolveFloatingConsultationSize({ w: 400, h: 468 }, false, viewport)
    expect(size.w).toBe(374)
    const snapped = computeFloatingConsultationSnapRect('left-bottom', size, viewport)
    expect(snapped.x).toBe(8)
    expect(snapped.x + snapped.w).toBeLessThanOrEqual(viewport.width - 8)
  })
})

describe('FloatingConsultationWidget C1 收起态与 C2 悬浮展开态', () => {
  const messages = getWorkspaceMessages('zh-CN')

  async function renderSpeakingWidget() {
    vi.stubGlobal('SpeechRecognition', MockSpeechRecognition)
    const onAsk = vi.fn()
    const { client } = renderWidget(
      <FloatingConsultationWidget
        action={{ error: null, onAsk, onRetry: vi.fn(), pending: false }}
        caseId="voice-case" consultation={makeConsultation(0)} documentUpdateCount={0}
        locale="zh-CN" messages={messages} onOpenRecord={vi.fn()} patientName="合成患者" readOnly={false}
      />,
    )
    await waitFor(() => expect(client.getQueryState(['voice-config', '', true])?.status).toBe('success'))
    return onAsk
  }

  it('胶囊开始的听写在展开和返回时共享实时文本，收起后仍由同一识别流提交一次', async () => {
    const onAsk = await renderSpeakingWidget()
    fireEvent.click(screen.getByRole('button', { name: '开始诊室语音听写' }))
    const stream = MockSpeechRecognition.latest!
    act(() => stream.onresult?.({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: '医生实时口述' } }] }))
    fireEvent.click(screen.getByRole('button', { name: '展开问诊记录' }))
    expect((await screen.findByTestId('voice-continuous-btn')).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('voice-live-status').textContent).toContain('医生实时口述')
    fireEvent.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    expect(screen.getByRole('region', { name: '诊室问诊收起胶囊条' }).textContent).toContain('医生实时口述')
    expect(stream.abort).not.toHaveBeenCalled()
    act(() => stream.emitFinal('医生定稿'))
    fireEvent.click(screen.getByRole('button', { name: '停止诊室语音听写' }))
    expect(onAsk).toHaveBeenCalledExactlyOnceWith('医生定稿')
    expect(stream.abort).toHaveBeenCalledOnce()
  })

  it('胶囊触控取消或空格键按压中失焦均不启动持续收音', async () => {
    await renderSpeakingWidget()
    const button = screen.getByRole('button', { name: '开始诊室语音听写' })
    vi.useFakeTimers()
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 })
    fireEvent.pointerCancel(button, { pointerId: 1 })
    fireEvent.keyDown(button, { key: ' ' })
    fireEvent.blur(button)
    act(() => vi.advanceTimersByTime(600))
    expect(MockSpeechRecognition.latest).toBeNull()
    expect(button.getAttribute('aria-pressed')).toBe('false')
  })

  it.each(['胶囊', '浮窗'])('%s 语音键长按按总时长发送，上滑取消且松开不触发持续收音', async view => {
    const onAsk = await renderSpeakingWidget()
    if (view === '浮窗') fireEvent.click(screen.getByRole('button', { name: '展开问诊记录' }))
    const button = view === '胶囊' ? screen.getByRole('button', { name: '开始诊室语音听写' })
      : await screen.findByTestId('voice-continuous-btn')
    vi.useFakeTimers()
    for (const cancel of [true, false]) {
      const down = { button: 0, pointerId: 1, clientY: 120 }
      fireEvent.pointerDown(button, down)
      act(() => vi.advanceTimersByTime(600))
      expect(button.getAttribute('aria-pressed')).toBe('true')
      act(() => MockSpeechRecognition.latest!.emitFinal(cancel ? '放弃' : '保留'))
      expect(onAsk).not.toHaveBeenCalled()
      fireEvent.pointerUp(button, { ...down, clientY: cancel ? 50 : 120 })
      fireEvent.click(button)
      expect(button.getAttribute('aria-pressed')).toBe('false')
    }
    expect(onAsk).toHaveBeenCalledExactlyOnceWith('保留')
  })

  it.each(['collapsed', 'expanded'] as const)('从 %s 状态切换患者取消采集并丢弃旧尾句及迟到回调', async view => {
    vi.stubGlobal('SpeechRecognition', MockSpeechRecognition)
    const onAsk = vi.fn()
    const props = {
      action: { error: null, onAsk, onRetry: vi.fn(), pending: false },
      consultation: makeConsultation(0), documentUpdateCount: 0, locale: 'zh-CN' as const,
      messages: getWorkspaceMessages('zh-CN'), onOpenRecord: vi.fn(), patientName: '合成甲', readOnly: false,
    }
    const { client, rerender } = renderWidget(<FloatingConsultationWidget {...props} caseId="case-a" />)
    if (view === 'expanded') fireEvent.click(screen.getByRole('button', { name: '展开问诊记录' }))
    await waitFor(() => expect(client.getQueryState(['voice-config', '', true])?.status).toBe('success'))
    fireEvent.click(view === 'expanded' ? await screen.findByTestId('voice-continuous-btn') : screen.getByRole('button', { name: '开始诊室语音听写' }))
    const recognition = MockSpeechRecognition.latest!
    expect(recognition).toBeTruthy()
    act(() => recognition.onresult?.({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: '甲患者未定稿' } }] }))
    const lateResult = recognition.onresult
    const lateEnd = recognition.onend
    rerender(<QueryClientProvider client={client}><FloatingConsultationWidget {...props} caseId="case-b" patientName="合成乙" /></QueryClientProvider>)
    expect(recognition.abort).toHaveBeenCalledOnce()
    act(() => {
      lateResult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: '甲患者迟到定稿' } }] })
      lateEnd?.()
    })
    expect(onAsk).not.toHaveBeenCalled()
    expect(screen.queryByText('甲患者未定稿')).toBeNull()
    expect(screen.queryByText('甲患者迟到定稿')).toBeNull()
  })

  it.each(['collapsed', 'expanded'] as const)('从 %s 状态提问后收起等待回复仍自动朗读，切换展示不打断或重复朗读', async initialView => {
    vi.stubGlobal('SpeechRecognition', MockSpeechRecognition)
    const onAsk = vi.fn()
    const user = userEvent.setup()
    const props = {
      action: { error: null, onAsk, onRetry: vi.fn(), pending: false },
      caseId: 'auto-play-case',
      documentUpdateCount: 0,
      locale: 'zh-CN' as const,
      messages,
      onOpenRecord: vi.fn(),
      patientName: '合成患者',
      readOnly: false,
    }
    const { client, rerender, unmount } = renderWidget(
      <FloatingConsultationWidget {...props} consultation={makeConsultation(2)} />,
    )
    await waitFor(() => expect(client.isFetching()).toBe(0))
    expect(spokenUtterances).toHaveLength(0)

    if (initialView === 'expanded') {
      await openRoleConsultationWindow(user)
      await user.type(screen.getByRole('textbox', { name: '向患者提问' }), '医生追问 3')
      await user.click(screen.getByRole('button', { name: '向患者提问' }))
    } else {
      await user.click(screen.getByRole('button', { name: '开始诊室语音听写' }))
      act(() => MockSpeechRecognition.latest?.emitFinal('医生追问 3'))
    }
    expect(onAsk).toHaveBeenCalledExactlyOnceWith('医生追问 3')
    const updateConsultation = (count: number, pending = false) => rerender(
      <QueryClientProvider client={client}>
        <FloatingConsultationWidget {...props} action={{ ...props.action, pending }} consultation={makeConsultation(count)} />
      </QueryClientProvider>,
    )
    updateConsultation(3, true)
    expect(spokenUtterances).toHaveLength(0)
    if (initialView === 'expanded') await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    updateConsultation(4)
    expect(spokenUtterances.map(utterance => utterance.text)).toEqual(['患者回复内容 4'])

    const cancellations = cancelSpeech.mock.calls.length
    await openRoleConsultationWindow(user)
    expect(screen.getByRole('button', { name: '停止朗读第 4 条患者回复' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    await openRoleConsultationWindow(user)
    expect(cancelSpeech).toHaveBeenCalledTimes(cancellations)
    expect(spokenUtterances).toHaveLength(1)

    act(() => spokenUtterances[0]?.onend?.())
    await waitFor(() => expect(screen.getByRole('button', { name: '朗读第 4 条患者回复' })).toBeTruthy())
    await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    await openRoleConsultationWindow(user)
    expect(spokenUtterances).toHaveLength(1)
    updateConsultation(6)
    expect(spokenUtterances.map(utterance => utterance.text)).toEqual(['患者回复内容 4', '患者回复内容 6'])
    await user.click(screen.getByRole('button', { name: '停止朗读第 6 条患者回复' }))
    expect(cancelSpeech).toHaveBeenCalledTimes(cancellations + 2)
    await user.click(screen.getByRole('button', { name: '朗读第 2 条患者回复' }))
    expect(spokenUtterances.at(-1)?.text).toBe('患者回复内容 2')
    const beforeUnmount = cancelSpeech.mock.calls.length
    unmount()
    expect(cancelSpeech).toHaveBeenCalledTimes(beforeUnmount + 1)
  })

  it.each(['auto-play', 'module', 'policy', 'read-only'] as const)('%s 关闭朗读时，收起与展开均不朗读新轮次或补播历史', async disabledBy => {
    if (disabledBy === 'module') markModuleDisabled('voice')
    if (disabledBy === 'policy') voicePolicyDisabled = true
    if (disabledBy === 'auto-play') writeVoiceSettings({ ...DEFAULT_VOICE_SETTINGS, autoSpeakPatient: false })
    const user = userEvent.setup()
    const props = {
      action: { error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false },
      caseId: 'muted-auto-play-case',
      documentUpdateCount: 0,
      locale: 'zh-CN' as const,
      messages,
      onOpenRecord: vi.fn(),
      patientName: '合成患者',
      readOnly: disabledBy === 'read-only',
    }
    const { client, rerender } = renderWidget(
      <FloatingConsultationWidget {...props} consultation={makeConsultation(2)} />,
    )
    await waitFor(() => expect(client.isFetching()).toBe(0))
    const updateConsultation = (count: number) => rerender(
      <QueryClientProvider client={client}>
        <FloatingConsultationWidget {...props} consultation={makeConsultation(count)} />
      </QueryClientProvider>,
    )
    updateConsultation(4)
    await openRoleConsultationWindow(user)
    updateConsultation(6)
    await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    await openRoleConsultationWindow(user)
    expect(spokenUtterances).toHaveLength(0)
    if (disabledBy === 'auto-play') {
      act(() => writeVoiceSettings(DEFAULT_VOICE_SETTINGS))
      expect(spokenUtterances).toHaveLength(0)
      updateConsultation(8)
      expect(spokenUtterances.map(utterance => utterance.text)).toEqual(['患者回复内容 8'])
    }
    if (disabledBy === 'module') {
      expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('/api/voice/'))).toBe(false)
    }
  })

  it('收起时切换病例停止旧播放，将目标病例现有轮次视为历史，继续朗读其新轮次', async () => {
    const props = {
      action: { error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false },
      documentUpdateCount: 0,
      locale: 'zh-CN' as const,
      messages,
      onOpenRecord: vi.fn(),
      patientName: '合成患者',
      readOnly: false,
    }
    const { client, rerender } = renderWidget(
      <FloatingConsultationWidget {...props} caseId="case-a" consultation={makeConsultation(2)} />,
    )
    await waitFor(() => expect(client.isFetching()).toBe(0))
    const updateCase = (caseId: string, count: number) => rerender(
      <QueryClientProvider client={client}>
        <FloatingConsultationWidget {...props} caseId={caseId} consultation={makeConsultation(count)} />
      </QueryClientProvider>,
    )
    updateCase('case-a', 4)
    expect(spokenUtterances).toHaveLength(1)
    const beforeSwitch = cancelSpeech.mock.calls.length
    updateCase('case-b', 2)
    expect(cancelSpeech).toHaveBeenCalledTimes(beforeSwitch + 1)
    expect(spokenUtterances).toHaveLength(1)
    updateCase('case-b', 4)
    expect(spokenUtterances).toHaveLength(2)
    updateCase('case-a', 6)
    expect(spokenUtterances).toHaveLength(2)
    updateCase('case-a', 8)
    expect(spokenUtterances.at(-1)?.text).toBe('患者回复内容 8')
    expect(spokenUtterances).toHaveLength(3)
  })

  it.each(['module', 'policy'] as const)('收起播放期间 %s 被关闭立即停止，后续轮次与展开均不启动朗读', async disabledBy => {
    const user = userEvent.setup()
    const props = {
      action: { error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false },
      caseId: 'disable-active-playback-case',
      documentUpdateCount: 0,
      locale: 'zh-CN' as const,
      messages,
      onOpenRecord: vi.fn(),
      patientName: '合成患者',
      readOnly: false,
    }
    const { client, rerender } = renderWidget(
      <FloatingConsultationWidget {...props} consultation={makeConsultation(2)} />,
    )
    await waitFor(() => expect(client.isFetching()).toBe(0))
    const updateConsultation = (count: number) => rerender(
      <QueryClientProvider client={client}>
        <FloatingConsultationWidget {...props} consultation={makeConsultation(count)} />
      </QueryClientProvider>,
    )
    updateConsultation(4)
    expect(spokenUtterances).toHaveLength(1)
    const beforeDisable = cancelSpeech.mock.calls.length
    if (disabledBy === 'module') act(() => markModuleDisabled('voice'))
    else {
      voicePolicyDisabled = true
      await act(async () => { await client.invalidateQueries({ queryKey: ['voice-config'] }) })
    }
    await waitFor(() => expect(cancelSpeech).toHaveBeenCalledTimes(beforeDisable + 1))
    updateConsultation(6)
    await openRoleConsultationWindow(user)
    expect(screen.queryByRole('button', { name: '停止朗读第 4 条患者回复' })).toBeNull()
    updateConsultation(8)
    expect(spokenUtterances).toHaveLength(1)
  })

  it('收起状态开始听写会打断同一实例正在朗读的患者回复', async () => {
    vi.stubGlobal('SpeechRecognition', MockSpeechRecognition)
    const user = userEvent.setup()
    const props = {
      action: { error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false },
      caseId: 'collapsed-barge-in-case',
      documentUpdateCount: 0,
      locale: 'zh-CN' as const,
      messages,
      onOpenRecord: vi.fn(),
      patientName: '合成患者',
      readOnly: false,
    }
    const { client, rerender } = renderWidget(
      <FloatingConsultationWidget {...props} consultation={makeConsultation(2)} />,
    )
    await waitFor(() => expect(client.isFetching()).toBe(0))
    rerender(
      <QueryClientProvider client={client}>
        <FloatingConsultationWidget {...props} consultation={makeConsultation(4)} />
      </QueryClientProvider>,
    )
    expect(spokenUtterances).toHaveLength(1)
    const beforeCapture = cancelSpeech.mock.calls.length
    await user.click(screen.getByRole('button', { name: '开始诊室语音听写' }))
    expect(cancelSpeech.mock.calls.length).toBeGreaterThan(beforeCapture)
    await openRoleConsultationWindow(user)
    expect(screen.queryByRole('button', { name: '停止朗读第 4 条患者回复' })).toBeNull()
    expect(spokenUtterances).toHaveLength(1)
  })

  it.each(['module', 'policy'] as const)('语音被 %s 禁用时，C1/C2 保留文字问诊且不启动语音', async disabledBy => {
    if (disabledBy === 'module') markModuleDisabled('voice')
    else voicePolicyDisabled = true
    const recognition = vi.fn()
    vi.stubGlobal('SpeechRecognition', recognition)
    const onAsk = vi.fn()
    const user = userEvent.setup()
    renderWidget(
      <FloatingConsultationWidget
        action={{ error: null, onAsk, onRetry: vi.fn(), pending: false }}
        caseId="disabled-voice-case"
        consultation={makeConsultation(0)}
        documentUpdateCount={0}
        locale="zh-CN"
        messages={messages}
        onOpenRecord={vi.fn()}
        patientName="陈志远"
        readOnly={false}
      />,
    )
    if (disabledBy === 'module') {
      expect(screen.queryByRole('button', { name: '开始诊室语音听写' })).toBeNull()
      expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('/api/voice/config'))).toBe(false)
    } else {
      await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('/api/voice/config'))).toBe(true))
      const voiceButton = screen.getByRole('button', { name: '开始诊室语音听写' })
      expect(voiceButton).toHaveProperty('disabled', true)
      await user.click(voiceButton)
    }
    await openRoleConsultationWindow(user)
    if (disabledBy === 'module') expect(screen.queryByTestId('voice-continuous-btn')).toBeNull()
    else expect(screen.getByTestId('voice-continuous-btn')).toHaveProperty('disabled', true)
    await user.type(screen.getByRole('textbox', { name: '向患者提问' }), '头晕多久了？')
    await user.click(screen.getByRole('button', { name: '向患者提问' }))
    expect(onAsk).toHaveBeenCalledWith('头晕多久了？')
    expect(recognition).not.toHaveBeenCalled()
  })

  it('默认渲染 C1 底部语音胶囊条，展开进入 C2 悬浮窗并可一键收起回胶囊条', async () => {
    const user = userEvent.setup()
    const onOpenRecord = vi.fn()
    renderWidget(
      <FloatingConsultationWidget
        action={{ error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false }}
        caseId="case-1"
        consultation={makeConsultation(4)}
        documentUpdateCount={2}
        locale="zh-CN"
        messages={messages}
        onOpenRecord={onOpenRecord}
        patientName="陈志远"
        readOnly={false}
      />,
    )

    // C1 collapsed pill
    const pill = screen.getByRole('region', { name: '诊室问诊收起胶囊条' })
    expect(pill.textContent).toContain('诊室问诊 · 陈志远')
    expect(pill.textContent).toContain('患者回复内容 4')
    expect(screen.queryByRole('complementary', { name: '诊室问诊悬浮窗' })).toBeNull()

    await user.click(screen.getByRole('button', { name: '查看 2 项自动病历更新' }))
    expect(onOpenRecord).toHaveBeenCalledTimes(1)

    // Expand to C2 floating window
    await openRoleConsultationWindow(user)
    expect(screen.queryByRole('region', { name: '诊室问诊收起胶囊条' })).toBeNull()
    const pip = screen.getByRole('complementary', { name: '诊室问诊悬浮窗' })
    expect(pip.textContent).toContain('诊室问诊 · 陈志远')
    expect(screen.getByRole('region', { name: '问诊记录' })).toBeTruthy()
    expect(screen.getByText('患者回复内容 4')).toBeTruthy()

    // Collapse back to C1 pill
    await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    expect(screen.queryByRole('complementary', { name: '诊室问诊悬浮窗' })).toBeNull()
    expect(screen.getByRole('region', { name: '诊室问诊收起胶囊条' })).toBeTruthy()
  })

  it('单行顶栏与窗口控制副栏：支持贴边/精简/轻透、放大/还原协同、拖拽／缩放、模式切换与助手代问开关', async () => {
    const user = userEvent.setup()
    const participate = vi.fn(async () => {})
    let grantEnabled = false
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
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
          policyDisabled: voicePolicyDisabled,
          defaultVoice: null,
          sampleRate: 16_000,
          voices: [],
        })
      }
      if (url.includes('/api/agents/consultation/enc-1/grant')) {
        if (init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as { enabled: boolean }
          grantEnabled = parsed.enabled
        }
        return Response.json({ available: true, enabled: grantEnabled })
      }
      return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 })
    }))
    renderWidget(
      <FloatingConsultationWidget
        action={{ error: null, onAsk: vi.fn(), onRetry: vi.fn(), participate, pending: false }}
        caseId="case-1"
        consultation={makeConsultation(4)}
        documentUpdateCount={0}
        grantTarget={{ encounterId: 'enc-1', scope: 'scope-1' }}
        locale="zh-CN"
        messages={messages}
        onOpenRecord={vi.fn()}
        patientName="陈志远"
        readOnly={false}
      />,
    )

    await openRoleConsultationWindow(user)
    const pip = screen.getByRole('complementary', { name: '诊室问诊悬浮窗' })
    const dragHeader = pip.querySelector('[data-consultation-pip-drag]') as HTMLElement
    const subbar = pip.querySelector('[data-consultation-pip-subbar]') as HTMLElement
    const modeBar = pip.querySelector('[data-consultation-pip-mode-bar]') as HTMLElement

    // 顶栏保持简洁单行，仅承接标题/状态与右上角放大/收起；模式切换与助手代问开关位于独立模式条而非顶栏
    expect(dragHeader.querySelector('[data-consultation-pip-maximize]')).not.toBeNull()
    expect(dragHeader.querySelector('[data-consultation-pip-collapse]')).not.toBeNull()
    expect(dragHeader.textContent).not.toContain('真人面对面')
    expect(dragHeader.textContent).not.toContain('允许助手直接提问')
    expect(subbar).not.toBeNull()
    expect(modeBar).not.toBeNull()
    const grantSwitch = await screen.findByRole('switch', { name: '允许助手直接提问' })
    expect(modeBar.contains(grantSwitch)).toBe(true)
    expect(grantSwitch.getAttribute('aria-checked')).toBe('false')
    await user.click(grantSwitch)
    await waitFor(() => expect(grantSwitch.getAttribute('aria-checked')).toBe('true'))
    expect(screen.queryByText(/患者同意本次上传百炼并转写/)).toBeNull()

    // 副栏贴边吸附（右下 -> 中下 -> 左下）
    await user.click(screen.getByRole('button', { name: '右下' }))
    expect(pip.getAttribute('data-consultation-pip-snap')).toBe('right-bottom')
    await user.click(screen.getByRole('button', { name: '中下' }))
    expect(pip.getAttribute('data-consultation-pip-snap')).toBe('mid-bottom')
    await user.click(screen.getByRole('button', { name: '左下' }))
    expect(pip.getAttribute('data-consultation-pip-snap')).toBe('left-bottom')

    // 副栏精简模式与轻透穿看切换
    await user.click(screen.getByRole('button', { name: '精简' }))
    expect(pip.getAttribute('data-consultation-pip-compact')).toBe('true')
    await user.click(screen.getByRole('button', { name: '轻透' }))
    expect(pip.getAttribute('data-consultation-pip-peek')).toBe('true')
    expect(pip.className).toContain('clinmesh-consultation-pip-peek')
    await user.click(screen.getByRole('button', { name: '轻透' }))
    expect(pip.getAttribute('data-consultation-pip-peek')).toBe('false')

    // 放大 / 还原与精简、贴边协同：精简态点击放大自动退出精简；放大态点击贴边自动还原并吸附
    expect(pip.getAttribute('data-consultation-pip-maximized')).toBe('false')
    await user.click(screen.getByRole('button', { name: '放大问诊悬浮窗' }))
    expect(pip.getAttribute('data-consultation-pip-maximized')).toBe('true')
    expect(pip.getAttribute('data-consultation-pip-compact')).toBe('false')
    await user.click(screen.getByRole('button', { name: '右下' }))
    expect(pip.getAttribute('data-consultation-pip-maximized')).toBe('false')
    expect(pip.getAttribute('data-consultation-pip-snap')).toBe('right-bottom')

    // 放大后再还原
    await user.click(screen.getByRole('button', { name: '放大问诊悬浮窗' }))
    expect(pip.getAttribute('data-consultation-pip-maximized')).toBe('true')
    await user.click(screen.getByRole('button', { name: '还原问诊悬浮窗' }))
    expect(pip.getAttribute('data-consultation-pip-maximized')).toBe('false')

    // 拖拽标题栏进入 custom 位置
    fireEvent.pointerDown(dragHeader, { button: 0, clientX: 200, clientY: 300 })
    fireEvent.pointerMove(window, { clientX: 260, clientY: 260 })
    fireEvent.pointerUp(window)
    expect(pip.getAttribute('data-consultation-pip-snap')).toBe('custom')

    // 拖动右下角缩放自动退出精简模式
    await user.click(screen.getByRole('button', { name: '精简' }))
    expect(pip.getAttribute('data-consultation-pip-compact')).toBe('true')
    const resizeHandle = pip.querySelector('[data-consultation-pip-resize]') as HTMLElement
    fireEvent.pointerDown(resizeHandle, { button: 0, clientX: 500, clientY: 500 })
    fireEvent.pointerMove(window, { clientX: 580, clientY: 560 })
    fireEvent.pointerUp(window)
    expect(pip.getAttribute('data-consultation-pip-compact')).toBe('false')

    // 独立模式条切换「真人面对面」并走确认
    await user.click(screen.getByRole('button', { name: '真人面对面' }))
    await user.click(screen.getByRole('button', { name: '确认切换' }))
    expect(participate).toHaveBeenCalledWith('face-to-face', 5, undefined)
  })

  it('无模式切换与只读态不渲染冗余模式条；收起胶囊朗读中展示状态并支持一键打断', async () => {
    const user = userEvent.setup()
    const props = {
      action: { error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false },
      caseId: 'case-pill-stop-speech',
      documentUpdateCount: 0,
      locale: 'zh-CN' as const,
      messages,
      onOpenRecord: vi.fn(),
      patientName: '陈志远',
      readOnly: false,
    }
    const { client, rerender } = renderWidget(
      <FloatingConsultationWidget {...props} consultation={makeConsultation(2)} />,
    )
    await waitFor(() => expect(client.isFetching()).toBe(0))

    // 新患者回复到达触发自动朗读：收起胶囊展示「正在朗读患者回复…」与「打断」按钮
    rerender(
      <QueryClientProvider client={client}>
        <FloatingConsultationWidget {...props} consultation={makeConsultation(4)} />
      </QueryClientProvider>,
    )
    expect(spokenUtterances).toHaveLength(1)
    const pill = screen.getByRole('region', { name: '诊室问诊收起胶囊条' })
    expect(pill.textContent).toContain('正在朗读患者回复…')
    const stopSpeechBtn = screen.getByRole('button', { name: '停止当前患者朗读' })
    expect(stopSpeechBtn.getAttribute('data-consultation-pill-stop-speech')).toBe('')
    const cancelCount = cancelSpeech.mock.calls.length
    await user.click(stopSpeechBtn)
    expect(cancelSpeech).toHaveBeenCalledTimes(cancelCount + 1)
    expect(screen.queryByRole('button', { name: '停止当前患者朗读' })).toBeNull()

    // 展开且未提供 participate/grantTarget 时，不渲染模式条
    await openRoleConsultationWindow(user)
    const pip = screen.getByRole('complementary', { name: '诊室问诊悬浮窗' })
    expect(pip.querySelector('[data-consultation-pip-mode-bar]')).toBeNull()

    // 只读态即使传入 participate 与 grantTarget，也不渲染模式条
    rerender(
      <QueryClientProvider client={client}>
        <FloatingConsultationWidget
          {...props}
          action={{ ...props.action, participate: vi.fn(async () => {}) }}
          consultation={makeConsultation(4)}
          grantTarget={{ encounterId: 'enc-ro', scope: 'scope-ro' }}
          readOnly={true}
        />
      </QueryClientProvider>,
    )
    expect(screen.getByRole('complementary', { name: '诊室问诊悬浮窗' }).querySelector('[data-consultation-pip-mode-bar]')).toBeNull()
  })

  it('收起胶囊完整展示暂停收音、长按说话与上滑取消多态提示并支持点击恢复', async () => {
    await renderSpeakingWidget()
    const pill = screen.getByRole('region', { name: '诊室问诊收起胶囊条' })
    expect(pill.textContent).toContain('点击开启持续录音，长按可临时说话')

    // 长按与上滑取消提示
    vi.useFakeTimers()
    const voiceBtn = screen.getByRole('button', { name: '开始诊室语音听写' })
    fireEvent.pointerDown(voiceBtn, { button: 0, pointerId: 1, clientY: 160 })
    act(() => vi.advanceTimersByTime(320))
    expect(pill.textContent).toContain('请说话，松开发送（上滑取消）…')
    expect(screen.getByRole('button', { name: '松开发送诊室语音' }).textContent).toContain('松开发送')
    fireEvent.pointerMove(voiceBtn, { pointerId: 1, clientY: 90 })
    expect(pill.textContent).toContain('松开即可取消本次语音发送')
    expect(voiceBtn.textContent).toContain('松开取消')
    fireEvent.pointerUp(voiceBtn, { button: 0, pointerId: 1, clientY: 90 })
    vi.useRealTimers()

    // 展开后点击暂停收音，收起回胶囊应展示暂停态文案并支持点击一键恢复
    const user = userEvent.setup()
    await openRoleConsultationWindow(user)
    await user.click(await screen.findByTestId('voice-pause-btn'))
    await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    const pausedPill = screen.getByRole('region', { name: '诊室问诊收起胶囊条' })
    expect(pausedPill.textContent).toContain('已暂停收音 · 麦克风已关闭（点击右侧恢复）')
    const resumeBtn = screen.getByRole('button', { name: '恢复诊室语音收音' })
    expect(resumeBtn.getAttribute('data-voice-paused')).toBe('true')
    expect(resumeBtn.textContent).toContain('已暂停')
    await user.click(resumeBtn)
    expect(screen.getByRole('button', { name: '开始诊室语音听写' }).getAttribute('data-voice-paused')).toBe('false')
  })

  it('未发送草稿跨收起／展开保留，且不同病例间严格隔离', async () => {
    const user = userEvent.setup()
    const props = {
      action: { error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false },
      consultation: makeConsultation(2),
      documentUpdateCount: 0,
      locale: 'zh-CN' as const,
      messages,
      onOpenRecord: vi.fn(),
      readOnly: false,
    }
    const { rerender } = renderWidget(
      <FloatingConsultationWidget {...props} caseId="case-a" patientName="陈志远" />,
    )

    await openRoleConsultationWindow(user)
    const inputA = screen.getByRole('textbox', { name: '向患者提问' }) as HTMLTextAreaElement
    await user.type(inputA, '请问是否向左肩放射？')
    expect(inputA.value).toBe('请问是否向左肩放射？')

    // 收起再展开保留同一病例草稿
    await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    await openRoleConsultationWindow(user)
    expect((screen.getByRole('textbox', { name: '向患者提问' }) as HTMLTextAreaElement).value).toBe('请问是否向左肩放射？')

    // 切换患者 B 不串用草稿，切回患者 A 仍保留
    rerender(
      <QueryClientProvider client={clients.at(-1)!}>
        <FloatingConsultationWidget {...props} caseId="case-b" patientName="周明远" />
      </QueryClientProvider>,
    )
    expect(await screen.findByRole('textbox', { name: '向患者提问' })).toHaveProperty('value', '')

    rerender(
      <QueryClientProvider client={clients.at(-1)!}>
        <FloatingConsultationWidget {...props} caseId="case-a" patientName="陈志远" />
      </QueryClientProvider>,
    )
    expect(await screen.findByRole('textbox', { name: '向患者提问' })).toHaveProperty('value', '请问是否向左肩放射？')
  })

  it('登出清理后同一病例不恢复前一身份的草稿，外观偏好保留', async () => {
    const user = userEvent.setup()
    setConsultationPeekOpacityPct(42)
    renderWidget(
      <FloatingConsultationWidget
        action={{ error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false }}
        caseId="same-case-after-sign-out"
        consultation={makeConsultation(0)}
        documentUpdateCount={0}
        locale="zh-CN"
        messages={messages}
        onOpenRecord={vi.fn()}
        patientName="陈志远"
        readOnly={false}
      />,
    )
    await openRoleConsultationWindow(user)
    await user.type(screen.getByRole('textbox', { name: '向患者提问' }), '上一身份未发送的问题')
    act(() => runSignOutCleanups())
    expect(screen.queryByRole('textbox', { name: '向患者提问' })).toBeNull()
    await openRoleConsultationWindow(user)
    expect(screen.getByRole('textbox', { name: '向患者提问' })).toHaveProperty('value', '')
    expect(readConsultationPipPreferences().peekOpacityPct).toBe(42)
  })

  it('C1 收起胶囊录音中展示呼吸光圈状态与脉冲红点，停止后恢复常规态', async () => {
    class MockSpeechRecognition {
      lang = 'zh-CN'
      continuous = false
      interimResults = false
      onstart: (() => void) | null = null
      onresult: (() => void) | null = null
      onerror: (() => void) | null = null
      onend: (() => void) | null = null
      start() {
        this.onstart?.()
      }
      stop() {
        this.onend?.()
      }
      abort() {}
    }

    vi.stubGlobal('SpeechRecognition', MockSpeechRecognition)
    const user = userEvent.setup()
    const { client } = renderWidget(
      <FloatingConsultationWidget
        action={{ error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false }}
        caseId="case-rec-halo"
        consultation={makeConsultation(2)}
        documentUpdateCount={0}
        locale="zh-CN"
        messages={messages}
        onOpenRecord={vi.fn()}
        patientName="陈志远"
        readOnly={false}
      />,
    )

    const pill = screen.getByRole('region', { name: '诊室问诊收起胶囊条' })
    expect(pill.getAttribute('data-recording')).toBe('false')
    expect(pill.className).not.toContain('clinmesh-consultation-pill-recording')
    expect(pill.querySelector('[data-consultation-pill-recording-dot]')).toBeNull()

    await waitFor(() => expect(client.getQueryState(['voice-config', '', true])?.status).toBe('success'))
    await user.click(screen.getByRole('button', { name: '开始诊室语音听写' }))
    expect(pill.getAttribute('data-recording')).toBe('true')
    expect(pill.className).toContain('clinmesh-consultation-pill-recording')
    expect(pill.querySelector('[data-consultation-pill-recording-dot]')).not.toBeNull()
    expect(screen.getByRole('button', { name: '停止诊室语音听写' }).className).toContain('ring-info/30')

    await user.click(screen.getByRole('button', { name: '停止诊室语音听写' }))
    expect(pill.getAttribute('data-recording')).toBe('false')
    expect(pill.className).not.toContain('clinmesh-consultation-pill-recording')
    expect(pill.querySelector('[data-consultation-pill-recording-dot]')).toBeNull()
  })

  it('传入 pillContainer 时将 C1 胶囊内嵌渲染至底部操作栏宿主容器且不生成浮层包装', () => {
    const host = document.createElement('div')
    document.body.append(host)
    try {
      renderWidget(
        <FloatingConsultationWidget
          action={{ error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false }}
          caseId="case-inline-pill"
          consultation={makeConsultation(2)}
          documentUpdateCount={1}
          locale="zh-CN"
          messages={messages}
          onOpenRecord={vi.fn()}
          patientName="陈志远"
          pillContainer={host}
          readOnly={false}
        />,
      )
      const pill = host.querySelector('[data-consultation-pill]')
      expect(pill).not.toBeNull()
      expect(pill?.getAttribute('data-consultation-pill-placement')).toBe('action-bar')
      expect(document.querySelector('[data-consultation-pill-host]')).toBeNull()
    } finally {
      host.remove()
    }
  })

  it('默认贴边位置与轻透不透明度持久化至 localStorage 并实时生效于悬浮窗', async () => {
    const user = userEvent.setup()
    setConsultationDefaultSnap('right-bottom')
    setConsultationPeekOpacityPct(40)

    expect(readConsultationPipPreferences()).toEqual({
      version: 1,
      defaultSnap: 'right-bottom',
      peekOpacityPct: 40,
    })
    expect(localStorage.getItem(CONSULTATION_PIP_PREFS_STORAGE_KEY)).toContain('"defaultSnap":"right-bottom"')

    // 越界值被自动钳位至 15–85
    setConsultationPeekOpacityPct(5)
    expect(readConsultationPipPreferences().peekOpacityPct).toBe(15)
    setConsultationPeekOpacityPct(99)
    expect(readConsultationPipPreferences().peekOpacityPct).toBe(85)
    setConsultationPeekOpacityPct(35)

    // 模拟刷新重建 store 状态，确认仍读取持久化偏好
    resetFloatingConsultationView()
    renderWidget(
      <FloatingConsultationWidget
        action={{ error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false }}
        caseId="case-prefs"
        consultation={makeConsultation(2)}
        documentUpdateCount={0}
        locale="zh-CN"
        messages={messages}
        onOpenRecord={vi.fn()}
        patientName="陈志远"
        readOnly={false}
      />,
    )

    await openRoleConsultationWindow(user)
    const pip = screen.getByRole('complementary', { name: '诊室问诊悬浮窗' })
    expect(pip.getAttribute('data-consultation-pip-snap')).toBe('right-bottom')
    expect(pip.getAttribute('data-consultation-pip-peek-opacity')).toBe('35')
    expect(pip.style.getPropertyValue('--consultation-peek-opacity')).toBe('0.35')

    act(() => {
      resetConsultationPipPreferences()
    })
    expect(pip.getAttribute('data-consultation-pip-snap')).toBe('left-bottom')
    expect(pip.getAttribute('data-consultation-pip-peek-opacity')).toBe('25')
  })
})
