import { z } from 'zod'
import type { ActorContext, FhirRepository } from '../../../kernel/index.ts'

const concept = z.object({
  text: z.string().optional(),
  coding: z.array(z.object({ display: z.string().optional(), code: z.string().optional() })).optional(),
}).transform(c => c.text ?? c.coding?.[0]?.display ?? c.coding?.[0]?.code)

export function reviewDetail(fhir: FhirRepository, actor: ActorContext, patientId: string, reportId: string, version: number) {
  const subject = z.object({ reference: z.literal(`Patient/${patientId}`) })
  const report = z.object({
    subject, code: concept.optional(), conclusion: z.string().optional(),
    result: z.array(z.object({ reference: z.string().regex(/^Observation\/[^/]+$/) })).default([]),
  }).parse(fhir.vread(actor, 'DiagnosticReport', reportId, String(version)))
  const findings = report.result.map(({ reference }) => {
    const observation = z.object({
      subject, code: concept, valueBoolean: z.boolean().optional(), valueString: z.string().optional(), valueCodeableConcept: concept.optional(),
      valueQuantity: z.object({ value: z.number(), unit: z.string().optional() }).optional(),
      interpretation: z.array(concept).optional(),
    }).parse(fhir.read(actor, 'Observation', reference.slice('Observation/'.length)))
    const q = observation.valueQuantity
    return [observation.code, q ? `${q.value} ${q.unit ?? ''}` : observation.valueBoolean?.toString() ?? observation.valueString ?? observation.valueCodeableConcept,
      observation.interpretation?.join(' ')].filter(Boolean).join(' ')
  })
  return { title: report.code ?? reportId, conclusion: report.conclusion ?? '', findings }
}
