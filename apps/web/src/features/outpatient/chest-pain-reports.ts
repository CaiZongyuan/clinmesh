import type { DoctorCaseDetail } from '@clinmesh/contracts/his'

export function isLdlCode(code: string) {
  return ['13457-7', '2000404A', '18262-6'].includes(code)
}

export function chestPainInvestigations(detail: DoctorCaseDetail) {
  const exams = detail.examinationRequests?.requests.filter(item => item.status !== 'cancelled' && item.service.examCode === 'ecg-12-lead') ?? []
  const labs = detail.laboratoryRequests?.requests.filter(item => item.status !== 'cancelled'
    && (item.laboratoryService?.referenceConcept.code === '2000404A' || item.referenceConcept?.code === '2000404A'
      || item.report?.results.some(result => isLdlCode(result.code)))) ?? []
  return { exams, labs }
}

export function chestPainReportsReviewed(detail: DoctorCaseDetail) {
  const { exams, labs } = chestPainInvestigations(detail)
  const requests = [detail.examinationRequests, detail.laboratoryRequests, detail.imagingRequests, detail.pathologyRequests]
  return exams.length > 0 && labs.length > 0 && requests.every(group => !group
    || group.requests.every(item => item.status === 'cancelled' || item.report?.acknowledgement
      || detail.sameVisitReportViews?.some(view => view.reportId === item.report?.diagnosticReportId && view.version === item.report.diagnosticReportVersion)))
}
