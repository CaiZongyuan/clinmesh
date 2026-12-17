// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VoiceSegment } from '@clinmesh/contracts/voice'
import { useVoiceCapture } from './use-voice-capture.ts'
import { useSpeechPlayback } from './use-speech-playback.ts'
import { DEFAULT_VOICE_SETTINGS, writeVoiceSettings } from './voice-settings-storage.ts'

class ControlledSocket {
  static OPEN = 1
  static latest: ControlledSocket
  readyState = 1
  binaryType = ''
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  closed = false
  constructor() { ControlledSocket.latest = this }
  send(data: string) { this.sent.push(data) }
  close() { this.closed = true; this.readyState = 3 }
  emit(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }) }
}
const stopTrack = vi.fn()
const closeContext = vi.fn(async () => {})
class ControlledAudioContext {
  state = 'running'
  sampleRate = 16_000
  destination = {}
  close = closeContext
  createMediaStreamSource() { return { connect() {}, disconnect() {} } }
  createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
  createScriptProcessor() { return { onaudioprocess: null, connect() {}, disconnect() {} } }
}
const unknownTail: VoiceSegment = { id: 'segment-2', text: '未定稿尾句', finalized: false, timing: { status: 'unknown' } }
const known: VoiceSegment = { id: 'segment-1', text: '已定稿。', finalized: true, timing: { status: 'known', startMs: 10, endMs: 400 } }

beforeEach(() => {
  stopTrack.mockClear(); closeContext.mockClear()
  vi.stubGlobal('WebSocket', ControlledSocket)
  vi.stubGlobal('AudioContext', ControlledAudioContext)
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })),
    enumerateDevices: vi.fn(async () => []),
  } })
  writeVoiceSettings(DEFAULT_VOICE_SETTINGS)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

async function openCapture(mode: 'hold' | 'continuous' = 'continuous') {
  const onFinal = vi.fn()
  const hook = renderHook(({ resetKey }: { resetKey: string }) => useVoiceCapture({
    sttProvider: 'server', browserFallbackAllowed: false, locale: 'zh-CN', resetKey, onFinal,
  }), { initialProps: { resetKey: 'case-1' } })
  await act(async () => { if (mode === 'hold') await hook.result.current.beginHold(); else await hook.result.current.startContinuous() })
  const socket = ControlledSocket.latest
  await act(async () => { socket.onopen?.() })
  return { ...hook, socket, onFinal }
}

describe('provider-neutral browser capture', () => {
  it('hands the microphone to another continuous input without losing pending server results', async () => {
    const first = await openCapture()
    const onSecond = vi.fn()
    const second = renderHook(() => useVoiceCapture({ sttProvider:'server', locale:'zh-CN', onFinal:onSecond }))
    await act(async () => second.result.current.startContinuous())
    expect(stopTrack).toHaveBeenCalledOnce()
    expect(first.socket.sent.map(frame => JSON.parse(frame).type)).toEqual(['start', 'stop'])
    expect(first.result.current.status).toBe('committing')
    expect(ControlledSocket.latest).not.toBe(first.socket)
    await act(async () => ControlledSocket.latest.onopen?.())
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2)
    act(() => first.socket.emit({type:'final',text:known.text,segments:[known]}))
    expect(first.onFinal).toHaveBeenCalledExactlyOnceWith(known.text,[known])
    expect(onSecond).not.toHaveBeenCalled()
    act(() => first.socket.emit({type:'empty'}))
    expect(first.socket.closed).toBe(true)
    expect(first.result.current.status).toBe('idle')
    act(() => first.result.current.cancel())
    expect(second.result.current.isListening).toBe(true)
    expect(stopTrack).toHaveBeenCalledOnce()
  })
  it('bounds handoff drain and flushes an unconfirmed tail only to its original input', async () => {
    vi.useFakeTimers()
    const first = await openCapture()
    act(() => first.socket.emit({ type: 'interim', text: unknownTail.text, segments: [unknownTail] }))
    const second = await openCapture()
    act(() => vi.advanceTimersByTime(5999))
    expect(first.socket.closed).toBe(false)
    expect(first.onFinal).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(first.socket.closed).toBe(true)
    expect(first.result.current.status).toBe('idle')
    expect(first.onFinal).toHaveBeenCalledExactlyOnceWith(unknownTail.text, [unknownTail])
    expect(second.onFinal).not.toHaveBeenCalled()
    expect(second.socket.closed).toBe(false)
    expect(second.result.current.status).toBe('listening')
    expect(vi.getTimerCount()).toBe(0)
  })
  it('restarts capture after confirmation before marking an exam boundary', async () => {
    const hook = renderHook(() => useVoiceCapture({ sttProvider:'server', locale:'zh-CN', onFinal:vi.fn() }))
    await act(async () => hook.result.current.startContinuous({caseId:'c',sessionId:'s',revision:1}))
    const socket = ControlledSocket.latest
    await act(async () => { socket.onopen?.(); socket.emit({type:'ready',provider:'server',mode:'continuous',sampleRate:16000}) })
    await act(async () => hook.result.current.examBoundary(2))
    expect(stopTrack).toHaveBeenCalledOnce()
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2)
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({type:'exam-boundary',revision:2})
  })
  it('coalesces browser revisions and sends the final immediately', async () => {
    vi.useFakeTimers()
    let result!: (event: unknown) => void
    vi.stubGlobal('SpeechRecognition', class {
      set onresult(fn: (event: unknown) => void) { result = fn }
      start() {}
      abort() {}
    })
    const hook = renderHook(() => useVoiceCapture({ sttProvider:'web-speech',browserFallbackAllowed:true,locale:'zh-CN',onFinal:vi.fn() }))
    await act(async () => hook.result.current.startContinuous({caseId:'c',sessionId:'s',revision:1}))
    const socket = ControlledSocket.latest
    act(() => {
      socket.onopen?.(); socket.emit({type:'ready',provider:'server',mode:'continuous',sampleRate:16000})
      for (let i=0;i<=40;i++) result({results:[{0:{transcript:`修订${i}`},isFinal:i===40}]})
    })
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({type:'browser',text:'修订40',finalized:true})
    act(() => vi.advanceTimersByTime(1000))
    expect(socket.sent.length).toBeLessThanOrEqual(3)
  })
  it('does not race a cancelled media permission prompt with another microphone', async () => {
    let grant!: (stream: MediaStream) => void
    const permission = new Promise<MediaStream>(resolve => { grant = resolve })
    vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValueOnce(permission)
    const { result, socket } = await openCapture()
    act(() => result.current.cancel())
    const other = renderHook(() => useVoiceCapture({ sttProvider:'server', locale:'zh-CN', onFinal:vi.fn() }))
    await act(async () => other.result.current.beginHold())
    const opened = ControlledSocket.latest
    await act(async () => grant({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream))
    expect(stopTrack).toHaveBeenCalledOnce()
    expect(opened).toBe(socket)
  })
  it.each(['断连', '超时'] as const)('切人停麦后发生%s，保留旧尾句且不确认可以重开采集', async reason => {
    vi.useFakeTimers()
    const { result, socket, onFinal } = await openCapture()
    act(() => socket.emit({ type: 'interim', text: unknownTail.text, segments: [unknownTail] }))
    let completed!: Promise<boolean>
    act(() => {
      completed = result.current.stopAndWait()
      if (reason === '断连') socket.onclose?.()
      else vi.advanceTimersByTime(6000)
    })
    expect(await completed).toBe(false)
    expect(onFinal).toHaveBeenCalledExactlyOnceWith(unknownTail.text, [unknownTail])
    expect(result.current.status).toBe('idle')
    expect(stopTrack).toHaveBeenCalledOnce()
  })

  it('私语独占期间拒绝问诊抢麦，尾段各归原输入，返回问诊必须手动开启', async () => {
    const consultation = await openCapture()
    const onPrivate = vi.fn()
    const whisper = renderHook(() => useVoiceCapture({
      sttProvider: 'server', locale: 'zh-CN', privateInput: true, onFinal: onPrivate,
    }))
    await act(async () => whisper.result.current.startContinuous())
    const socket = ControlledSocket.latest
    await act(async () => socket.onopen?.())
    expect(stopTrack).toHaveBeenCalledOnce()
    act(() => {
      consultation.socket.emit({ type: 'final', text: known.text, segments: [known] })
      consultation.socket.emit({ type: 'empty' })
    })
    await act(async () => consultation.result.current.startContinuous())
    expect(ControlledSocket.latest).toBe(socket)
    expect(consultation.result.current.error).toContain('麦克风')
    expect(stopTrack).toHaveBeenCalledOnce()
    act(() => {
      whisper.result.current.stop()
      socket.emit({ type: 'final', text: unknownTail.text, segments: [unknownTail] })
      socket.emit({ type: 'empty' })
    })
    expect(consultation.onFinal).toHaveBeenCalledExactlyOnceWith(known.text, [known])
    expect(onPrivate).toHaveBeenCalledExactlyOnceWith(unknownTail.text, [unknownTail])
    expect(consultation.result.current.status).toBe('idle')
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2)
    await act(async () => consultation.result.current.startContinuous())
    await act(async () => ControlledSocket.latest.onopen?.())
    expect(consultation.result.current.status).toBe('listening')
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(3)
  })

  it('助手私语先暂停诊间采集，释放设备后仍须手动恢复', async () => {
    const pause = vi.fn()
    const record = renderHook(() => useVoiceCapture({ sttProvider: 'server', locale: 'zh-CN', onFinal: vi.fn(), onPrivacyPause: pause }))
    await act(async () => record.result.current.startContinuous({ caseId: 'c', sessionId: 's', revision: 1 }))
    const socket = ControlledSocket.latest
    await act(async () => socket.onopen?.())
    await act(async () => socket.emit({ type: 'ready', provider: 'server', mode: 'continuous', sampleRate: 16000 }))
    const assistant = renderHook(() => useVoiceCapture({ sttProvider: 'server', locale: 'zh-CN', onFinal: vi.fn(), privateInput: true }))
    await act(async () => assistant.result.current.startContinuous())
    expect(pause).toHaveBeenCalledOnce()
    expect(socket.closed).toBe(true)
    expect(ControlledSocket.latest).not.toBe(socket)
    act(() => assistant.result.current.cancel())
    expect(record.result.current.isListening).toBe(false)
    expect(record.result.current.notice).toContain('手动恢复')
  })
  it('waits for ambient admission before opening the single page microphone and releases it synchronously', async () => {
    const hook = renderHook(() => useVoiceCapture({ sttProvider:'server', locale:'zh-CN', onFinal:vi.fn() }))
    await act(async () => { await hook.result.current.startContinuous({ caseId:'c',sessionId:'s',revision:1 }) })
    const socket = ControlledSocket.latest
    await act(async () => socket.onopen?.())
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
    await act(async () => socket.emit({ type:'ready', provider:'server', mode:'continuous', sampleRate:16000 }))
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce()
    const other = renderHook(() => useVoiceCapture({ sttProvider:'server', locale:'zh-CN', onFinal:vi.fn() }))
    await act(async () => other.result.current.beginHold())
    expect(ControlledSocket.latest).toBe(socket)
    act(() => hook.result.current.cancel())
    expect(stopTrack).toHaveBeenCalledOnce()
    expect(socket.closed).toBe(true)
    await act(async () => other.result.current.beginHold())
    expect(ControlledSocket.latest).not.toBe(socket)
  })
  it.each([false, true])('revokes only active browser fallback while server capture remains available, fallback=%s', async fallback => {
    const browserAbort = vi.fn()
    vi.stubGlobal('SpeechRecognition', class {
      start() {}
      abort = browserAbort
    })
    const onFinal = vi.fn()
    const { result, rerender } = renderHook(({ browserFallbackAllowed }) => useVoiceCapture({
      sttProvider: 'server', browserFallbackAllowed, locale: 'zh-CN', onFinal,
    }), { initialProps: { browserFallbackAllowed: true } })
    await act(async () => { await result.current.startContinuous(); ControlledSocket.latest.onopen?.() })
    const socket = ControlledSocket.latest
    if (fallback) act(() => socket.emit({ type: 'error', code: 'VOICE_PROVIDER_UNCONFIGURED', message: 'Controlled unavailable provider' }))
    expect(result.current.activeProvider).toBe(fallback ? 'web-speech' : 'server')
    rerender({ browserFallbackAllowed: false })
    expect(browserAbort).toHaveBeenCalledTimes(fallback ? 1 : 0)
    expect(result.current.isListening).toBe(!fallback)
    expect(socket.closed).toBe(fallback)
    expect(onFinal).not.toHaveBeenCalled()
  })

  it('releases microphone tracks when audio graph initialization fails', async () => {
    vi.stubGlobal('AudioContext', class { constructor() { throw new Error('audio initialization failed') } })
    const { result, socket } = await openCapture()
    expect(result.current.error).toBe('audio initialization failed')
    expect(stopTrack).toHaveBeenCalledOnce()
    expect(socket.closed).toBe(true)
  })

  it('preserves mixed segments in one hold submission and releases the microphone/socket', async () => {
    vi.useFakeTimers()
    const { result, socket, onFinal } = await openCapture('hold')
    act(() => { socket.emit({ type: 'interim', text: '已定稿。未定稿尾句', segments: [known, unknownTail] }) })
    act(() => { vi.advanceTimersByTime(700); result.current.commitHold() })
    expect(socket.sent.map(data => JSON.parse(data) as { type: string }).map(message => message.type)).toEqual(['start', 'commit'])
    act(() => { socket.emit({ type: 'final', text: '已定稿。未定稿尾句', segments: [known, unknownTail] }) })
    expect(onFinal).toHaveBeenCalledExactlyOnceWith('已定稿。未定稿尾句', [known, unknownTail])
    expect(stopTrack).toHaveBeenCalledOnce()
    expect(closeContext).toHaveBeenCalledOnce()
    expect(socket.closed).toBe(true)
  })
  it('flushes the continuous local timeout tail once without promoting its finalization or timing', async () => {
    vi.useFakeTimers()
    const { result, socket, onFinal } = await openCapture()
    act(() => { socket.emit({ type: 'interim', text: unknownTail.text, segments: [unknownTail] }); result.current.stop() })
    act(() => { vi.advanceTimersByTime(6_000) })
    expect(onFinal).toHaveBeenCalledExactlyOnceWith(unknownTail.text, [unknownTail])
    expect(result.current.status).toBe('idle')
    expect(vi.getTimerCount()).toBe(0)
  })
  it('flushes a hold timeout with every segment state intact', async () => {
    vi.useFakeTimers()
    const { result, socket, onFinal } = await openCapture('hold')
    act(() => { socket.emit({ type: 'interim', text: '已定稿。未定稿尾句', segments: [known, unknownTail] }) })
    act(() => { vi.advanceTimersByTime(700); result.current.commitHold() })
    act(() => { vi.advanceTimersByTime(6_000) })
    expect(onFinal).toHaveBeenCalledExactlyOnceWith('已定稿。未定稿尾句', [known, unknownTail])
  })
  it('ignores duplicate and late finals and never repeats already submitted continuous sentences on stop', async () => {
    const { result, socket, onFinal } = await openCapture()
    act(() => {
      socket.emit({ type: 'final', text: known.text, segments: [known] })
      socket.emit({ type: 'final', text: known.text, segments: [known] })
      socket.emit({ type: 'interim', text: known.text, segments: [{ ...known, finalized: false }] })
      result.current.stop()
      socket.onclose?.()
    })
    expect(onFinal).toHaveBeenCalledExactlyOnceWith(known.text, [known])
  })
  it.each(['switch', 'cancel', 'unmount'] as const)('discards stale patient text on %s', async ending => {
    const { result, socket, onFinal, rerender, unmount } = await openCapture('hold')
    act(() => { socket.emit({ type: 'interim', text: unknownTail.text, segments: [unknownTail] }) })
    const lateCallback = socket.onmessage
    act(() => {
      if (ending === 'switch') rerender({ resetKey: 'case-2' })
      else if (ending === 'cancel') result.current.cancelHold()
      else unmount()
    })
    act(() => { lateCallback?.({ data: JSON.stringify({ type: 'final', text: unknownTail.text, segments: [unknownTail] }) }) })
    expect(onFinal).not.toHaveBeenCalled()
    if (ending !== 'unmount') expect(result.current.segments).toEqual([])
    expect(stopTrack).toHaveBeenCalledOnce()
    expect(socket.closed).toBe(true)
  })
  it('retains only delivered text on an unexpected transport disconnect', async () => {
    const { socket, onFinal } = await openCapture()
    act(() => {
      socket.emit({ type: 'interim', text: unknownTail.text, segments: [unknownTail] })
      socket.onclose?.()
    })
    expect(onFinal).toHaveBeenCalledExactlyOnceWith(unknownTail.text, [unknownTail])
  })
  it('does not acquire audio or start browser speech when configuration is unknown', async () => {
    const browserStart = vi.fn()
    vi.stubGlobal('SpeechRecognition', browserStart)
    const { result } = renderHook(() => useVoiceCapture({ sttProvider: 'unavailable', locale: 'zh-CN', onFinal: vi.fn() }))
    await act(async () => { await result.current.startContinuous(); await result.current.beginHold() })
    expect(browserStart).not.toHaveBeenCalled()
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
  })
})

describe('provider-neutral browser playback', () => {
  it('cancels active browser fallback when its permission is revoked while keeping server synthesis available', async () => {
    const browserSpeak = vi.fn()
    const browserCancel = vi.fn()
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
    vi.stubGlobal('speechSynthesis', { speak: browserSpeak, cancel: browserCancel })
    const fetchSpeech = vi.fn(async () => Response.json({ error: { code: 'VOICE_PROVIDER_UNCONFIGURED', message: 'Controlled unavailable provider' } }, { status: 503 }))
    vi.stubGlobal('fetch', fetchSpeech)
    const { result, rerender } = renderHook(({ browserFallbackAllowed }) => useSpeechPlayback({
      ttsProvider: 'server', browserFallbackAllowed, locale: 'zh-CN',
    }), { initialProps: { browserFallbackAllowed: true } })
    await act(async () => { void result.current.speak('allowed', '允许的浏览器回退') })
    expect(browserSpeak).toHaveBeenCalledOnce()
    const beforeRevoke = browserCancel.mock.calls.length
    rerender({ browserFallbackAllowed: false })
    expect(browserCancel).toHaveBeenCalledTimes(beforeRevoke + 1)
    expect(result.current.isSpeaking).toBe(false)
    await act(async () => { await result.current.speak('revoked', '仍可请求服务端') })
    expect(fetchSpeech).toHaveBeenCalledTimes(2)
    expect(browserSpeak).toHaveBeenCalledOnce()
  })

  it.each([false, true])('keeps unavailable automatic playback silent=%s without starting synthesis', async silentOnUnsupported => {
    const fetchSpeech = vi.fn()
    const browserSpeak = vi.fn()
    vi.stubGlobal('fetch', fetchSpeech)
    vi.stubGlobal('speechSynthesis', { speak: browserSpeak, cancel: vi.fn() })
    const { result } = renderHook(() => useSpeechPlayback({ ttsProvider: 'unavailable', locale: 'zh-CN' }))
    await act(async () => { await result.current.speak('patient-turn', '昨天傍晚开始的。', { silentOnUnsupported }) })
    expect(result.current.error).toBe(silentOnUnsupported ? null : '当前没有可用的语音合成服务。')
    expect(result.current.isSpeaking).toBe(false)
    expect(fetchSpeech).not.toHaveBeenCalled()
    expect(browserSpeak).not.toHaveBeenCalled()
  })

  it.each(['server', 'web-speech', 'unavailable'] as const)('preserves the deployment policy refusal for %s playback', async ttsProvider => {
    const fetchSpeech = vi.fn()
    const browserSpeak = vi.fn()
    vi.stubGlobal('fetch', fetchSpeech)
    vi.stubGlobal('speechSynthesis', { speak: browserSpeak, cancel: vi.fn() })
    const { result } = renderHook(() => useSpeechPlayback({ ttsProvider, policyDisabled: true, locale: 'zh-CN' }))
    await act(async () => { await result.current.speak('patient-turn', '昨天傍晚开始的。', { silentOnUnsupported: true }) })
    expect(result.current.error).toBe('云语音与浏览器内置语音识别已被部署策略关闭。')
    expect(result.current.isSpeaking).toBe(false)
    expect(fetchSpeech).not.toHaveBeenCalled()
    expect(browserSpeak).not.toHaveBeenCalled()
  })

  it('aborts prefetched synthesis when the current WAV cannot play', async () => {
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL() { return 'blob:voice-prefetch' }
      static revokeObjectURL() {}
    })
    vi.stubGlobal('Audio', class {
      onended = null; onerror = null; onpause = null
      play() { return Promise.reject(new Error('controlled playback failure')) }
    })
    let prefetchedSignal: AbortSignal | null | undefined
    let requests = 0
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requests += 1
      if (requests > 1) {
        prefetchedSignal = init?.signal
        return await new Promise<Response>(() => {})
      }
      return new Response(new Uint8Array(48), {
        headers: { 'Content-Type': 'audio/wav', 'X-ClinMesh-Voice': 'neutral', 'X-ClinMesh-Voice-Rate': '1' },
      })
    }))
    const { result } = renderHook(() => useSpeechPlayback({ ttsProvider: 'server', locale: 'zh-CN', voices: [], ttsOptions: [] }))
    await act(async () => { await result.current.speak('prefetch', '合成句子。'.repeat(100)) })
    expect(result.current.error).toBe('controlled playback failure')
    expect(requests).toBe(2)
    expect(prefetchedSignal?.aborted).toBe(true)
  })

  it('revokes an allocated playback URL even if interrupt happens before the audio starts', async () => {
    const revoke = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:voice-830', revokeObjectURL: revoke }))
    vi.stubGlobal('Audio', class {
      onended = null; onerror = null; onpause = null; currentTime = 0
      play() { return new Promise<void>(() => {}) }
      pause() {}
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(48), {
      headers: { 'Content-Type': 'audio/wav', 'X-ClinMesh-Voice': 'neutral', 'X-ClinMesh-Voice-Rate': '1' },
    })))
    const { result } = renderHook(() => useSpeechPlayback({ ttsProvider: 'server', locale: 'zh-CN', voices: [], ttsOptions: [] }))
    await act(async () => { void result.current.speak('test', '播放前中断') })
    act(() => { result.current.interrupt() })
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:voice-830')
  })
})
