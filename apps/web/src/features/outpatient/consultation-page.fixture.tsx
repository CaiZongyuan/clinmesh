import type { ComponentProps } from 'react'
import { ConsultationPage } from './consultation-page.tsx'
import { useConsultationSpeech } from './use-consultation-speech.ts'

export function ConsultationPageHarness(props: Omit<ComponentProps<typeof ConsultationPage>, 'speech'>) {
  const speech = useConsultationSpeech(props)
  return <ConsultationPage {...props} speech={speech} />
}
