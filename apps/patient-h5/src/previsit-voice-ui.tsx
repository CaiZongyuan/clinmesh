import { Keyboard, Mic } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { VoiceControlSlotProps } from './previsit-slots.ts'
import {
  disposePrevisitVoiceResources,
  fetchPrevisitVoiceCapabilities,
  getCachedPrevisitVoiceCapabilities,
  preloadPrevisitVoiceAssets,
  replayPrevisitVoiceClip,
  resolveSpeechRecognitionConstructor,
  startPrevisitVoice,
  type Dictation,
  type PrevisitVoiceCapabilities,
  type PrevisitVoiceErrorReason,
  type RecordedVoiceClip,
  type SpeechRecognitionLike,
  type VoiceCloseReason,
} from './previsit-voice.ts'
import { usePrevisitVoiceButton, type VoiceButtonCancelCause } from './use-previsit-voice-button.ts'

type VoiceStatus = 'idle' | 'connecting' | 'holding' | 'committing'
type VoiceStage =
  | 'idle'
  | 'opening-mic'
  | 'prompting-permission'
  | 'buffering'
  | 'slow-1s'
  | 'slow-3s'
  | 'recording'
  | 'submitting'

const INITIAL_LEVELS = [1, 1, 1, 1, 1] as const
const RETRY_CLIP_TTL_MS = 60_000

function toLevelBucket(value: number): number {
  const clamped = Math.max(0.14, Math.min(1, value))
  return Math.max(1, Math.min(5, Math.ceil(clamped * 5)))
}

export interface UsePrevisitVoiceUiOptions {
  readonly page: string
  readonly voiceAllowed: boolean
  readonly disabled: boolean
  readonly receiptActive: boolean
  readonly text: string
  readonly update: (value: string) => void
  readonly dismiss: () => void
  readonly onFocusComposer: () => void
  readonly onStopReadAloud: () => void
}

/**
 * 预问诊患者端语音听写控制器：
 * - `voiceAllowed === false` 时绝不发起任何语音网络探测或浏览器识别，仅返回既有降级文案。
 * - 松手完成转写后**仅写入可编辑输入框**并提示患者核对后手动发送，绝不自动调用发送。
 */
export function usePrevisitVoiceUi({
  page,
  voiceAllowed,
  disabled,
  receiptActive,
  text,
  update,
  dismiss,
  onFocusComposer,
  onStopReadAloud,
}: UsePrevisitVoiceUiOptions) {
  const speechCtor = useMemo(() => resolveSpeechRecognitionConstructor(), [])
  const [capabilities, setCapabilities] = useState<PrevisitVoiceCapabilities | null>(null)
  const [voiceMode, setVoiceMode] = useState(false)
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus>('idle')
  const [voiceStage, setVoiceStage] = useState<VoiceStage>('idle')
  const [voiceRecordingStarted, setVoiceRecordingStarted] = useState(false)
  const [voiceLevels, setVoiceLevels] = useState<readonly number[]>(INITIAL_LEVELS)
  const [voiceElapsedSec, setVoiceElapsedSec] = useState(0)
  const [voiceRemainingSec, setVoiceRemainingSec] = useState<number | null>(null)
  const [interimTranscript, setInterimTranscript] = useState('')
  const [voiceNotice, setVoiceNotice] = useState('')
  const [voiceError, setVoiceError] = useState('')
  const [pendingRetryClip, setPendingRetryClip] = useState<RecordedVoiceClip | null>(null)
  const [lastSpokenUndo, setLastSpokenUndo] = useState<{
    readonly previousText: string
    readonly addedText: string
  } | null>(null)

  const textRef = useRef(text)
  textRef.current = text
  const voiceStatusRef = useRef<VoiceStatus>('idle')
  voiceStatusRef.current = voiceStatus
  const voiceReadyRef = useRef(false)
  const voiceSessionTokenRef = useRef(0)
  const dictationRef = useRef<Dictation | undefined>(undefined)
  const recognitionRef = useRef<SpeechRecognitionLike | undefined>(undefined)
  const voiceProbeRef = useRef<AbortController | null>(null)
  const elapsedTimerRef = useRef<number | null>(null)
  const retryExpireTimerRef = useRef<number | null>(null)
  const webSpeechFinalsRef = useRef<string[]>([])
  const webSpeechInterimRef = useRef('')
  const webSpeechCancelledRef = useRef(false)
  const webSpeechStopTimerRef = useRef<number | null>(null)

  const clearElapsedTimer = useCallback(() => {
    if (elapsedTimerRef.current !== null) {
      window.clearInterval(elapsedTimerRef.current)
      elapsedTimerRef.current = null
    }
  }, [])

  const clearRetryExpireTimer = useCallback(() => {
    if (retryExpireTimerRef.current !== null) {
      window.clearTimeout(retryExpireTimerRef.current)
      retryExpireTimerRef.current = null
    }
  }, [])

  const clearPendingRetryClip = useCallback(() => {
    clearRetryExpireTimer()
    setPendingRetryClip(null)
  }, [clearRetryExpireTimer])

  const retainPendingRetryClip = useCallback((clip: RecordedVoiceClip) => {
    clearRetryExpireTimer()
    setPendingRetryClip(clip)
    retryExpireTimerRef.current = window.setTimeout(() => {
      retryExpireTimerRef.current = null
      setPendingRetryClip(null)
    }, RETRY_CLIP_TTL_MS)
  }, [clearRetryExpireTimer])

  const resetVoiceUi = useCallback((status: VoiceStatus = 'idle') => {
    clearElapsedTimer()
    if (webSpeechStopTimerRef.current !== null) {
      window.clearTimeout(webSpeechStopTimerRef.current)
      webSpeechStopTimerRef.current = null
    }
    voiceReadyRef.current = false
    voiceStatusRef.current = status
    setVoiceStatus(status)
    setVoiceStage(status === 'idle' ? 'idle' : 'opening-mic')
    setVoiceRecordingStarted(false)
    setVoiceLevels(INITIAL_LEVELS)
    setVoiceElapsedSec(0)
    setVoiceRemainingSec(null)
    setInterimTranscript('')
  }, [clearElapsedTimer])

  const cancelActiveVoice = useCallback((notice?: string, reason: VoiceCloseReason = 'USER_CANCELLED') => {
    voiceSessionTokenRef.current += 1
    voiceProbeRef.current?.abort()
    voiceProbeRef.current = null

    if (dictationRef.current) {
      const current = dictationRef.current
      dictationRef.current = undefined
      current.cancel(reason)
    }

    if (recognitionRef.current) {
      const rec = recognitionRef.current
      recognitionRef.current = undefined
      webSpeechCancelledRef.current = true
      rec.onresult = null
      rec.onerror = null
      rec.onend = null
      try {
        rec.abort()
      } catch {
        // Ignore already-stopped recognition instances.
      }
    }

    resetVoiceUi('idle')
    if (notice !== undefined) {
      setVoiceNotice(notice)
    }
  }, [resetVoiceUi])

  const appendSpokenText = useCallback((spoken: string) => {
    const cleaned = spoken.trim()
    if (!cleaned) return
    const previousText = textRef.current
    const joined = previousText.trim().length > 0 ? `${previousText.trimEnd()} ${cleaned}` : cleaned
    dismiss()
    update(joined)
    setLastSpokenUndo({ previousText, addedText: cleaned })
    setVoiceNotice('')
    setVoiceError('')
    setVoiceMode(false)
    window.requestAnimationFrame?.(() => {
      onFocusComposer()
    })
  }, [dismiss, onFocusComposer, update])

  const recoverPartialDictation = useCallback((partial: string, sourceLabel: string, hasRetryClip = false) => {
    const cleaned = partial.trim()
    if (cleaned.length > 0) {
      appendSpokenText(cleaned)
      setVoiceNotice(hasRetryClip
        ? `${sourceLabel}语音连接中断，已保留已识别文字，可重新识别完整录音或核对后发送。`
        : `${sourceLabel}语音连接中断，已保留已识别文字，请核对编辑后发送。`)
    } else {
      setVoiceError(hasRetryClip
        ? `${sourceLabel}语音连接中断，已保留本次录音，可点击重新识别或直接输入文字。`
        : `${sourceLabel}语音连接中断，请重试或直接输入文字。`)
    }
  }, [appendSpokenText])

  useEffect(() => {
    if (!voiceAllowed || receiptActive || !page) {
      setCapabilities(null)
      return
    }
    preloadPrevisitVoiceAssets()
    let controller: AbortController | undefined
    const refresh = () => {
      if (document.hidden || voiceStatusRef.current !== 'idle') return
      controller?.abort()
      const probe = new AbortController()
      controller = probe
      void fetchPrevisitVoiceCapabilities(page, probe.signal)
        .then((next) => {
          if (!probe.signal.aborted && voiceStatusRef.current === 'idle') {
            setCapabilities(next)
          }
        })
        .catch(() => {
          // 探测失败时保持静默，用户按下说话时再重新探测并给出清晰降级提示。
        })
    }
    refresh()
    window.addEventListener('online', refresh)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      controller?.abort()
      window.removeEventListener('online', refresh)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
      disposePrevisitVoiceResources(page)
    }
  }, [page, receiptActive, voiceAllowed])

  useEffect(() => {
    if (disabled || receiptActive) {
      cancelActiveVoice()
      setVoiceMode(false)
      if (receiptActive) clearPendingRetryClip()
    }
  }, [cancelActiveVoice, clearPendingRetryClip, disabled, receiptActive])

  useEffect(() => {
    const onHidden = () => {
      if (!document.hidden) return
      cancelActiveVoice(undefined, 'PAGE_HIDDEN')
      clearPendingRetryClip()
    }
    const onPageHide = () => {
      cancelActiveVoice(undefined, 'PAGE_HIDDEN')
      clearPendingRetryClip()
    }
    document.addEventListener('visibilitychange', onHidden)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onHidden)
      window.removeEventListener('pagehide', onPageHide)
      cancelActiveVoice()
      clearPendingRetryClip()
    }
  }, [cancelActiveVoice, clearPendingRetryClip])

  const createServerVoiceCallbacks = useCallback((token: number) => {
    let partial = ''
    const stale = () => token !== voiceSessionTokenRef.current
    const startElapsedClock = () => {
      if (elapsedTimerRef.current !== null) return
      const startedAt = Date.now()
      elapsedTimerRef.current = window.setInterval(() => {
        setVoiceElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1_000)))
      }, 250)
    }

    return {
      onPermissionState: (state: 'prompt' | 'granted') => {
        if (stale() || voiceStatusRef.current === 'committing') return
        setVoiceStage(state === 'prompt' ? 'prompting-permission' : 'opening-mic')
      },
      onPermissionGrantedOnly: () => {
        if (stale()) return
        dictationRef.current = undefined
        resetVoiceUi('idle')
        setVoiceNotice('麦克风已开启，请按住说话。')
      },
      onRecordingStarted: () => {
        if (stale() || voiceStatusRef.current === 'committing') return
        setVoiceRecordingStarted(true)
        setVoiceElapsedSec(0)
        startElapsedClock()
        voiceStatusRef.current = 'holding'
        setVoiceStatus('holding')
        setVoiceStage(voiceReadyRef.current ? 'recording' : 'buffering')
      },
      onAudioLevel: (rms: number) => {
        if (stale() || voiceStatusRef.current === 'committing') return
        const base = Math.max(0.14, Math.min(1, rms))
        setVoiceLevels([
          toLevelBucket(base * 0.65),
          toLevelBucket(base * 0.92),
          toLevelBucket(base),
          toLevelBucket(base * 0.85),
          toLevelBucket(base * 0.58),
        ])
      },
      onRemainingSeconds: (secondsLeft: number) => {
        if (stale() || voiceStatusRef.current === 'committing') return
        setVoiceRemainingSec(secondsLeft)
      },
      onConnectionSlow: (tier: 'slow-1s' | 'slow-3s') => {
        if (stale() || voiceStatusRef.current === 'committing' || voiceReadyRef.current) return
        setVoiceStage(tier)
      },
      onMicInterrupted: () => {
        if (stale()) return
        setVoiceNotice('麦克风被系统中断，正在识别已录内容…')
      },
      onReady: () => {
        if (stale()) return
        voiceReadyRef.current = true
        if (voiceStatusRef.current === 'committing') return
        voiceStatusRef.current = 'holding'
        setVoiceStatus('holding')
        setVoiceStage('recording')
      },
      onInterim: (interim: string) => {
        if (stale()) return
        partial = interim
        setInterimTranscript(interim)
      },
      onResult: (spoken: string) => {
        if (stale()) return
        dictationRef.current = undefined
        clearPendingRetryClip()
        resetVoiceUi('idle')
        if (spoken.trim().length > 0) {
          appendSpokenText(spoken)
        } else {
          setVoiceNotice('未识别到有效语音内容，请再试一次或直接输入文字。')
        }
      },
      onEmpty: () => {
        if (stale()) return
        dictationRef.current = undefined
        const wasCommitting = voiceStatusRef.current === 'committing'
        resetVoiceUi('idle')
        if (wasCommitting) {
          setVoiceNotice('未识别到有效语音内容，请再试一次或直接输入文字。')
        }
      },
      onError: (reason: PrevisitVoiceErrorReason, message: string, retryClip?: RecordedVoiceClip) => {
        if (stale()) return
        dictationRef.current = undefined
        resetVoiceUi('idle')
        if (retryClip !== undefined) {
          retainPendingRetryClip(retryClip)
        }
        if (reason === 'network') {
          recoverPartialDictation(partial, '院内', retryClip !== undefined)
        } else {
          setVoiceError(message)
        }
      },
    }
  }, [appendSpokenText, clearPendingRetryClip, recoverPartialDictation, resetVoiceUi, retainPendingRetryClip])

  const startWebSpeechFallback = useCallback(() => {
    if (!speechCtor) {
      resetVoiceUi('idle')
      setVoiceError('当前语音服务不可用，请直接输入文字回复。')
      return
    }
    const token = ++voiceSessionTokenRef.current
    setVoiceError('')
    setVoiceNotice('')
    setInterimTranscript('')
    webSpeechFinalsRef.current = []
    webSpeechInterimRef.current = ''
    webSpeechCancelledRef.current = false
    voiceStatusRef.current = 'holding'
    setVoiceStatus('holding')
    setVoiceStage('recording')

    try {
      const recognition = new speechCtor()
      recognition.lang = 'zh-CN'
      recognition.continuous = true
      recognition.interimResults = true
      recognition.maxAlternatives = 1

      recognition.onresult = (event) => {
        if (token !== voiceSessionTokenRef.current) return
        let latestInterim = ''
        const startIndex = event.resultIndex ?? 0
        for (let i = startIndex; i < event.results.length; i += 1) {
          const result = event.results[i]
          const chunk = result?.[0]?.transcript?.trim() ?? ''
          if (!chunk) continue
          if (result?.isFinal !== false) {
            webSpeechFinalsRef.current.push(chunk)
          } else {
            latestInterim = latestInterim ? `${latestInterim}${chunk}` : chunk
          }
        }
        webSpeechInterimRef.current = latestInterim
        setInterimTranscript([...webSpeechFinalsRef.current, latestInterim].filter(Boolean).join('，'))
      }

      recognition.onerror = (event) => {
        if (token !== voiceSessionTokenRef.current) return
        const code = event?.error ?? 'unknown'
        if (code === 'aborted' || code === 'no-speech') return
        if (webSpeechStopTimerRef.current !== null) {
          window.clearTimeout(webSpeechStopTimerRef.current)
          webSpeechStopTimerRef.current = null
        }
        recognition.onresult = null
        recognition.onerror = null
        recognition.onend = null
        recognitionRef.current = undefined
        resetVoiceUi('idle')
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setVoiceError('麦克风或语音识别权限未开启，请在浏览器设置中允许后重试，或直接打字输入。')
        } else if (code === 'audio-capture') {
          setVoiceError('未检测到可用麦克风设备，请检查后重试，或直接打字输入。')
        } else if (code === 'network') {
          const combined = [...webSpeechFinalsRef.current, webSpeechInterimRef.current].filter(Boolean).join('，')
          recoverPartialDictation(combined, '浏览器')
        } else {
          setVoiceError('浏览器语音识别暂不可用，请重试或直接输入文字。')
        }
      }

      recognition.onend = () => {
        if (token !== voiceSessionTokenRef.current) return
        if (webSpeechStopTimerRef.current !== null) {
          window.clearTimeout(webSpeechStopTimerRef.current)
          webSpeechStopTimerRef.current = null
        }
        recognitionRef.current = undefined
        if (webSpeechCancelledRef.current) {
          resetVoiceUi('idle')
          return
        }
        const combined = [...webSpeechFinalsRef.current, webSpeechInterimRef.current]
          .map(part => part.trim())
          .filter(Boolean)
          .join('，')
          .trim()
        resetVoiceUi('idle')
        if (combined.length > 0) {
          appendSpokenText(combined)
        } else {
          setVoiceNotice('未识别到有效语音内容，请再试一次或直接输入文字。')
        }
      }

      recognitionRef.current = recognition
      recognition.start()
    } catch {
      recognitionRef.current = undefined
      resetVoiceUi('idle')
      setVoiceError('语音识别启动失败，请检查麦克风后重试，或直接输入文字。')
    }
  }, [appendSpokenText, recoverPartialDictation, resetVoiceUi, speechCtor])

  const startVoiceCapture = useCallback(async () => {
    if (disabled || receiptActive || !voiceAllowed || voiceStatusRef.current !== 'idle' || document.hidden) return
    onStopReadAloud()
    setVoiceError('')
    setVoiceNotice('')
    setLastSpokenUndo(null)
    clearPendingRetryClip()

    let resolved = getCachedPrevisitVoiceCapabilities(page) ?? capabilities
    if (!resolved) {
      const probe = new AbortController()
      voiceProbeRef.current = probe
      voiceStatusRef.current = 'connecting'
      setVoiceStatus('connecting')
      setVoiceStage('opening-mic')
      try {
        resolved = await fetchPrevisitVoiceCapabilities(page, probe.signal)
      } catch {
        if (!probe.signal.aborted) {
          resetVoiceUi('idle')
          setVoiceError('无法确认语音服务状态，未开始录音。请检查网络后再试或直接输入文字。')
        }
        return
      } finally {
        if (voiceProbeRef.current === probe) voiceProbeRef.current = null
      }
      if (probe.signal.aborted || document.hidden) return
      setCapabilities(resolved)
    }

    if (resolved.sttAvailable && page) {
      const token = ++voiceSessionTokenRef.current
      setVoiceError('')
      setVoiceNotice('')
      setInterimTranscript('')
      voiceReadyRef.current = false
      voiceStatusRef.current = 'connecting'
      setVoiceStatus('connecting')
      setVoiceStage('opening-mic')
      dictationRef.current = startPrevisitVoice(page, createServerVoiceCallbacks(token))
      return
    }

    if (resolved.browserFallbackAllowed && speechCtor) {
      startWebSpeechFallback()
      return
    }

    resetVoiceUi('idle')
    setVoiceMode(false)
    setVoiceError(resolved.browserFallbackAllowed
      ? '当前语音服务不可用，请直接输入文字回复。'
      : '当前无法使用语音，请用文字回复。')
  }, [
    capabilities,
    clearPendingRetryClip,
    createServerVoiceCallbacks,
    disabled,
    onStopReadAloud,
    page,
    receiptActive,
    resetVoiceUi,
    speechCtor,
    startWebSpeechFallback,
    voiceAllowed,
  ])

  const stopVoiceCapture = useCallback(() => {
    if (voiceProbeRef.current) {
      cancelActiveVoice()
      return
    }
    const status = voiceStatusRef.current
    if (status !== 'connecting' && status !== 'holding') return

    if (dictationRef.current) {
      clearElapsedTimer()
      voiceStatusRef.current = 'committing'
      setVoiceStatus('committing')
      setVoiceStage('submitting')
      dictationRef.current.stop()
      return
    }

    const recognition = recognitionRef.current
    if (recognition) {
      const token = voiceSessionTokenRef.current
      voiceStatusRef.current = 'committing'
      setVoiceStatus('committing')
      webSpeechStopTimerRef.current = window.setTimeout(() => {
        if (token !== voiceSessionTokenRef.current) return
        webSpeechStopTimerRef.current = null
        recognition.onresult = null
        recognition.onerror = null
        recognition.onend = null
        recognitionRef.current = undefined
        const combined = [...webSpeechFinalsRef.current, webSpeechInterimRef.current]
          .map(part => part.trim())
          .filter(Boolean)
          .join('，')
          .trim()
        resetVoiceUi('idle')
        if (combined.length > 0) {
          appendSpokenText(combined)
        } else {
          setVoiceNotice('未识别到有效语音内容，请再试一次或直接输入文字。')
        }
      }, 1_500)
      try {
        recognition.stop()
      } catch {
        if (webSpeechStopTimerRef.current !== null) {
          window.clearTimeout(webSpeechStopTimerRef.current)
          webSpeechStopTimerRef.current = null
        }
        recognitionRef.current = undefined
        resetVoiceUi('idle')
      }
      return
    }

    resetVoiceUi('idle')
  }, [appendSpokenText, cancelActiveVoice, clearElapsedTimer, resetVoiceUi])

  const handleVoiceHoldCancel = useCallback((reason?: string, cause?: VoiceButtonCancelCause) => {
    if ((cause === 'pointercancel' || cause === 'blur') && dictationRef.current?.isAwaitingPermission?.()) {
      dictationRef.current.markPermissionInterrupted?.()
      return
    }
    if (cause === 'pointercancel' && dictationRef.current?.hasRecordedAudio?.()) {
      stopVoiceCapture()
      return
    }
    cancelActiveVoice(reason, cause === 'pointercancel' ? 'POINTER_CANCELLED' : 'USER_CANCELLED')
  }, [cancelActiveVoice, stopVoiceCapture])

  const handleRetryPendingClip = useCallback(() => {
    if (!page || !pendingRetryClip || disabled || receiptActive || voiceStatusRef.current !== 'idle') return
    const clip = pendingRetryClip
    clearPendingRetryClip()
    const token = ++voiceSessionTokenRef.current
    setVoiceError('')
    setVoiceNotice('')
    setInterimTranscript('')
    voiceReadyRef.current = false
    voiceStatusRef.current = 'committing'
    setVoiceStatus('committing')
    setVoiceStage('submitting')
    dictationRef.current = replayPrevisitVoiceClip(page, clip, createServerVoiceCallbacks(token))
  }, [clearPendingRetryClip, createServerVoiceCallbacks, disabled, page, pendingRetryClip, receiptActive])

  const voiceActive = voiceStatus !== 'idle'
  const voiceButton = usePrevisitVoiceButton({
    active: voiceActive,
    disabled: disabled || receiptActive || voiceStatus === 'committing',
    onBeginHold: () => {
      void startVoiceCapture()
    },
    onCommitHold: stopVoiceCapture,
    onCancelHold: handleVoiceHoldCancel,
  })

  const clearOnManualEdit = useCallback(() => {
    setLastSpokenUndo(null)
    if (voiceNotice) setVoiceNotice('')
    if (voiceError) setVoiceError('')
  }, [voiceError, voiceNotice])

  const toggleVoiceMode = useCallback(() => {
    if (!voiceAllowed) {
      setVoiceError('')
      setVoiceNotice('当前无法使用语音，请用文字回复。')
      return
    }
    if (voiceMode) {
      cancelActiveVoice()
      setVoiceError('')
      setVoiceNotice('')
      setVoiceMode(false)
      window.requestAnimationFrame?.(() => {
        onFocusComposer()
      })
      return
    }
    const known = getCachedPrevisitVoiceCapabilities(page) ?? capabilities
    if (known && !known.sttAvailable && (!known.browserFallbackAllowed || !speechCtor)) {
      setVoiceError('')
      setVoiceNotice(known.browserFallbackAllowed
        ? '当前语音服务不可用，请直接输入文字回复。'
        : '当前无法使用语音，请用文字回复。')
      return
    }
    setVoiceError('')
    setVoiceNotice('')
    setVoiceMode(true)
  }, [cancelActiveVoice, capabilities, onFocusComposer, page, speechCtor, voiceAllowed, voiceMode])

  const renderVoiceControl = (slotProps: VoiceControlSlotProps) => (
    <button
      type="button"
      className={voiceMode ? 'ic voice-on' : 'ic'}
      aria-label={voiceMode ? '切换回文字输入' : '语音输入'}
      aria-pressed={voiceMode}
      disabled={slotProps.busy || voiceStatus === 'committing'}
      onClick={toggleVoiceMode}
    >
      {voiceMode ? <Keyboard /> : <Mic />}
    </button>
  )

  const hasTrayContent = !receiptActive && (
    voiceMode
    || voiceStatus !== 'idle'
    || pendingRetryClip !== null
    || lastSpokenUndo !== null
    || voiceNotice.length > 0
    || voiceError.length > 0
  )

  const isListeningState = voiceStatus === 'connecting' || voiceStatus === 'holding'
  const isCommitting = voiceStatus === 'committing'
  const elapsedText = `${String(Math.floor(voiceElapsedSec / 60)).padStart(2, '0')}:${String(voiceElapsedSec % 60).padStart(2, '0')}`
  const activeStatusText = voiceStage === 'prompting-permission'
    ? '请允许使用麦克风…'
    : voiceStage === 'opening-mic'
      ? '正在开启麦克风…'
      : voiceStage === 'buffering'
        ? '已在录音，正在连接语音服务，可直接继续说话'
        : voiceStage === 'slow-1s'
          ? '已开始录音，正在建立语音连接…'
          : voiceStage === 'slow-3s'
            ? '网络较慢，已在本地缓存录音，请继续说话'
            : voiceStatus === 'holding'
              ? '正在录音，松开结束（上滑取消）'
              : '正在连接语音识别…'
  const voiceBarText = voiceButton.slideCancelling
    ? '松开取消本次语音输入'
    : interimTranscript.length > 0
      ? interimTranscript
      : isCommitting
        ? (voiceReadyRef.current ? '正在整理语音转写…' : '正在提交语音…')
        : voiceStatus !== 'idle'
          ? activeStatusText
          : voiceNotice
  const holdAriaLabel = isCommitting
    ? '正在转写语音'
    : voiceButton.slideCancelling
      ? '松开取消语音输入'
      : isListeningState
        ? '松开结束语音输入'
        : '按住说话'
  const holdLabel = isCommitting
    ? '正在转写…'
    : voiceButton.slideCancelling
      ? '松开 取消'
      : voiceStatus === 'connecting'
        ? (voiceRecordingStarted ? '松开 结束' : '正在连接…')
        : voiceStatus === 'holding'
          ? '松开 结束'
          : '按住说话'
  const holdBarClassName = [
    'cm-voice-hold-bar',
    isListeningState ? 'is-holding' : '',
    voiceButton.slideCancelling ? 'is-cancelling' : '',
    isCommitting ? 'is-committing' : '',
  ].filter(Boolean).join(' ')

  const tray = hasTrayContent ? (
    <div className="cm-voice-tray">
      {voiceError.length > 0 && (
        <p className="cm-voice-error" role="alert">
          {voiceError}
        </p>
      )}
      {voiceStatus === 'idle' && pendingRetryClip !== null ? (
        <div className="cm-voice-live-bar is-retry" role="status" aria-live="polite">
          <span className="cm-voice-live-text">
            已保留本次录音（{(pendingRetryClip.durationMs / 1_000).toFixed(1)} 秒）
          </span>
          <button
            type="button"
            className="cm-voice-retry-btn"
            disabled={disabled}
            onClick={handleRetryPendingClip}
          >
            重新识别
          </button>
          <button
            type="button"
            className="cm-voice-cancel-btn"
            onClick={clearPendingRetryClip}
          >
            丢弃
          </button>
        </div>
      ) : voiceStatus === 'idle' && lastSpokenUndo !== null && voiceNotice.length === 0 ? (
        <div className="cm-voice-live-bar" role="status" aria-live="polite">
          <span className="cm-voice-live-text">已填入语音文字，请核对编辑后点击发送</span>
          {voiceAllowed && (
            <button
              type="button"
              className="cm-voice-cancel-btn"
              disabled={disabled}
              onClick={toggleVoiceMode}
            >
              继续语音
            </button>
          )}
          <button
            type="button"
            className="cm-voice-cancel-btn"
            onClick={() => {
              update(lastSpokenUndo.previousText)
              setLastSpokenUndo(null)
            }}
          >
            撤回
          </button>
        </div>
      ) : voiceBarText.length > 0 ? (
        <div
          className={`cm-voice-live-bar${voiceButton.slideCancelling ? ' is-cancelling' : voiceStatus !== 'idle' ? ' is-active' : ''}`}
          role="status"
          aria-live="polite"
        >
          {voiceStatus !== 'idle' && voiceRecordingStarted && !isCommitting && !voiceButton.slideCancelling ? (
            <span className="cm-voice-waveform" aria-hidden="true">
              {voiceLevels.map((bucket, idx) => (
                <span key={idx} className="cm-voice-wave-bar" data-level={String(bucket)} />
              ))}
            </span>
          ) : voiceStatus !== 'idle' ? (
            <span
              className={`cm-voice-dot${isCommitting ? ' is-committing' : voiceButton.slideCancelling ? ' is-cancelling' : ''}`}
              aria-hidden="true"
            />
          ) : null}
          <span className="cm-voice-live-text">{voiceBarText}</span>
          {voiceRecordingStarted && isListeningState && (
            <span className="cm-voice-timer" aria-label={`已录音 ${voiceElapsedSec} 秒`}>
              {voiceRemainingSec !== null && voiceRemainingSec <= 10 ? `剩 ${voiceRemainingSec}s` : elapsedText}
            </span>
          )}
        </div>
      ) : null}
      {voiceMode && (
        <button
          type="button"
          className={holdBarClassName}
          aria-label={holdAriaLabel}
          aria-pressed={isListeningState}
          title="按住开始说话，松开转文字，上滑取消"
          disabled={disabled || isCommitting}
          onBlur={voiceButton.onBlur}
          onContextMenu={voiceButton.onContextMenu}
          onKeyDown={voiceButton.onKeyDown}
          onKeyUp={voiceButton.onKeyUp}
          onLostPointerCapture={voiceButton.onLostPointerCapture}
          onPointerCancel={voiceButton.onPointerCancel}
          onPointerDown={voiceButton.onPointerDown}
          onPointerMove={voiceButton.onPointerMove}
          onPointerUp={voiceButton.onPointerUp}
        >
          {holdLabel}
        </button>
      )}
    </div>
  ) : null

  return {
    active: voiceActive,
    clearOnManualEdit,
    renderVoiceControl,
    tray,
  }
}
