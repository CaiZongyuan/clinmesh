/**
 * 预问诊患者端语音听写与朗读自动化测试（JSDOM + 受控音频/WebSocket/TTS 桩）。
 *
 * 移动浏览器与真机兼容边界（以下项**未**在实体机上实测，不得宣称真机已验证）：
 * - 真机微信 WebView（iOS WKWebView / Android X5 内核）麦克风授权弹窗中断与二次按住行为。
 * - iOS Safari 与 Android WebView 上 `AudioContext.resume()` 自动播放限制及后台切换恢复策略。
 * - 实体机蓝牙耳机/听筒切换导致的 `MediaStreamTrack` muted/ended 事件与 ScriptProcessorNode 延迟表现。
 * - 实体机触摸屏 `touch-action: none` 防滚动与上滑 48px 取消手感。
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { disposePrevisitVoiceResources, downsampleToPcm16 } from '../src/previsit-voice.ts'
import { Previsit } from '../src/previsit.tsx'
import type { Task } from '../src/task.ts'

class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: FakeWebSocket[] = []

  readyState = FakeWebSocket.CONNECTING
  binaryType = 'blob'
  bufferedAmount = 0
  readonly sent: Array<string | ArrayBuffer> = []
  readonly url: string
  readonly protocols: string | string[] | undefined
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(url: string | URL, protocols?: string | string[]) {
    this.url = String(url)
    this.protocols = protocols
    FakeWebSocket.instances.push(this)
  }

  send(data: string | ArrayBuffer) {
    this.sent.push(data)
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  emitJson(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }

  emitClose() {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.()
  }
}

interface FakeAudioController {
  readonly sources: Array<{
    playbackRate: { value: number }
    buffer: unknown
    started: boolean
    stopped: boolean
    onended: (() => void) | null
  }>
  readonly processors: Array<{
    onaudioprocess: ((event: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null
  }>
  emitPcmFrame: (sampleValue?: number, length?: number) => void
  resumeSpy: ReturnType<typeof vi.fn>
}

function installFakeAudioContext(): FakeAudioController {
  const sources: FakeAudioController['sources'] = []
  const processors: FakeAudioController['processors'] = []
  const resumeSpy = vi.fn(async () => {})

  class FakeAudioContext {
    state = 'running'
    sampleRate = 16_000
    destination = {}
    resume = resumeSpy
    close = vi.fn(async () => {
      this.state = 'closed'
    })
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} }
    }
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} }
    }
    createScriptProcessor() {
      const processor: FakeAudioController['processors'][number] = {
        onaudioprocess: null,
      }
      processors.push(processor)
      return Object.assign(processor, { connect() {}, disconnect() {} })
    }
    decodeAudioData = vi.fn(async () => ({ duration: 1.2 }))
    createBufferSource() {
      const source: FakeAudioController['sources'][number] = {
        playbackRate: { value: 1 },
        buffer: null,
        started: false,
        stopped: false,
        onended: null,
      }
      sources.push(source)
      return {
        ...source,
        get playbackRate() { return source.playbackRate },
        set playbackRate(value: { value: number }) { source.playbackRate = value },
        get buffer() { return source.buffer },
        set buffer(value: unknown) { source.buffer = value },
        get onended() { return source.onended },
        set onended(value: (() => void) | null) { source.onended = value },
        connect() {},
        start() {
          source.started = true
        },
        stop() {
          source.stopped = true
        },
      }
    }
  }

  vi.stubGlobal('AudioContext', FakeAudioContext)
  return {
    sources,
    processors,
    resumeSpy,
    emitPcmFrame(sampleValue = 0.25, length = 1_600) {
      const processor = processors.at(-1)
      if (!processor?.onaudioprocess) throw new Error('Audio processor not initialized')
      const channel = new Float32Array(length).fill(sampleValue)
      processor.onaudioprocess({ inputBuffer: { getChannelData: () => channel } })
    },
  }
}

function installFakeMediaDevices(impl?: () => Promise<MediaStream>) {
  const stopTrack = vi.fn()
  const getUserMedia = vi.fn(impl ?? (async () => ({
    getTracks: () => [{ stop: stopTrack, onended: null, onmute: null, onunmute: null }],
    getAudioTracks: () => [{ stop: stopTrack, onended: null, onmute: null, onunmute: null }],
  } as unknown as MediaStream)))
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia },
  })
  return { getUserMedia, stopTrack }
}

const sessionId = '11111111-1111-4111-8111-111111111111'
const pageId = '22222222-2222-4222-8222-222222222222'
const initialView: Task = {
  opened: true,
  revision: 1,
  organized: true,
  registration: {
    hospital: '安康市临床仿真医院',
    department: '心血管内科',
    slotLabel: '冠心病专病门诊',
    sessionPeriod: '上午',
    room: '门诊楼 3 层 02 诊室',
    visitDate: '2026-12-22',
  },
  waiting: { phase: 'waiting', aheadCount: 1, voiceAllowed: true },
  opening: { reply: '您好，请说说哪里不舒服。', guides: [], card: null },
  messages: [{ text: '胸闷两天', sessionId, turn: 1, at: '2026-12-22T01:00:00.000Z' }],
  turns: [{ mode: 'model', reply: '是活动后加重吗？', guides: [], needsOnsite: false, closure: null }],
  visitFacts: { version: 1, facts: [], clues: [] },
}

function mockVoiceCapabilities(caps = {
  available: true,
  sttAvailable: true,
  ttsAvailable: true,
  browserFallbackAllowed: true,
}) {
  return vi.fn(async (url: string) => {
    if (url === '/api/patient-channel/previsit/voice') {
      return Response.json(caps)
    }
    return new Response(new Uint8Array(64), {
      status: 200,
      headers: { 'content-type': 'audio/wav' },
    })
  })
}

async function flushAsync() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.stubGlobal('fetch', mockVoiceCapabilities())
  installFakeAudioContext()
  installFakeMediaDevices()
  disposePrevisitVoiceResources()
})

afterEach(() => {
  cleanup()
  disposePrevisitVoiceResources()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('预问诊语音听写与朗读（A04）', () => {
  it('downsampleToPcm16 将 48kHz 降采样为 16kHz PCM16 并计算 RMS', () => {
    const input = new Float32Array(480).fill(0.5)
    const { pcm, rms } = downsampleToPcm16(input, 48_000, 16_000)
    expect(pcm.length).toBe(160)
    expect(rms).toBeGreaterThan(0.5)
    expect(rms).toBeLessThanOrEqual(1)
    expect(pcm[0]).toBeGreaterThan(10_000)
  })

  it('按住说话并行准备缓冲、松手仅回填输入框不自动发送，编辑后发送最终文字且支持撤回', async () => {
    const audio = installFakeAudioContext()
    const sent: unknown[] = []
    const screen = render(
      <Previsit
        view={initialView}
        page={pageId}
        send={async (input) => {
          sent.push(input)
          return true
        }}
      />,
    )
    await flushAsync()

    // 页面提交前始终仅 1 个 form
    expect(screen.container.querySelectorAll('form')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
    expect(screen.container.querySelectorAll('form')).toHaveLength(1)

    const holdBtn = screen.getByRole('button', { name: '按住说话' })
    const nowSpy = vi.spyOn(Date, 'now')
    nowSpy.mockReturnValue(1_000)

    await act(async () => {
      fireEvent.pointerDown(holdBtn, { pointerId: 1, button: 0, clientY: 200 })
    })
    await flushAsync()

    // 录音与连接并行准备：WS 尚未 ready，先采集一帧 PCM16 缓存在本地
    expect(FakeWebSocket.instances).toHaveLength(1)
    const ws = FakeWebSocket.instances[0]!
    expect(ws.protocols).toEqual(['cm-previsit-v1', pageId])
    act(() => {
      audio.emitPcmFrame(0.3, 1_600)
    })

    // 随后 WS 打开并 ready，本地缓冲音频帧在 commit 之前发出
    act(() => {
      ws.emitOpen()
      expect(JSON.parse(String(ws.sent[0]))).toEqual({
        type: 'start',
        mode: 'hold',
        sampleRate: 16_000,
        languageHints: ['zh'],
      })
      ws.emitJson({ type: 'ready', provider: 'server', mode: 'hold', sampleRate: 16_000 })
    })
    expect(ws.sent.some(item => item instanceof ArrayBuffer && item.byteLength === 3_200)).toBe(true)

    // 按住 >= 600ms 松手
    nowSpy.mockReturnValue(1_900)
    await act(async () => {
      fireEvent.pointerUp(holdBtn, { pointerId: 1, button: 0, clientY: 196 })
    })
    expect(ws.sent.some(item => typeof item === 'string' && JSON.parse(item).type === 'commit')).toBe(true)

    // 服务端返回 final -> 仅回填 textarea，绝不自动调用 send，对话气泡数量不变
    act(() => {
      ws.emitJson({ type: 'final', text: '爬楼梯时会喘' })
    })

    const textarea = screen.getByLabelText('回复') as HTMLTextAreaElement
    expect(textarea.value).toBe('爬楼梯时会喘')
    expect(sent).toEqual([])
    expect(screen.container.querySelectorAll('.bubble.mine')).toHaveLength(1)
    expect(screen.getByText('已填入语音文字，请核对编辑后点击发送')).toBeTruthy()

    // 患者编辑后点击发送，对话历史仅出现最终文字
    fireEvent.change(textarea, { target: { value: '爬三层楼梯时会喘' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(sent).toEqual([{ action: 'message', text: '爬三层楼梯时会喘' }])
    })
    nowSpy.mockRestore()
  })

  it('撤回按钮可恢复听写前草稿', async () => {
    const sent: unknown[] = []
    const screen = render(
      <Previsit
        view={initialView}
        page={pageId}
        send={async (input) => {
          sent.push(input)
          return true
        }}
      />,
    )
    await flushAsync()

    const textarea = screen.getByLabelText('回复') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '原有草稿' } })
    // 清空后进入语音模式再测试或保留原有草稿：输入非空时没有语音图标，因此先清空 -> 听写 -> 确认撤回
    fireEvent.change(textarea, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
    const holdBtn = screen.getByRole('button', { name: '按住说话' })
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000)

    await act(async () => {
      fireEvent.pointerDown(holdBtn, { pointerId: 1, button: 0, clientY: 200 })
    })
    await flushAsync()
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      ws.emitOpen()
      ws.emitJson({ type: 'ready', provider: 'server', mode: 'hold', sampleRate: 16_000 })
    })
    nowSpy.mockReturnValue(1_800)
    await act(async () => {
      fireEvent.pointerUp(holdBtn, { pointerId: 1, button: 0, clientY: 200 })
    })
    act(() => {
      ws.emitJson({ type: 'final', text: '需要撤回的识别文字' })
    })
    expect(textarea.value).toBe('需要撤回的识别文字')
    fireEvent.click(screen.getByRole('button', { name: '撤回' }))
    expect(textarea.value).toBe('')
    expect(sent).toEqual([])
    nowSpy.mockRestore()
  })

  it('提前松手（<600ms）与上滑取消（>=48px）均不回填也不发送', async () => {
    const sent: unknown[] = []
    const screen = render(
      <Previsit
        view={initialView}
        page={pageId}
        send={async (input) => {
          sent.push(input)
          return true
        }}
      />,
    )
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
    const holdBtn = screen.getByRole('button', { name: '按住说话' })
    const nowSpy = vi.spyOn(Date, 'now')

    // 短按 (< 600ms)
    nowSpy.mockReturnValue(1_000)
    await act(async () => {
      fireEvent.pointerDown(holdBtn, { pointerId: 1, button: 0, clientY: 200 })
    })
    await flushAsync()
    nowSpy.mockReturnValue(1_300)
    await act(async () => {
      fireEvent.pointerUp(holdBtn, { pointerId: 1, button: 0, clientY: 200 })
    })
    expect(screen.getByText('说话时间过短，已忽略（请按住至少 0.6 秒）。')).toBeTruthy()
    expect((screen.getByLabelText('回复') as HTMLTextAreaElement).value).toBe('')
    expect(sent).toEqual([])

    // 上滑 >= 48px 取消
    nowSpy.mockReturnValue(2_000)
    await act(async () => {
      fireEvent.pointerDown(holdBtn, { pointerId: 2, button: 0, clientY: 200 })
    })
    await flushAsync()
    fireEvent.pointerMove(holdBtn, { pointerId: 2, clientY: 150 })
    expect(screen.getByText('松开取消本次语音输入')).toBeTruthy()
    nowSpy.mockReturnValue(3_000)
    await act(async () => {
      fireEvent.pointerUp(holdBtn, { pointerId: 2, clientY: 150 })
    })
    expect(screen.getByText('上滑已取消本次语音输入。')).toBeTruthy()
    expect((screen.getByLabelText('回复') as HTMLTextAreaElement).value).toBe('')
    expect(sent).toEqual([])
    nowSpy.mockRestore()
  })

  it('麦克风权限拒绝、服务不可用清晰降级，断网保留重识别片段并可恢复至输入框', async () => {
    const audio = installFakeAudioContext()
    installFakeMediaDevices(async () => {
      const error = new Error('denied')
      error.name = 'NotAllowedError'
      throw error
    })
    const sent: unknown[] = []
    const screen = render(
      <Previsit view={initialView} page={pageId} send={async (input) => { sent.push(input); return true }} />,
    )
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
    await act(async () => {
      fireEvent.pointerDown(screen.getByRole('button', { name: '按住说话' }), { pointerId: 1, button: 0, clientY: 200 })
    })
    await flushAsync()
    expect(screen.getByRole('alert').textContent).toContain('麦克风权限未开启')
    expect((screen.getByLabelText('回复') as HTMLTextAreaElement).disabled).toBe(false)
    cleanup()
    disposePrevisitVoiceResources()

    // 服务不可用（503且无浏览器 SpeechRecognition）
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unavailable', { status: 503 })))
    const unavailableScreen = render(
      <Previsit view={initialView} page={pageId} send={async (input) => { sent.push(input); return true }} />,
    )
    await flushAsync()
    fireEvent.click(unavailableScreen.getByRole('button', { name: '语音输入' }))
    expect(unavailableScreen.getByText('当前语音服务不可用，请直接输入文字回复。')).toBeTruthy()
    cleanup()
    disposePrevisitVoiceResources()

    // 断网保留重识别片段并重放恢复到输入框
    FakeWebSocket.instances = []
    vi.useFakeTimers()
    vi.stubGlobal('fetch', mockVoiceCapabilities())
    installFakeMediaDevices()
    const retryScreen = render(
      <Previsit view={initialView} page={pageId} send={async (input) => { sent.push(input); return true }} />,
    )
    await flushAsync()
    fireEvent.click(retryScreen.getByRole('button', { name: '语音输入' }))
    const holdBtn = retryScreen.getByRole('button', { name: '按住说话' })
    const startMs = Date.now()
    await act(async () => {
      fireEvent.pointerDown(holdBtn, { pointerId: 1, button: 0, clientY: 200 })
    })
    await flushAsync()
    const firstWs = FakeWebSocket.instances[0]!
    act(() => {
      firstWs.emitOpen()
      firstWs.emitJson({ type: 'ready', provider: 'server', mode: 'hold', sampleRate: 16_000 })
      audio.emitPcmFrame(0.3, 1_600)
      audio.emitPcmFrame(0.2, 1_600)
    })
    vi.setSystemTime(startMs + 1_000)
    await act(async () => {
      fireEvent.pointerUp(holdBtn, { pointerId: 1, button: 0, clientY: 200 })
    })
    // 第一次断开触发自动重试
    act(() => {
      firstWs.emitClose()
    })
    await act(async () => {
      vi.advanceTimersByTime(400)
    })
    const autoRetryWs = FakeWebSocket.instances[1]!
    // 第二次也断开，保留 pendingRetryClip
    act(() => {
      autoRetryWs.emitClose()
    })
    expect(retryScreen.getByRole('button', { name: '重新识别' })).toBeTruthy()
    fireEvent.click(retryScreen.getByRole('button', { name: '重新识别' }))
    const replayWs = FakeWebSocket.instances[2]!
    act(() => {
      replayWs.emitOpen()
      replayWs.emitJson({ type: 'ready', provider: 'server', mode: 'hold', sampleRate: 16_000 })
      replayWs.emitJson({ type: 'final', text: '重识别后的症状描述' })
    })
    expect((retryScreen.getByLabelText('回复') as HTMLTextAreaElement).value).toBe('重识别后的症状描述')
    expect(sent).toEqual([])
  })

  it('朗读开关、停播、重播、语速调节与失败恢复正常，且保留外部 headerActions 槽位与交接后零 form/a 红线', async () => {
    const audio = installFakeAudioContext()
    let ttsAttempt = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/patient-channel/previsit/voice') {
        return Response.json({
          available: true,
          sttAvailable: true,
          ttsAvailable: true,
          browserFallbackAllowed: true,
        })
      }
      ttsAttempt += 1
      if (ttsAttempt === 1) {
        return new Response('busy', { status: 503 })
      }
      return new Response(new Uint8Array(64), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      })
    }))

    const screen = render(
      <Previsit
        view={initialView}
        page={pageId}
        send={async () => true}
        slots={{ headerActions: <span data-testid="ext-slot">扩展操作</span> }}
      />,
    )
    await flushAsync()

    // 外部 slots.headerActions 与自动朗读共存
    expect(screen.getByTestId('ext-slot')).toBeTruthy()
    const autoBtn = screen.getByRole('button', { name: '自动朗读' })
    expect(autoBtn.getAttribute('aria-pressed')).toBe('false')

    // 首次朗读 503 -> 提示失败并可重新朗读恢复
    const readBtns = screen.getAllByRole('button', { name: '朗读' })
    await act(async () => {
      fireEvent.click(readBtns[1]!)
    })
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('院内朗读服务暂不可用')
    })

    // 调节语速并在重试播放时生效
    const speedSelects = screen.getAllByLabelText('朗读语速') as HTMLSelectElement[]
    fireEvent.change(speedSelects[1]!, { target: { value: '1.5' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重新朗读' }))
    })
    await waitFor(() => {
      expect(audio.sources).toHaveLength(1)
    })
    expect(audio.sources[0]!.playbackRate.value).toBe(1.5)
    expect(audio.sources[0]!.started).toBe(true)

    // 播放中调整语速即时作用于当前源
    fireEvent.change(speedSelects[1]!, { target: { value: '2' } })
    expect(audio.sources[0]!.playbackRate.value).toBe(2)

    // 播放中点击重播触发重新播放
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重播' }))
    })
    await waitFor(() => {
      expect(audio.sources).toHaveLength(2)
    })
    expect(audio.sources[0]!.stopped).toBe(true)
    expect(audio.sources[1]!.playbackRate.value).toBe(2)

    // 停止朗读
    fireEvent.click(screen.getByRole('button', { name: '停止朗读' }))
    expect(audio.sources[1]!.stopped).toBe(true)

    // 开启自动朗读 -> 新回合自动朗读 -> 关闭自动朗读
    await act(async () => {
      fireEvent.click(autoBtn)
    })
    await waitFor(() => {
      expect(autoBtn.getAttribute('aria-pressed')).toBe('true')
      expect(audio.sources).toHaveLength(3)
    })
    const nextView: Task = {
      ...initialView,
      revision: 2,
      messages: [
        ...initialView.messages,
        { text: '是的', sessionId, turn: 2, at: '2026-12-22T01:01:00.000Z' },
      ],
      turns: [
        ...initialView.turns,
        { mode: 'model', reply: '休息几分钟能缓解吗？', guides: [], needsOnsite: false, closure: null },
      ],
    }
    screen.rerender(<Previsit view={nextView} page={pageId} send={async () => true} />)
    await waitFor(() => {
      expect(audio.sources).toHaveLength(4)
    })
    fireEvent.click(screen.getByRole('button', { name: '自动朗读' }))
    expect(screen.getByRole('button', { name: '自动朗读' }).getAttribute('aria-pressed')).toBe('false')

    // 交接后默认界面不含 form 或 a
    screen.rerender(
      <Previsit
        view={{
          ...nextView,
          receipt: { method: 'patient', handedAt: '2026-12-22T01:02:00.000Z' },
        }}
        page={pageId}
        send={async () => true}
      />,
    )
    expect(screen.container.querySelector('form,a')).toBeNull()
  })
})
