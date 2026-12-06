import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AnalyticalModelId } from '@clinmesh/contracts/applications'
import type {
  DataClassification,
  DeidentificationAttestation,
} from '@clinmesh/contracts/data-foundation'
import {
  buildDefaultDataUsagePolicy,
  type DataNature,
  type FieldDerivation,
} from '@clinmesh/contracts/data-policy'
import type {
  ClinicalLakehouseStore,
  LakehouseColumnDef,
  LakehouseSnapshotRecord,
} from '@clinmesh/data-foundation/lakehouse'
import { inferEffectiveDataNature } from '@clinmesh/data-foundation/policy-evaluator'
import { SEMANTIC_MODEL_SPECS } from '../domain/semantic-compiler.ts'

export type SpecialtyCohortTableName =
  | 'specialty_diabetes_cohort'
  | 'specialty_cardiovascular_cohort'
  | 'specialty_ckd_cohort'

export type ObservedResearchCohortTableName =
  | 'open_pima_diabetes'
  | 'open_uci_heart'
  | 'open_uci_ckd'

export type SpecialtyCohortMaterializeMode = 'research' | 'demo-fallback'

export const SPECIALTY_COHORT_TABLES: readonly SpecialtyCohortTableName[] = [
  'specialty_diabetes_cohort',
  'specialty_cardiovascular_cohort',
  'specialty_ckd_cohort',
]

export const OBSERVED_RESEARCH_COHORT_TABLES: readonly ObservedResearchCohortTableName[] = [
  'open_pima_diabetes',
  'open_uci_heart',
  'open_uci_ckd',
]

export class SpecialtyDatasetSourceError extends Error {
  readonly code: 'SOURCE_FETCH_FAILED' | 'SOURCE_PARSE_EMPTY'
  readonly tableName: string
  readonly url?: string

  constructor(
    code: 'SOURCE_FETCH_FAILED' | 'SOURCE_PARSE_EMPTY',
    tableName: string,
    message: string,
    url?: string,
  ) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`)
    this.name = 'SpecialtyDatasetSourceError'
    this.code = code
    this.tableName = tableName
    if (url !== undefined) {
      this.url = url
    }
  }
}

export const OBSERVED_PIMA_FIELD_DERIVATIONS: Readonly<Record<string, FieldDerivation>> = {
  cohort_record_id: 'normalized',
  pregnancies: 'observed',
  glucose_mgdl: 'observed',
  glucose_mmol: 'normalized',
  diastolic_bp: 'observed',
  skin_thickness_mm: 'observed',
  insulin_u_ml: 'observed',
  bmi: 'observed',
  diabetes_pedigree: 'observed',
  age_years: 'observed',
  diabetes_outcome: 'observed',
}

export const OBSERVED_UCI_HEART_FIELD_DERIVATIONS: Readonly<Record<string, FieldDerivation>> = {
  cohort_record_id: 'normalized',
  age_years: 'observed',
  sex: 'observed',
  chest_pain_type: 'observed',
  resting_bp_mmhg: 'observed',
  cholesterol_mgdl: 'observed',
  fasting_blood_sugar_gt120: 'observed',
  resting_ecg: 'observed',
  max_heart_rate: 'observed',
  exercise_induced_angina: 'observed',
  st_depression: 'observed',
  st_slope: 'observed',
  major_vessels_count: 'observed',
  thalassemia: 'observed',
  coronary_disease_flag: 'normalized',
}

export const OBSERVED_UCI_HEART_COLUMNS: readonly LakehouseColumnDef[] = [
  { name: 'cohort_record_id', type: 'VARCHAR', nullable: false },
  { name: 'age_years', type: 'BIGINT', nullable: true },
  { name: 'sex', type: 'BIGINT', nullable: true },
  { name: 'chest_pain_type', type: 'BIGINT', nullable: true },
  { name: 'resting_bp_mmhg', type: 'BIGINT', nullable: true },
  { name: 'cholesterol_mgdl', type: 'BIGINT', nullable: true },
  { name: 'fasting_blood_sugar_gt120', type: 'BIGINT', nullable: true },
  { name: 'resting_ecg', type: 'BIGINT', nullable: true },
  { name: 'max_heart_rate', type: 'BIGINT', nullable: true },
  { name: 'exercise_induced_angina', type: 'BIGINT', nullable: true },
  { name: 'st_depression', type: 'DOUBLE', nullable: true },
  { name: 'st_slope', type: 'BIGINT', nullable: true },
  { name: 'major_vessels_count', type: 'BIGINT', nullable: true },
  { name: 'thalassemia', type: 'BIGINT', nullable: true },
  { name: 'coronary_disease_flag', type: 'BIGINT', nullable: true },
]

const DEMO_MIXED_DIABETES_FIELD_DERIVATIONS: Readonly<Record<string, FieldDerivation>> = {
  cohort_record_id: 'normalized',
  age_years: 'observed',
  age_band: 'derived',
  bmi: 'observed',
  bmi_band: 'derived',
  glucose_mmol: 'normalized',
  hba1c_pct: 'synthetic',
  systolic_bp: 'synthetic',
  diastolic_bp: 'observed',
  egfr_ml_min: 'synthetic',
  bp_stage: 'derived',
  regimen_group: 'synthetic',
  risk_tier: 'synthetic',
  visit_quarter: 'synthetic',
  diabetes_outcome: 'observed',
  hba1c_controlled: 'synthetic',
}

const DEMO_CARDIO_FIELD_DERIVATIONS: Readonly<Record<string, FieldDerivation>> = {
  cohort_record_id: 'normalized',
  age_years: 'observed',
  age_band: 'derived',
  sex: 'normalized',
  chest_pain_type: 'normalized',
  resting_bp_mmhg: 'observed',
  cholesterol_mgdl: 'observed',
  ldl_mmol: 'synthetic',
  max_heart_rate: 'observed',
  st_depression: 'observed',
  bp_stage: 'derived',
  risk_tier: 'synthetic',
  coronary_disease_flag: 'normalized',
  bp_controlled_flag: 'derived',
}

const DEMO_SIMULATED_CKD_FIELD_DERIVATIONS: Readonly<Record<string, FieldDerivation>> = {
  cohort_record_id: 'synthetic',
  age_years: 'synthetic',
  age_band: 'derived',
  kdigo_g_stage: 'derived',
  albuminuria_stage: 'derived',
  comorbidity_group: 'synthetic',
  risk_tier: 'derived',
  egfr_ml_min: 'synthetic',
  uacr_mg_g: 'synthetic',
  serum_creatinine_umol: 'synthetic',
  potassium_mmol: 'synthetic',
  hemoglobin_g_dl: 'synthetic',
  high_risk_flag: 'derived',
}

export const OBSERVED_UCI_CKD_FIELD_DERIVATIONS: Readonly<Record<string, FieldDerivation>> = {
  cohort_record_id: 'normalized',
  age_years: 'observed',
  bp_mmhg: 'observed',
  specific_gravity: 'observed',
  albumin_level: 'observed',
  sugar_level: 'observed',
  rbc_status: 'observed',
  pus_cell_status: 'observed',
  pus_cell_clumps: 'observed',
  bacteria_status: 'observed',
  blood_glucose_random_mgdl: 'observed',
  blood_urea_mgdl: 'observed',
  serum_creatinine_mgdl: 'observed',
  serum_creatinine_umol: 'normalized',
  sodium_meq_l: 'observed',
  potassium_meq_l: 'observed',
  hemoglobin_g_dl: 'observed',
  packed_cell_volume: 'observed',
  wbc_count: 'observed',
  rbc_count: 'observed',
  hypertension: 'observed',
  diabetes_mellitus: 'observed',
  coronary_artery_disease: 'observed',
  appetite: 'observed',
  pedal_edema: 'observed',
  anemia: 'observed',
  egfr_ml_min: 'derived',
  kdigo_g_stage: 'derived',
  ckd_classification: 'observed',
  ckd_flag: 'normalized',
}

const OBSERVED_PIMA_COLUMNS: readonly LakehouseColumnDef[] = [
  { name: 'cohort_record_id', type: 'VARCHAR', nullable: false },
  { name: 'pregnancies', type: 'BIGINT', nullable: true },
  { name: 'glucose_mgdl', type: 'DOUBLE', nullable: true },
  { name: 'glucose_mmol', type: 'DOUBLE', nullable: true },
  { name: 'diastolic_bp', type: 'DOUBLE', nullable: true },
  { name: 'skin_thickness_mm', type: 'DOUBLE', nullable: true },
  { name: 'insulin_u_ml', type: 'DOUBLE', nullable: true },
  { name: 'bmi', type: 'DOUBLE', nullable: true },
  { name: 'diabetes_pedigree', type: 'DOUBLE', nullable: true },
  { name: 'age_years', type: 'BIGINT', nullable: true },
  { name: 'diabetes_outcome', type: 'BIGINT', nullable: true },
]

const OBSERVED_UCI_CKD_COLUMNS: readonly LakehouseColumnDef[] = [
  { name: 'cohort_record_id', type: 'VARCHAR', nullable: false },
  { name: 'age_years', type: 'DOUBLE', nullable: true },
  { name: 'bp_mmhg', type: 'DOUBLE', nullable: true },
  { name: 'specific_gravity', type: 'DOUBLE', nullable: true },
  { name: 'albumin_level', type: 'BIGINT', nullable: true },
  { name: 'sugar_level', type: 'BIGINT', nullable: true },
  { name: 'rbc_status', type: 'VARCHAR', nullable: true },
  { name: 'pus_cell_status', type: 'VARCHAR', nullable: true },
  { name: 'pus_cell_clumps', type: 'VARCHAR', nullable: true },
  { name: 'bacteria_status', type: 'VARCHAR', nullable: true },
  { name: 'blood_glucose_random_mgdl', type: 'DOUBLE', nullable: true },
  { name: 'blood_urea_mgdl', type: 'DOUBLE', nullable: true },
  { name: 'serum_creatinine_mgdl', type: 'DOUBLE', nullable: true },
  { name: 'serum_creatinine_umol', type: 'DOUBLE', nullable: true },
  { name: 'sodium_meq_l', type: 'DOUBLE', nullable: true },
  { name: 'potassium_meq_l', type: 'DOUBLE', nullable: true },
  { name: 'hemoglobin_g_dl', type: 'DOUBLE', nullable: true },
  { name: 'packed_cell_volume', type: 'DOUBLE', nullable: true },
  { name: 'wbc_count', type: 'DOUBLE', nullable: true },
  { name: 'rbc_count', type: 'DOUBLE', nullable: true },
  { name: 'hypertension', type: 'VARCHAR', nullable: true },
  { name: 'diabetes_mellitus', type: 'VARCHAR', nullable: true },
  { name: 'coronary_artery_disease', type: 'VARCHAR', nullable: true },
  { name: 'appetite', type: 'VARCHAR', nullable: true },
  { name: 'pedal_edema', type: 'VARCHAR', nullable: true },
  { name: 'anemia', type: 'VARCHAR', nullable: true },
  { name: 'egfr_ml_min', type: 'DOUBLE', nullable: true },
  { name: 'kdigo_g_stage', type: 'VARCHAR', nullable: true },
  { name: 'ckd_classification', type: 'VARCHAR', nullable: true },
  { name: 'ckd_flag', type: 'BIGINT', nullable: true },
]

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function toLakehouseColumns(modelId: AnalyticalModelId): LakehouseColumnDef[] {
  const spec = SEMANTIC_MODEL_SPECS[modelId]
  return spec.columns.map(col => ({
    name: col.name,
    type: col.type === 'number' ? 'DOUBLE' : col.type === 'boolean' ? 'BOOLEAN' : 'VARCHAR',
    nullable: true,
  }))
}

function classifyAgeBand(age: number): string {
  if (age < 40) return '18-39岁'
  if (age < 55) return '40-54岁'
  if (age < 65) return '55-64岁'
  if (age < 75) return '65-74岁'
  return '75岁及以上'
}

function classifyBmiBand(bmi: number | null): string {
  if (bmi === null) return '未记录'
  if (bmi < 18.5) return '偏瘦 (<18.5)'
  if (bmi < 24.0) return '正常 (18.5-23.9)'
  if (bmi < 28.0) return '超重 (24.0-27.9)'
  return '肥胖 (>=28.0)'
}

function classifyBpStage(sbp: number | null): string {
  if (sbp === null) return '未记录'
  if (sbp < 120) return '正常 (<120)'
  if (sbp < 140) return '正常高值 (120-139)'
  if (sbp < 160) return '1级高血压 (140-159)'
  return '2级及以上 (>=160)'
}

function classifyKdigoGStage(egfr: number | null): string | null {
  if (egfr === null) return null
  if (egfr >= 90) return 'G1'
  if (egfr >= 60) return 'G2'
  if (egfr >= 45) return 'G3a'
  if (egfr >= 30) return 'G3b'
  if (egfr >= 15) return 'G4'
  return 'G5'
}

/**
 * Deterministic race-free CKD-EPI 2021 creatinine eGFR midpoint (average of male and female equations
 * when biological sex is absent in UCI CKD). Uses ONLY observed creatinine and age (zero target leakage).
 */
function computeCkdEpi2021MidpointEgfr(scrMgDl: number, ageYears: number): number {
  const male = 142
    * Math.pow(Math.min(scrMgDl / 0.9, 1), -0.302)
    * Math.pow(Math.max(scrMgDl / 0.9, 1), -1.2)
    * Math.pow(0.9938, ageYears)
  const female = 142
    * Math.pow(Math.min(scrMgDl / 0.7, 1), -0.241)
    * Math.pow(Math.max(scrMgDl / 0.7, 1), -1.2)
    * Math.pow(0.9938, ageYears)
    * 1.012
  return Number(((male + female) / 2).toFixed(1))
}

async function fetchPublicDatasetText(
  url: string,
  cacheFile: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  if (existsSync(cacheFile)) {
    return readFile(cacheFile, 'utf8')
  }
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12_000)
    const response = await fetchImpl(url, { signal: controller.signal })
    clearTimeout(timer)
    if (!response.ok) return null
    const text = await response.text()
    if (text.trim().length < 200) return null
    await mkdir(join(cacheFile, '..'), { recursive: true })
    await writeFile(cacheFile, text, 'utf8')
    return text
  } catch {
    return null
  }
}

function cleanObservedToken(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const trimmed = raw.replace(/['"]/g, '').trim().toLowerCase()
  if (
    trimmed.length === 0
    || trimmed === '?'
    || trimmed === 'na'
    || trimmed === 'nan'
    || trimmed === 'null'
  ) {
    return null
  }
  return trimmed
}

function parseObservedNumber(raw: string | undefined): number | null {
  const cleaned = cleanObservedToken(raw)
  if (cleaned === null) return null
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? parsed : null
}

function parseObservedInteger(raw: string | undefined): number | null {
  const num = parseObservedNumber(raw)
  return num !== null ? Math.round(num) : null
}

function mapLakehouseColumnTypeToContractFieldType(
  type: LakehouseColumnDef['type'],
): 'string' | 'integer' | 'number' | 'boolean' | 'object' {
  switch (type) {
    case 'BIGINT':
      return 'integer'
    case 'DOUBLE':
      return 'number'
    case 'BOOLEAN':
      return 'boolean'
    case 'JSON':
      return 'object'
    case 'VARCHAR':
      return 'string'
  }
}

function buildSimulatedFieldDerivations(
  columns: readonly LakehouseColumnDef[],
): Readonly<Record<string, FieldDerivation>> {
  const map: Record<string, FieldDerivation> = {}
  for (const col of columns) {
    map[col.name] = 'synthetic'
  }
  return map
}

function registerCohortDataContract(
  store: ClinicalLakehouseStore,
  input: {
    readonly tableName: string
    readonly title: string
    readonly description: string
    readonly columns: readonly LakehouseColumnDef[]
    readonly fieldDerivations: Readonly<Record<string, FieldDerivation>>
  },
): void {
  const catalog = store.dataCatalog
  if (catalog === undefined) return
  catalog.registerContract({
    schemaVersion: 'clinmesh.contract.v1',
    id: `lakehouse.${input.tableName}.contract`,
    version: '1.0.0',
    assetId: `lakehouse.${input.tableName}`,
    title: input.title,
    description: input.description,
    fields: input.columns.map((col) => {
      const derivation = input.fieldDerivations[col.name]
      return {
        name: col.name,
        type: mapLakehouseColumnTypeToContractFieldType(col.type),
        required: col.nullable === false,
        nullable: col.nullable !== false,
        ...(derivation === undefined ? {} : { derivation }),
      }
    }),
    qualityRules: [],
  })
}

function resolvePersistedSnapshotMetadata(
  store: ClinicalLakehouseStore,
  tableName: string,
): {
  readonly classification: DataClassification | undefined
  readonly nature: DataNature | undefined
} {
  const asset = store.dataCatalog?.getAsset(`lakehouse.${tableName}`)
  if (asset === undefined) {
    return { classification: undefined, nature: undefined }
  }
  return {
    classification: asset.manifest.classification,
    nature: inferEffectiveDataNature({
      classification: asset.manifest.classification,
      origin: asset.manifest.origin,
      nature: asset.manifest.nature,
    }),
  }
}

/**
 * Pure-observed NIDDK Pima Indians Diabetes CSV parser (`open_pima_diabetes`).
 * Emits ONLY genuine observed NIDDK columns (plus deterministic mg/dL -> mmol/L unit normalization),
 * preserves blank / `?` cells and 0-encoded biological missingness as `null`, and contains ZERO
 * outcome-derived or synthetic columns (no synthetic HbA1c, eGFR, regimen, or systolic BP).
 */
export function parseNiddkPimaObservedCsv(
  csvText: string,
): Record<string, string | number | null>[] {
  const rows: Record<string, string | number | null>[] = []
  const lines = csvText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))

  let seq = 0
  for (const line of lines) {
    const parts = line.split(',').map(cell => cell.trim())
    if (parts.length < 9) continue
    // Skip optional header row
    if (/^[A-Za-z]/.test(parts[0]!) || /^[A-Za-z]/.test(parts[7]!)) continue

    const pregnanciesRaw = parseObservedNumber(parts[0])
    const glucoseRaw = parseObservedNumber(parts[1])
    const dbpRaw = parseObservedNumber(parts[2])
    const skinRaw = parseObservedNumber(parts[3])
    const insulinRaw = parseObservedNumber(parts[4])
    const bmiRaw = parseObservedNumber(parts[5])
    const pedigreeRaw = parseObservedNumber(parts[6])
    const ageRaw = parseObservedNumber(parts[7])
    const outcomeRaw = parseObservedNumber(parts[8])

    // Skip rows where every column is blank/unparseable
    if (
      pregnanciesRaw === null
      && glucoseRaw === null
      && dbpRaw === null
      && skinRaw === null
      && insulinRaw === null
      && bmiRaw === null
      && pedigreeRaw === null
      && ageRaw === null
      && outcomeRaw === null
    ) {
      continue
    }

    seq += 1

    const ageYears = ageRaw !== null && ageRaw > 0 ? Math.round(ageRaw) : null
    const glucoseMgDl = glucoseRaw !== null && glucoseRaw > 0 ? Number(glucoseRaw.toFixed(1)) : null
    const glucoseMmol = glucoseMgDl !== null ? Number((glucoseMgDl / 18.018).toFixed(2)) : null
    const dbp = dbpRaw !== null && dbpRaw > 0 ? Math.round(dbpRaw) : null
    const skinThickness = skinRaw !== null && skinRaw > 0 ? Number(skinRaw.toFixed(1)) : null
    const insulin = insulinRaw !== null && insulinRaw > 0 ? Number(insulinRaw.toFixed(1)) : null
    const bmi = bmiRaw !== null && bmiRaw > 0 ? Number(bmiRaw.toFixed(1)) : null
    const pedigree = pedigreeRaw !== null && pedigreeRaw >= 0 ? Number(pedigreeRaw.toFixed(3)) : null
    const pregnancies = pregnanciesRaw !== null && pregnanciesRaw >= 0 ? Math.round(pregnanciesRaw) : null
    const outcome = outcomeRaw === 1 ? 1 : outcomeRaw === 0 ? 0 : null

    rows.push({
      cohort_record_id: `PIMA-OBS-${String(seq).padStart(4, '0')}`,
      pregnancies,
      glucose_mgdl: glucoseMgDl,
      glucose_mmol: glucoseMmol,
      diastolic_bp: dbp,
      skin_thickness_mm: skinThickness,
      insulin_u_ml: insulin,
      bmi,
      diabetes_pedigree: pedigree,
      age_years: ageYears,
      diabetes_outcome: outcome,
    })
  }
  return rows
}

/**
 * Pure-observed UCI Heart Disease Cleveland parser (`open_uci_heart`, Janosi et al., CC BY 4.0).
 * Preserves ALL 14 raw UCI Cleveland attributes, emits ZERO outcome-derived `risk_tier` or
 * fabricated `ldl_mmol`, and maps `?` or blank cells to `null` for EVERY field including `sex` and `num`.
 */
export function parseUciClevelandHeartObservedCsv(
  csvText: string,
): Record<string, string | number | null>[] {
  const rows: Record<string, string | number | null>[] = []
  const lines = csvText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))

  let seq = 0
  for (const line of lines) {
    const p = line.split(',').map(cell => cell.trim())
    if (p.length < 14) continue
    if (/^[A-Za-z]/.test(p[0]!) && /^[A-Za-z]/.test(p[1]!)) continue

    const ageRaw = parseObservedNumber(p[0])
    const sexRaw = parseObservedNumber(p[1])
    const cpRaw = parseObservedNumber(p[2])
    const sbpRaw = parseObservedNumber(p[3])
    const cholRaw = parseObservedNumber(p[4])
    const fbsRaw = parseObservedNumber(p[5])
    const ecgRaw = parseObservedNumber(p[6])
    const maxHrRaw = parseObservedNumber(p[7])
    const exangRaw = parseObservedNumber(p[8])
    const oldpeakRaw = parseObservedNumber(p[9])
    const slopeRaw = parseObservedNumber(p[10])
    const caRaw = parseObservedNumber(p[11])
    const thalRaw = parseObservedNumber(p[12])
    const numRaw = parseObservedNumber(p[13])

    if (
      ageRaw === null
      && sexRaw === null
      && cpRaw === null
      && sbpRaw === null
      && cholRaw === null
      && fbsRaw === null
      && ecgRaw === null
      && maxHrRaw === null
      && exangRaw === null
      && oldpeakRaw === null
      && slopeRaw === null
      && caRaw === null
      && thalRaw === null
      && numRaw === null
    ) {
      continue
    }

    seq += 1

    const ageYears = ageRaw !== null && ageRaw > 0 ? Math.round(ageRaw) : null
    const sex = sexRaw === 1 ? 1 : sexRaw === 0 ? 0 : null
    const cpInt = cpRaw !== null ? Math.round(cpRaw) : null
    const chestPainType = cpInt !== null && (cpInt === 1 || cpInt === 2 || cpInt === 3 || cpInt === 4) ? cpInt : null
    const restingBp = sbpRaw !== null && sbpRaw > 0 ? Math.round(sbpRaw) : null
    const cholesterol = cholRaw !== null && cholRaw > 0 ? Math.round(cholRaw) : null
    const fbs = fbsRaw === 1 ? 1 : fbsRaw === 0 ? 0 : null
    const ecgInt = ecgRaw !== null ? Math.round(ecgRaw) : null
    const restingEcg = ecgInt !== null && (ecgInt === 0 || ecgInt === 1 || ecgInt === 2) ? ecgInt : null
    const maxHr = maxHrRaw !== null && maxHrRaw > 0 ? Math.round(maxHrRaw) : null
    const exang = exangRaw === 1 ? 1 : exangRaw === 0 ? 0 : null
    const stDepression = oldpeakRaw !== null && oldpeakRaw >= 0 ? Number(oldpeakRaw.toFixed(1)) : null
    const slopeInt = slopeRaw !== null ? Math.round(slopeRaw) : null
    const stSlope = slopeInt !== null && (slopeInt === 1 || slopeInt === 2 || slopeInt === 3) ? slopeInt : null
    const caInt = caRaw !== null ? Math.round(caRaw) : null
    const majorVessels = caInt !== null && caInt >= 0 && caInt <= 3 ? caInt : null
    const thalInt = thalRaw !== null ? Math.round(thalRaw) : null
    const thalassemia = thalInt !== null && (thalInt === 3 || thalInt === 6 || thalInt === 7) ? thalInt : null
    const coronaryDiseaseFlag = numRaw !== null && numRaw >= 0 ? (numRaw > 0 ? 1 : 0) : null

    rows.push({
      cohort_record_id: `UCI-HEART-${String(seq).padStart(4, '0')}`,
      age_years: ageYears,
      sex,
      chest_pain_type: chestPainType,
      resting_bp_mmhg: restingBp,
      cholesterol_mgdl: cholesterol,
      fasting_blood_sugar_gt120: fbs,
      resting_ecg: restingEcg,
      max_heart_rate: maxHr,
      exercise_induced_angina: exang,
      st_depression: stDepression,
      st_slope: stSlope,
      major_vessels_count: majorVessels,
      thalassemia,
      coronary_disease_flag: coronaryDiseaseFlag,
    })
  }
  return rows
}

function normalizeCkdYesNo(raw: string | undefined): string | null {
  const cleaned = cleanObservedToken(raw)
  if (cleaned === 'yes' || cleaned === 'no') return cleaned
  return null
}

const UCI_CKD_CANONICAL_ATTRS = [
  'age',
  'bp',
  'sg',
  'al',
  'su',
  'rbc',
  'pc',
  'pcc',
  'ba',
  'bgr',
  'bu',
  'sc',
  'sod',
  'pot',
  'hemo',
  'pcv',
  'wbcc',
  'rbcc',
  'htn',
  'dm',
  'cad',
  'appet',
  'pe',
  'ane',
  'class',
] as const

const UCI_CKD_HEADER_ALIASES: Readonly<Record<string, typeof UCI_CKD_CANONICAL_ATTRS[number]>> = {
  age: 'age',
  bp: 'bp',
  sg: 'sg',
  al: 'al',
  su: 'su',
  rbc: 'rbc',
  pc: 'pc',
  pcc: 'pcc',
  ba: 'ba',
  bgr: 'bgr',
  bu: 'bu',
  sc: 'sc',
  sod: 'sod',
  pot: 'pot',
  hemo: 'hemo',
  pcv: 'pcv',
  wc: 'wbcc',
  wbcc: 'wbcc',
  rc: 'rbcc',
  rbcc: 'rbcc',
  htn: 'htn',
  dm: 'dm',
  cad: 'cad',
  appet: 'appet',
  pe: 'pe',
  ane: 'ane',
  class: 'class',
  classification: 'class',
}

/**
 * Pure-observed UCI Chronic Kidney Disease parser (`open_uci_ckd`, Rubini & Soundarapandian, CC BY 4.0).
 * Supports both ARFF (`@relation` / `@data`) and CSV (headered with or without leading `id`, or
 * headerless 25-column CSV), preserves `?` missingness as `null`, strips real UCI tab/whitespace
 * quirks, and computes deterministic KDIGO CKD-EPI 2021 eGFR / G-stage where creatinine & age exist.
 */
export function parseUciCkdObservedCsv(
  text: string,
): Record<string, string | number | null>[] {
  const rawLines = text.split(/\r?\n/)
  const hasArffData = rawLines.some(line => /^@data\b/i.test(line.trim()))

  const dataLines: string[] = []
  let headerMap: Map<typeof UCI_CKD_CANONICAL_ATTRS[number], number> | null = null

  if (hasArffData) {
    let inData = false
    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim()
      if (trimmed.length === 0 || trimmed.startsWith('%')) continue
      if (!inData) {
        if (/^@data\b/i.test(trimmed)) {
          inData = true
        }
        continue
      }
      dataLines.push(trimmed)
    }
  } else {
    let checkedHeader = false
    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim()
      if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('%')) continue
      if (!checkedHeader) {
        checkedHeader = true
        const cells = trimmed.split(',').map(c => c.replace(/['"]/g, '').trim().toLowerCase())
        const mapped = new Map<typeof UCI_CKD_CANONICAL_ATTRS[number], number>()
        cells.forEach((cell, idx) => {
          const canonical = UCI_CKD_HEADER_ALIASES[cell]
          if (canonical !== undefined && !mapped.has(canonical)) {
            mapped.set(canonical, idx)
          }
        })
        if (mapped.size >= 15) {
          headerMap = mapped
          continue
        }
      }
      dataLines.push(trimmed)
    }
  }

  const rows: Record<string, string | number | null>[] = []
  let seq = 0

  for (const line of dataLines) {
    const parts = line.split(',')
    // Handle trailing empty comma quirk present in original UCI CKD ARFF rows
    while (parts.length > 25 && parts[parts.length - 1]!.trim() === '') {
      parts.pop()
    }

    let offset = 0
    if (headerMap === null) {
      if (hasArffData) {
        // Strict 25-attribute ARFF schema: reject malformed extra-column rows instead of shifting left.
        if (parts.length !== 25) continue
      } else if (parts.length === 25) {
        offset = 0
      } else if (parts.length === 26) {
        // Accept headerless 26-column CSV ONLY with a strict integer leading `id` and valid trailing class token.
        const leadingId = parts[0]?.replace(/['"]/g, '').trim() ?? ''
        const trailingClass = cleanObservedToken(parts[25])
        const validTrailingClass = trailingClass === null || trailingClass === 'ckd' || trailingClass === 'notckd'
        if (!/^\d+$/.test(leadingId) || !validTrailingClass) continue
        offset = 1
      } else {
        continue
      }
    }

    const readField = (attr: typeof UCI_CKD_CANONICAL_ATTRS[number]): string | undefined => {
      if (headerMap !== null) {
        const idx = headerMap.get(attr)
        return idx === undefined ? undefined : parts[idx]
      }
      const canonicalIdx = UCI_CKD_CANONICAL_ATTRS.indexOf(attr)
      return parts[canonicalIdx + offset]
    }

    const age = parseObservedNumber(readField('age'))
    const bp = parseObservedNumber(readField('bp'))
    const sg = parseObservedNumber(readField('sg'))
    const al = parseObservedInteger(readField('al'))
    const su = parseObservedInteger(readField('su'))
    const rbc = cleanObservedToken(readField('rbc'))
    const pc = cleanObservedToken(readField('pc'))
    const pcc = cleanObservedToken(readField('pcc'))
    const ba = cleanObservedToken(readField('ba'))
    const bgr = parseObservedNumber(readField('bgr'))
    const bu = parseObservedNumber(readField('bu'))
    const sc = parseObservedNumber(readField('sc'))
    const sod = parseObservedNumber(readField('sod'))
    const pot = parseObservedNumber(readField('pot'))
    const hemo = parseObservedNumber(readField('hemo'))
    const pcv = parseObservedNumber(readField('pcv'))
    const wbcc = parseObservedNumber(readField('wbcc'))
    const rbcc = parseObservedNumber(readField('rbcc'))
    const htn = normalizeCkdYesNo(readField('htn'))
    const dm = normalizeCkdYesNo(readField('dm'))
    const cad = normalizeCkdYesNo(readField('cad'))
    const appetRaw = cleanObservedToken(readField('appet'))
    const appet = appetRaw === 'good' || appetRaw === 'poor' ? appetRaw : null
    const pe = normalizeCkdYesNo(readField('pe'))
    const ane = normalizeCkdYesNo(readField('ane'))
    const clsRaw = cleanObservedToken(readField('class'))
    const cls = clsRaw === 'ckd' ? 'ckd' : clsRaw === 'notckd' ? 'notckd' : null
    const ckdFlag = cls === 'ckd' ? 1 : cls === 'notckd' ? 0 : null

    const scrUmol = sc !== null && sc > 0 ? Number((sc * 88.4).toFixed(1)) : null
    const egfr = sc !== null && sc > 0 && age !== null && age > 0
      ? computeCkdEpi2021MidpointEgfr(sc, age)
      : null
    const gStage = classifyKdigoGStage(egfr)

    seq += 1
    rows.push({
      cohort_record_id: `CKD-UCI-${String(seq).padStart(4, '0')}`,
      age_years: age,
      bp_mmhg: bp,
      specific_gravity: sg,
      albumin_level: al,
      sugar_level: su,
      rbc_status: rbc,
      pus_cell_status: pc,
      pus_cell_clumps: pcc,
      bacteria_status: ba,
      blood_glucose_random_mgdl: bgr,
      blood_urea_mgdl: bu,
      serum_creatinine_mgdl: sc,
      serum_creatinine_umol: scrUmol,
      sodium_meq_l: sod,
      potassium_meq_l: pot,
      hemoglobin_g_dl: hemo,
      packed_cell_volume: pcv,
      wbc_count: wbcc,
      rbc_count: rbcc,
      hypertension: htn,
      diabetes_mellitus: dm,
      coronary_artery_disease: cad,
      appetite: appet,
      pedal_edema: pe,
      anemia: ane,
      egfr_ml_min: egfr,
      kdigo_g_stage: gStage,
      ckd_classification: cls,
      ckd_flag: ckdFlag,
    })
  }

  return rows
}

/**
 * Demo-only mixed cohort parser for `/apps` built-in Diabetes dashboard (`specialty_diabetes_cohort`).
 * Combines NIDDK Pima observed fields with synthetic follow-up covariates (`hba1c_pct`, `egfr_ml_min`,
 * `regimen_group`, `systolic_bp`, `visit_quarter`). Always tagged `classification: 'synthetic'` and
 * `nature: 'mixed'` so Policy Gateway permanently blocks it from observed research or training.
 */
function parseNiddkDemoMixedDiabetesCsv(csvText: string): Record<string, string | number | null>[] {
  const rand = mulberry32(20261203)
  const quarters = ['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4'] as const
  const regimens = ['二甲双胍单药', '二甲双胍+SGLT2i', 'GLP-1RA 联合', '基础胰岛素强化', '生活方式干预'] as const
  const rows: Record<string, string | number | null>[] = []
  const lines = csvText.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('Pregnancies'))

  lines.forEach((line, idx) => {
    const parts = line.split(',')
    if (parts.length < 9) return
    const glucoseMgDl = Number(parts[1])
    const dbpRaw = Number(parts[2])
    const bmiRaw = Number(parts[5])
    const age = Number(parts[7])
    const outcome = Number(parts[8]) === 1 ? 1 : 0
    if (!Number.isFinite(age) || age <= 0) return

    const glucoseMmol = Number.isFinite(glucoseMgDl) && glucoseMgDl > 0
      ? Number((glucoseMgDl / 18.018).toFixed(2))
      : null
    const dbp = Number.isFinite(dbpRaw) && dbpRaw > 0 ? Math.round(dbpRaw) : null
    const sbp = dbp !== null ? Math.round(dbp * 1.48 + 18 + (rand() - 0.5) * 14) : null
    const bmi = Number.isFinite(bmiRaw) && bmiRaw > 0 ? Number(bmiRaw.toFixed(1)) : null
    const hba1c = glucoseMmol !== null
      ? Number(Math.max(4.8, Math.min(13.2, 4.3 + glucoseMmol * 0.42 + (outcome ? 0.9 : 0) + (rand() - 0.5) * 0.7)).toFixed(2))
      : null
    const egfr = idx % 19 === 0
      ? null
      : Number(Math.max(24, Math.min(118, 108 - (age - 25) * 0.65 - (outcome ? 9 : 0) - (sbp && sbp >= 140 ? 6 : 0) + (rand() - 0.5) * 14)).toFixed(1))

    const regimen = outcome === 0
      ? regimens[4]
      : hba1c !== null && hba1c >= 8.5
        ? regimens[3]
        : egfr !== null && egfr < 70
          ? regimens[1]
          : bmi !== null && bmi >= 30
            ? regimens[2]
            : regimens[0]

    const riskTier = (hba1c !== null && hba1c >= 8.0) || (egfr !== null && egfr < 60) || (sbp !== null && sbp >= 160)
      ? '高危'
      : outcome === 1 || (hba1c !== null && hba1c >= 7.0) || (sbp !== null && sbp >= 140)
        ? '中危'
        : '低危'

    rows.push({
      cohort_record_id: `DM-NIDDK-${String(idx + 1).padStart(4, '0')}`,
      age_years: Math.round(age),
      age_band: classifyAgeBand(age),
      bmi,
      bmi_band: classifyBmiBand(bmi),
      glucose_mmol: glucoseMmol,
      hba1c_pct: hba1c,
      systolic_bp: sbp,
      diastolic_bp: dbp,
      egfr_ml_min: egfr,
      bp_stage: classifyBpStage(sbp),
      regimen_group: regimen,
      risk_tier: riskTier,
      visit_quarter: quarters[idx % quarters.length]!,
      diabetes_outcome: outcome,
      hba1c_controlled: hba1c === null ? null : (hba1c < 7.0 ? 1 : 0),
    })
  })
  return rows
}

/**
 * Demo dashboard parser for `/apps` `specialty_cardiovascular_cohort` backed by UCI Heart Disease Cleveland
 * `processed.cleveland.data` (CC-BY-4.0, 303 records). Preserves `?` and blank values as NULL for every field
 * including `sex` and `num`; pure-observed research pipelines must use `parseUciClevelandHeartObservedCsv`.
 */
export function parseUciClevelandHeartCsv(csvText: string): Record<string, string | number | null>[] {
  const chestPainMap: Record<number, string> = {
    1: '典型心绞痛',
    2: '非典型心绞痛',
    3: '非心源性胸痛',
    4: '无症状缺血型',
  }
  const rows: Record<string, string | number | null>[] = []
  const lines = csvText.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  let seq = 0
  lines.forEach((line) => {
    const p = line.split(',').map(cell => cell.trim())
    if (p.length < 14) return
    if (/^[A-Za-z]/.test(p[0]!) && /^[A-Za-z]/.test(p[1]!)) return
    const age = parseObservedNumber(p[0])
    if (age === null || age <= 0) return
    seq += 1

    const sexRaw = parseObservedNumber(p[1])
    const sex = sexRaw === 1 ? '男' : sexRaw === 0 ? '女' : null
    const cpRaw = parseObservedNumber(p[2])
    const cp = cpRaw !== null ? (chestPainMap[Math.round(cpRaw)] ?? null) : null
    const sbp = parseObservedNumber(p[3])
    const chol = parseObservedNumber(p[4])
    const ldlMmol = chol !== null && chol > 0 ? Number(((chol * 0.62) / 38.67).toFixed(2)) : null
    const maxHr = parseObservedNumber(p[7])
    const oldpeak = parseObservedNumber(p[9])
    const numDiag = parseObservedNumber(p[13])
    const cadFlag = numDiag !== null && numDiag >= 0 ? (numDiag > 0 ? 1 : 0) : null
    const riskTier = cadFlag === 1 && ((sbp ?? 0) >= 140 || (oldpeak ?? 0) >= 1.5)
      ? '极高危'
      : cadFlag === 1 || (sbp ?? 0) >= 150
        ? '高危'
        : (sbp ?? 0) >= 130 || (chol ?? 0) >= 240
          ? '中危'
          : '低危'

    rows.push({
      cohort_record_id: `CV-UCI-${String(seq).padStart(4, '0')}`,
      age_years: Math.round(age),
      age_band: classifyAgeBand(age),
      sex,
      chest_pain_type: cp,
      resting_bp_mmhg: sbp !== null && sbp > 0 ? Math.round(sbp) : null,
      cholesterol_mgdl: chol !== null && chol > 0 ? Math.round(chol) : null,
      ldl_mmol: ldlMmol,
      max_heart_rate: maxHr !== null && maxHr > 0 ? Math.round(maxHr) : null,
      st_depression: oldpeak !== null && oldpeak >= 0 ? Number(oldpeak.toFixed(1)) : null,
      bp_stage: classifyBpStage(sbp !== null && sbp > 0 ? sbp : null),
      risk_tier: riskTier,
      coronary_disease_flag: cadFlag,
      bp_controlled_flag: sbp !== null && sbp > 0 ? (sbp < 140 ? 1 : 0) : null,
    })
  })
  return rows
}

function generateCalibratedDiabetesRows(count = 180): Record<string, string | number | null>[] {
  const rand = mulberry32(202601)
  const quarters = ['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4'] as const
  const regimens = ['二甲双胍单药', '二甲双胍+SGLT2i', 'GLP-1RA 联合', '基础胰岛素强化', '生活方式干预'] as const
  const rows: Record<string, string | number | null>[] = []
  for (let i = 0; i < count; i += 1) {
    const qIdx = i % quarters.length
    const age = Math.round(30 + rand() * 52)
    const bmi = i % 23 === 0 ? null : Number((20.5 + rand() * 14.5).toFixed(1))
    const quarterImprovement = qIdx * 0.22
    const glucose = i % 17 === 0 ? null : Number((5.2 + rand() * 6.4 - quarterImprovement * 0.4).toFixed(2))
    const hba1c = glucose === null
      ? null
      : Number(Math.max(5.1, Math.min(11.8, 5.2 + (glucose - 4.8) * 0.56 - quarterImprovement + (rand() - 0.45) * 0.8)).toFixed(2))
    const sbp = Math.round(112 + rand() * 56)
    const dbp = Math.round(68 + rand() * 30)
    const egfr = i % 15 === 0 ? null : Number(Math.max(28, Math.min(114, 102 - (age - 30) * 0.72 + (rand() - 0.5) * 22)).toFixed(1))
    const outcome = (hba1c !== null && hba1c >= 6.5) || i % 3 !== 0 ? 1 : 0
    const regimen = outcome === 0
      ? regimens[4]
      : hba1c !== null && hba1c >= 8.3
        ? regimens[3]
        : egfr !== null && egfr < 65
          ? regimens[1]
          : (bmi ?? 24) >= 28
            ? regimens[2]
            : regimens[0]
    const riskTier = (hba1c !== null && hba1c >= 8.0) || (egfr !== null && egfr < 60) || sbp >= 160
      ? '高危'
      : outcome === 1 || (hba1c !== null && hba1c >= 7.0) || sbp >= 140
        ? '中危'
        : '低危'
    rows.push({
      cohort_record_id: `DM-SYN-${String(i + 1).padStart(4, '0')}`,
      age_years: age,
      age_band: classifyAgeBand(age),
      bmi,
      bmi_band: classifyBmiBand(bmi),
      glucose_mmol: glucose,
      hba1c_pct: hba1c,
      systolic_bp: sbp,
      diastolic_bp: dbp,
      egfr_ml_min: egfr,
      bp_stage: classifyBpStage(sbp),
      regimen_group: regimen,
      risk_tier: riskTier,
      visit_quarter: quarters[qIdx]!,
      diabetes_outcome: outcome,
      hba1c_controlled: hba1c === null ? null : (hba1c < 7.0 ? 1 : 0),
    })
  }
  return rows
}

function generateCalibratedCardioRows(count = 180): Record<string, string | number | null>[] {
  const rand = mulberry32(202602)
  const chestPains = ['典型心绞痛', '非典型心绞痛', '非心源性胸痛', '无症状缺血型'] as const
  const rows: Record<string, string | number | null>[] = []
  for (let i = 0; i < count; i += 1) {
    const age = Math.round(35 + rand() * 44)
    const sex = rand() > 0.34 ? '男' : '女'
    const cpIdx = Math.floor(rand() * chestPains.length)
    const cp = chestPains[cpIdx]!
    const sbp = i % 29 === 0 ? null : Math.round(108 + rand() * 68)
    const chol = i % 19 === 0 ? null : Math.round(165 + rand() * 155)
    const ldl = chol === null ? null : Number(((chol * 0.62) / 38.67).toFixed(2))
    const maxHr = Math.round(104 + rand() * 78)
    const stDep = Number((rand() * 3.4).toFixed(1))
    const cadProb = (cpIdx === 3 ? 0.72 : cpIdx === 0 ? 0.54 : 0.24) + (age > 60 ? 0.14 : 0) + ((sbp ?? 120) >= 145 ? 0.1 : 0)
    const cadFlag = rand() < cadProb ? 1 : 0
    const riskTier = cadFlag === 1 && ((sbp ?? 0) >= 140 || stDep >= 1.6)
      ? '极高危'
      : cadFlag === 1 || (sbp ?? 0) >= 150
        ? '高危'
        : (sbp ?? 0) >= 130 || (chol ?? 0) >= 240
          ? '中危'
          : '低危'
    rows.push({
      cohort_record_id: `CV-SYN-${String(i + 1).padStart(4, '0')}`,
      age_years: age,
      age_band: classifyAgeBand(age),
      sex,
      chest_pain_type: cp,
      resting_bp_mmhg: sbp,
      cholesterol_mgdl: chol,
      ldl_mmol: ldl,
      max_heart_rate: maxHr,
      st_depression: stDep,
      bp_stage: classifyBpStage(sbp),
      risk_tier: riskTier,
      coronary_disease_flag: cadFlag,
      bp_controlled_flag: sbp === null ? null : (sbp < 140 ? 1 : 0),
    })
  }
  return rows
}

function generateCalibratedCkdRows(count = 160): Record<string, string | number | null>[] {
  const rand = mulberry32(202603)
  const comorbidities = ['合并糖尿病+高血压', '合并高血压', '合并糖尿病', '原发性肾病'] as const
  const rows: Record<string, string | number | null>[] = []
  for (let i = 0; i < count; i += 1) {
    const age = Math.round(32 + rand() * 52)
    const egfr = Number(Math.max(11, Math.min(112, 16 + rand() * 94)).toFixed(1))
    const gStage = classifyKdigoGStage(egfr)!
    const uacr = i % 13 === 0 ? null : Number(Math.max(4, Math.min(1400, (110 - egfr) * 5.2 * rand() + 12)).toFixed(1))
    const aStage = uacr === null ? 'A未测' : uacr < 30 ? 'A1 (<30)' : uacr < 300 ? 'A2 (30-299)' : 'A3 (>=300)'
    const scr = Number(Math.max(52, Math.min(680, 4800 / Math.max(12, egfr) + (rand() - 0.5) * 18)).toFixed(1))
    const k = i % 16 === 0 ? null : Number(Math.max(3.3, Math.min(6.1, 4.1 + (60 - Math.min(60, egfr)) * 0.025 + (rand() - 0.45) * 0.7)).toFixed(2))
    const hb = Number(Math.max(7.6, Math.min(15.6, 13.8 - (60 - Math.min(60, egfr)) * 0.08 + (rand() - 0.5) * 1.4)).toFixed(1))
    const highRisk = egfr < 45 || (uacr !== null && uacr >= 300) || (egfr < 60 && uacr !== null && uacr >= 30) ? 1 : 0
    const riskTier = egfr < 30 || (egfr < 45 && (uacr ?? 0) >= 300)
      ? '极高危'
      : highRisk === 1
        ? '高危'
        : egfr < 60 || (uacr ?? 0) >= 30
          ? '中危'
          : '低危'

    rows.push({
      cohort_record_id: `CKD-KDIGO-${String(i + 1).padStart(4, '0')}`,
      age_years: age,
      age_band: classifyAgeBand(age),
      kdigo_g_stage: gStage,
      albuminuria_stage: aStage,
      comorbidity_group: comorbidities[i % comorbidities.length]!,
      risk_tier: riskTier,
      egfr_ml_min: egfr,
      uacr_mg_g: uacr,
      serum_creatinine_umol: scr,
      potassium_mmol: k,
      hemoglobin_g_dl: hb,
      high_risk_flag: highRisk,
    })
  }
  return rows
}

export interface MaterializeSpecialtyCohortsResult {
  readonly tableName: SpecialtyCohortTableName
  readonly snapshot: LakehouseSnapshotRecord
  readonly sourceMode: 'downloaded-open-dataset' | 'cached-snapshot' | 'calibrated-synthetic'
  readonly nature: DataNature
}

export interface MaterializeObservedResearchCohortsResult {
  readonly tableName: ObservedResearchCohortTableName
  readonly snapshot: LakehouseSnapshotRecord
  readonly sourceMode: 'local-source-file' | 'downloaded-open-dataset' | 'cached-snapshot'
  readonly nature: 'observed'
}

/**
 * Ensures the 3 `/apps` specialty DuckLake Parquet tables exist in Zone 2 `.data/lake/`.
 *
 * Authenticity & honesty contract (M0):
 * - `specialty_diabetes_cohort` augments Pima rows with synthetic HbA1c/eGFR/regimen covariates
 *   for demo dashboards; it is ALWAYS tagged `classification: 'synthetic'` and `nature: 'mixed'`
 *   (when backed by downloaded Pima) or `'simulated'` (when offline fallback).
 * - `specialty_cardiovascular_cohort` is `classification: 'public-deidentified', nature: 'observed'`
 *   only when backed by real UCI Cleveland Heart data, and `'synthetic' / 'simulated'` on fallback.
 * - `specialty_ckd_cohort` demo table is `classification: 'synthetic', nature: 'simulated'`.
 * - In `mode: 'research'`, missing or failed upstream sources fail closed with
 *   `SpecialtyDatasetSourceError('SOURCE_FETCH_FAILED')` and NEVER silently synthesize rows.
 */
export async function ensureSpecialtyCohortsMaterialized(
  store: ClinicalLakehouseStore,
  options: {
    readonly sourcesCacheDir: string
    readonly allowNetworkFetch?: boolean
    readonly forceRefresh?: boolean
    readonly mode?: SpecialtyCohortMaterializeMode
    readonly fetchImpl?: typeof fetch
  },
): Promise<MaterializeSpecialtyCohortsResult[]> {
  const mode: SpecialtyCohortMaterializeMode = options.mode ?? 'demo-fallback'
  const results: MaterializeSpecialtyCohortsResult[] = []
  const nowIso = new Date().toISOString()

  const specs: readonly {
    readonly tableName: SpecialtyCohortTableName
    readonly recipeId: string
    readonly publicUrl?: string
    readonly cacheFilename?: string
    readonly parsePublic?: (csv: string) => Record<string, string | number | null>[]
    readonly downloadedClassification: DataClassification
    readonly downloadedNature: DataNature
    readonly downloadedFieldDerivations: Readonly<Record<string, FieldDerivation>>
    readonly generateFallback: () => Record<string, string | number | null>[]
    readonly description: string
    readonly attestation: DeidentificationAttestation
  }[] = [
    {
      tableName: 'specialty_diabetes_cohort',
      recipeId: 'open-specialty-diabetes-cohort',
      publicUrl: 'https://raw.githubusercontent.com/jbrownlee/Datasets/master/pima-indians-diabetes.data.csv',
      cacheFilename: 'pima-indians-diabetes.data.csv',
      parsePublic: parseNiddkDemoMixedDiabetesCsv,
      downloadedClassification: 'synthetic',
      downloadedNature: 'mixed',
      downloadedFieldDerivations: DEMO_MIXED_DIABETES_FIELD_DERIVATIONS,
      generateFallback: () => generateCalibratedDiabetesRows(180),
      description: 'NIDDK Pima + synthetic longitudinal HbA1c/eGFR/regimen demo cohort for /apps (mixed, non-research)',
      attestation: {
        attestedBy: 'ClinMesh Open Specialty Cohort Pipeline',
        attestedAt: nowIso,
        method: 'Public de-identified NIDDK diabetes numeric dataset + synthetic longitudinal demo covariates (zero PHI; mixed non-research)',
        noDirectIdentifiers: true,
      },
    },
    {
      tableName: 'specialty_cardiovascular_cohort',
      recipeId: 'open-specialty-cardiovascular-cohort',
      publicUrl: 'https://archive.ics.uci.edu/ml/machine-learning-databases/heart-disease/processed.cleveland.data',
      cacheFilename: 'uci-processed.cleveland.data',
      parsePublic: parseUciClevelandHeartCsv,
      downloadedClassification: 'public-deidentified',
      downloadedNature: 'mixed',
      downloadedFieldDerivations: DEMO_CARDIO_FIELD_DERIVATIONS,
      generateFallback: () => generateCalibratedCardioRows(180),
      description: 'UCI Cleveland Heart Disease (CC-BY-4.0) + demo risk/LDL covariates for /apps (mixed, non-research; use open_uci_heart for observed research)',
      attestation: {
        attestedBy: 'ClinMesh Open Specialty Cohort Pipeline',
        attestedAt: nowIso,
        method: 'UCI Machine Learning Repository public de-identified Cleveland Heart Disease cohort (zero PHI)',
        noDirectIdentifiers: true,
      },
    },
    {
      tableName: 'specialty_ckd_cohort',
      recipeId: 'open-specialty-ckd-cohort',
      downloadedClassification: 'synthetic',
      downloadedNature: 'simulated',
      downloadedFieldDerivations: DEMO_SIMULATED_CKD_FIELD_DERIVATIONS,
      generateFallback: () => generateCalibratedCkdRows(160),
      description: 'Synthetic KDIGO G1-G5 / A1-A3 demo CKD cohort for /apps (simulated, non-research; use open_uci_ckd for observed research)',
      attestation: {
        attestedBy: 'ClinMesh Open Specialty Cohort Pipeline',
        attestedAt: nowIso,
        method: 'Calibrated synthetic KDIGO CKD demo cohort aligned to UCI CKD schema (zero PHI; simulated)',
        noDirectIdentifiers: true,
      },
    },
  ]

  for (const spec of specs) {
    const existing = store.getSnapshot(spec.tableName)
    if (existing && !options.forceRefresh) {
      const persisted = resolvePersistedSnapshotMetadata(store, spec.tableName)
      const isVerifiedObservedCache = persisted.classification === 'public-deidentified'
        && persisted.nature === 'observed'
      if (mode !== 'research' || isVerifiedObservedCache) {
        results.push({
          tableName: spec.tableName,
          snapshot: existing,
          sourceMode: 'cached-snapshot',
          nature: persisted.nature ?? 'simulated',
        })
        continue
      }
    }

    let rows: Record<string, string | number | null>[] | null = null
    let sourceMode: 'downloaded-open-dataset' | 'calibrated-synthetic' = 'calibrated-synthetic'

    if (options.allowNetworkFetch && spec.publicUrl && spec.cacheFilename && spec.parsePublic) {
      const cacheFile = join(options.sourcesCacheDir, spec.cacheFilename)
      const csv = await fetchPublicDatasetText(spec.publicUrl, cacheFile, options.fetchImpl)
      if (csv) {
        const parsed = spec.parsePublic(csv)
        if (parsed.length >= 50) {
          rows = parsed
          sourceMode = 'downloaded-open-dataset'
        }
      }
    }

    if (!rows) {
      if (mode === 'research') {
        throw new SpecialtyDatasetSourceError(
          'SOURCE_FETCH_FAILED',
          spec.tableName,
          `Failed to load verified upstream source for "${spec.tableName}" in research mode (synthetic fallback is forbidden).`,
          spec.publicUrl,
        )
      }
      rows = spec.generateFallback()
      sourceMode = 'calibrated-synthetic'
    }

    const classification: DataClassification = sourceMode === 'downloaded-open-dataset'
      ? spec.downloadedClassification
      : 'synthetic'
    const nature: DataNature = sourceMode === 'downloaded-open-dataset'
      ? spec.downloadedNature
      : 'simulated'
    const origin = sourceMode === 'downloaded-open-dataset' ? 'open-dataset' : 'authored-synthetic'
    const columns = toLakehouseColumns(spec.tableName)
    const fieldDerivations = sourceMode === 'downloaded-open-dataset'
      ? spec.downloadedFieldDerivations
      : buildSimulatedFieldDerivations(columns)

    const snapshot = await store.writeSnapshot(spec.tableName, rows, {
      description: spec.description,
      columns,
      recipeId: spec.recipeId,
      recipeVersion: '2.0.0',
      classification,
      origin,
      nature,
      usagePolicy: buildDefaultDataUsagePolicy({
        classification,
        nature,
        redistribution: true,
      }),
      deidentification: spec.attestation,
      category: 'research',
      registerAsset: true,
    })

    registerCohortDataContract(store, {
      tableName: spec.tableName,
      title: SEMANTIC_MODEL_SPECS[spec.tableName].title,
      description: spec.description,
      columns,
      fieldDerivations,
    })

    results.push({
      tableName: spec.tableName,
      snapshot,
      sourceMode,
      nature,
    })
  }

  return results
}

/**
 * Pure-observed clinical research cohort materializer (`open_pima_diabetes`, `open_uci_heart`,
 * `open_uci_ckd`). Always fails closed with `SpecialtyDatasetSourceError('SOURCE_FETCH_FAILED')`
 * on missing/failed sources and NEVER synthesizes rows or target-leaked covariates.
 */
export async function materializeObservedResearchCohorts(
  store: ClinicalLakehouseStore,
  options: {
    readonly sourcesCacheDir: string
    readonly tables?: readonly ObservedResearchCohortTableName[]
    readonly localFiles?: Partial<Record<ObservedResearchCohortTableName, string>>
    readonly allowNetworkFetch?: boolean
    readonly forceRefresh?: boolean
    readonly fetchImpl?: typeof fetch
  },
): Promise<MaterializeObservedResearchCohortsResult[]> {
  const nowIso = new Date().toISOString()
  const requestedTables = new Set<ObservedResearchCohortTableName>(
    options.tables ?? OBSERVED_RESEARCH_COHORT_TABLES,
  )

  const specs: readonly {
    readonly tableName: ObservedResearchCohortTableName
    readonly recipeId: string
    readonly title: string
    readonly publicUrl: string
    readonly cacheFilename: string
    readonly minRows: number
    readonly columns: readonly LakehouseColumnDef[]
    readonly fieldDerivations: Readonly<Record<string, FieldDerivation>>
    readonly parse: (text: string) => Record<string, string | number | null>[]
    readonly description: string
    readonly method: string
  }[] = [
    {
      tableName: 'open_pima_diabetes',
      recipeId: 'observed-niddk-pima-diabetes',
      title: 'Pure-Observed NIDDK Pima Diabetes Contract',
      publicUrl: 'https://raw.githubusercontent.com/jbrownlee/Datasets/master/pima-indians-diabetes.data.csv',
      cacheFilename: 'pima-indians-diabetes.data.csv',
      minRows: 50,
      columns: OBSERVED_PIMA_COLUMNS,
      fieldDerivations: OBSERVED_PIMA_FIELD_DERIVATIONS,
      parse: parseNiddkPimaObservedCsv,
      description: 'Pure-observed NIDDK Pima Indians Diabetes cohort (zero synthetic covariates or target leakage)',
      method: 'Public de-identified NIDDK Pima Indians Diabetes dataset (zero PHI, observed columns only)',
    },
    {
      tableName: 'open_uci_heart',
      recipeId: 'observed-uci-cleveland-heart',
      title: 'Pure-Observed UCI Cleveland Heart Disease Contract',
      publicUrl: 'https://archive.ics.uci.edu/ml/machine-learning-databases/heart-disease/processed.cleveland.data',
      cacheFilename: 'uci-processed.cleveland.data',
      minRows: 50,
      columns: OBSERVED_UCI_HEART_COLUMNS,
      fieldDerivations: OBSERVED_UCI_HEART_FIELD_DERIVATIONS,
      parse: parseUciClevelandHeartObservedCsv,
      description: 'Pure-observed UCI Cleveland Heart Disease cohort (CC-BY-4.0, 303 records, all 14 raw attributes, zero outcome-derived risk_tier or fabricated ldl_mmol)',
      method: 'UCI Machine Learning Repository Cleveland Heart Disease dataset (CC-BY-4.0, zero PHI, 14 raw clinical attributes)',
    },
    {
      tableName: 'open_uci_ckd',
      recipeId: 'observed-uci-ckd',
      title: 'Pure-Observed UCI Chronic Kidney Disease Contract',
      publicUrl: 'https://raw.githubusercontent.com/mansoordaku/ckdisease/master/kidney_disease.csv',
      cacheFilename: 'uci-chronic-kidney-disease.csv',
      minRows: 50,
      columns: OBSERVED_UCI_CKD_COLUMNS,
      fieldDerivations: OBSERVED_UCI_CKD_FIELD_DERIVATIONS,
      parse: parseUciCkdObservedCsv,
      description: 'Pure-observed UCI Chronic Kidney Disease cohort (CC-BY-4.0, 400 records) with deterministic KDIGO eGFR/G-stage derivation',
      method: 'UCI Machine Learning Repository Chronic Kidney Disease dataset (Rubini & Soundarapandian, CC-BY-4.0, zero PHI)',
    },
  ]

  const results: MaterializeObservedResearchCohortsResult[] = []

  for (const spec of specs) {
    if (!requestedTables.has(spec.tableName)) continue

    const existing = store.getSnapshot(spec.tableName)
    if (existing && !options.forceRefresh) {
      const persisted = resolvePersistedSnapshotMetadata(store, spec.tableName)
      if (persisted.classification === 'public-deidentified' && persisted.nature === 'observed') {
        results.push({
          tableName: spec.tableName,
          snapshot: existing,
          sourceMode: 'cached-snapshot',
          nature: 'observed',
        })
        continue
      }
    }

    let rawText: string | null = null
    let sourceMode: 'local-source-file' | 'downloaded-open-dataset' = 'downloaded-open-dataset'

    const explicitLocalFile = options.localFiles?.[spec.tableName]
    if (explicitLocalFile !== undefined) {
      if (!existsSync(explicitLocalFile)) {
        throw new SpecialtyDatasetSourceError(
          'SOURCE_FETCH_FAILED',
          spec.tableName,
          `Configured local source file for "${spec.tableName}" does not exist: ${explicitLocalFile}`,
          spec.publicUrl,
        )
      }
      rawText = await readFile(explicitLocalFile, 'utf8')
      sourceMode = 'local-source-file'
    } else {
      const cacheFile = join(options.sourcesCacheDir, spec.cacheFilename)
      if (existsSync(cacheFile)) {
        rawText = await readFile(cacheFile, 'utf8')
        sourceMode = 'local-source-file'
      } else if (options.allowNetworkFetch !== false) {
        rawText = await fetchPublicDatasetText(spec.publicUrl, cacheFile, options.fetchImpl)
        sourceMode = 'downloaded-open-dataset'
      }
    }

    if (rawText === null) {
      throw new SpecialtyDatasetSourceError(
        'SOURCE_FETCH_FAILED',
        spec.tableName,
        `Failed to fetch or read verified source for pure-observed cohort "${spec.tableName}"`,
        spec.publicUrl,
      )
    }

    const parsed = spec.parse(rawText)
    if (parsed.length < spec.minRows) {
      throw new SpecialtyDatasetSourceError(
        'SOURCE_PARSE_EMPTY',
        spec.tableName,
        `Parsed only ${parsed.length} rows for pure-observed cohort "${spec.tableName}" (minimum ${spec.minRows} required)`,
        spec.publicUrl,
      )
    }

    const snapshot = await store.writeSnapshot(spec.tableName, parsed, {
      description: spec.description,
      columns: spec.columns,
      recipeId: spec.recipeId,
      recipeVersion: '1.0.0',
      classification: 'public-deidentified',
      origin: 'open-dataset',
      nature: 'observed',
      usagePolicy: buildDefaultDataUsagePolicy({
        classification: 'public-deidentified',
        nature: 'observed',
        redistribution: true,
      }),
      deidentification: {
        attestedBy: 'ClinMesh Open Specialty Cohort Pipeline',
        attestedAt: nowIso,
        method: spec.method,
        noDirectIdentifiers: true,
      },
      category: 'research',
      registerAsset: true,
    })

    registerCohortDataContract(store, {
      tableName: spec.tableName,
      title: spec.title,
      description: spec.description,
      columns: spec.columns,
      fieldDerivations: spec.fieldDerivations,
    })

    results.push({
      tableName: spec.tableName,
      snapshot,
      sourceMode,
      nature: 'observed',
    })
  }

  return results
}
