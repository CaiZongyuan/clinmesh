import {
  clinicalDocumentFieldSchema,
  type ClinicalDocumentContent,
  type DoctorCaseDetail,
} from '@clinmesh/contracts/his'
import { emptyAuxiliaryExamination } from './imaging-report-summary.ts'

export function hasClinicalDocumentContentDifference(
  left: ClinicalDocumentContent,
  right: ClinicalDocumentContent,
): boolean {
  return clinicalDocumentFieldSchema.options.some(
    field => (left[field] ?? '').trim() !== (right[field] ?? '').trim(),
  )
}

export function createWorkingClinicalDocument(detail: DoctorCaseDetail): ClinicalDocumentContent {
  const vitals = detail.presentation?.vitalSigns
  const prefill: ClinicalDocumentContent = {
    allergyHistory: '',
    assessment: '',
    auxiliaryExamination: detail.report === undefined
      ? emptyAuxiliaryExamination
      : detail.report.results.map(result => `${result.code} ${String(result.value)}`).join('；'),
    chiefComplaint: detail.presentation?.chiefComplaint ?? '',
    disposition: '',
    followUp: '',
    familyHistory: '',
    menstrualHistory: '',
    obstetricHistory: '',
    historyOfPresentIllness: detail.presentation?.summary ?? '',
    physicalExamination: vitals === undefined ? '' : `分诊生命体征：T ${vitals.temperatureC} °C，P ${vitals.pulseBpm} 次/分，R ${vitals.respirationBpm} 次/分，BP ${vitals.bloodPressure.systolicMmHg}/${vitals.bloodPressure.diastolicMmHg} mmHg，SpO₂ ${vitals.oxygenSaturationPct}%。`,
    priorMedicalHistory: detail.priorFacts.length === 0
      ? '系统未记录既往病史。'
      : detail.priorFacts.map(fact => fact.display || fact.code).join('；'),
  }
  const persisted = detail.clinicalDocument?.draft
    ?? detail.clinicalDocument?.signed.at(-1)?.content
  if (persisted !== undefined) {
    return {
      allergyHistory: persisted.allergyHistory,
      assessment: persisted.assessment,
      auxiliaryExamination: persisted.auxiliaryExamination,
      chiefComplaint: persisted.chiefComplaint,
      disposition: persisted.disposition,
      followUp: persisted.followUp,
      familyHistory: persisted.familyHistory,
      menstrualHistory: persisted.menstrualHistory,
      obstetricHistory: persisted.obstetricHistory,
      historyOfPresentIllness: persisted.historyOfPresentIllness,
      physicalExamination: persisted.physicalExamination,
      priorMedicalHistory: persisted.priorMedicalHistory,
    }
  }
  return prefill
}
