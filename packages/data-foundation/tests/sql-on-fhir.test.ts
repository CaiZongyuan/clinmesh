import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadCanonicalViewDefinitions } from '../src/fhir-pipeline/index.ts'
import {
  evaluateViewDefinition,
  sqlOnFhirViewDefinitionSchema,
  type FhirBundleLike,
} from '../src/sql-on-fhir.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const VIEW_DEFS_DIR = resolve(REPO_ROOT, 'data/view-definitions')

const syntheticR4Bundle: FhirBundleLike = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    {
      fullUrl: 'urn:uuid:pat-mimic-001',
      resource: {
        resourceType: 'Patient',
        id: 'pat-mimic-001',
        meta: { source: 'open-dataset:mimic-iv-demo' },
        gender: 'female',
        birthDate: '1958-04-19',
        name: [{ family: 'Synthetic', given: ['Jane', 'A'], text: 'Synthetic Jane A' }],
      },
    },
    {
      fullUrl: 'urn:uuid:enc-r4-001',
      resource: {
        resourceType: 'Encounter',
        id: 'enc-r4-001',
        meta: { source: 'open-dataset:mimic-iv-demo' },
        status: 'finished',
        class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB' },
        subject: { reference: 'urn:uuid:pat-mimic-001' },
        period: {
          start: '2025-09-10T08:30:00Z',
          end: '2025-09-10T09:15:00Z',
        },
        reasonCode: [{ text: 'Hypertension follow-up' }],
      },
    },
    {
      fullUrl: 'urn:uuid:cond-r4-001',
      resource: {
        resourceType: 'Condition',
        id: 'cond-r4-001',
        meta: { source: 'open-dataset:mimic-iv-demo' },
        clinicalStatus: { coding: [{ code: 'active' }] },
        subject: { reference: 'urn:uuid:pat-mimic-001' },
        encounter: { reference: 'urn:uuid:enc-r4-001' },
        recordedDate: '2025-09-10T08:40:00Z',
        code: {
          coding: [
            { system: 'http://hl7.org/fhir/sid/icd-10', code: 'I10', display: 'Essential hypertension' },
            { system: 'http://snomed.info/sct', code: '38341003', display: 'Hypertensive disorder' },
          ],
          text: 'Essential hypertension',
        },
      },
    },
    {
      fullUrl: 'urn:uuid:obs-r4-001',
      resource: {
        resourceType: 'Observation',
        id: 'obs-r4-001',
        meta: { source: 'open-dataset:mimic-iv-demo' },
        status: 'final',
        subject: { reference: 'urn:uuid:pat-mimic-001' },
        encounter: { reference: 'urn:uuid:enc-r4-001' },
        effectiveDateTime: '2025-09-10T08:45:00Z',
        code: {
          coding: [{ system: 'http://loinc.org', code: '8480-6', display: 'Systolic blood pressure' }],
          text: 'Systolic BP',
        },
        valueQuantity: { value: 148, unit: 'mmHg', code: 'mm[Hg]' },
      },
    },
  ],
}

const syntheticR5Bundle: FhirBundleLike = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    {
      fullUrl: 'Patient/pat-r5-002',
      resource: {
        resourceType: 'Patient',
        id: 'pat-r5-002',
        meta: { source: 'deidentified-real:hosp-a-cohort' },
        gender: 'male',
        birthDate: '1972-11-03',
        name: [{ text: '去标识样本患者002' }],
      },
    },
    {
      fullUrl: 'Encounter/enc-r5-002',
      resource: {
        resourceType: 'Encounter',
        id: 'enc-r5-002',
        meta: { source: 'deidentified-real:hosp-a-cohort' },
        status: 'completed',
        class: [{ coding: [{ code: 'IMP' }] }],
        subject: { reference: 'Patient/pat-r5-002' },
        actualPeriod: {
          start: '2026-03-14T10:00:00+08:00',
          end: '2026-03-18T11:00:00+08:00',
        },
        reason: [{ value: [{ concept: { text: '阵发性胸闷评估' } }] }],
      },
    },
  ],
}

describe('SQL on FHIR v2 ViewDefinition evaluator', () => {
  it('loads and validates all 4 canonical ViewDefinitions and evaluates R4 and R5 Bundles accurately', async () => {
    const viewDefs = await loadCanonicalViewDefinitions(VIEW_DEFS_DIR)
    expect(viewDefs.map(v => v.name)).toEqual([
      'clinical_conditions',
      'clinical_encounters',
      'clinical_observations',
      'patient_demographics',
    ])

    const byName = new Map(viewDefs.map(v => [v.name, v]))

    // Evaluate R4 Bundle
    const r4Patients = evaluateViewDefinition(byName.get('patient_demographics')!, syntheticR4Bundle)
    expect(r4Patients.rows).toEqual([
      {
        patient_id: 'pat-mimic-001',
        family_name: 'Synthetic',
        given_name: 'Jane A',
        display_name: 'Synthetic Jane A',
        gender: 'female',
        birth_date: '1958-04-19',
        source_namespace: 'open-dataset:mimic-iv-demo',
      },
    ])

    const r4Encounters = evaluateViewDefinition(byName.get('clinical_encounters')!, syntheticR4Bundle)
    expect(r4Encounters.rows).toEqual([
      {
        encounter_id: 'enc-r4-001',
        patient_id: 'pat-mimic-001',
        status: 'finished',
        class_code: 'AMB',
        period_start: '2025-09-10T08:30:00Z',
        period_end: '2025-09-10T09:15:00Z',
        reason_text: 'Hypertension follow-up',
        source_namespace: 'open-dataset:mimic-iv-demo',
      },
    ])

    const r4Conditions = evaluateViewDefinition(byName.get('clinical_conditions')!, syntheticR4Bundle)
    expect(r4Conditions.rows).toEqual([
      {
        condition_id: 'cond-r4-001',
        patient_id: 'pat-mimic-001',
        encounter_id: 'enc-r4-001',
        clinical_status: 'active',
        code_system: 'http://hl7.org/fhir/sid/icd-10',
        code: 'I10',
        display: 'Essential hypertension',
        recorded_date: '2025-09-10T08:40:00Z',
        source_namespace: 'open-dataset:mimic-iv-demo',
      },
    ])

    const r4Observations = evaluateViewDefinition(byName.get('clinical_observations')!, syntheticR4Bundle)
    expect(r4Observations.rows).toEqual([
      {
        observation_id: 'obs-r4-001',
        patient_id: 'pat-mimic-001',
        encounter_id: 'enc-r4-001',
        status: 'final',
        code_system: 'http://loinc.org',
        code: '8480-6',
        display: 'Systolic BP',
        value_quantity: 148,
        value_unit: 'mmHg',
        value_string: null,
        effective_datetime: '2025-09-10T08:45:00Z',
        source_namespace: 'open-dataset:mimic-iv-demo',
      },
    ])

    // Evaluate R5 Bundle (actualPeriod + reason[].value[].concept + class[].coding)
    const r5Encounters = evaluateViewDefinition(byName.get('clinical_encounters')!, syntheticR5Bundle)
    expect(r5Encounters.rows).toEqual([
      {
        encounter_id: 'enc-r5-002',
        patient_id: 'pat-r5-002',
        status: 'completed',
        class_code: 'IMP',
        period_start: '2026-03-14T10:00:00+08:00',
        period_end: '2026-03-18T11:00:00+08:00',
        reason_text: '阵发性胸闷评估',
        source_namespace: 'deidentified-real:hosp-a-cohort',
      },
    ])
  })

  it('supports constants, where filters, forEach, forEachOrNull, unionAll, and code.coding.where(system=...)', () => {
    const viewDef = sqlOnFhirViewDefinitionSchema.parse({
      resourceType: 'ViewDefinition',
      name: 'condition_codings_flat',
      status: 'active',
      resource: 'Condition',
      constant: [
        { name: 'icd10', valueString: 'http://hl7.org/fhir/sid/icd-10' },
      ],
      where: [
        { path: "clinicalStatus.coding.where(code='active').exists()" },
      ],
      select: [
        {
          column: [
            { name: 'condition_id', path: 'getResourceKey()', type: 'id' },
            { name: 'icd10_code', path: 'code.coding.where(system=%icd10).code.first()', type: 'code' },
          ],
          select: [
            {
              forEach: 'code.coding',
              column: [
                { name: 'coding_system', path: 'system', type: 'uri' },
                { name: 'coding_code', path: 'code', type: 'code' },
              ],
            },
          ],
        },
      ],
    })

    const result = evaluateViewDefinition(viewDef, syntheticR4Bundle)
    expect(result.rows).toEqual([
      {
        condition_id: 'cond-r4-001',
        icd10_code: 'I10',
        coding_system: 'http://hl7.org/fhir/sid/icd-10',
        coding_code: 'I10',
      },
      {
        condition_id: 'cond-r4-001',
        icd10_code: 'I10',
        coding_system: 'http://snomed.info/sct',
        coding_code: '38341003',
      },
    ])

    // forEachOrNull emits a row with nulls when array is missing, unionAll combines branches
    const unionView = sqlOnFhirViewDefinitionSchema.parse({
      resourceType: 'ViewDefinition',
      name: 'patient_tags_union',
      status: 'active',
      resource: 'Patient',
      select: [
        {
          column: [{ name: 'patient_id', path: 'getResourceKey()', type: 'id' }],
          unionAll: [
            {
              forEachOrNull: 'telecom',
              column: [
                { name: 'slot', path: "'telecom'", type: 'string' },
                { name: 'val', path: 'value', type: 'string' },
              ],
            },
            {
              column: [
                { name: 'slot', path: "'gender'", type: 'string' },
                { name: 'val', path: 'gender', type: 'string' },
              ],
            },
          ],
        },
      ],
    })
    const unionRes = evaluateViewDefinition(unionView, syntheticR4Bundle)
    expect(unionRes.rows).toEqual([
      { patient_id: 'pat-mimic-001', slot: null, val: null },
      { patient_id: 'pat-mimic-001', slot: 'gender', val: 'female' },
    ])
  })
})
