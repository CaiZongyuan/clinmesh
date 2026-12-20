import type { DoctorQueueItem } from '@clinmesh/contracts/his'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'

export function doctorCaseStatusLabel(
  status: string,
  messages: ReturnType<typeof getWorkspaceMessages>,
): string {
  if (status === 'awaiting-doctor') return messages.status_awaitingDoctor
  if (status === 'first-visit') return messages.status_firstVisit
  if (status === 'awaiting-report') return messages.status_awaitingReport
  if (status === 'awaiting-revisit') return messages.status_awaitingRevisit
  if (status === 'revisit-draft') return messages.status_revisitDraft
  return status
}

export function doctorQueueStatusLabel(
  { status, investigationProgress }: DoctorQueueItem,
  messages: ReturnType<typeof getWorkspaceMessages>,
): string {
  if (investigationProgress === 'awaiting-payment') return messages.doctorQueuePayment
  if (investigationProgress === 'in-progress') return messages.doctorQueueTesting
  if (investigationProgress === 'partial-reports') return messages.doctorQueuePartial
  if (investigationProgress === 'reports-ready') return messages.doctorQueueReady
  if (status === 'first-visit') return messages.status_firstVisitShort
  return doctorCaseStatusLabel(status, messages)
}
