import { previsitRecordSchema, type PrevisitRecord } from '@clinmesh/contracts/patient-channel'
import { shanghaiBusinessDate } from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import type { FhirRepository } from '../../../kernel/index.ts'
import type { DiagnosticsPort } from '../../diagnostics/ports.ts'
import type { PatientChannelSession } from '../../identity/ports.ts'
import type { PharmacyPort } from '../../pharmacy/ports.ts'

const reference = z.object({ reference: z.string() })
const code = z.union([z.object({ text: z.string() }), z.object({
  coding: z.array(z.object({ display: z.string() })).min(1),
}).transform(value => ({ text: value.coding[0]!.display }))])
const reportSchema = z.object({
  code, issued: z.iso.datetime({ offset: true }), result: z.array(reference).default([]),
})
const metricSchema = z.object({
  code, valueQuantity: z.object({ value: z.number(), unit: z.string() }),
  referenceRange: z.array(z.object({ text: z.string() })).length(1),
})
const orderSchema = z.object({
  status: z.enum(['active', 'completed']), intent: z.literal('order'),
  encounter: reference, subject: reference, authoredOn: z.iso.datetime({ offset: true }),
  medication: z.object({ reference: reference.extend({ display: z.string().optional() }) }),
  dosageInstruction: z.array(z.object({ text: z.string(), route: code.optional() })).length(1),
})

interface Readers {
  fhir: FhirRepository
  hospital: string
  catalogName(id: string, kind: 'department' | 'medication'): string | undefined
  diagnostics: DiagnosticsPort | undefined
  pharmacy: PharmacyPort | undefined
}

export function readPrevisitRecords(session: PatientChannelSession,
  visits: { caseId: string; encounterId: string; departmentId: string }[],
  { fhir, hospital, catalogName, diagnostics, pharmacy }: Readers) {
  const records: PrevisitRecord[] = []
  const add = (item: unknown) => {
    const result = previsitRecordSchema.safeParse(item)
    if (result.success) records.push(result.data)
  }
  const superseded = diagnostics?.listSupersededDiagnosticReportIds(session)
  let hasPrescription = false
  for (const { caseId, encounterId, departmentId } of visits) {
    if (superseded) {
      for (const { resourceId, contentJson } of fhir.listEncounterDiagnosticReportJsons(session, encounterId, session.patientId)) {
        if (superseded.has(resourceId)) continue
        const report = reportSchema.safeParse(JSON.parse(contentJson)).data
        if (!report) continue
        const date = shanghaiBusinessDate(report.issued)
        add({ type: 'document', origin: 'hospital', id: resourceId, name: report.code.text, date, source: hospital })
        for (const result of report.result) {
          const id = /^Observation\/([^/]+)$/.exec(result.reference)?.[1]
          if (!id) continue
          const json = fhir.readEncounterFinalObservationJson(session, id, encounterId, session.patientId)
          const metric = json && metricSchema.safeParse(JSON.parse(json)).data
          if (!metric) continue
          add({ type: 'metric', id, date, source: hospital, name: metric.code.text,
            value: String(metric.valueQuantity.value), unit: metric.valueQuantity.unit, ref: metric.referenceRange[0]!.text })
        }
      }
    }
    // 只展示最近一次有有效处方的门诊，避免将多次用药拼成一张处方。
    if (!pharmacy || hasPrescription) continue
    const dept = catalogName(departmentId, 'department')
    for (const id of pharmacy.listCasePrescriptionMedicationRequestIds(session, caseId)) {
      const order = orderSchema.safeParse(fhir.tryRead(session, 'MedicationRequest', id)).data
      if (!order || order.subject.reference !== 'Patient/' + session.patientId
        || order.encounter.reference !== 'Encounter/' + encounterId) continue
      const medication = order.medication.reference
      const catalogId = /^Medication\/([^/]+)$/.exec(medication.reference)?.[1]
      const name = medication.display ?? (catalogId && catalogName(catalogId, 'medication'))
      const instruction = order.dosageInstruction[0]!
      const dose = [instruction.route?.text, instruction.text].filter(Boolean).join(' ')
      add({ type: 'prescription', id, name, dept, date: shanghaiBusinessDate(order.authoredOn),
        alias: name?.replace(/(?:肠溶|缓释|控释)?(?:片|胶囊|注射液|颗粒)$/, ''), dose })
      hasPrescription = true
    }
  }
  return records.slice(0, 256)
}
