import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { useVoiceCapture, useVoiceConfig, useVoiceSettings } from '../voice/index.ts'
import type { ConsultationPageAction } from './consultation-page.tsx'
import { useFloatingConsultationStore } from './floating-consultation-store.ts'

export function useConsultationInput({
  action, caseId = 'consultation-case', consultation, locale, readOnly,
}: {
  action: ConsultationPageAction
  caseId?: string
  consultation: NonNullable<DoctorCaseDetail['consultation']>
  locale: WorkspaceLocale
  readOnly: boolean
}, interrupt: () => void) {
  const { config, moduleDisabled, policyDisabled } = useVoiceConfig()
  const settings = useVoiceSettings()
  const draft = useFloatingConsultationStore(state => state.draftsByCaseId[caseId] ?? '')
  const setDraft = (text: string) => useFloatingConsultationStore.getState().setDraft(caseId, text)
  const [followBottomNonce, setFollowBottomNonce] = useState(0)
  const followBottom = () => setFollowBottomNonce(current => current + 1)
  const lastTextTurn = consultation.turns.findLast(turn => turn.kind === 'text')
  const unanswered = lastTextTurn?.speaker === 'doctor'
  const replyStatus = consultation.replyAttempt?.doctorTurnId === lastTextTurn?.id
    ? consultation.replyAttempt?.status : undefined
  const replyExecuting = unanswered && (consultation.awaitingHuman || replyStatus === 'executing')

  const submitDoctorQuestion = (rawText: string) => {
    const cleaned = rawText.trim()
    if (!cleaned || readOnly || action.pending || unanswered) return false
    interrupt()
    action.onAsk(cleaned)
    followBottom()
    return true
  }

  const capture = useVoiceCapture({
    sttProvider: config.sttProvider,
    locale,
    destination: 'consultation',
    resetKey: caseId,
    deviceId: settings.selectedDeviceId,
    disabled: readOnly || moduleDisabled || consultation.mode === 'face-to-face',
    policyDisabled: moduleDisabled || policyDisabled,
    browserFallbackAllowed: config.browserFallbackAllowed,
    onSpeechStart: interrupt,
    onFinal: text => {
      const cleaned = text.trim()
      if (!cleaned || submitDoctorQuestion(cleaned)) return
      const current = useFloatingConsultationStore.getState().draftsByCaseId[caseId]?.trim()
      setDraft(current ? `${current} ${cleaned}` : cleaned)
    },
  })

  return {
    capture, config, moduleDisabled, policyDisabled, draft, setDraft, followBottomNonce, followBottom,
    submitDoctorQuestion, lastTextTurn, unanswered, replyStatus, replyExecuting,
  }
}
