import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { useEffect, useRef } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { useSpeechPlayback, useVoiceConfig, useVoiceSettings } from '../voice/index.ts'

export function useConsultationSpeech({
  caseId = 'consultation-case',
  consultation,
  locale,
  patientBirthDate,
  patientGender,
  readOnly,
}: {
  caseId?: string | undefined
  consultation: NonNullable<DoctorCaseDetail['consultation']>
  locale: WorkspaceLocale
  patientBirthDate?: string | undefined
  patientGender?: string | undefined
  readOnly: boolean
}) {
  const voiceSettings = useVoiceSettings()
  const { config: voiceConfig, moduleDisabled, policyDisabled } = useVoiceConfig()
  const speech = useSpeechPlayback({
    ttsProvider: voiceConfig.ttsProvider,
    locale,
    resetKey: caseId,
    policyDisabled: moduleDisabled || policyDisabled,
    browserFallbackAllowed: voiceConfig.browserFallbackAllowed,
    voices: voiceConfig.voices,
    ttsOptions: voiceConfig.ttsOptions,
  })
  const knownTurnIdsRef = useRef<Set<string> | null>(null)
  const knownCaseIdRef = useRef(caseId)
  const speakRef = useRef(speech.speak)
  useEffect(() => { speakRef.current = speech.speak }, [speech.speak])

  useEffect(() => {
    if (knownCaseIdRef.current !== caseId || knownTurnIdsRef.current === null) {
      knownCaseIdRef.current = caseId
      knownTurnIdsRef.current = new Set(consultation.turns.map(turn => turn.id))
      return
    }
    const known = knownTurnIdsRef.current
    const newlyArrivedPatientTurns = consultation.turns.filter(
      turn => !known.has(turn.id) && turn.speaker === 'patient' && turn.kind === 'text',
    )
    for (const turn of consultation.turns) {
      known.add(turn.id)
    }
    const latestNew = newlyArrivedPatientTurns.at(-1)
    if (latestNew !== undefined && !moduleDisabled && !policyDisabled && voiceSettings.autoSpeakPatient && !readOnly) {
      void speakRef.current(latestNew.id, latestNew.messageText, {
        patientGender,
        patientBirthDate,
        silentOnUnsupported: true,
      })
    }
  }, [caseId, consultation.turns, patientBirthDate, patientGender, readOnly, moduleDisabled, policyDisabled, voiceSettings.autoSpeakPatient])

  return speech
}
