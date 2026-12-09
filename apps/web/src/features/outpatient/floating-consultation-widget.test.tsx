// @vitest-environment jsdom
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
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

function renderWidget(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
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
  resetFloatingConsultationView()
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('/api/voice/config')) {
      return Response.json({
        sttProvider: 'web-speech',
        ttsProvider: 'web-speech',
        bailianConfigured: false,
        serverTokenConfigured: false,
        defaultVoice: 'sambert-zhida-v1',
        sampleRate: 16_000,
        voices: [],
      })
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 })
  }))
})

afterEach(() => {
  cleanup()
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
    await user.click(screen.getByRole('button', { name: '展开问诊记录' }))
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

  it('支持贴边吸附、精简尺寸模式（保留全部记录可滚动）、轻透穿看与拖拽／缩放', async () => {
    const user = userEvent.setup()
    renderWidget(
      <FloatingConsultationWidget
        action={{ error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false }}
        caseId="case-1"
        consultation={makeConsultation(4)}
        documentUpdateCount={0}
        locale="zh-CN"
        messages={messages}
        onOpenRecord={vi.fn()}
        patientName="陈志远"
        readOnly={false}
      />,
    )

    await user.click(screen.getByRole('button', { name: '展开问诊记录' }))
    const pip = screen.getByRole('complementary', { name: '诊室问诊悬浮窗' })

    // 贴边切换
    await user.click(screen.getByRole('button', { name: '右下' }))
    expect(pip.getAttribute('data-consultation-pip-snap')).toBe('right-bottom')
    await user.click(screen.getByRole('button', { name: '中下' }))
    expect(pip.getAttribute('data-consultation-pip-snap')).toBe('mid-bottom')

    // 精简模式仅缩小窗口尺寸，保留全部对话记录可滚动查看
    expect(pip.style.width).toBe('400px')
    expect(pip.style.height).toBe('468px')
    expect(screen.getByText('医生追问 1')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '精简' }))
    expect(pip.getAttribute('data-consultation-pip-compact')).toBe('true')
    expect(pip.style.width).toBe('356px')
    expect(pip.style.height).toBe('348px')
    expect(screen.getByText('医生追问 1')).toBeTruthy()
    expect(screen.getByText('患者回复内容 4')).toBeTruthy()

    // 轻透穿看
    await user.click(screen.getByRole('button', { name: '轻透' }))
    expect(pip.getAttribute('data-consultation-pip-peek')).toBe('true')
    expect(pip.getAttribute('data-consultation-pip-peek-opacity')).toBe('25')
    expect(pip.className).toContain('clinmesh-consultation-pip-peek')
    expect(pip.style.getPropertyValue('--consultation-peek-opacity')).toBe('0.25')

    // 拖拽标题栏进入 custom 位置
    const dragHandle = pip.querySelector('[data-consultation-pip-drag]') as HTMLElement
    fireEvent.pointerDown(dragHandle, { button: 0, clientX: 200, clientY: 300 })
    fireEvent.pointerMove(window, { clientX: 260, clientY: 260 })
    fireEvent.pointerUp(window)
    expect(pip.getAttribute('data-consultation-pip-snap')).toBe('custom')

    // 拖动右下角缩放自动退出精简模式
    const resizeHandle = pip.querySelector('[data-consultation-pip-resize]') as HTMLElement
    fireEvent.pointerDown(resizeHandle, { button: 0, clientX: 500, clientY: 500 })
    fireEvent.pointerMove(window, { clientX: 580, clientY: 560 })
    fireEvent.pointerUp(window)
    expect(pip.getAttribute('data-consultation-pip-compact')).toBe('false')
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

    await user.click(screen.getByRole('button', { name: '展开问诊记录' }))
    const inputA = screen.getByRole('textbox', { name: '向患者提问' }) as HTMLTextAreaElement
    await user.type(inputA, '请问是否向左肩放射？')
    expect(inputA.value).toBe('请问是否向左肩放射？')

    // 收起再展开保留同一病例草稿
    await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    await user.click(screen.getByRole('button', { name: '展开问诊记录' }))
    expect((screen.getByRole('textbox', { name: '向患者提问' }) as HTMLTextAreaElement).value).toBe('请问是否向左肩放射？')

    // 切换患者 B 不串用草稿，切回患者 A 仍保留
    rerender(
      <QueryClientProvider client={clients.at(-1)!}>
        <FloatingConsultationWidget {...props} caseId="case-b" patientName="周明远" />
      </QueryClientProvider>,
    )
    expect((screen.getByRole('textbox', { name: '向患者提问' }) as HTMLTextAreaElement).value).toBe('')

    rerender(
      <QueryClientProvider client={clients.at(-1)!}>
        <FloatingConsultationWidget {...props} caseId="case-a" patientName="陈志远" />
      </QueryClientProvider>,
    )
    expect((screen.getByRole('textbox', { name: '向患者提问' }) as HTMLTextAreaElement).value).toBe('请问是否向左肩放射？')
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
    renderWidget(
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

  it('C1 收起胶囊与 C2 展开悬浮窗共享同一语音采集与静音暂停状态，展开／收起不中断录音', async () => {
    type MockSpeechResultEvent = {
      resultIndex: number
      results: ArrayLike<{ isFinal: boolean; 0?: { transcript: string } }>
    }
    let startCount = 0
    let stopCount = 0
    let abortCount = 0
    let activeOnResult: ((event: MockSpeechResultEvent) => void) | null = null

    class MockSharedSpeechRecognition {
      lang = 'zh-CN'
      continuous = false
      interimResults = false
      onstart: (() => void) | null = null
      onresult: ((event: MockSpeechResultEvent) => void) | null = null
      onerror: (() => void) | null = null
      onend: (() => void) | null = null
      start() {
        startCount += 1
        activeOnResult = this.onresult
        this.onstart?.()
      }
      stop() {
        stopCount += 1
        this.onend?.()
      }
      abort() {
        abortCount += 1
      }
    }

    vi.stubGlobal('SpeechRecognition', MockSharedSpeechRecognition)
    const user = userEvent.setup()
    renderWidget(
      <FloatingConsultationWidget
        action={{ error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false }}
        caseId="case-shared-voice"
        consultation={makeConsultation(2)}
        documentUpdateCount={0}
        locale="zh-CN"
        messages={messages}
        onOpenRecord={vi.fn()}
        patientName="陈志远"
        readOnly={false}
      />,
    )

    // 1. Start recording in C1 pill and emit interim transcript
    await user.click(screen.getByRole('button', { name: '开始诊室语音听写' }))
    expect(startCount).toBe(1)
    expect(stopCount + abortCount).toBe(0)
    act(() => {
      activeOnResult?.({
        resultIndex: 0,
        results: [{ isFinal: false, 0: { transcript: '请问胸闷持续多久了' } }],
      })
    })
    expect(screen.getByRole('region', { name: '诊室问诊收起胶囊条' }).textContent).toContain('请问胸闷持续多久了')

    // 2. Expand to C2 -> same live session stays active (no restart / no stop) with continuous button pressed & interim preserved
    await user.click(screen.getByRole('button', { name: '展开问诊记录' }))
    expect(startCount).toBe(1)
    expect(stopCount + abortCount).toBe(0)
    expect(screen.getByTestId('voice-continuous-btn').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('voice-live-status').textContent).toContain('请问胸闷持续多久了')

    // 3. Collapse back to C1 -> recording still active without interruption
    await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    expect(startCount).toBe(1)
    expect(stopCount + abortCount).toBe(0)
    expect(screen.getByRole('region', { name: '诊室问诊收起胶囊条' }).getAttribute('data-recording')).toBe('true')

    // 4. Stop in C1 -> stops shared stream; expand to C2 confirms continuous button is now off
    await user.click(screen.getByRole('button', { name: '停止诊室语音听写' }))
    expect(stopCount + abortCount).toBeGreaterThanOrEqual(1)
    await user.click(screen.getByRole('button', { name: '展开问诊记录' }))
    expect(screen.getByTestId('voice-continuous-btn').getAttribute('aria-pressed')).toBe('false')

    // 5. Reverse direction: start continuous capture in C2 -> collapse to C1 -> C1 immediately reflects recording without teardown
    const stopsBeforeC2Start = stopCount + abortCount
    await user.click(screen.getByTestId('voice-continuous-btn'))
    expect(startCount).toBe(2)
    expect(screen.getByTestId('voice-continuous-btn').getAttribute('aria-pressed')).toBe('true')
    await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    expect(stopCount + abortCount).toBe(stopsBeforeC2Start)
    expect(screen.getByRole('region', { name: '诊室问诊收起胶囊条' }).getAttribute('data-recording')).toBe('true')
    await user.click(screen.getByRole('button', { name: '停止诊室语音听写' }))

    // 6. Privacy pause in C2 reflects in C1 pill and can be resumed from C1
    await user.click(screen.getByRole('button', { name: '展开问诊记录' }))
    await user.click(screen.getByTestId('voice-pause-btn'))
    expect(screen.getByTestId('voice-pause-btn').getAttribute('aria-pressed')).toBe('true')
    await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    const resumeBtn = screen.getByRole('button', { name: '恢复诊室语音收音' })
    expect(resumeBtn.getAttribute('data-voice-paused')).toBe('true')
    await user.click(resumeBtn)
    await user.click(screen.getByRole('button', { name: '展开问诊记录' }))
    expect(screen.getByTestId('voice-pause-btn').getAttribute('aria-pressed')).toBe('false')
  })

  it('C1 收起胶囊单按钮同时支持长按临时录音（松开发送、上滑取消）与短按开关持续录音', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-09T09:00:00Z'))
    type MockSpeechResultEvent = {
      resultIndex: number
      results: ArrayLike<{ isFinal: boolean; 0?: { transcript: string } }>
    }
    let activeOnResult: ((event: MockSpeechResultEvent) => void) | null = null

    class MockPillSpeechRecognition {
      lang = 'zh-CN'
      continuous = false
      interimResults = false
      onstart: (() => void) | null = null
      onresult: ((event: MockSpeechResultEvent) => void) | null = null
      onerror: (() => void) | null = null
      onend: (() => void) | null = null
      start() {
        activeOnResult = this.onresult
        this.onstart?.()
      }
      stop() {
        this.onend?.()
      }
      abort() {}
    }

    vi.stubGlobal('SpeechRecognition', MockPillSpeechRecognition)
    const onAsk = vi.fn()
    try {
      renderWidget(
        <FloatingConsultationWidget
          action={{ error: null, onAsk, onRetry: vi.fn(), pending: false }}
          caseId="case-pill-hold"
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
      const voiceBtn = pill.querySelector('[data-consultation-pill-voice]') as HTMLButtonElement

      // 1. Long press >= 280ms enters hold mode; slide up cancels cleanly without sending
      fireEvent.pointerDown(voiceBtn, { button: 0, pointerId: 1, clientY: 300 })
      act(() => { vi.advanceTimersByTime(700) })
      expect(voiceBtn.getAttribute('data-voice-mode')).toBe('hold')
      expect(voiceBtn.textContent).toContain('松开发送')
      act(() => {
        activeOnResult?.({
          resultIndex: 0,
          results: [{ isFinal: true, 0: { transcript: '取消这条临时语音' } }],
        })
      })
      fireEvent.pointerMove(voiceBtn, { button: 0, pointerId: 1, clientY: 220 })
      expect(voiceBtn.textContent).toContain('松开取消')
      fireEvent.pointerUp(voiceBtn, { button: 0, pointerId: 1, clientY: 220 })
      expect(onAsk).not.toHaveBeenCalled()
      expect(pill.getAttribute('data-recording')).toBe('false')

      // 2. Long press >= 600ms without slide-up commits and stops recording automatically
      fireEvent.pointerDown(voiceBtn, { button: 0, pointerId: 2, clientY: 300 })
      act(() => { vi.advanceTimersByTime(800) })
      act(() => {
        activeOnResult?.({
          resultIndex: 0,
          results: [{ isFinal: true, 0: { transcript: '请问有胸痛伴出冷汗吗？' } }],
        })
      })
      fireEvent.pointerUp(voiceBtn, { button: 0, pointerId: 2, clientY: 300 })
      expect(onAsk).toHaveBeenCalledWith('请问有胸痛伴出冷汗吗？')
      expect(pill.getAttribute('data-recording')).toBe('false')

      // 3. Short click (< 280ms) toggles continuous recording ON and second click turns it OFF
      fireEvent.pointerDown(voiceBtn, { button: 0, pointerId: 3, clientY: 300 })
      act(() => { vi.advanceTimersByTime(100) })
      fireEvent.pointerUp(voiceBtn, { button: 0, pointerId: 3, clientY: 300 })
      expect(voiceBtn.getAttribute('data-voice-mode')).toBe('continuous')
      expect(pill.getAttribute('data-recording')).toBe('true')
      fireEvent.pointerDown(voiceBtn, { button: 0, pointerId: 4, clientY: 300 })
      act(() => { vi.advanceTimersByTime(90) })
      fireEvent.pointerUp(voiceBtn, { button: 0, pointerId: 4, clientY: 300 })
      expect(pill.getAttribute('data-recording')).toBe('false')
    } finally {
      vi.useRealTimers()
    }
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

    await user.click(screen.getByRole('button', { name: '展开问诊记录' }))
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
