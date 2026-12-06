import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDataCatalogStore, type DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import { openClinicalLakehouseStore, type ClinicalLakehouseStore } from '@clinmesh/data-foundation/lakehouse'
import { evaluateDataPolicy, assetManifestToPolicyDescriptor } from '@clinmesh/data-foundation/policy-evaluator'
import { LocalFsBlobStore } from '@clinmesh/data-foundation/storage'
import {
  AnalyticalQueryEngine,
  ensureSpecialtyCohortsMaterialized,
  materializeObservedResearchCohorts,
  OBSERVED_PIMA_FIELD_DERIVATIONS,
  OBSERVED_UCI_CKD_FIELD_DERIVATIONS,
  OBSERVED_UCI_HEART_FIELD_DERIVATIONS,
  parseNiddkPimaObservedCsv,
  parseUciClevelandHeartCsv,
  parseUciClevelandHeartObservedCsv,
  parseUciCkdObservedCsv,
  SEMANTIC_MODEL_SPECS,
  SpecialtyDatasetSourceError,
} from '../src/modules/applications/index.ts'

const tempDirs: string[] = []
const openCatalogs: DataCatalogStore[] = []
const openLakehouses: ClinicalLakehouseStore[] = []

function createTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-specialty-auth-test-'))
  tempDirs.push(dir)
  const catalog = openDataCatalogStore({ databasePath: join(dir, 'catalog.sqlite') })
  const lakehouse = openClinicalLakehouseStore({
    lakeRootDir: join(dir, 'lake'),
    blobStore: new LocalFsBlobStore(join(dir, 'blobs')),
    dataCatalog: catalog,
  })
  openCatalogs.push(catalog)
  openLakehouses.push(lakehouse)
  return { dir, catalog, lakehouse, sourcesCacheDir: join(dir, 'sources') }
}

afterEach(() => {
  while (openLakehouses.length > 0) {
    openLakehouses.pop()!.close()
  }
  while (openCatalogs.length > 0) {
    openCatalogs.pop()!.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function buildSamplePimaCsv(rows = 60): string {
  const lines = ['Pregnancies,Glucose,BloodPressure,SkinThickness,Insulin,BMI,DiabetesPedigreeFunction,Age,Outcome']
  for (let i = 0; i < rows; i += 1) {
    const glucose = i % 10 === 0 ? 0 : 95 + (i % 70)
    const bp = i % 12 === 0 ? 0 : 68 + (i % 25)
    const skin = i % 5 === 0 ? 0 : 22 + (i % 20)
    const insulin = i % 4 === 0 ? 0 : 85 + (i % 90)
    const bmi = i % 15 === 0 ? 0 : Number((22.4 + (i % 14) * 0.9).toFixed(1))
    const dpf = Number((0.18 + (i % 10) * 0.08).toFixed(3))
    const age = 24 + (i % 45)
    const outcome = i % 3 === 0 ? 1 : 0
    lines.push(`${i % 6},${glucose},${bp},${skin},${insulin},${bmi},${dpf},${age},${outcome}`)
  }
  return lines.join('\n')
}

function buildSampleUciHeartCsv(rows = 60): string {
  const lines: string[] = []
  for (let i = 0; i < rows; i += 1) {
    const age = 40 + (i % 35)
    const sex = i % 2
    const cp = (i % 4) + 1
    const trestbps = i % 11 === 0 ? '?' : String(115 + (i % 45))
    const chol = i % 9 === 0 ? '?' : String(190 + (i % 110))
    const thalach = 120 + (i % 55)
    const oldpeak = ((i % 25) / 10).toFixed(1)
    const num = i % 3 === 0 ? 2 : 0
    lines.push(`${age},${sex},${cp},${trestbps},${chol},0,0,${thalach},0,${oldpeak},1,0,3,${num}`)
  }
  return lines.join('\n')
}

function buildSampleUciCkdArff(rows = 400): string {
  const header = [
    '% UCI Chronic Kidney Disease Dataset (synthetic test fixture matching real 400-row ARFF structure)',
    '@relation Chronic_Kidney_Disease',
    '@attribute age numeric',
    '@attribute bp numeric',
    '@attribute sg {1.005,1.010,1.015,1.020,1.025}',
    '@attribute al {0,1,2,3,4,5}',
    '@attribute su {0,1,2,3,4,5}',
    '@attribute rbc {normal,abnormal}',
    '@attribute pc {normal,abnormal}',
    '@attribute pcc {present,notpresent}',
    '@attribute ba {present,notpresent}',
    '@attribute bgr numeric',
    '@attribute bu numeric',
    '@attribute sc numeric',
    '@attribute sod numeric',
    '@attribute pot numeric',
    '@attribute hemo numeric',
    '@attribute pcv numeric',
    '@attribute wbcc numeric',
    '@attribute rbcc numeric',
    '@attribute htn {yes,no}',
    '@attribute dm {yes,no}',
    '@attribute cad {yes,no}',
    '@attribute appet {good,poor}',
    '@attribute pe {yes,no}',
    '@attribute ane {yes,no}',
    '@attribute class {ckd,notckd}',
    '@data',
  ]
  for (let i = 0; i < rows; i += 1) {
    const isCkd = i < 250
    const age = i % 29 === 0 ? '?' : String(28 + (i % 55))
    const bp = i % 23 === 0 ? '?' : String(60 + (i % 5) * 10)
    const sg = isCkd ? '1.010' : '1.025'
    const al = isCkd ? String((i % 4) + 1) : '0'
    const sc = i % 17 === 0 ? '?' : (isCkd ? (1.6 + (i % 5) * 0.7).toFixed(1) : '0.8')
    const pot = i % 13 === 0 ? '?' : (3.9 + (i % 10) * 0.15).toFixed(1)
    const hemo = i % 19 === 0 ? '?' : (isCkd ? '10.6' : '14.5')
    // Include real UCI ARFF whitespace quirks (`\tyes`, `ckd\t`, trailing comma)
    const dm = isCkd ? '\tyes' : ' no'
    const cls = isCkd ? 'ckd\t' : 'notckd'
    const trailing = i === 3 ? ',' : ''
    header.push(
      `${age},${bp},${sg},${al},0,?,normal,notpresent,notpresent,121,36,${sc},138,${pot},${hemo},38,7800,4.7,yes,${dm},no,good,no,no,${cls}${trailing}`,
    )
  }
  return header.join('\n')
}

describe('Specialty Cohorts Data Authenticity Repair (M0)', () => {
  it('parseNiddkPimaObservedCsv emits ONLY observed/normalized NIDDK columns with zero outcome-derived leakage', () => {
    const csv = buildSamplePimaCsv(30)
    const rows = parseNiddkPimaObservedCsv(csv)
    expect(rows).toHaveLength(30)

    const sample = rows[0]!
    expect(Object.keys(sample).toSorted()).toEqual([
      'age_years',
      'bmi',
      'cohort_record_id',
      'diabetes_outcome',
      'diabetes_pedigree',
      'diastolic_bp',
      'glucose_mgdl',
      'glucose_mmol',
      'insulin_u_ml',
      'pregnancies',
      'skin_thickness_mm',
    ])

    // Explicitly assert ZERO synthetic/leaked fields
    expect('hba1c_pct' in sample).toBe(false)
    expect('egfr_ml_min' in sample).toBe(false)
    expect('regimen_group' in sample).toBe(false)
    expect('systolic_bp' in sample).toBe(false)
    expect('visit_quarter' in sample).toBe(false)

    // Genuine 0-encoded biological missingness -> null, while pregnancies = 0 remains 0
    expect(rows[0]!.pregnancies).toBe(0)
    expect(rows[0]!.glucose_mgdl).toBeNull()
    expect(rows[0]!.glucose_mmol).toBeNull()
    expect(rows[0]!.diastolic_bp).toBeNull()
    expect(rows[0]!.bmi).toBeNull()

    // Blank / whitespace cells MUST map to null (never coerced via Number("") === 0)
    const blankCellsCsv = [
      'Pregnancies,Glucose,BloodPressure,SkinThickness,Insulin,BMI,DiabetesPedigreeFunction,Age,Outcome',
      ',120,72,25,90,28.5,,35,',
      '   ,110,70,22,85,26.1,   ,41,   ',
      '0,115,74,20,80,25.0,0,32,0',
    ].join('\n')
    const blankRows = parseNiddkPimaObservedCsv(blankCellsCsv)
    expect(blankRows).toHaveLength(3)
    expect(blankRows[0]!.pregnancies).toBeNull()
    expect(blankRows[0]!.diabetes_pedigree).toBeNull()
    expect(blankRows[0]!.diabetes_outcome).toBeNull()
    expect(blankRows[1]!.pregnancies).toBeNull()
    expect(blankRows[1]!.diabetes_pedigree).toBeNull()
    expect(blankRows[1]!.diabetes_outcome).toBeNull()
    // Explicit literal "0" stays 0 for pregnancies, pedigree, outcome
    expect(blankRows[2]!.pregnancies).toBe(0)
    expect(blankRows[2]!.diabetes_pedigree).toBe(0)
    expect(blankRows[2]!.diabetes_outcome).toBe(0)

    expect(Object.values(OBSERVED_PIMA_FIELD_DERIVATIONS)).not.toContain('synthetic')
  })

  it('parseUciCkdObservedCsv parses 400-row ARFF and CSV cleanly, preserves ? as null, and derives KDIGO eGFR/G-stage deterministically', () => {
    const arff = buildSampleUciCkdArff(400)
    const rows = parseUciCkdObservedCsv(arff)
    expect(rows).toHaveLength(400)

    // Missing age or creatinine -> egfr_ml_min and kdigo_g_stage are null
    expect(rows[0]!.age_years).toBeNull()
    expect(rows[0]!.egfr_ml_min).toBeNull()
    expect(rows[0]!.kdigo_g_stage).toBeNull()
    expect(rows[0]!.diabetes_mellitus).toBe('yes')
    expect(rows[0]!.ckd_classification).toBe('ckd')
    expect(rows[0]!.ckd_flag).toBe(1)

    // Valid age + creatinine -> deterministic eGFR and G-stage
    const validRow = rows[1]!
    expect(validRow.age_years).toBeTypeOf('number')
    expect(validRow.serum_creatinine_mgdl).toBeTypeOf('number')
    expect(validRow.serum_creatinine_umol).toBeCloseTo((validRow.serum_creatinine_mgdl as number) * 88.4, 1)
    expect(validRow.egfr_ml_min).toBeTypeOf('number')
    expect(['G1', 'G2', 'G3a', 'G3b', 'G4', 'G5']).toContain(validRow.kdigo_g_stage)

    // Also supports headered CSV with optional leading `id` column
    const csvWithId = [
      'id,age,bp,sg,al,su,rbc,pc,pcc,ba,bgr,bu,sc,sod,pot,hemo,pcv,wc,rc,htn,dm,cad,appet,pe,ane,classification',
      '0,48,80,1.020,1,0,?,normal,notpresent,notpresent,121,36,1.2,?,4.5,15.4,44,7800,5.2,yes,yes,no,good,no,no,ckd',
      '1,52,70,1.025,0,0,normal,normal,notpresent,notpresent,99,22,0.8,140,4.1,14.8,45,6700,5.0,no,no,no,good,no,no,notckd',
    ].join('\n')
    const csvRows = parseUciCkdObservedCsv(csvWithId)
    expect(csvRows).toHaveLength(2)
    expect(csvRows[0]!.age_years).toBe(48)
    expect(csvRows[0]!.rbc_status).toBeNull()
    expect(csvRows[0]!.sodium_meq_l).toBeNull()
    expect(csvRows[0]!.ckd_flag).toBe(1)
    expect(csvRows[1]!.ckd_flag).toBe(0)
    expect(csvRows[1]!.kdigo_g_stage).toBe('G1')

    // Malformed 26-column ARFF row MUST NOT shift left by 1 (age=48 must not become bp=80!)
    const malformedArff = [
      '@relation Chronic_Kidney_Disease',
      '@data',
      '48,80,1.020,1,0,?,normal,notpresent,notpresent,121,36,1.2,138,4.5,15.4,44,7800,5.2,yes,yes,no,good,no,no,ckd',
      '48,80,EXTRA_COL,1.020,1,0,?,normal,notpresent,notpresent,121,36,1.2,138,4.5,15.4,44,7800,5.2,yes,yes,no,good,no,no,ckd',
    ].join('\n')
    const malformedArffRows = parseUciCkdObservedCsv(malformedArff)
    expect(malformedArffRows).toHaveLength(1)
    expect(malformedArffRows[0]!.age_years).toBe(48)

    // Headerless 26-column CSV requires strict integer leading id + valid trailing class; otherwise rejected
    const headerless26 = [
      '42,55,70,1.025,0,0,normal,normal,notpresent,notpresent,99,22,0.8,140,4.1,14.8,45,6700,5.0,no,no,no,good,no,no,notckd',
      'not-an-id,55,70,1.025,0,0,normal,normal,notpresent,notpresent,99,22,0.8,140,4.1,14.8,45,6700,5.0,no,no,no,good,no,no,notckd',
      '43,55,70,1.025,0,0,normal,normal,notpresent,notpresent,99,22,0.8,140,4.1,14.8,45,6700,5.0,no,no,no,good,no,no,invalid_class',
    ].join('\n')
    const headerlessRows = parseUciCkdObservedCsv(headerless26)
    expect(headerlessRows).toHaveLength(1)
    expect(headerlessRows[0]!.age_years).toBe(55)
    expect(headerlessRows[0]!.ckd_flag).toBe(0)

    expect(Object.values(OBSERVED_UCI_CKD_FIELD_DERIVATIONS)).not.toContain('synthetic')
    expect(Object.values(OBSERVED_UCI_HEART_FIELD_DERIVATIONS)).not.toContain('synthetic')
  })

  it('parseUciClevelandHeartObservedCsv preserves all 14 raw attributes with zero risk_tier/ldl_mmol and maps ?/blank to null including sex & num', () => {
    const rawCsv = [
      '63.0,1.0,1.0,145.0,233.0,1.0,2.0,150.0,0.0,2.3,3.0,0.0,6.0,0',
      '67.0,?,4.0,?,286.0,?,2.0,108.0,?,1.5,?,?,?,?',
      '58.0,,2.0,120.0,,0.0,,160.0,1.0,,2.0,1.0,3.0,',
    ].join('\n')

    const observedRows = parseUciClevelandHeartObservedCsv(rawCsv)
    expect(observedRows).toHaveLength(3)

    expect(Object.keys(observedRows[0]!).toSorted()).toEqual([
      'age_years',
      'chest_pain_type',
      'cholesterol_mgdl',
      'cohort_record_id',
      'coronary_disease_flag',
      'exercise_induced_angina',
      'fasting_blood_sugar_gt120',
      'major_vessels_count',
      'max_heart_rate',
      'resting_bp_mmhg',
      'resting_ecg',
      'sex',
      'st_depression',
      'st_slope',
      'thalassemia',
    ])
    // ZERO outcome-derived risk_tier or fabricated ldl_mmol
    expect('risk_tier' in observedRows[0]!).toBe(false)
    expect('ldl_mmol' in observedRows[0]!).toBe(false)

    // Row 0 full attributes
    expect(observedRows[0]).toMatchObject({
      age_years: 63,
      sex: 1,
      chest_pain_type: 1,
      resting_bp_mmhg: 145,
      cholesterol_mgdl: 233,
      fasting_blood_sugar_gt120: 1,
      resting_ecg: 2,
      max_heart_rate: 150,
      exercise_induced_angina: 0,
      st_depression: 2.3,
      st_slope: 3,
      major_vessels_count: 0,
      thalassemia: 6,
      coronary_disease_flag: 0,
    })

    // Row 1 '?' -> null for EVERY field including sex and num
    expect(observedRows[1]!.sex).toBeNull()
    expect(observedRows[1]!.resting_bp_mmhg).toBeNull()
    expect(observedRows[1]!.fasting_blood_sugar_gt120).toBeNull()
    expect(observedRows[1]!.exercise_induced_angina).toBeNull()
    expect(observedRows[1]!.st_slope).toBeNull()
    expect(observedRows[1]!.major_vessels_count).toBeNull()
    expect(observedRows[1]!.thalassemia).toBeNull()
    expect(observedRows[1]!.coronary_disease_flag).toBeNull()

    // Row 2 blank "" -> null for EVERY field including sex and num
    expect(observedRows[2]!.sex).toBeNull()
    expect(observedRows[2]!.cholesterol_mgdl).toBeNull()
    expect(observedRows[2]!.resting_ecg).toBeNull()
    expect(observedRows[2]!.st_depression).toBeNull()
    expect(observedRows[2]!.coronary_disease_flag).toBeNull()

    // Demo parser also maps ? and blank sex/num to null instead of coercing to '女' / 0
    const demoRows = parseUciClevelandHeartCsv(rawCsv)
    expect(demoRows[1]!.sex).toBeNull()
    expect(demoRows[1]!.coronary_disease_flag).toBeNull()
    expect(demoRows[2]!.sex).toBeNull()
    expect(demoRows[2]!.coronary_disease_flag).toBeNull()

    const heartRows = parseUciClevelandHeartCsv(buildSampleUciHeartCsv(30))
    expect(heartRows).toHaveLength(30)
    expect(heartRows[0]!.resting_bp_mmhg).toBeNull()
    expect(heartRows[0]!.cholesterol_mgdl).toBeNull()
    expect(heartRows[0]!.ldl_mmol).toBeNull()
    expect(heartRows[1]!.resting_bp_mmhg).toBeTypeOf('number')
  })

  it('tags demo cohorts honestly (mixed/simulated) so simulated data cannot pass observed-research policy guard', async () => {
    const { catalog, lakehouse, sourcesCacheDir } = createTempEnv()
    const pimaCsv = buildSamplePimaCsv(80)
    const heartCsv = buildSampleUciHeartCsv(80)

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('pima')) return new Response(pimaCsv, { status: 200 })
      if (url.includes('cleveland')) return new Response(heartCsv, { status: 200 })
      return new Response('Not Found', { status: 404 })
    }

    const demoResults = await ensureSpecialtyCohortsMaterialized(lakehouse, {
      sourcesCacheDir,
      allowNetworkFetch: true,
      mode: 'demo-fallback',
      fetchImpl: fakeFetch,
    })

    const dm = demoResults.find(r => r.tableName === 'specialty_diabetes_cohort')!
    const cv = demoResults.find(r => r.tableName === 'specialty_cardiovascular_cohort')!
    const ckd = demoResults.find(r => r.tableName === 'specialty_ckd_cohort')!

    expect(dm.nature).toBe('mixed')
    expect(cv.nature).toBe('mixed')
    expect(ckd.nature).toBe('simulated')

    const dmAsset = catalog.getAsset('lakehouse.specialty_diabetes_cohort')!
    expect(dmAsset.manifest.classification).toBe('synthetic')
    expect(dmAsset.manifest.nature).toBe('mixed')

    const ckdAsset = catalog.getAsset('lakehouse.specialty_ckd_cohort')!
    expect(ckdAsset.manifest.classification).toBe('synthetic')
    expect(ckdAsset.manifest.nature).toBe('simulated')

    const cvAsset = catalog.getAsset('lakehouse.specialty_cardiovascular_cohort')!
    expect(cvAsset.manifest.classification).toBe('public-deidentified')
    expect(cvAsset.manifest.nature).toBe('mixed')

    const cvEval = evaluateDataPolicy({
      asset: assetManifestToPolicyDescriptor(cvAsset.manifest),
      operation: 'observed-research',
      enforcementMode: 'advisory',
    })
    expect(cvEval.allowed).toBe(false)
    expect(cvEval.reasonCode).toBe('POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED')

    // Policy Gateway permanently blocks mixed/simulated demo cohorts from observed-research!
    const dmEval = evaluateDataPolicy({
      asset: assetManifestToPolicyDescriptor(dmAsset.manifest),
      operation: 'observed-research',
      enforcementMode: 'advisory',
    })
    expect(dmEval.allowed).toBe(false)
    expect(dmEval.reasonCode).toBe('POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED')

    const ckdEval = evaluateDataPolicy({
      asset: assetManifestToPolicyDescriptor(ckdAsset.manifest),
      operation: 'observed-model-training',
      enforcementMode: 'advisory',
    })
    expect(ckdEval.allowed).toBe(false)
    expect(ckdEval.reasonCode).toBe('POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED')
  })

  it('fails closed with SpecialtyDatasetSourceError(SOURCE_FETCH_FAILED) in research mode when sources fail, and materializes pure-observed tables when available', async () => {
    const { dir, catalog, lakehouse, sourcesCacheDir } = createTempEnv()

    const failingFetch: typeof fetch = async () => new Response('Unavailable', { status: 503 })

    // Research mode MUST NOT silently fall back to synthetic data!
    await expect(
      ensureSpecialtyCohortsMaterialized(lakehouse, {
        sourcesCacheDir,
        allowNetworkFetch: true,
        mode: 'research',
        fetchImpl: failingFetch,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SpecialtyDatasetSourceError && err.code === 'SOURCE_FETCH_FAILED',
    )

    await expect(
      materializeObservedResearchCohorts(lakehouse, {
        sourcesCacheDir,
        allowNetworkFetch: true,
        fetchImpl: failingFetch,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SpecialtyDatasetSourceError && err.code === 'SOURCE_FETCH_FAILED',
    )

    // Supply local source files (simulating cached downloads) and verify pure-observed materialization
    const ckdArffPath = join(dir, 'chronic_kidney_disease.arff')
    writeFileSync(ckdArffPath, buildSampleUciCkdArff(400), 'utf8')
    const pimaPath = join(dir, 'pima.csv')
    writeFileSync(pimaPath, buildSamplePimaCsv(75), 'utf8')
    const heartPath = join(dir, 'cleveland.data')
    writeFileSync(heartPath, buildSampleUciHeartCsv(75), 'utf8')

    const observed = await materializeObservedResearchCohorts(lakehouse, {
      sourcesCacheDir,
      allowNetworkFetch: false,
      localFiles: {
        open_pima_diabetes: pimaPath,
        open_uci_heart: heartPath,
        open_uci_ckd: ckdArffPath,
      },
    })

    expect(observed.map(r => r.tableName)).toEqual([
      'open_pima_diabetes',
      'open_uci_heart',
      'open_uci_ckd',
    ])
    expect(observed.find(r => r.tableName === 'open_uci_ckd')?.snapshot.rowCount).toBe(400)

    for (const item of observed) {
      expect(item.nature).toBe('observed')
      const asset = catalog.getAsset(`lakehouse.${item.tableName}`)!
      expect(asset.manifest.classification).toBe('public-deidentified')
      expect(asset.manifest.nature).toBe('observed')
      // DataContract with explicit fieldDerivations is registered automatically in DataCatalogStore
      const contracts = catalog.listContracts({ assetId: `lakehouse.${item.tableName}` })
      expect(contracts.length).toBeGreaterThanOrEqual(1)
      const derivations = contracts[0]!.contract.fields.map(f => f.derivation)
      expect(derivations).not.toContain(undefined)
      expect(derivations).not.toContain('synthetic')

      const policy = evaluateDataPolicy({
        asset: assetManifestToPolicyDescriptor(asset.manifest, contracts.map(c => c.contract)),
        operation: 'observed-research',
        enforcementMode: 'strict',
      })
      expect(policy.allowed).toBe(true)
    }

    // open_uci_heart registered contract has all 14 raw attributes and ZERO risk_tier / ldl_mmol
    const heartContractFields = catalog.listContracts({ assetId: 'lakehouse.open_uci_heart' })[0]!.contract.fields.map(f => f.name)
    expect(heartContractFields).toContain('fasting_blood_sugar_gt120')
    expect(heartContractFields).toContain('thalassemia')
    expect(heartContractFields).not.toContain('risk_tier')
    expect(heartContractFields).not.toContain('ldl_mmol')
  })

  it('refuses to stamp cached synthetic snapshots as observed and fails closed in research mode on synthetic cache hits', async () => {
    const { catalog, lakehouse, sourcesCacheDir } = createTempEnv()

    // 1. Offline demo-fallback populates synthetic snapshots
    const first = await ensureSpecialtyCohortsMaterialized(lakehouse, {
      sourcesCacheDir,
      allowNetworkFetch: false,
      mode: 'demo-fallback',
    })
    expect(first.every(r => r.nature === 'simulated')).toBe(true)

    // 2. Subsequent demo-fallback cache hit MUST report honest 'simulated' (NOT 'observed')
    const second = await ensureSpecialtyCohortsMaterialized(lakehouse, {
      sourcesCacheDir,
      allowNetworkFetch: false,
      mode: 'demo-fallback',
    })
    const cachedCv = second.find(r => r.tableName === 'specialty_cardiovascular_cohort')!
    expect(cachedCv.sourceMode).toBe('cached-snapshot')
    expect(cachedCv.nature).toBe('simulated')

    // 3. Research mode MUST reject the synthetic cached snapshot and fail closed with SOURCE_FETCH_FAILED
    await expect(
      ensureSpecialtyCohortsMaterialized(lakehouse, {
        sourcesCacheDir,
        allowNetworkFetch: false,
        mode: 'research',
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SpecialtyDatasetSourceError && err.code === 'SOURCE_FETCH_FAILED',
    )

    // 4. Poisoning an observed table with a synthetic snapshot is also rejected by materializeObservedResearchCohorts
    await lakehouse.writeSnapshot(
      'open_pima_diabetes',
      [{ cohort_record_id: 'SYN-1', age_years: 40 }],
      {
        description: 'Poisoned synthetic snapshot',
        columns: [
          { name: 'cohort_record_id', type: 'VARCHAR', nullable: false },
          { name: 'age_years', type: 'BIGINT', nullable: true },
        ],
        recipeId: 'poisoned-synthetic',
        recipeVersion: '1.0.0',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        nature: 'simulated',
        registerAsset: true,
      },
    )
    expect(catalog.getAsset('lakehouse.open_pima_diabetes')?.manifest.nature).toBe('simulated')

    await expect(
      materializeObservedResearchCohorts(lakehouse, {
        sourcesCacheDir,
        tables: ['open_pima_diabetes'],
        allowNetworkFetch: false,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SpecialtyDatasetSourceError && err.code === 'SOURCE_FETCH_FAILED',
    )
  })

  it('uses honest semantic CKD title and preserves NIDDK attribution for Pima-backed mixed diabetes cohort in AnalyticalQueryEngine', async () => {
    expect(SEMANTIC_MODEL_SPECS.specialty_ckd_cohort.title).not.toContain('开源队列')
    expect(SEMANTIC_MODEL_SPECS.specialty_ckd_cohort.classification).toBe('synthetic')

    const { dir, catalog } = createTempEnv()
    const pimaCsv = buildSamplePimaCsv(80)
    const heartCsv = buildSampleUciHeartCsv(80)
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('pima')) return new Response(pimaCsv, { status: 200 })
      if (url.includes('cleveland')) return new Response(heartCsv, { status: 200 })
      return new Response('Not Found', { status: 404 })
    }

    const emptyReadPort = {
      readHisModelRows: () => [],
      listInstalledDiseasePacks: () => [],
      validateOpenUiProgram: () => ({ ok: true, issues: [] }),
      listPlaybooks: () => [],
      getHospitalPackVersion: () => undefined,
    }

    const engine = new AnalyticalQueryEngine({
      runtimeDataDir: join(dir, 'runtime-mixed'),
      catalogStore: catalog,
      readPort: emptyReadPort,
    })
    await engine.ensureSpecialtyCohortsReady({
      allowNetworkFetch: true,
      forceRefresh: true,
      fetchImpl: fakeFetch,
    })

    const mixedBatch = await engine.executeBatch(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1', actorId: 'doc-1', roleCode: 'outpatient-doctor' },
      [
        {
          id: 'q_dm_mixed',
          title: 'Mixed Diabetes Check',
          model: 'specialty_diabetes_cohort',
          dimensions: [],
          measures: [{ id: 'n', label: 'N', agg: 'count' }],
          filters: [],
          orderBy: [],
          limit: 10,
        },
      ],
    )
    const mixedLineage = mixedBatch.results.q_dm_mixed!.lineage
    expect(mixedLineage.classification).toBe('synthetic')
    expect(mixedLineage.attribution).toContain('NIDDK')
    expect(mixedLineage.attribution).not.toContain('离线合成校准回退队列')

    // Registered contract for specialty_diabetes_cohort exposes synthetic derivations automatically
    const dmContracts = catalog.listContracts({ assetId: 'lakehouse.specialty_diabetes_cohort' })
    expect(dmContracts.length).toBeGreaterThanOrEqual(1)
    expect(dmContracts[0]!.contract.fields.find(f => f.name === 'hba1c_pct')?.derivation).toBe('synthetic')

    // Offline fallback engine honestly labels offline synthetic fallback
    const offlineCatalog = openDataCatalogStore({ databasePath: join(dir, 'offline-catalog.sqlite') })
    openCatalogs.push(offlineCatalog)
    const offlineEngine = new AnalyticalQueryEngine({
      runtimeDataDir: join(dir, 'runtime-offline'),
      catalogStore: offlineCatalog,
      readPort: emptyReadPort,
    })
    await offlineEngine.ensureSpecialtyCohortsReady({ allowNetworkFetch: false })
    const offlineBatch = await offlineEngine.executeBatch(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1', actorId: 'doc-1', roleCode: 'outpatient-doctor' },
      [
        {
          id: 'q_dm_offline',
          title: 'Offline Diabetes Check',
          model: 'specialty_diabetes_cohort',
          dimensions: [],
          measures: [{ id: 'n', label: 'N', agg: 'count' }],
          filters: [],
          orderBy: [],
          limit: 10,
        },
      ],
    )
    expect(offlineBatch.results.q_dm_offline!.lineage.classification).toBe('synthetic')
    expect(offlineBatch.results.q_dm_offline!.lineage.attribution).toContain('离线合成校准回退队列')

    engine.close()
    offlineEngine.close()
  })

  it('commits honest nature & fieldDerivations metadata in data/manifests/open-specialty-datasets.json', () => {
    const manifestPath = resolve(import.meta.dirname, '../../../data/manifests/open-specialty-datasets.json')
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      cohorts: Array<{
        tableName: string
        classification: string
        nature: string
        fieldDerivations: Record<string, string>
      }>
    }
    const byTable = new Map(raw.cohorts.map(c => [c.tableName, c]))
    expect(byTable.get('open_pima_diabetes')?.nature).toBe('observed')
    expect(Object.values(byTable.get('open_pima_diabetes')!.fieldDerivations)).not.toContain('synthetic')
    expect(byTable.get('open_uci_ckd')?.nature).toBe('observed')
    expect(byTable.get('open_uci_heart')?.nature).toBe('observed')
    expect(byTable.get('open_uci_heart')?.fieldDerivations).not.toHaveProperty('risk_tier')
    expect(byTable.get('open_uci_heart')?.fieldDerivations).not.toHaveProperty('ldl_mmol')
    expect(byTable.get('open_uci_heart')?.fieldDerivations).toHaveProperty('fasting_blood_sugar_gt120', 'observed')
    expect(byTable.get('open_uci_heart')?.fieldDerivations).toHaveProperty('thalassemia', 'observed')
    expect(byTable.get('specialty_diabetes_cohort')?.classification).toBe('synthetic')
    expect(byTable.get('specialty_diabetes_cohort')?.nature).toBe('mixed')
    expect(byTable.get('specialty_ckd_cohort')?.classification).toBe('synthetic')
    expect(byTable.get('specialty_ckd_cohort')?.nature).toBe('simulated')
  })
})
