import { reportLineChange, type ChangesetFieldOrigin, type ClinicalNoteReportSummary, type ReportChoice } from '@clinmesh/contracts/clinical-proposal'
import type { ExaminationRequest, LaboratoryRequest, ImagingRequest, PathologyRequest } from '@clinmesh/contracts/his'

export function objectiveReportSources(requests: (LaboratoryRequest | ExaminationRequest | ImagingRequest | PathologyRequest)[], historical = false): ClinicalNoteReportSummary['sources'] {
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
      const previous = !historical && request.previousReports.length ? objectiveReportSources([request], true) : []
      sources.push({ name, version, line, reportId: report.diagnosticReportId,
        ...(previous.length > 0 && { previousReports: previous.map(({ reportId, line }) => ({ reportId, line })) }) })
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

export function applyReportChoices(summary: ClinicalNoteReportSummary, choices: ReportChoice[], current: unknown,
  prior: ChangesetFieldOrigin | undefined, updatedAt: string, actorId: string) {
  let value = typeof current === 'string' ? current : summary.previous
  let origin = prior
  for (const choice of choices) {
    const source = summary.sources.find(item => item.reportId === choice.reportId && item.version === choice.version)
    if (!source || source.decision) return
    const change = reportLineChange(source, value, choice.text)
    source.decision = choice.action
    if (choice.action === 'ignore') continue
    if (change.value === undefined || change.value.length > 4000) return
    value = change.value
    const reference = 'DiagnosticReport/' + source.reportId
    const replaced = new Set(source.previousReports?.map(report => 'DiagnosticReport/' + report.reportId))
    replaced.add(reference)
    origin = {
      ...origin, updatedAt, actorId, sourceKind: 'report-summary',
      adoptionMode: choice.action === 'edit' || origin?.adoptionMode === 'ai-edited' ? 'ai-edited' : 'ai-adopted',
      sourceReferences: [...(origin?.sourceReferences ?? []).filter(ref => !replaced.has(ref.reference)),
        { reference, versionId: source.version }],
    }
  }
  return { value, origin: origin === prior ? undefined : origin }
}
