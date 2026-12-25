import type { getWorkspaceMessages } from './workspace-i18n.ts'

export function indicationLabel(code: string, messages: ReturnType<typeof getWorkspaceMessages>): string {
  if (code === 'fever') return messages.indication_fever
  if (code === 'postoperative-monitoring') return messages.indication_postoperativeMonitoring
  if (code === 'clinical-evaluation' || code === 'clinical-assessment') return messages.indication_clinicalEvaluation
  if (code === 'acute-rule-out') return messages.indication_acuteRuleOut
  if (code === 'follow-up-recheck') return messages.indication_followUpRecheck
  if (code === 'medication-safety-monitoring') return messages.indication_medicationSafetyMonitoring
  if (code === 'infection-screening') return messages.indication_infectionScreening
  return code
}
