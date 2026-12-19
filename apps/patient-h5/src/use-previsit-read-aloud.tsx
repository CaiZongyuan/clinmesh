import { useCallback, useEffect, useRef, useState } from 'react'

import { resolveAudioContextCtor } from './previsit-voice.ts'

const speeds = [0.8, 1, 1.2, 1.5, 2]

export function usePrevisitReadAloud(page: string | undefined, blocked: boolean, latest: { id: string; text: string }) {
  const [automatic, setAutomatic] = useState(false)
  const [speed, setSpeed] = useState(1)
  const rate = useRef(1)
  const lastRead = useRef<string | null>(null)
  const sharedAudio = useRef<AudioContext | null>(null)
  const available = Boolean(page && resolveAudioContextCtor())

  const active = useRef<{ controller: AbortController; audio: AudioContext; source?: AudioBufferSourceNode } | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null)

  const stop = useCallback(() => {
    if (!active.current) return
    const { controller, audio, source } = active.current
    active.current = null
    setPlaying(null)
    controller.abort()
    source?.stop()
    if (sharedAudio.current !== audio) void audio.close().catch(() => {})
  }, [])

  const disableAuto = useCallback(() => {
    stop()
    setAutomatic(false)
    void sharedAudio.current?.close().catch(() => {})
    sharedAudio.current = null
  }, [stop])

  useEffect(() => {
    if (blocked) stop()
  }, [blocked, stop])

  useEffect(() => {
    const onVisibility = () => { if (document.hidden) disableAuto() }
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
    const Audio = resolveAudioContextCtor()
    if (!page || !Audio || blocked || document.hidden) return
    const controller = new AbortController()
    let message = '朗读失败，请重试或查看文字。'
    try {
      // 在点击手势内启动音频上下文，以便移动浏览器播放异步返回的 WAV。
      const audio = sharedAudio.current ?? new Audio()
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
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
        }),
        audio.resume(),
      ])
      if (response.status === 503 || response.status === 404) message = '院内朗读服务暂不可用，请查看文字。'
      if (response.status === 429) message = '朗读请求较多，请稍后重试。'
      if (!response.ok || response.headers.get('content-type') !== 'audio/wav') throw new Error(message)
      const buffer = await audio.decodeAudioData(await response.arrayBuffer())
      if (active.current?.controller !== controller) return
      const source = audio.createBufferSource()
      source.playbackRate.value = rate.current
      source.buffer = buffer
      source.connect(audio.destination)
      source.onended = () => { if (!controller.signal.aborted) stop() }
      source.start()
      active.current.source = source
    } catch {
      if (controller.signal.aborted) return
      stop()
      setFailure({ id, message })
    }
  }, [blocked, page, stop])

  useEffect(() => {
    if (!automatic || blocked || latest.id === lastRead.current) return
    lastRead.current = latest.id
    void play(latest.id, latest.text, true)
  }, [automatic, blocked, latest.id, latest.text, play])

  function toggleAuto() {
    if (automatic) return disableAuto()
    lastRead.current = latest.id
    setAutomatic(true)
    void play(latest.id, latest.text, true)
  }

  const autoButton = available && (
    <button type="button" className="cm-auto-read" aria-label="自动朗读" aria-pressed={automatic}
      title={automatic ? '关闭自动朗读' : '开启自动朗读'} disabled={blocked && !automatic} onClick={toggleAuto}>
      <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path fill="currentColor" d="M3 9h4l6-5v16l-6-5H3z" />
        <path d={automatic ? 'M17 9q3 3 0 6m2-9q6 6 0 12' : 'm17 10 4 4m0-4-4 4'} />
      </svg>
    </button>
  )

  function renderReadAloud(id: string, text: string) {
    if (!available || !text.trim()) return null
    const reading = playing === id
    return (
      <div className="cm-read-tools">
        <button className="cm-read-aloud" type="button" disabled={blocked} aria-label={reading ? '停止朗读' : '朗读'}
          onClick={() => reading ? stop() : void play(id, text, automatic)}>
          <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
            {reading ? <rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" />
              : <path d="M3 10q0-2 2-2h2l5-4q2-1 2 1v14q0 2-2 1l-5-4H5q-2 0-2-2z M19 6q6 6 0 12" />}
          </svg>
        </button>
        <select aria-label="朗读语速" value={speed} onChange={event => {
          const value = Number(event.currentTarget.value)
          if (!speeds.includes(value)) return
          rate.current = value
          setSpeed(value)
          const source = active.current?.source
          if (source) source.playbackRate.value = value
        }}>
          {speeds.map(value => <option key={value} value={value}>语速{value.toFixed(1)}x</option>)}
        </select>
        {failure?.id === id && <span className="cm-msg-caption" role="alert">{failure.message}</span>}
      </div>
    )
  }

  return { stop, disableAuto, renderReadAloud, autoButton }
}
