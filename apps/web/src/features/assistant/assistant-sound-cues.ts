import type { AssistantSoundCueMode } from './assistant-ux-storage.ts'

export type AssistantSoundCueKind = 'complete' | 'approval' | 'error'

let sharedAudioContext: AudioContext | null = null
let lastPlayedAt = 0

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const AudioCtx = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (typeof AudioCtx !== 'function') return null
  try {
    if (sharedAudioContext === null || sharedAudioContext.state === 'closed') {
      sharedAudioContext = new AudioCtx()
    }
    if (sharedAudioContext.state === 'suspended') {
      void sharedAudioContext.resume().catch(() => {})
    }
    return sharedAudioContext
  } catch {
    return null
  }
}

interface ToneSpec {
  freq: number
  startOffsetSec: number
  durationSec: number
  peakGain: number
  type: OscillatorType
}

const CUE_TONES: Readonly<Record<AssistantSoundCueKind, readonly ToneSpec[]>> = {
  complete: [
    { freq: 523.25, startOffsetSec: 0, durationSec: 0.11, peakGain: 0.045, type: 'sine' },
    { freq: 659.25, startOffsetSec: 0.085, durationSec: 0.16, peakGain: 0.05, type: 'sine' },
  ],
  approval: [
    { freq: 587.33, startOffsetSec: 0, durationSec: 0.1, peakGain: 0.055, type: 'triangle' },
    { freq: 783.99, startOffsetSec: 0.11, durationSec: 0.16, peakGain: 0.055, type: 'triangle' },
  ],
  error: [
    { freq: 329.63, startOffsetSec: 0, durationSec: 0.11, peakGain: 0.04, type: 'sine' },
    { freq: 261.63, startOffsetSec: 0.09, durationSec: 0.14, peakGain: 0.04, type: 'sine' },
  ],
}

export function shouldPlaySoundCue(mode: AssistantSoundCueMode): boolean {
  if (mode === 'off') return false
  if (mode === 'always') return true
  if (typeof document === 'undefined') return false
  return document.hidden || !document.hasFocus()
}

function synthesizeCue(kind: AssistantSoundCueKind): boolean {
  const ctx = getAudioContext()
  if (ctx === null) return false
  const now = ctx.currentTime
  const tones = CUE_TONES[kind]
  try {
    for (const tone of tones) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = tone.type
      osc.frequency.setValueAtTime(tone.freq, now + tone.startOffsetSec)
      gain.gain.setValueAtTime(0.0001, now + tone.startOffsetSec)
      gain.gain.exponentialRampToValueAtTime(tone.peakGain, now + tone.startOffsetSec + 0.015)
      gain.gain.exponentialRampToValueAtTime(
        0.0001,
        now + tone.startOffsetSec + tone.durationSec,
      )
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + tone.startOffsetSec)
      osc.stop(now + tone.startOffsetSec + tone.durationSec + 0.02)
    }
    return true
  } catch {
    return false
  }
}

export function playAssistantSoundCue(
  kind: AssistantSoundCueKind,
  mode: AssistantSoundCueMode,
): boolean {
  if (!shouldPlaySoundCue(mode)) return false
  const nowMs = Date.now()
  if (nowMs - lastPlayedAt < 600) return false
  lastPlayedAt = nowMs
  return synthesizeCue(kind)
}

export function previewAssistantSoundCue(kind: AssistantSoundCueKind = 'complete'): boolean {
  return synthesizeCue(kind)
}
