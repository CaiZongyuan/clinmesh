import type { DiagnosisVerificationStatus } from '@clinmesh/contracts/his'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

// 按 1030 模型仅展示主诊断 / 次诊断，不再将未确诊次诊断改口为“鉴别”。
export function diagnosisRoleLabel(item: { role: 'primary' | 'secondary' }, zh: boolean): string {
  return item.role === 'primary' ? (zh ? '主诊断' : 'Primary') : (zh ? '次诊断' : 'Secondary')
}

export const DIAGNOSIS_VERIFICATION_STATES = {
  unconfirmed: { zh: '疑似/待查', en: 'Suspected', variant: 'warning' },
  provisional: { zh: '初步诊断', en: 'Preliminary', variant: 'info' },
  confirmed: { zh: '确诊', en: 'Confirmed', variant: 'success' },
  refuted: { zh: '已排除', en: 'Ruled out', variant: 'secondary' },
} as const

export type DiagnosisStatusBadgeVariant = (typeof DIAGNOSIS_VERIFICATION_STATES)[DiagnosisVerificationStatus]['variant']

export function diagnosisStatusLabel(
  locale: WorkspaceLocale,
  status: DiagnosisVerificationStatus = 'provisional',
): string {
  return DIAGNOSIS_VERIFICATION_STATES[status][locale === 'zh-CN' ? 'zh' : 'en']
}

export function diagnosisStatusVariant(
  status: DiagnosisVerificationStatus = 'provisional',
): DiagnosisStatusBadgeVariant {
  return DIAGNOSIS_VERIFICATION_STATES[status].variant
}

export function diagnosisVerificationOptions(
  locale: WorkspaceLocale,
): Array<{ value: DiagnosisVerificationStatus; label: string }> {
  return (Object.keys(DIAGNOSIS_VERIFICATION_STATES) as DiagnosisVerificationStatus[]).map(value => ({
    value,
    label: diagnosisStatusLabel(locale, value),
  }))
}
