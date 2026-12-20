import { outpatientReportStatus } from '@clinmesh/contracts/his'
import { reportStatusLabel } from '../../shell/outpatient-report-records.ts'
import type { InvestigationRequest, OutpatientInvestigationActionContext } from './outpatient-investigation-action-store.ts'
import type { LaboratoryRequest } from '@clinmesh/contracts/his'

export const investigationStatusLabels: Record<LaboratoryRequest['status'], [string, string]> = {
  issued: ['待执行', 'Pending'],
  accepted: ['待执行', 'Pending'],
  'in-progress': ['检查中', 'In progress'],
  reported: ['待查看', 'Unread'],
  acknowledged: ['已复核', 'Acknowledged'],
  'generation-failed': ['未出结果', 'No result'],
  cancelled: ['已取消', 'Cancelled'],
}

export function investigationProgress(request: InvestigationRequest, context: OutpatientInvestigationActionContext | undefined, locale: string) {
  const status = request.report && outpatientReportStatus(request.report, context?.views)
  return {
    statusLabel: status ? reportStatusLabel(status, locale) : investigationStatusLabels[request.status][locale === 'zh-CN' ? 0 : 1],
    unread: status === '待查看',
  }
}
