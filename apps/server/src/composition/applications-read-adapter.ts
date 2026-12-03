import type { ClinMeshDatabase } from '../kernel/index.ts'
import {
  listClinicalPlaybooks,
  validateClinMeshOpenUiProgram,
} from '../modules/agent-runtime/index.ts'
import type {
  ApplicationsReadPort,
  HisLiveRowRecord,
  MatchedDiseasePackSummary,
} from '../modules/applications/ports.ts'
import type { DiseasePackRegistry } from '../modules/case-simulation/index.ts'

interface FhirResourceRow {
  resource_id: string
  content_json: string
  last_updated: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function extractRefId(ref: unknown): string {
  const rec = asRecord(ref)
  const raw = typeof rec?.reference === 'string' ? rec.reference : ''
  const idx = raw.lastIndexOf('/')
  return idx >= 0 ? raw.slice(idx + 1) : raw
}

function extractCodingText(cc: unknown): { code: string; display: string } {
  const rec = asRecord(cc)
  const text = typeof rec?.text === 'string' ? rec.text : ''
  const codings = Array.isArray(rec?.coding) ? rec.coding : []
  const first = asRecord(codings[0])
  const code = typeof first?.code === 'string' ? first.code : ''
  const display = typeof first?.display === 'string' ? first.display : text
  return { code, display: display || text || code || '未标注' }
}

/**
 * Strictly read-only composition adapter supplying live HIS Epoch-scoped clinical FHIR projections
 * (zero SQL writes, zero DDL, hard-isolated from `scenario_hidden_fact` / `synthetic_case_truth`)
 * and dynamic Disease Pack discovery into the L4 `applications` module.
 */
export function createApplicationsReadAdapter(options: {
  readonly database: ClinMeshDatabase
  readonly diseasePackRegistry?: DiseasePackRegistry | undefined
  readonly getActiveHospitalPackVersion?: ((workspaceId: string) => string | undefined) | undefined
}): ApplicationsReadPort {
  const { database, diseasePackRegistry, getActiveHospitalPackVersion } = options

  function loadFhirResources(
    scope: { readonly workspaceId: string; readonly epoch: string },
    resourceType: 'Encounter' | 'Observation' | 'Condition' | 'MedicationRequest',
  ): FhirResourceRow[] {
    return database.driver
      .prepare(
        `SELECT resource_id, content_json, last_updated
         FROM fhir_resource
         WHERE workspace_id = ? AND epoch = ? AND resource_type = ? AND deleted = 0
         ORDER BY last_updated DESC
         LIMIT 500`,
      )
      .all(scope.workspaceId, scope.epoch, resourceType) as FhirResourceRow[]
  }

  return {
    readHisModelRows(scope, model): readonly HisLiveRowRecord[] {
      switch (model) {
        case 'his_encounters': {
          return loadFhirResources(scope, 'Encounter').map((row) => {
            const json = asRecord(JSON.parse(row.content_json)) ?? {}
            const classArr = Array.isArray(json.class) ? json.class : []
            const classCoding = extractCodingText(classArr[0])
            const careSetting = classCoding.code === 'IMP' ? 'inpatient' : 'outpatient'
            const status = typeof json.status === 'string' ? json.status : 'unknown'
            const serviceTypeArr = Array.isArray(json.serviceType) ? json.serviceType : []
            const svc = extractCodingText(asRecord(serviceTypeArr[0])?.concept ?? serviceTypeArr[0])
            const actualPeriod = asRecord(json.actualPeriod)
            const start = typeof actualPeriod?.start === 'string' ? actualPeriod.start.slice(0, 10) : row.last_updated.slice(0, 10)
            return {
              encounter_id: row.resource_id,
              patient_id: extractRefId(json.subject) || 'unknown',
              care_setting: careSetting,
              status,
              department: svc.display !== '未标注' ? svc.display : (careSetting === 'inpatient' ? '住院病区' : '综合门诊'),
              visit_date: start,
              completed_flag: status === 'completed' || status === 'finished' ? 1 : 0,
            }
          })
        }
        case 'his_observations': {
          return loadFhirResources(scope, 'Observation').map((row) => {
            const json = asRecord(JSON.parse(row.content_json)) ?? {}
            const categories = Array.isArray(json.category) ? json.category : []
            const cat = extractCodingText(categories[0])
            const code = extractCodingText(json.code)
            const vq = asRecord(json.valueQuantity)
            const valueNum = typeof vq?.value === 'number' && Number.isFinite(vq.value) ? vq.value : null
            const unit = typeof vq?.unit === 'string' ? vq.unit : (typeof vq?.code === 'string' ? vq.code : null)
            const interps = Array.isArray(json.interpretation) ? json.interpretation : []
            const interp = extractCodingText(interps[0])
            const isAbnormal = ['H', 'HH', 'L', 'LL', 'A', 'AA'].includes(interp.code.toUpperCase()) ? 1 : 0
            const obsDate = typeof json.effectiveDateTime === 'string'
              ? json.effectiveDateTime.slice(0, 10)
              : row.last_updated.slice(0, 10)
            return {
              observation_id: row.resource_id,
              patient_id: extractRefId(json.subject) || 'unknown',
              category: cat.code || cat.display,
              code_label: code.display,
              value_num: valueNum,
              unit,
              interpretation: interp.code || 'N',
              abnormal_flag: isAbnormal,
              observed_date: obsDate,
            }
          })
        }
        case 'his_diagnoses': {
          return loadFhirResources(scope, 'Condition').map((row) => {
            const json = asRecord(JSON.parse(row.content_json)) ?? {}
            const code = extractCodingText(json.code)
            const ver = extractCodingText(json.verificationStatus)
            const recDate = typeof json.recordedDate === 'string'
              ? json.recordedDate.slice(0, 10)
              : row.last_updated.slice(0, 10)
            return {
              condition_id: row.resource_id,
              patient_id: extractRefId(json.subject) || 'unknown',
              icd_code: code.code || 'UNSPECIFIED',
              diagnosis_name: code.display,
              verification_status: ver.code || 'provisional',
              recorded_date: recDate,
            }
          })
        }
        case 'his_medications': {
          return loadFhirResources(scope, 'MedicationRequest').map((row) => {
            const json = asRecord(JSON.parse(row.content_json)) ?? {}
            const med = asRecord(json.medication)
            const medCode = extractCodingText(med?.concept ?? json.medicationCodeableConcept)
            const authored = typeof json.authoredOn === 'string'
              ? json.authoredOn.slice(0, 10)
              : row.last_updated.slice(0, 10)
            return {
              order_id: row.resource_id,
              patient_id: extractRefId(json.subject) || 'unknown',
              medication_name: medCode.display,
              status: typeof json.status === 'string' ? json.status : 'unknown',
              intent: typeof json.intent === 'string' ? json.intent : 'order',
              authored_date: authored,
            }
          })
        }
      }
    },

    listInstalledDiseasePacks(): readonly MatchedDiseasePackSummary[] {
      if (!diseasePackRegistry) return []
      return diseasePackRegistry.listEffective().map(entry => ({
        id: entry.pack.manifest.id,
        titleZh: entry.pack.manifest.titleZh,
        specialty: entry.pack.manifest.specialty,
        version: entry.pack.manifest.version,
        status: entry.pack.manifest.status,
      }))
    },

    validateOpenUiProgram(program, opts) {
      return validateClinMeshOpenUiProgram(program, opts)
    },

    listPlaybooks() {
      return listClinicalPlaybooks()
    },

    getHospitalPackVersion(scope) {
      return getActiveHospitalPackVersion?.(scope.workspaceId)
    },
  }
}
