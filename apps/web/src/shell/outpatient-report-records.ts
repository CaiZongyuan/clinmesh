import type { DoctorCaseDetail } from '@clinmesh/contracts/his'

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

export function reportRecordId(record: ReportRecord): string {
  return `${record.kind}:${record.request.id}`
}

/** 首屏阶段：有待阅报告先读报告，全部已阅看已阅清单，没有报告时开单。 */
export function investigationStage(detail: DoctorCaseDetail): 'review' | 'done' | 'order' {
  const statuses = reportRecords(detail, 'zh-CN').map(record => record.request.status)
  return statuses.includes('reported') ? 'review' : statuses.includes('acknowledged') ? 'done' : 'order'
}
