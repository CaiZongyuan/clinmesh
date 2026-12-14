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
