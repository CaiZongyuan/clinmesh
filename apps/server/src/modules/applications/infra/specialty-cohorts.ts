import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AnalyticalModelId } from '@clinmesh/contracts/applications'
import type { DeidentificationAttestation } from '@clinmesh/contracts/data-foundation'
import type { ClinicalLakehouseStore, LakehouseColumnDef, LakehouseSnapshotRecord } from '@clinmesh/data-foundation/lakehouse'
import { SEMANTIC_MODEL_SPECS } from '../domain/semantic-compiler.ts'

export type SpecialtyCohortTableName =
  | 'specialty_diabetes_cohort'
  | 'specialty_cardiovascular_cohort'
  | 'specialty_ckd_cohort'

export const SPECIALTY_COHORT_TABLES: readonly SpecialtyCohortTableName[] = [
  'specialty_diabetes_cohort',
  'specialty_cardiovascular_cohort',
  'specialty_ckd_cohort',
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

async function fetchPublicDatasetText(url: string, cacheFile: string): Promise<string | null> {
  if (existsSync(cacheFile)) {
    return readFile(cacheFile, 'utf8')
  }
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12_000)
    const response = await fetch(url, { signal: controller.signal })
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

/**
 * Parses NIDDK Pima Indians Diabetes CSV (8 numeric features + outcome) into
 * ClinMesh `specialty_diabetes_cohort` schema, preserving real 0-encoded missingness as NULL
 * and attaching deterministic calibrated HbA1c/eGFR/regimen follow-up covariates.
 */
function parseNiddkDiabetesCsv(csvText: string): Record<string, string | number | null>[] {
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
 * Parses UCI Heart Disease Cleveland `processed.cleveland.data` (CC-BY-4.0, 303 records)
 * preserving `?` missing values as NULL.
 */
function parseUciClevelandHeartCsv(csvText: string): Record<string, string | number | null>[] {
  const chestPainMap: Record<number, string> = {
    1: '典型心绞痛',
    2: '非典型心绞痛',
    3: '非心源性胸痛',
    4: '无症状缺血型',
  }
  const rows: Record<string, string | number | null>[] = []
  const lines = csvText.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  lines.forEach((line, idx) => {
    const p = line.split(',')
    if (p.length < 14) return
    const age = Number(p[0])
    if (!Number.isFinite(age)) return
    const sex = Number(p[1]) === 1 ? '男' : '女'
    const cp = chestPainMap[Number(p[2])] ?? '其他胸痛'
    const sbp = p[3] === '?' ? null : Number(p[3])
    const chol = p[4] === '?' ? null : Number(p[4])
    const ldlMmol = chol !== null && Number.isFinite(chol) ? Number(((chol * 0.62) / 38.67).toFixed(2)) : null
    const maxHr = p[7] === '?' ? null : Number(p[7])
    const oldpeak = p[9] === '?' ? null : Number(p[9])
    const numDiag = Number(p[13])
    const cadFlag = Number.isFinite(numDiag) && numDiag > 0 ? 1 : 0
    const riskTier = cadFlag === 1 && ((sbp ?? 0) >= 140 || (oldpeak ?? 0) >= 1.5)
      ? '极高危'
      : cadFlag === 1 || (sbp ?? 0) >= 150
        ? '高危'
        : (sbp ?? 0) >= 130 || (chol ?? 0) >= 240
          ? '中危'
          : '低危'

    rows.push({
      cohort_record_id: `CV-UCI-${String(idx + 1).padStart(4, '0')}`,
      age_years: Math.round(age),
      age_band: classifyAgeBand(age),
      sex,
      chest_pain_type: cp,
      resting_bp_mmhg: sbp !== null && Number.isFinite(sbp) ? Math.round(sbp) : null,
      cholesterol_mgdl: chol !== null && Number.isFinite(chol) ? Math.round(chol) : null,
      ldl_mmol: ldlMmol,
      max_heart_rate: maxHr !== null && Number.isFinite(maxHr) ? Math.round(maxHr) : null,
      st_depression: oldpeak !== null && Number.isFinite(oldpeak) ? Number(oldpeak.toFixed(1)) : null,
      bp_stage: classifyBpStage(sbp !== null && Number.isFinite(sbp) ? sbp : null),
      risk_tier: riskTier,
      coronary_disease_flag: cadFlag,
      bp_controlled_flag: sbp !== null && Number.isFinite(sbp) ? (sbp < 140 ? 1 : 0) : null,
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
    const gStage = egfr >= 90 ? 'G1' : egfr >= 60 ? 'G2' : egfr >= 45 ? 'G3a' : egfr >= 30 ? 'G3b' : egfr >= 15 ? 'G4' : 'G5'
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
}

/**
 * Ensures all 3 open-source specialty DuckLake Parquet tables exist in Zone 2 `.data/lake/`.
 * When `allowNetworkFetch` is true (via `pnpm specialty-data:prepare`), fetches real public
 * CC0/CC-BY-4.0 clinical datasets (NIDDK Diabetes & UCI Cleveland Heart Disease) into Zone 2
 * `.data/specialty-sources/` before writing verified Parquet snapshots with full attestation.
 */
export async function ensureSpecialtyCohortsMaterialized(
  store: ClinicalLakehouseStore,
  options: {
    readonly sourcesCacheDir: string
    readonly allowNetworkFetch?: boolean
    readonly forceRefresh?: boolean
  },
): Promise<MaterializeSpecialtyCohortsResult[]> {
  const results: MaterializeSpecialtyCohortsResult[] = []
  const nowIso = new Date().toISOString()

  const specs: readonly {
    readonly tableName: SpecialtyCohortTableName
    readonly recipeId: string
    readonly publicUrl?: string
    readonly cacheFilename?: string
    readonly parsePublic?: (csv: string) => Record<string, string | number | null>[]
    readonly generateFallback: () => Record<string, string | number | null>[]
    readonly description: string
    readonly attestation: DeidentificationAttestation
  }[] = [
    {
      tableName: 'specialty_diabetes_cohort',
      recipeId: 'open-specialty-diabetes-cohort',
      publicUrl: 'https://raw.githubusercontent.com/jbrownlee/Datasets/master/pima-indians-diabetes.data.csv',
      cacheFilename: 'pima-indians-diabetes.data.csv',
      parsePublic: parseNiddkDiabetesCsv,
      generateFallback: () => generateCalibratedDiabetesRows(180),
      description: 'NIDDK/UCI open diabetes & cardiometabolic follow-up cohort (DuckLake Parquet)',
      attestation: {
        attestedBy: 'ClinMesh Open Specialty Cohort Pipeline',
        attestedAt: nowIso,
        method: 'Public de-identified NIDDK diabetes numeric dataset + synthetic longitudinal covariates (zero PHI)',
        noDirectIdentifiers: true,
      },
    },
    {
      tableName: 'specialty_cardiovascular_cohort',
      recipeId: 'open-specialty-cardiovascular-cohort',
      publicUrl: 'https://archive.ics.uci.edu/ml/machine-learning-databases/heart-disease/processed.cleveland.data',
      cacheFilename: 'uci-processed.cleveland.data',
      parsePublic: parseUciClevelandHeartCsv,
      generateFallback: () => generateCalibratedCardioRows(180),
      description: 'UCI Cleveland Heart Disease (CC-BY-4.0) cardiovascular cohort (DuckLake Parquet)',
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
      generateFallback: () => generateCalibratedCkdRows(160),
      description: 'KDIGO G1-G5 / A1-A3 chronic kidney disease cohort aligned with UCI CKD schema (DuckLake Parquet)',
      attestation: {
        attestedBy: 'ClinMesh Open Specialty Cohort Pipeline',
        attestedAt: nowIso,
        method: 'Calibrated synthetic KDIGO CKD progression cohort aligned to UCI CKD schema (zero PHI)',
        noDirectIdentifiers: true,
      },
    },
  ]

  for (const spec of specs) {
    const existing = store.getSnapshot(spec.tableName)
    if (existing && !options.forceRefresh) {
      results.push({
        tableName: spec.tableName,
        snapshot: existing,
        sourceMode: 'cached-snapshot',
      })
      continue
    }

    let rows: Record<string, string | number | null>[] | null = null
    let sourceMode: 'downloaded-open-dataset' | 'calibrated-synthetic' = 'calibrated-synthetic'

    if (options.allowNetworkFetch && spec.publicUrl && spec.cacheFilename && spec.parsePublic) {
      const cacheFile = join(options.sourcesCacheDir, spec.cacheFilename)
      const csv = await fetchPublicDatasetText(spec.publicUrl, cacheFile)
      if (csv) {
        const parsed = spec.parsePublic(csv)
        if (parsed.length >= 50) {
          rows = parsed
          sourceMode = 'downloaded-open-dataset'
        }
      }
    }

    if (!rows) {
      rows = spec.generateFallback()
      sourceMode = 'calibrated-synthetic'
    }

    const snapshot = await store.writeSnapshot(spec.tableName, rows, {
      description: spec.description,
      columns: toLakehouseColumns(spec.tableName),
      recipeId: spec.recipeId,
      recipeVersion: '1.0.0',
      classification: sourceMode === 'downloaded-open-dataset' ? 'public-deidentified' : 'synthetic',
      origin: sourceMode === 'downloaded-open-dataset' ? 'open-dataset' : 'authored-synthetic',
      deidentification: spec.attestation,
      category: 'research',
      registerAsset: true,
    })

    results.push({
      tableName: spec.tableName,
      snapshot,
      sourceMode,
    })
  }

  return results
}
