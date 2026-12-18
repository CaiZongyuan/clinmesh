import type { DoctorCaseDetail } from '@clinmesh/contracts/his'

export function adviceContext(detail: DoctorCaseDetail, asOf: string) {
  const { patient, triage } = detail
  const date = asOf.slice(0, 10)
  const birth = patient.birthDate
  const ageYears = birth && date >= birth
    ? Number(date.slice(0, 4)) - Number(birth.slice(0, 4)) - Number(date.slice(5) < birth.slice(5))
    : undefined
  const signed = detail.clinicalDocument?.signed.at(-1)?.content
  const requests = [
    ...detail.laboratoryRequests?.requests ?? [],
    ...detail.examinationRequests?.requests ?? [],
    ...detail.imagingRequests?.requests ?? [],
    ...detail.pathologyRequests?.requests ?? [],
  ]
  const reviewedReports = requests.flatMap(({ report }) => {
    if (!report?.acknowledgement) return []
    const conclusion = 'diagnosis' in report ? report.diagnosis
      : 'impression' in report ? report.impression : report.conclusion
    return conclusion ? [{ conclusion, version: report.diagnosticReportVersion }] : []
  })
  return {
    ageYears, gender: patient.gender,
    vitalSigns: triage ? {
      temperatureC: triage.temperatureC, pulseBpm: triage.pulseBpm, respirationBpm: triage.respirationBpm,
      bloodPressure: triage.bloodPressure, oxygenSaturationPct: triage.oxygenSaturationPct,
    } : detail.presentation?.vitalSigns,
    signedNote: signed && {
      chiefComplaint: signed.chiefComplaint, historyOfPresentIllness: signed.historyOfPresentIllness,
      priorMedicalHistory: signed.priorMedicalHistory, allergyHistory: signed.allergyHistory,
      familyHistory: signed.familyHistory, physicalExamination: signed.physicalExamination,
      auxiliaryExamination: signed.auxiliaryExamination, assessment: signed.assessment,
    },
    reviewedReports,
  }
}
