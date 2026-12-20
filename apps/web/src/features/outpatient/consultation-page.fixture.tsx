import type { ComponentProps } from 'react'
import { ConsultationPage } from './consultation-page.tsx'
import { useConsultationInput } from './use-consultation-input.ts'
import { useConsultationSpeech } from './use-consultation-speech.ts'

export function ConsultationPageHarness(props: Omit<ComponentProps<typeof ConsultationPage>, 'speech' | 'input'> & { caseId?: string }) {
  const speech = useConsultationSpeech(props)
  const input = useConsultationInput(props, speech.interrupt)
  return <ConsultationPage {...props} input={input} speech={speech} />
}
