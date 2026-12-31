import { outpatientReportStatus, type DoctorCaseDetail, type LaboratoryReport } from '@clinmesh/contracts/his'

export type ReportRecord = { kind: 'laboratory' | 'examination' | 'imaging' | 'pathology'; title: string; request: NonNullable<DoctorCaseDetail['laboratoryRequests']>['requests'][number]
  | NonNullable<DoctorCaseDetail['examinationRequests']>['requests'][number] | NonNullable<DoctorCaseDetail['imagingRequests']>['requests'][number] | NonNullable<DoctorCaseDetail['pathologyRequests']>['requests'][number] }
export function reportRecords(detail: DoctorCaseDetail, locale: string): ReportRecord[] {
  return [
    ...(detail.laboratoryRequests?.requests ?? []).map(request => ({ kind: 'laboratory' as const, request,
      title: (locale === 'zh-CN' ? request.laboratoryService?.nameZh : request.laboratoryService?.nameEn ?? request.laboratoryService?.nameZh) ?? request.referenceConcept?.display ?? request.catalogItemId })),
    ...(detail.examinationRequests?.requests ?? []).map(request => ({ kind: 'examination' as const, request, title: request.service.name })),
    ...(detail.imagingRequests?.requests ?? []).map(request => ({ kind: 'imaging' as const, request, title: request.service.name })),
    ...(detail.pathologyRequests?.requests ?? []).map(request => ({ kind: 'pathology' as const, request, title: request.service.name })),
  ]
}

/** 检验报告一行能说清的结果：优先列异常项，没有异常时只在项目很少时列出。 */
export function reportResultHighlights(results: LaboratoryReport['results']) {
  const isCritical = (item: LaboratoryReport['results'][number]) => 'critical' in item && item.critical === true
  const abnormal = results.filter(item => item.interpretation !== 'normal' || isCritical(item))
    .toSorted((left, right) => Number(isCritical(right)) - Number(isCritical(left)))
  const shown = abnormal.length > 0 ? abnormal.slice(0, 3) : results.length <= 2 ? results : []
  return { shown, moreAbnormal: abnormal.length > 0 ? abnormal.length - shown.length : 0, abnormal: abnormal.length > 0, critical: results.some(isCritical) }
}

export function reportRecordId(record: ReportRecord): string {
  return `${record.kind}:${record.request.id}`
}

export function reportStatus(record: ReportRecord, detail: DoctorCaseDetail) {
  return record.request.report && outpatientReportStatus(record.request.report, detail.sameVisitReportViews)
}

export function reportStatusLabel(status: ReturnType<typeof outpatientReportStatus>, locale: string) {
  if (locale === 'zh-CN') return status
  return { 待查看: 'Unread', 已查看待复核: 'Viewed · pending review', 已复核: 'Reviewed' }[status]
}

export function investigationStage(detail: DoctorCaseDetail): 'review' | 'done' | 'order' {
  const statuses = reportRecords(detail, 'zh-CN').map(record => reportStatus(record, detail))
  return statuses.includes('待查看') ? 'review' : statuses.some(Boolean) ? 'done' : 'order'
}
