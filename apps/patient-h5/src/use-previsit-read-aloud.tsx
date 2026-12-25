import { RotateCcw, Square, Volume2, VolumeX } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { resolveAudioContextCtor } from './previsit-voice.ts'

const SPEEDS = [0.8, 1, 1.2, 1.5, 2] as const

export interface UsePrevisitReadAloudOptions {
  readonly page: string | undefined
  readonly enabled: boolean
  readonly blocked: boolean
  readonly latest: { readonly id: string; readonly text: string } | undefined
}

export function usePrevisitReadAloud({
  page,
  enabled,
  blocked,
  latest,
}: UsePrevisitReadAloudOptions) {
  const [automatic, setAutomatic] = useState(false)
  const [speed, setSpeed] = useState<number>(1)
  const [playing, setPlaying] = useState<string | null>(null)
  const [playedIds, setPlayedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null)

  const rate = useRef(1)
  const lastRead = useRef<string | null>(null)
  const sharedAudio = useRef<AudioContext | null>(null)
  const active = useRef<{ controller: AbortController; audio: AudioContext; source?: AudioBufferSourceNode } | null>(null)

  const available = Boolean(enabled && page && resolveAudioContextCtor())

  const stop = useCallback(() => {
    if (!active.current) return
    const { controller, audio, source } = active.current
    active.current = null
    setPlaying(null)
    controller.abort()
    try {
      source?.stop()
    } catch {
      // Source may already be stopped or ended.
    }
    if (sharedAudio.current !== audio) {
      void audio.close?.().catch(() => {})
    }
  }, [])

  const disableAuto = useCallback(() => {
    stop()
    setAutomatic(false)
    void sharedAudio.current?.close?.().catch(() => {})
    sharedAudio.current = null
  }, [stop])

  useEffect(() => {
    if (blocked) stop()
  }, [blocked, stop])

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) disableAuto()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', disableAuto)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', disableAuto)
      disableAuto()
    }
  }, [disableAuto])

  const play = useCallback(async (id: string, text: string, auto: boolean) => {
    stop()
    setFailure(null)
    const AudioCtor = resolveAudioContextCtor()
    if (!enabled || !page || !AudioCtor || blocked || document.hidden || !text.trim()) return
    const controller = new AbortController()
    let message = '朗读失败，请重试或查看文字。'
    try {
      // 在用户手势内同步启动/恢复 AudioContext，以便移动浏览器播放异步返回的 WAV。
      const audio = sharedAudio.current ?? new AudioCtor()
      if (auto) sharedAudio.current = audio
      active.current = { controller, audio }
      setPlaying(id)
      const [response] = await Promise.all([
        fetch('/api/patient-channel/previsit/voice/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Patient-Page': page },
          credentials: 'same-origin',
          cache: 'no-store',
          body: JSON.stringify({ text }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        }),
        Promise.resolve(audio.resume?.()),
      ])
      if (response.status === 503 || response.status === 404) {
        message = '院内朗读服务暂不可用，请查看文字。'
      } else if (response.status === 429) {
        message = '朗读请求较多，请稍后重试。'
      }
      const contentType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
      if (!response.ok || contentType !== 'audio/wav') {
        throw new Error(message)
      }
      const buffer = await audio.decodeAudioData(await response.arrayBuffer())
      if (active.current?.controller !== controller) return
      const source = audio.createBufferSource()
      source.playbackRate.value = rate.current
      source.buffer = buffer
      source.connect(audio.destination)
      source.onended = () => {
        if (!controller.signal.aborted && active.current?.controller === controller) stop()
      }
      source.start()
      active.current.source = source
      setPlayedIds((prev) => {
        if (prev.has(id)) return prev
        const next = new Set(prev)
        next.add(id)
        return next
      })
    } catch {
      if (controller.signal.aborted) return
      stop()
      setFailure({ id, message })
    }
  }, [blocked, enabled, page, stop])

  useEffect(() => {
    if (!automatic || blocked || !latest || latest.id === lastRead.current) return
    lastRead.current = latest.id
    void play(latest.id, latest.text, true)
  }, [automatic, blocked, latest, play])

  const toggleAuto = () => {
    if (automatic) {
      disableAuto()
      return
    }
    if (!latest) return
    lastRead.current = latest.id
    setAutomatic(true)
    void play(latest.id, latest.text, true)
  }

  const autoButton = available ? (
    <button
      type="button"
      className="cm-auto-read"
      aria-label="自动朗读"
      aria-pressed={automatic}
      title={automatic ? '关闭自动朗读' : '开启自动朗读'}
      disabled={(blocked && !automatic) || !latest}
      onClick={toggleAuto}
    >
      {automatic ? <Volume2 size={18} aria-hidden="true" /> : <VolumeX size={18} aria-hidden="true" />}
    </button>
  ) : null

  const renderReadAloud = (id: string, text: string) => {
    if (!available || !text.trim()) return null
    const reading = playing === id
    const failed = failure?.id === id
    const replayed = playedIds.has(id)
    const primaryLabel = reading ? '停止朗读' : failed ? '重新朗读' : replayed ? '重播' : '朗读'
    return (
      <div className="cm-read-tools">
        <button
          className="cm-read-aloud"
          type="button"
          disabled={blocked}
          aria-label={primaryLabel}
          onClick={() => (reading ? stop() : void play(id, text, automatic))}
        >
          {reading ? (
            <Square size={15} aria-hidden="true" />
          ) : failed || replayed ? (
            <RotateCcw size={16} aria-hidden="true" />
          ) : (
            <Volume2 size={17} aria-hidden="true" />
          )}
        </button>
        {reading && (
          <button
            className="cm-read-replay"
            type="button"
            disabled={blocked}
            aria-label="重播"
            onClick={() => void play(id, text, automatic)}
          >
            <RotateCcw size={14} aria-hidden="true" />
          </button>
        )}
        <select
          aria-label="朗读语速"
          value={speed}
          onChange={(event) => {
            const value = Number(event.currentTarget.value)
            if (!SPEEDS.includes(value as (typeof SPEEDS)[number])) return
            rate.current = value
            setSpeed(value)
            const source = active.current?.source
            if (source) source.playbackRate.value = value
          }}
        >
          {SPEEDS.map((value) => (
            <option key={value} value={value}>
              语速{value.toFixed(1)}x
            </option>
          ))}
        </select>
        {failed && failure && (
          <span className="cm-msg-caption" role="alert">
            {failure.message}
          </span>
        )}
      </div>
    )
  }

  return { stop, disableAuto, renderReadAloud, autoButton }
}
