import type { ReactNode } from 'react'

export interface VoiceControlSlotProps {
  text: string
  update: (value: string) => void
  busy: boolean
  voiceAllowed: boolean
  dismiss: () => void
}

/**
 * Extension seams reserved for Wave 4 parallel capabilities:
 * - #1089 (04 语音): headerActions (read-aloud toggle), renderVoiceControl, renderReadAloud
 * - #1091 (06 试诊池): headerActions (restart trial action)
 */
export interface PrevisitExtensionSlots {
  headerActions?: ReactNode
  renderVoiceControl?: (props: VoiceControlSlotProps) => ReactNode
  renderReadAloud?: (messageId: string, text: string) => ReactNode
}
