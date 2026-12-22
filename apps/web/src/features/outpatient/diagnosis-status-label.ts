import type { DiagnosisVerificationStatus } from '@clinmesh/contracts/his'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export function diagnosisStatusLabel(
  locale: WorkspaceLocale,
  status: DiagnosisVerificationStatus = 'provisional',
): string {
  return locale === 'zh-CN'
    ? { unconfirmed: '初步', provisional: '初步', confirmed: '已确认', refuted: '已排除' }[status]
    : { unconfirmed: 'Suspected', provisional: 'Provisional', confirmed: 'Confirmed', refuted: 'Refuted' }[status]
}
