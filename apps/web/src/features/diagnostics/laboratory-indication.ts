import type { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'

export function indicationLabel(code: string, messages: ReturnType<typeof getWorkspaceMessages>): string {
  if (code === 'fever') return messages.indication_fever
  if (code === 'postoperative-monitoring') return messages.indication_postoperativeMonitoring
  if (code === 'clinical-evaluation' || code === 'clinical-assessment') return messages.indication_clinicalEvaluation
  return code
}
