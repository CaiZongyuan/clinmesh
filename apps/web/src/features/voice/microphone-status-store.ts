import { create } from 'zustand'
import { registerSignOutCleanup } from '../../shell/sign-out-cleanup.ts'

export type VoiceMicrophoneDestination =
  | 'consultation'
  | 'ambient-scribe'
  | 'assistant-whisper'
  | 'field-dictation'

export interface MicrophoneStatusState {
  activeDestination: VoiceMicrophoneDestination | null
  activeProvider: 'server' | 'web-speech' | null
  pausedByWhisper: boolean
  resumeNotice: string | null
  onResumeClinical: (() => void) | null
  setActive: (input: {
    destination: VoiceMicrophoneDestination
    provider: 'server' | 'web-speech'
    onResumeClinical?: (() => void) | null
  }) => void
  markPausedByWhisper: (onResumeClinical?: (() => void) | null) => void
  clearActive: (destination?: VoiceMicrophoneDestination) => void
  clearPausedNotice: () => void
}

export const useMicrophoneStatusStore = create<MicrophoneStatusState>(set => ({
  activeDestination: null,
  activeProvider: null,
  pausedByWhisper: false,
  resumeNotice: null,
  onResumeClinical: null,
  setActive: ({ destination, provider, onResumeClinical }) =>
    set(state => ({
      activeDestination: destination,
      activeProvider: provider,
      pausedByWhisper: destination === 'assistant-whisper' ? state.pausedByWhisper : false,
      resumeNotice: destination === 'assistant-whisper' ? state.resumeNotice : null,
      onResumeClinical: onResumeClinical !== undefined ? onResumeClinical : state.onResumeClinical,
    })),
  markPausedByWhisper: onResumeClinical =>
    set({
      pausedByWhisper: true,
      resumeNotice: '助手私语期间已暂停诊间记录，私语结束后可手动恢复',
      onResumeClinical: onResumeClinical ?? null,
    }),
  clearActive: destination =>
    set(state => {
      if (destination !== undefined && state.activeDestination !== destination) return state
      return {
        activeDestination: null,
        activeProvider: null,
      }
    }),
  clearPausedNotice: () =>
    set({
      pausedByWhisper: false,
      resumeNotice: null,
      onResumeClinical: null,
    }),
}))

registerSignOutCleanup(() => {
  useMicrophoneStatusStore.setState({
    activeDestination: null,
    activeProvider: null,
    pausedByWhisper: false,
    resumeNotice: null,
    onResumeClinical: null,
  })
})

export function voiceDestinationLabel(destination: VoiceMicrophoneDestination, zh: boolean): string {
  switch (destination) {
    case 'consultation':
      return zh ? '语音去向：医患问诊' : 'Mic: Consultation'
    case 'ambient-scribe':
      return zh ? '语音去向：面对面诊间听写' : 'Mic: Face-to-face scribe'
    case 'assistant-whisper':
      return zh ? '语音去向：助手私语（不入病历/患者端）' : 'Mic: Assistant whisper (private)'
    case 'field-dictation':
      return zh ? '语音去向：病历口述' : 'Mic: Record dictation'
  }
}
