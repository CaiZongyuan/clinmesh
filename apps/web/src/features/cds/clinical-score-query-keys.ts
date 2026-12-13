import type { DoctorCaseDetail } from '@clinmesh/contracts/his'

export function buildOutpatientClinicalScoreRevision(
  detail: Partial<Pick<
    DoctorCaseDetail,
    'diagnosis' | 'examinationRequests' | 'laboratoryRequests' | 'medicationConclusion' | 'triage'
  >>,
  baseRevision?: string,
): string {
  const reqKey = (items: ReadonlyArray<{ id: string; version: number; status: string; report?: { diagnosticReportId: string; diagnosticReportVersion: string } | undefined }> | undefined) =>
    (items ?? []).map(r => `${r.id}:${r.version}:${r.status}:${r.report?.diagnosticReportId ?? ''}:${r.report?.diagnosticReportVersion ?? ''}`).join(',')
  const examKey = reqKey(detail.examinationRequests?.requests)
  const labKey = reqKey(detail.laboratoryRequests?.requests)
  const rxKey = JSON.stringify(detail.medicationConclusion ?? null)
  const dxKey = (detail.diagnosis?.confirmation?.entries ?? [])
    .map(d => `${d.conditionId}:${d.conditionVersion}:${d.code}`)
    .join(',')
  const triageKey = detail.triage === undefined
    ? ''
    : `${detail.triage.bloodPressure.systolicMmHg}/${detail.triage.bloodPressure.diastolicMmHg}:${detail.triage.pulseBpm}:${detail.triage.weightKg ?? ''}:${detail.triage.heightCm ?? ''}`
  return [baseRevision ?? '', examKey, labKey, rxKey, dxKey, triageKey].join('|')
}

export const doctorClinicalScoresKey = (scope: unknown, caseId: string) => ['doctor-clinical-scores', scope, caseId] as const
