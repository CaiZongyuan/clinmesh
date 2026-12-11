import type { LaboratoryRequest } from '@clinmesh/contracts/his'

export const investigationStatusLabels: Record<LaboratoryRequest['status'], [string, string]> = {
  issued: ['待执行', 'Pending'],
  accepted: ['待执行', 'Pending'],
  'in-progress': ['检查中', 'In progress'],
  reported: ['待阅', 'Unread'],
  acknowledged: ['已阅', 'Acknowledged'],
  'generation-failed': ['未出结果', 'No result'],
  cancelled: ['已取消', 'Cancelled'],
}
