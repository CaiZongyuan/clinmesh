import type { VoiceConfigResponse, VoiceId, VoiceTtsProvider } from '@clinmesh/contracts/voice'
import { useCallback, useEffect, useRef, useState } from 'react'
import { isModuleDisabledError } from '../../shell/module-availability.ts'
import { VoiceApiError, splitIntoSpeechChunks, synthesizeSpeechWav } from './voice-api.ts'
import { readVoiceSettings } from './voice-settings-storage.ts'

export interface SpeakOptions {
  voice?: VoiceId | undefined
  patientGender?: string | undefined
  patientBirthDate?: string | undefined
  rate?: number | undefined
  silentOnUnsupported?: boolean | undefined
}

export interface UseSpeechPlaybackOptions {
  ttsProvider: VoiceTtsProvider
  locale: 'zh-CN' | 'en-US'
  resetKey?: string | undefined
  policyDisabled?: boolean | undefined
  browserFallbackAllowed?: boolean | undefined
  voices?: VoiceConfigResponse['voices'] | undefined
  ttsOptions?: VoiceConfigResponse['ttsOptions'] | undefined
}

export interface UseSpeechPlaybackResult {
  speakingId: string | null
  isSpeaking: boolean
  error: string | null
  speak: (id: string, text: string, options?: SpeakOptions) => Promise<void>
  toggleSpeak: (id: string, text: string, options?: SpeakOptions) => Promise<void>
  interrupt: () => void
}

const BROWSER_TTS_UNAVAILABLE_ERRORS = new Set([
  'synthesis-failed',
  'synthesis-unavailable',
  'voice-unavailable',
  'audio-hardware',
  'audio-busy',
  'language-unavailable',
  'not-allowed',
])

class BrowserSpeechUnavailableError extends Error {
  readonly code: string
  constructor(code: string, locale: 'zh-CN' | 'en-US') {
    super(locale === 'zh-CN' ? '当前环境暂不支持语音播报，可继续阅读文字。' : 'Speech playback is unavailable in this environment.')
    this.name = 'BrowserSpeechUnavailableError'
    this.code = code
  }
}

function speakWithBrowserSynthesis(
  text: string,
  locale: 'zh-CN' | 'en-US',
  rate: number,
  isCancelled: () => boolean,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (typeof window === 'undefined' || typeof window.speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') {
      reject(new BrowserSpeechUnavailableError('unsupported', locale))
      return
    }
    if (isCancelled()) {
      resolve()
      return
    }
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = locale
    utterance.rate = Math.max(0.5, Math.min(2, rate))
    utterance.onend = () => resolve()
    utterance.onerror = (event) => {
      if (isCancelled() || event.error === 'interrupted' || event.error === 'canceled') {
        resolve()
        return
      }
      if (BROWSER_TTS_UNAVAILABLE_ERRORS.has(event.error)) {
        reject(new BrowserSpeechUnavailableError(event.error, locale))
        return
      }
      reject(new Error(locale === 'zh-CN' ? '语音播报未完成，可继续阅读文字。' : `Speech playback error: ${event.error}`))
    }
    window.speechSynthesis.speak(utterance)
  })
}

function playWavBlob(
  blob: Blob,
  audioRef: { current: HTMLAudioElement | null },
  releasePlaybackRef: { current: (() => void) | null },
  isCancelled: () => boolean,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (isCancelled()) {
      resolve()
      return
    }
    const url = URL.createObjectURL(blob)
    const audio = new Audio(url)
    audioRef.current = audio

    let released = false
    const cleanup = () => {
      if (released) return
      released = true
      if (releasePlaybackRef.current === release) releasePlaybackRef.current = null
      if (audioRef.current === audio) audioRef.current = null
      audio.onended = null
      audio.onerror = null
      audio.onpause = null
      URL.revokeObjectURL(url)
    }

    const release = () => { cleanup(); resolve() }
    releasePlaybackRef.current = release
    audio.onended = () => {
      cleanup()
      resolve()
    }
    audio.onerror = () => {
      cleanup()
      if (isCancelled()) resolve()
      else reject(new Error('Failed to decode synthesized WAV audio'))
    }
    audio.onpause = () => {
      if (isCancelled()) {
        cleanup()
        resolve()
      }
    }

    void audio.play().catch((err: unknown) => {
      cleanup()
      if (isCancelled()) resolve()
      else reject(err instanceof Error ? err : new Error('Browser blocked audio playback'))
    })
  })
}

export function useSpeechPlayback(options: UseSpeechPlaybackOptions): UseSpeechPlaybackResult {
  const [speakingId, setSpeakingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const configRef = useRef(options)
  configRef.current = options
  const ttsProviderRef = useRef(options.ttsProvider)
  const localeRef = useRef(options.locale)
  const policyDisabledRef = useRef(options.policyDisabled === true)
  policyDisabledRef.current = options.policyDisabled === true
  useEffect(() => { ttsProviderRef.current = options.ttsProvider }, [options.ttsProvider])
  useEffect(() => { localeRef.current = options.locale }, [options.locale])

  const generationRef = useRef(0)
  const browserPlaybackGenerationRef = useRef<number | null>(null)
  const speakingIdRef = useRef<string | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const releasePlaybackRef = useRef<(() => void) | null>(null)

  const interrupt = useCallback(() => {
    generationRef.current += 1
    browserPlaybackGenerationRef.current = null
    if (abortControllerRef.current !== null) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
    if (audioRef.current !== null) {
      try {
        audioRef.current.pause()
        audioRef.current.currentTime = 0
      } catch { /* ignore */ }
      audioRef.current = null
    }
    releasePlaybackRef.current?.()
    if (typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined') {
      try { window.speechSynthesis.cancel() } catch { /* ignore */ }
    }
    speakingIdRef.current = null
    setSpeakingId(null)
  }, [])

  const speak = useCallback(async (id: string, text: string, speakOptions?: SpeakOptions) => {
    if (policyDisabledRef.current) {
      setError(
        localeRef.current === 'zh-CN'
          ? '云语音与浏览器内置语音识别已被部署策略关闭。'
          : 'Cloud voice and browser speech recognition are closed by deployment policy.',
      )
      return
    }
    if (ttsProviderRef.current === 'unavailable') {
      if (!speakOptions?.silentOnUnsupported) {
        setError(localeRef.current === 'zh-CN' ? '当前没有可用的语音合成服务。' : 'No speech synthesis service is available.')
      }
      return
    }
    const chunks = splitIntoSpeechChunks(text)
    if (chunks.length === 0) return

    interrupt()
    const myGen = generationRef.current
    const isCancelled = () => generationRef.current !== myGen || policyDisabledRef.current
    const abortController = new AbortController()
    abortControllerRef.current = abortController

    speakingIdRef.current = id
    setSpeakingId(id)
    setError(null)

    const settings = readVoiceSettings()
    const preferredVoice = speakOptions?.voice
      ?? (settings.preferredVoice !== 'auto' ? settings.preferredVoice : undefined)
    const resolvedVoice = configRef.current.voices?.some(voice => voice.id === preferredVoice) ? preferredVoice : undefined
    const resolvedRate = speakOptions?.rate ?? settings.speechRate

    const runWebSpeechChunks = async (startIndex: number) => {
      if (!(configRef.current.browserFallbackAllowed ?? ttsProviderRef.current === 'web-speech')) return
      const browserSpeechUnsupported = typeof window === 'undefined'
        || typeof window.speechSynthesis === 'undefined'
        || typeof SpeechSynthesisUtterance === 'undefined'
      if (browserSpeechUnsupported && speakOptions?.silentOnUnsupported) {
        return
      }
      browserPlaybackGenerationRef.current = myGen
      try {
        for (let i = startIndex; i < chunks.length; i += 1) {
          if (isCancelled()) return
          await speakWithBrowserSynthesis(chunks[i]!, localeRef.current, resolvedRate, isCancelled)
        }
      } catch (err) {
        if (err instanceof BrowserSpeechUnavailableError && speakOptions?.silentOnUnsupported) {
          return
        }
        throw err
      } finally {
        if (browserPlaybackGenerationRef.current === myGen) browserPlaybackGenerationRef.current = null
      }
    }

    try {
      if (ttsProviderRef.current === 'server') {
        const fetchChunk = (chunkText: string) => synthesizeSpeechWav(
          {
            text: chunkText,
            ...(resolvedVoice === undefined ? {} : { voice: resolvedVoice }),
            ...(configRef.current.ttsOptions?.includes('patient-demographics') ? {
              ...(speakOptions?.patientGender === undefined ? {} : { patientGender: speakOptions.patientGender }),
              ...(speakOptions?.patientBirthDate === undefined ? {} : { patientBirthDate: speakOptions.patientBirthDate }),
            } : {}),
            ...(resolvedRate === 1 || !configRef.current.ttsOptions?.includes('rate') ? {} : { rate: resolvedRate }),
          },
          abortController.signal,
          settings,
        )

        let pendingBlobPromise: Promise<Blob> | null = fetchChunk(chunks[0]!)
        for (let i = 0; i < chunks.length; i += 1) {
          if (isCancelled()) return
          let wavBlob: Blob
          try {
            wavBlob = await pendingBlobPromise!
          } catch (err) {
            if (isCancelled()) return
            if (isModuleDisabledError(err)) {
              return
            }
            if (err instanceof VoiceApiError && err.code === 'DEPLOYMENT_POLICY_DISABLED') {
              throw err
            }
            if (err instanceof VoiceApiError && err.code === 'VOICE_PROVIDER_UNCONFIGURED') {
              await runWebSpeechChunks(i)
              return
            }
            throw err
          }
          if (isCancelled()) return
          // Prefetch the next sentence chunk while the current WAV plays for seamless transitions.
          pendingBlobPromise = i + 1 < chunks.length ? fetchChunk(chunks[i + 1]!) : null
          void pendingBlobPromise?.catch(() => undefined)
          await playWavBlob(wavBlob, audioRef, releasePlaybackRef, isCancelled)
        }
      } else {
        await runWebSpeechChunks(0)
      }
    } catch (err) {
      if (!isCancelled()) {
        const message = err instanceof Error ? err.message : 'Speech playback failed'
        setError(message)
      }
    } finally {
      abortController.abort()
      if (!isCancelled()) {
        abortControllerRef.current = null
        speakingIdRef.current = null
        setSpeakingId(null)
      }
    }
  }, [interrupt])

  const toggleSpeak = useCallback(async (id: string, text: string, speakOptions?: SpeakOptions) => {
    if (speakingIdRef.current === id) {
      interrupt()
      return
    }
    await speak(id, text, speakOptions)
  }, [interrupt, speak])

  useEffect(() => {
    policyDisabledRef.current = options.policyDisabled === true
    if (options.policyDisabled || options.ttsProvider === 'unavailable'
      || (browserPlaybackGenerationRef.current !== null && options.browserFallbackAllowed === false)) {
      interrupt()
    }
  }, [options.policyDisabled, options.ttsProvider, options.browserFallbackAllowed, interrupt])

  useEffect(() => {
    interrupt()
    setError(null)
  }, [options.resetKey, interrupt])

  useEffect(() => () => {
    interrupt()
  }, [interrupt])

  return {
    speakingId,
    isSpeaking: speakingId !== null,
    error,
    speak,
    toggleSpeak,
    interrupt,
  }
}
