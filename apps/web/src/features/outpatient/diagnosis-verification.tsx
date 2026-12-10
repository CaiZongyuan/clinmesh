import type { DiagnosisDraftEntry } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export type DiagnosisVerificationStatus = NonNullable<DiagnosisDraftEntry['verificationStatus']>

const states = {
  unconfirmed: { zh: '疑似/待查', en: 'Suspected', variant: 'warning' },
  provisional: { zh: '初步诊断', en: 'Preliminary', variant: 'info' },
  confirmed: { zh: '确诊', en: 'Confirmed', variant: 'success' },
  refuted: { zh: '已排除', en: 'Ruled out', variant: 'secondary' },
} as const

export function diagnosisVerificationLabel(status: DiagnosisDraftEntry['verificationStatus'], locale: WorkspaceLocale) {
  return states[status][locale === 'zh-CN' ? 'zh' : 'en']
}

export function diagnosisVerificationOptions(locale: WorkspaceLocale) {
  return (Object.keys(states) as DiagnosisVerificationStatus[]).map(value => ({ value, label: diagnosisVerificationLabel(value, locale) }))
}

export function DiagnosisVerificationBadge({ status, locale }: { status: DiagnosisDraftEntry['verificationStatus']; locale: WorkspaceLocale }) {
  return <Badge variant={states[status].variant}>{diagnosisVerificationLabel(status, locale)}</Badge>
}
