import type { ClinicalNoteReportSummary } from '@clinmesh/contracts/clinical-proposal'
import type { ExaminationRequest, LaboratoryRequest, ImagingRequest, PathologyRequest } from '@clinmesh/contracts/his'

export function objectiveReportSources(requests: (LaboratoryRequest | ExaminationRequest | ImagingRequest | PathologyRequest)[], historical = false) {
  const sources: ClinicalNoteReportSummary['sources'] = []
  for (const request of requests) {
    if (request.status === 'cancelled' || !request.report) continue
    for (const report of historical ? request.previousReports : [request.report]) {
      const name = 'service' in request ? request.service.name : request.laboratoryService?.nameZh ?? '检验报告'
      const version = String(report.revisionNumber)
      const findings = 'diagnosis' in report
        ? [report.microscopy, report.immunohistochemistry, report.diagnosis, report.note].join('；')
        : 'findings' in report
        ? [report.findings, report.impression].join('；')
        : report.results.map(item => {
            const value = typeof item.value === 'object' ? item.value.display : String(item.value)
            return `${item.display} ${value}${'unit' in item ? ' ' + item.unit.display : ''}`
          }).join('；')
      const line = `${name}（第${version}版）：${findings}`
      sources.push({ name, version, line, reportId: report.diagnosticReportId })
    }
  }
  return sources
}

export function sameReportSources(
  previous: ClinicalNoteReportSummary['sources'],
  current: ClinicalNoteReportSummary['sources'],
) {
  return previous.length === current.length && previous.every(source => current.some(next =>
    next.reportId === source.reportId && next.version === source.version && next.line === source.line))
}
