import { expect, it } from 'vitest'
import { visibleSourceClinicalSchema } from '../src/doctor-history.ts'

it.each(['Device', 'https://untrusted.example/type', 42, null, ['Device'], { coding: 'Device' }, { text: { reference: 'Device/1' } }])(
  'rejects a history type outside the CodeableConcept contract: %j', type => {
    expect(visibleSourceClinicalSchema.safeParse({ type }).success).toBe(false)
  },
)

it('accepts FHIR R5 Encounter and MedicationRequest visible clinical fields while stripping untrusted fields', () => {
  const parsedEncounter = visibleSourceClinicalSchema.parse({
    status: 'completed',
    class: [{ coding: [{ code: 'AMB', display: 'ambulatory' }] }],
    actualPeriod: { start: '2026-01-10T09:00:00+08:00', end: '2026-01-10T09:30:00+08:00' },
    reason: [{ value: [{ concept: { text: '高血压复诊' } }] }],
    extension: [{ url: 'https://untrusted.example/ext', valueString: 'strip-me' }],
  })
  expect(parsedEncounter.actualPeriod?.start).toBe('2026-01-10T09:00:00+08:00')
  expect(Array.isArray(parsedEncounter.class)).toBe(true)
  expect('extension' in parsedEncounter).toBe(false)

  const parsedMed = visibleSourceClinicalSchema.parse({
    status: 'active',
    medication: { concept: { text: '氨氯地平 5mg' } },
  })
  expect(parsedMed.medication?.concept?.text).toBe('氨氯地平 5mg')
})
