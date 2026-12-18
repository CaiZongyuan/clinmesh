import {
  VOICE_SAMPLE_RATE, voiceSttServerMessageSchema,
  type AmbientBinding, type VoiceCaptureMode, type VoiceSegment, type VoiceSttProvider,
} from '@clinmesh/contracts/voice'
import { useCallback, useEffect, useRef, useState } from 'react'
import { startPcm16Capture, type Pcm16CaptureHandle } from './audio-capture-engine.ts'
import { buildVoiceSttWebSocketUrl } from './voice-api.ts'
import { readVoiceSettings } from './voice-settings-storage.ts'
import { getPagePractitionerRole } from '../../shell/page-practitioner-role.ts'
import {
  useMicrophoneStatusStore,
  type VoiceMicrophoneDestination,
} from './microphone-status-store.ts'

type MicrophoneLease = { owner: symbol; interrupt?: () => void; yieldInput?: () => void }
let microphone: MicrophoneLease | null = null
let openingMicrophone = false

export function interruptClinicalCapture() {
  microphone?.interrupt?.()
}

export const HOLD_MIN_DURATION_MS = 600
export type VoiceCaptureStatus = 'idle' | 'connecting' | 'listening' | 'holding' | 'committing' | 'paused'
export interface AudioInputDeviceOption { deviceId: string; label: string }
interface SpeechRecognitionInstanceLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onstart: (() => void) | null
  onresult: ((event: {
    resultIndex: number
    results: ArrayLike<{ isFinal: boolean; 0?: { transcript: string } }>
  }) => void) | null
  onerror: ((event: { error?: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}
type SpeechRecognitionCtorLike = new () => SpeechRecognitionInstanceLike
function getBrowserSpeechRecognitionCtor(): SpeechRecognitionCtorLike | null {
  if (typeof window === 'undefined') return null
  const browser = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtorLike
    webkitSpeechRecognition?: SpeechRecognitionCtorLike
  }
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition ?? null
}
export function isWebSpeechSttSupported(): boolean { return getBrowserSpeechRecognitionCtor() !== null }

function formatVoiceErrorMessage(error: unknown, zh: boolean): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
      return zh ? '麦克风权限被拒绝，请在浏览器地址栏允许麦克风访问后重试。' : 'Microphone permission was denied.'
    }
    if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
      return zh ? '未检测到可用麦克风设备，请检查麦克风连接。' : 'No microphone device was detected.'
    }
  }
  return error instanceof Error ? error.message : zh ? '语音采集启动失败，请重试。' : 'Failed to start voice capture.'
}

export interface UseVoiceCaptureOptions {
  sttProvider: VoiceSttProvider
  locale: 'zh-CN' | 'en-US'
  resetKey?: string | undefined
  deviceId?: string | undefined
  disabled?: boolean | undefined
  policyDisabled?: boolean | undefined
  browserFallbackAllowed?: boolean | undefined
  onFinal: (text: string, segments: VoiceSegment[]) => void
  destination?: VoiceMicrophoneDestination | undefined
  privateInput?: boolean
  onPrivacyPause?: () => void
  onResumeAfterWhisper?: (() => void) | undefined
  onSpeechStart?: (() => void) | undefined
}
export interface UseVoiceCaptureResult {
  status: VoiceCaptureStatus
  activeMode: VoiceCaptureMode | null
  activeProvider: VoiceSttProvider
  interimText: string
  segments: VoiceSegment[]
  level: number
  error: string | null
  needsVoiceConfig: boolean
  notice: string | null
  devices: AudioInputDeviceOption[]
  isListening: boolean
  isPaused: boolean
  startContinuous: (binding?: AmbientBinding) => Promise<void>
  examBoundary: (revision: number) => void
  cancel: () => void
  stop: () => void
  stopAndWait: () => Promise<boolean>
  togglePause: () => void
  beginHold: (startedAtMs?: number) => Promise<void>
  commitHold: () => void
  cancelHold: (reason?: string) => void
  clearError: () => void
}

export function useVoiceCapture(options: UseVoiceCaptureOptions): UseVoiceCaptureResult {
  const zh = options.locale === 'zh-CN'
  const latest = useRef(options)
  latest.current = options
  const [status, setStatus] = useState<VoiceCaptureStatus>('idle')
  const [activeMode, setActiveMode] = useState<VoiceCaptureMode | null>(null)
  const [activeProvider, setActiveProvider] = useState(options.sttProvider)
  const [interimText, setInterimText] = useState('')
  const [segments, setSegments] = useState<VoiceSegment[]>([])
  const [level, setLevel] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [needsVoiceConfig, setNeedsVoiceConfig] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [devices, setDevices] = useState<AudioInputDeviceOption[]>([])
  const generation = useRef(0)
  const owner = useRef(Symbol())
  const restartMic = useRef<((revision: number) => void) | null>(null)
  const flushBrowser = useRef<(() => void) | null>(null)
  const opening = useRef<AbortController | null>(null)
  const modeRef = useRef<VoiceCaptureMode | null>(null)
  const stopping = useRef(false)
  const drain = useRef<((completed: boolean) => void) | null>(null)
  const startedAt = useRef(0)
  const wsRef = useRef<WebSocket | null>(null)
  const pcmRef = useRef<Pcm16CaptureHandle | null>(null)
  const recognitionRef = useRef<SpeechRecognitionInstanceLike | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pending = useRef<VoiceSegment[]>([])
  const submitted = useRef(new Set<string>())
  const browserAllowed = () => !latest.current.policyDisabled
    && (latest.current.browserFallbackAllowed ?? latest.current.sttProvider === 'web-speech')

  const teardown = useCallback((nextStatus: VoiceCaptureStatus = 'idle') => {
    drain.current?.(false)
    drain.current = null
    restartMic.current = null
    flushBrowser.current?.()
    flushBrowser.current = null
    if (microphone?.owner === owner.current) {
      microphone = null
      useMicrophoneStatusStore.getState().clearActive()
    }
    opening.current?.abort()
    opening.current = null
    generation.current += 1
    clearTimeout(timerRef.current)
    timerRef.current = undefined
    modeRef.current = null
    stopping.current = false
    pending.current = []
    submitted.current.clear()
    pcmRef.current?.stop()
    pcmRef.current = null
    const ws = wsRef.current
    wsRef.current = null
    if (ws) {
      ws.onopen = null; ws.onmessage = null; ws.onerror = null; ws.onclose = null
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'cancel' }))
        ws.close(1000, 'client-stop')
      } catch { /* already closed */ }
    }
    const recognition = recognitionRef.current
    recognitionRef.current = null
    if (recognition) {
      recognition.onstart = null; recognition.onresult = null; recognition.onerror = null; recognition.onend = null
      try { recognition.abort() } catch { /* already stopped */ }
    }
    setStatus(nextStatus); setActiveMode(null); setInterimText(''); setSegments([]); setLevel(0)
  }, [])

  const submit = useCallback((values: VoiceSegment[], mode: VoiceCaptureMode) => {
    const fresh = values.filter(segment => !submitted.current.has(segment.id))
    if (!fresh.length) return
    for (const segment of fresh) submitted.current.add(segment.id)
    setSegments(fresh)
    if (mode === 'hold') latest.current.onFinal(fresh.map(segment => segment.text).join(''), fresh)
    else for (const segment of fresh) latest.current.onFinal(segment.text, [segment])
  }, [])

  const finishLocally = useCallback((confirmed = false) => {
    const mode = modeRef.current
    if (mode) submit(pending.current, mode)
    drain.current?.(confirmed)
    drain.current = null
    teardown()
  }, [submit, teardown])

  const updatePending = useCallback((values: VoiceSegment[]) => {
    pending.current = values.filter(segment => !submitted.current.has(segment.id))
    setSegments(values)
    setInterimText(pending.current.map(segment => segment.text).join(''))
    latest.current.onSpeechStart?.()
  }, [])

  const startBrowser = useCallback((mode: VoiceCaptureMode) => {
    if (!browserAllowed()) return teardown()
    const Ctor = getBrowserSpeechRecognitionCtor()
    if (!Ctor) {
      teardown()
      setNeedsVoiceConfig(true)
      setError(zh ? '当前浏览器不支持语音识别，请前往设置配置语音服务。' : 'Configure speech recognition in Settings.')
      return
    }
    const token = generation.current
    const recognition = new Ctor()
    recognitionRef.current = recognition
    recognition.lang = latest.current.locale
    recognition.continuous = true
    recognition.interimResults = true
    let browserRun = 1
    const results = new Map<number, VoiceSegment>()
    const revisions = new Map<string, VoiceSegment>()
    let timer: ReturnType<typeof setTimeout> | undefined
    const send = ({ id, text, finalized }: VoiceSegment) => {
      const ws = wsRef.current
      if (ws && ws.readyState === WebSocket.OPEN && browserAllowed()) ws.send(JSON.stringify({ type: 'browser', id, text, finalized }))
    }
    const flush = () => {
      clearTimeout(timer)
      timer = undefined
      revisions.forEach(send)
      revisions.clear()
    }
    flushBrowser.current = flush
    modeRef.current = mode
    setActiveProvider('web-speech'); setActiveMode(mode)
    setStatus(mode === 'hold' ? 'holding' : 'listening')
    recognition.onstart = () => { if (token === generation.current) latest.current.onSpeechStart?.() }
    recognition.onresult = (event) => {
      if (token !== generation.current || !browserAllowed()) return
      for (const [index, segment] of results) {
        if (!segment.finalized && !event.results[index]?.[0]?.transcript.trim()) results.delete(index)
      }
      for (let i = 0; i < event.results.length; i += 1) {
        const result = event.results[i]
        const text = result?.[0]?.transcript.trim() ?? ''
        if (!text) continue
        const id = `browser-${browserRun}-${i}`
        if (submitted.current.has(id) || results.get(i)?.finalized) continue
        const segment: VoiceSegment = { id, text, finalized: result?.isFinal === true, timing: { status: 'unknown' } }
        if (wsRef.current && (results.get(i)?.text !== text || segment.finalized)) {
          if (segment.finalized) {
            revisions.delete(id)
            flush()
            send(segment)
          } else {
            revisions.set(id, segment)
            timer ??= setTimeout(flush, 200)
          }
        }
        results.set(i, segment)
        if (mode === 'continuous' && segment.finalized) submit([segment], mode)
      }
      updatePending([...results].sort(([left], [right]) => left - right).map(([, segment]) => segment))
    }
    recognition.onend = () => {
      if (token !== generation.current) return
      if (mode === 'continuous' && !stopping.current && browserAllowed()) {
        flush()
        submit(pending.current, mode)
        results.clear()
        browserRun += 1
        try { recognition.start() } catch { finishLocally() }
      } else finishLocally(true)
    }
    recognition.onerror = (event) => {
      if (token !== generation.current) return
      const code = event.error ?? 'unknown'
      if (code === 'aborted' || code === 'no-speech') return
      finishLocally()
      setNeedsVoiceConfig(code === 'network')
      setError(code === 'network'
        ? (zh ? '浏览器语音服务网络不可达，请前往设置配置服务端语音。' : 'Browser speech service is unreachable. Configure server speech in Settings.')
        : (zh ? `浏览器语音识别异常：${code}` : `Browser speech recognition error: ${code}`))
    }
    try { recognition.start() } catch (failure) { teardown(); setError(formatVoiceErrorMessage(failure, zh)) }
  }, [finishLocally, submit, teardown, updatePending, zh])

  const stopCapture = useCallback((type: 'commit' | 'stop') => {
    if (!modeRef.current || stopping.current) return
    stopping.current = true
    opening.current?.abort()
    pcmRef.current?.stop(); pcmRef.current = null
    setLevel(0); setStatus('committing')
    timerRef.current = setTimeout(() => finishLocally(), wsRef.current ? 6_000 : 1_500)
    try {
      if (recognitionRef.current) recognitionRef.current.stop()
      else if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify({ type }))
      else finishLocally()
    } catch { finishLocally() }
  }, [finishLocally])

  const startServer = useCallback((mode: VoiceCaptureMode, ambient?: AmbientBinding) => {
    const token = generation.current
    const settings = readVoiceSettings()
    const url = new URL(buildVoiceSttWebSocketUrl())
    const role = getPagePractitionerRole()
    if (ambient && role) url.searchParams.set('practitionerRoleId', role)
    const ws = new WebSocket(url.href)
    let started = false
    ws.binaryType = 'arraybuffer'
    wsRef.current = ws
    modeRef.current = mode
    setActiveProvider('server'); setActiveMode(mode); setStatus('connecting')
    ws.onopen = () => {
      if (token !== generation.current || latest.current.policyDisabled) return
      ws.send(JSON.stringify({
        type: 'start', mode, sampleRate: VOICE_SAMPLE_RATE, languageHints: ['zh', 'en'],
        ambient,
        ...(settings.workspace.trim() ? { workspace: settings.workspace.trim() } : {}),
      }))
      if (!ambient) openMic()
    }
    const openMic = () => {
      if (started || stopping.current || latest.current.policyDisabled) return
      started = true
      if (ambient?.browser) return startBrowser(mode)
      openingMicrophone = true
      const controller = new AbortController()
      opening.current = controller
      void startPcm16Capture({
        signal: controller.signal,
        deviceId: latest.current.deviceId ?? settings.selectedDeviceId,
        onChunk: (chunk, rms) => {
          if (controller.signal.aborted || token !== generation.current || stopping.current || latest.current.policyDisabled) return
          setLevel(rms)
          if (ws.readyState === WebSocket.OPEN) ws.send(chunk)
        },
      }).then(async handle => {
        openingMicrophone = false
        if (token !== generation.current || stopping.current || latest.current.policyDisabled) { handle.stop(); return }
        pcmRef.current = handle
        if (!ambient && !latest.current.privateInput && mode === 'continuous' && microphone?.owner === owner.current) {
          microphone.yieldInput = () => stopCapture('stop')
        }
        if (ambient) restartMic.current = revision => {
          if (ws.readyState !== WebSocket.OPEN || !pcmRef.current || token !== generation.current) return
          controller.abort()
          handle.stop()
          pcmRef.current = null
          started = false
          ws.send(JSON.stringify({ type: 'exam-boundary', revision }))
          openMic()
        }
        setStatus(mode === 'hold' ? 'holding' : 'listening')
        latest.current.onSpeechStart?.()
        try {
          const list = await navigator.mediaDevices.enumerateDevices()
          if (token === generation.current) setDevices(list.filter(device => device.kind === 'audioinput' && device.deviceId).map((device, i) => ({
            deviceId: device.deviceId, label: device.label || (zh ? `麦克风 ${i + 1}` : `Microphone ${i + 1}`),
          })))
        } catch { /* device enumeration is optional */ }
      }).catch((failure: unknown) => {
        openingMicrophone = false
        if (token !== generation.current) return
        teardown(); setError(formatVoiceErrorMessage(failure, zh))
      })
    }
    ws.onmessage = event => {
      if (token !== generation.current || typeof event.data !== 'string') return
      let raw: unknown
      try { raw = JSON.parse(event.data) } catch { return }
      const parsed = voiceSttServerMessageSchema.safeParse(raw)
      if (!parsed.success) return
      const message = parsed.data
      if (ambient && message.type === 'ready') openMic()
      if (message.type === 'interim') updatePending(message.segments)
      if (message.type === 'final') {
        submit(message.segments, mode)
        pending.current = pending.current.filter(segment => !submitted.current.has(segment.id))
        setInterimText(pending.current.map(segment => segment.text).join(''))
        if (mode === 'hold') teardown()
      }
      if (message.type === 'empty') {
        if (stopping.current) finishLocally(true)
        else if (mode === 'hold') { teardown(); setNotice(zh ? '未识别到有效语音内容。' : 'No speech detected.') }
      }
      if (message.type === 'error') {
        if (!ambient && microphone?.owner === owner.current && !stopping.current && message.code === 'VOICE_PROVIDER_UNCONFIGURED' && browserAllowed() && !pending.current.length) {
          teardown()
          microphone = { owner: owner.current, interrupt: () => teardown() }
          startBrowser(mode)
          return
        }
        if (message.code === 'DEPLOYMENT_POLICY_DISABLED') teardown()
        else finishLocally()
        setNeedsVoiceConfig(['VOICE_PROVIDER_UNCONFIGURED', 'VOICE_UPSTREAM_AUTH_FAILED'].includes(message.code))
        setError(message.message)
      }
    }
    ws.onerror = () => {
      if (token !== generation.current) return
      finishLocally()
      setError(zh ? '语音识别连接中断，请检查网络或服务配置。' : 'Voice recognition connection failed.')
    }
    ws.onclose = () => { if (token === generation.current) finishLocally() }
  }, [finishLocally, startBrowser, stopCapture, submit, teardown, updatePending, zh])

  const start = useCallback(async (mode: VoiceCaptureMode, binding?: AmbientBinding, startedAtMs = Date.now()) => {
    const busy = () => setError(zh ? '麦克风正被占用，请稍后重试。' : 'Microphone busy. Try again later.')
    if (openingMicrophone || stopping.current) return busy()
    if (latest.current.disabled) return
    if (latest.current.policyDisabled) {
      teardown()
      setNeedsVoiceConfig(false)
      setError(zh ? '云语音与浏览器内置语音识别已被部署策略关闭。' : 'Cloud voice and browser speech recognition are closed by deployment policy.')
      return
    }
    if (latest.current.sttProvider === 'unavailable') return
    if (microphone && microphone.owner !== owner.current) {
      // 普通连续问诊先停麦并等候尾句定稿。诊间采集不提供 yieldInput，私语接管时走隐私暂停。
      if (mode === 'continuous' && !binding && microphone.yieldInput) microphone.yieldInput()
      else if (latest.current.privateInput && microphone.interrupt) microphone.interrupt()
      else return busy()
    }
    teardown()
    const destination: VoiceMicrophoneDestination = latest.current.destination
      ?? (latest.current.privateInput
        ? 'assistant-whisper'
        : binding
          ? 'ambient-scribe'
          : mode === 'hold'
            ? 'field-dictation'
            : 'consultation')
    microphone = { owner: owner.current }
    if (!latest.current.privateInput && (!binding || latest.current.onPrivacyPause)) {
      microphone.interrupt = () => {
        teardown()
        if (binding) latest.current.onPrivacyPause?.()
        useMicrophoneStatusStore.getState().markPausedByWhisper(latest.current.onResumeAfterWhisper ?? null)
        setNotice('诊间采集已暂停，请在私语结束后手动恢复。')
      }
    }
    const providerKind = latest.current.sttProvider === 'server' ? 'server' : 'web-speech'
    useMicrophoneStatusStore.getState().setActive({
      destination,
      provider: providerKind,
      ...(latest.current.onResumeAfterWhisper ? { onResumeClinical: latest.current.onResumeAfterWhisper } : {}),
    })
    startedAt.current = startedAtMs
    setError(null); setNeedsVoiceConfig(false); setNotice(null); setSegments([])
    if (binding) startServer(mode, { ...binding, browser: latest.current.sttProvider === 'web-speech' })
    else if (latest.current.sttProvider === 'server') startServer(mode)
    else startBrowser(mode)
  }, [startBrowser, startServer, teardown, zh])

  const cancelHold = useCallback((reason?: string) => {
    if (modeRef.current !== 'hold') return
    teardown()
    if (reason) setNotice(reason)
  }, [teardown])
  const commitHold = useCallback(() => {
    if (modeRef.current !== 'hold') return
    if (Date.now() - startedAt.current < HOLD_MIN_DURATION_MS) {
      teardown()
      setNotice(zh ? '说话时间过短，已忽略（请按住至少 0.6 秒）。' : 'Held too briefly — hold for at least 0.6s to speak.')
      return
    }
    stopCapture('commit')
  }, [stopCapture, teardown, zh])
  const stop = useCallback(() => { setNotice(null); stopCapture('stop') }, [stopCapture])
  const stopAndWait = () => new Promise<boolean>(resolve => {
    if (!modeRef.current || drain.current) return resolve(false)
    drain.current = resolve
    stop()
  })
  const togglePause = useCallback(() => {
    teardown(status === 'paused' ? 'idle' : 'paused'); setNotice(null)
  }, [status, teardown])

  useEffect(() => {
    if (options.policyDisabled || options.disabled || options.sttProvider === 'unavailable'
      || (recognitionRef.current !== null && options.browserFallbackAllowed === false)) teardown()
  }, [options.policyDisabled, options.disabled, options.sttProvider, options.browserFallbackAllowed, teardown])
  useEffect(() => { teardown(); setError(null); setNotice(null); setSegments([]) }, [options.resetKey, teardown])
  useEffect(() => () => { teardown() }, [teardown])
  useEffect(() => {
    const onBlur = () => cancelHold(zh ? '窗口失焦，已取消按住说话。' : 'Window blurred — push-to-talk cancelled.')
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [cancelHold, zh])

  return {
    status, activeMode, activeProvider, interimText, segments, level, error, needsVoiceConfig, notice, devices,
    isListening: ['connecting', 'listening', 'holding', 'committing'].includes(status), isPaused: status === 'paused',
    examBoundary: revision => restartMic.current?.(revision),
    startContinuous: binding => start('continuous', binding), cancel: () => teardown(), beginHold: time => start('hold', undefined, time), stop, stopAndWait, togglePause, commitHold, cancelHold,
    clearError: () => { setError(null); setNeedsVoiceConfig(false); setNotice(null) },
  }
}

export function reserveFileTranscription() {
  if (microphone || openingMicrophone) return
  const owner = Symbol()
  const controller = new AbortController()
  const release = () => {
    if (microphone?.owner === owner) microphone = null
    controller.abort()
  }
  microphone = { owner, interrupt: release }
  return { signal: controller.signal, release }
}
