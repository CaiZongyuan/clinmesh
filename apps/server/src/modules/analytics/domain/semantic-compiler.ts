import {
  resolveAnalyticalQueryDatasetKey,
  type AnalyticalColumnMeta,
  type AnalyticalFilter,
  type AnalyticalMeasure,
  type AnalyticalModelId,
  type AnalyticalQueryDefinition,
} from '@clinmesh/contracts/analytics'
import type { DataClassification } from '@clinmesh/contracts/data-foundation'
import type { DataNature } from '@clinmesh/contracts/data-policy'

export type HisLiveModelId =
  | 'his_encounters'
  | 'his_observations'
  | 'his_diagnoses'
  | 'his_medications'

export const HIS_LIVE_MODEL_IDS: readonly HisLiveModelId[] = [
  'his_encounters',
  'his_observations',
  'his_diagnoses',
  'his_medications',
]

export function isHisLiveModelId(id: string): id is HisLiveModelId {
  return id === 'his_encounters'
    || id === 'his_observations'
    || id === 'his_diagnoses'
    || id === 'his_medications'
}

export interface SemanticModelSpec {
  readonly id: AnalyticalModelId
  readonly title: string
  readonly description: string
  readonly sourceKind: 'his-live-view' | 'duckdb-lakehouse-cohort'
  readonly tableName: string
  readonly grain: string
  readonly classification: 'synthetic' | 'public-deidentified'
  readonly license: string
  readonly attribution: string
  readonly columns: readonly AnalyticalColumnMeta[]
}

export const SEMANTIC_MODEL_SPECS: Readonly<Record<AnalyticalModelId, SemanticModelSpec>> = {
  his_encounters: {
    id: 'his_encounters',
    title: '本院实时就诊记录（Live HIS Encounters）',
    description: '当前活跃 Workspace + Epoch 的只读门诊与住院就诊记录投影（零 Case Truth）。',
    sourceKind: 'his-live-view',
    tableName: 'his_encounters',
    grain: 'encounter',
    classification: 'synthetic',
    license: 'ClinMesh Simulation Runtime (Workspace/Epoch Scoped)',
    attribution: '本院当前 Epoch 实时只读 FHIR Encounter 投影（仅临床可见字段，硬隔离 Case Truth）',
    columns: [
      { name: 'encounter_id', type: 'string', label: '就诊号', isDimension: true, isMetric: false },
      { name: 'patient_id', type: 'string', label: '患者 ID', isDimension: true, isMetric: false },
      { name: 'care_setting', type: 'string', label: '就诊场景', isDimension: true, isMetric: false },
      { name: 'status', type: 'string', label: '就诊状态', isDimension: true, isMetric: false },
      { name: 'department', type: 'string', label: '科室', isDimension: true, isMetric: false },
      { name: 'visit_date', type: 'date', label: '就诊日期', isDimension: true, isMetric: false },
      { name: 'completed_flag', type: 'number', label: '完诊标记', isDimension: false, isMetric: true },
    ],
  },
  his_observations: {
    id: 'his_observations',
    title: '本院实时体征与检验观测（Live HIS Observations）',
    description: '当前活跃 Epoch 的只读生命体征与已签发检验观测投影（缺失值保持 null）。',
    sourceKind: 'his-live-view',
    tableName: 'his_observations',
    grain: 'observation',
    classification: 'synthetic',
    license: 'ClinMesh Simulation Runtime (Workspace/Epoch Scoped)',
    attribution: '本院当前 Epoch 实时只读 FHIR Observation 投影',
    columns: [
      { name: 'observation_id', type: 'string', label: '观测 ID', isDimension: true, isMetric: false },
      { name: 'patient_id', type: 'string', label: '患者 ID', isDimension: true, isMetric: false },
      { name: 'category', type: 'string', label: '类别', isDimension: true, isMetric: false },
      { name: 'code_label', type: 'string', label: '项目名称', isDimension: true, isMetric: false },
      { name: 'value_num', type: 'number', label: '数值', isDimension: false, isMetric: true },
      { name: 'unit', type: 'string', label: '单位', isDimension: true, isMetric: false },
      { name: 'interpretation', type: 'string', label: '异常标记', isDimension: true, isMetric: false },
      { name: 'abnormal_flag', type: 'number', label: '异常计数标记', isDimension: false, isMetric: true },
      { name: 'observed_date', type: 'date', label: '观测日期', isDimension: true, isMetric: false },
    ],
  },
  his_diagnoses: {
    id: 'his_diagnoses',
    title: '本院实时临床诊断（Live HIS Diagnoses）',
    description: '当前活跃 Epoch 的只读临床诊断编码与确认状态投影。',
    sourceKind: 'his-live-view',
    tableName: 'his_diagnoses',
    grain: 'diagnosis',
    classification: 'synthetic',
    license: 'ClinMesh Simulation Runtime (Workspace/Epoch Scoped)',
    attribution: '本院当前 Epoch 实时只读 FHIR Condition 投影',
    columns: [
      { name: 'condition_id', type: 'string', label: '诊断 ID', isDimension: true, isMetric: false },
      { name: 'patient_id', type: 'string', label: '患者 ID', isDimension: true, isMetric: false },
      { name: 'icd_code', type: 'string', label: 'ICD 编码', isDimension: true, isMetric: false },
      { name: 'diagnosis_name', type: 'string', label: '诊断名称', isDimension: true, isMetric: false },
      { name: 'verification_status', type: 'string', label: '核验状态', isDimension: true, isMetric: false },
      { name: 'recorded_date', type: 'date', label: '记录日期', isDimension: true, isMetric: false },
    ],
  },
  his_medications: {
    id: 'his_medications',
    title: '本院实时用药医嘱（Live HIS Medications）',
    description: '当前活跃 Epoch 的只读处方与用药医嘱投影。',
    sourceKind: 'his-live-view',
    tableName: 'his_medications',
    grain: 'medication_order',
    classification: 'synthetic',
    license: 'ClinMesh Simulation Runtime (Workspace/Epoch Scoped)',
    attribution: '本院当前 Epoch 实时只读 FHIR MedicationRequest 投影',
    columns: [
      { name: 'order_id', type: 'string', label: '医嘱 ID', isDimension: true, isMetric: false },
      { name: 'patient_id', type: 'string', label: '患者 ID', isDimension: true, isMetric: false },
      { name: 'medication_name', type: 'string', label: '药品名称', isDimension: true, isMetric: false },
      { name: 'status', type: 'string', label: '状态', isDimension: true, isMetric: false },
      { name: 'intent', type: 'string', label: '医嘱类型', isDimension: true, isMetric: false },
      { name: 'authored_date', type: 'date', label: '开立日期', isDimension: true, isMetric: false },
    ],
  },
  specialty_diabetes_cohort: {
    id: 'specialty_diabetes_cohort',
    title: '糖尿病与代谢专病演示队列（Diabetes Mixed Demo Cohort）',
    description: '基于 NIDDK Pima 特征叠加合成 HbA1c/eGFR/用药随访列的 /apps 演示队列（nature=mixed/simulated，仅限教学演示，科研请使用 open_pima_diabetes）。',
    sourceKind: 'duckdb-lakehouse-cohort',
    tableName: 'specialty_diabetes_cohort',
    grain: 'patient_visit',
    classification: 'synthetic',
    license: 'CC0-1.0 / NIDDK Pima + ClinMesh Synthetic Demo Covariates',
    attribution: 'NIDDK Public Diabetes Dataset + ClinMesh Synthetic Follow-up Demo Covariates (mixed/simulated, non-research; Zone 2 DuckLake Parquet)',
    columns: [
      { name: 'cohort_record_id', type: 'string', label: '样本编号', isDimension: true, isMetric: false },
      { name: 'age_years', type: 'number', label: '年龄', unit: '岁', isDimension: false, isMetric: true },
      { name: 'age_band', type: 'string', label: '年龄分层', isDimension: true, isMetric: false },
      { name: 'bmi', type: 'number', label: 'BMI', unit: 'kg/m²', isDimension: false, isMetric: true },
      { name: 'bmi_band', type: 'string', label: 'BMI 分层', isDimension: true, isMetric: false },
      { name: 'glucose_mmol', type: 'number', label: '空腹血糖', unit: 'mmol/L', isDimension: false, isMetric: true },
      { name: 'hba1c_pct', type: 'number', label: '糖化血红蛋白 (HbA1c)', unit: '%', isDimension: false, isMetric: true },
      { name: 'systolic_bp', type: 'number', label: '收缩压', unit: 'mmHg', isDimension: false, isMetric: true },
      { name: 'diastolic_bp', type: 'number', label: '舒张压', unit: 'mmHg', isDimension: false, isMetric: true },
      { name: 'egfr_ml_min', type: 'number', label: 'eGFR', unit: 'mL/min/1.73m²', isDimension: false, isMetric: true },
      { name: 'bp_stage', type: 'string', label: '血压分级', isDimension: true, isMetric: false },
      { name: 'regimen_group', type: 'string', label: '降糖方案组', isDimension: true, isMetric: false },
      { name: 'risk_tier', type: 'string', label: '风险分层', isDimension: true, isMetric: false },
      { name: 'visit_quarter', type: 'string', label: '随访季度', isDimension: true, isMetric: false },
      { name: 'diabetes_outcome', type: 'number', label: '糖尿病确诊标记', isDimension: false, isMetric: true },
      { name: 'hba1c_controlled', type: 'number', label: 'HbA1c 达标 (<7.0%)', isDimension: false, isMetric: true },
    ],
  },
  specialty_cardiovascular_cohort: {
    id: 'specialty_cardiovascular_cohort',
    title: '心血管与高血压专病开源队列（UCI Heart Disease）',
    description: '基于 UCI Machine Learning Repository Cleveland Heart Disease（CC-BY-4.0，303 例）DuckDB Parquet 队列。',
    sourceKind: 'duckdb-lakehouse-cohort',
    tableName: 'specialty_cardiovascular_cohort',
    grain: 'patient_assessment',
    classification: 'public-deidentified',
    license: 'CC-BY-4.0 (UCI Machine Learning Repository / Cleveland Heart Disease)',
    attribution: 'UCI Heart Disease Cleveland Dataset (Janosi et al., CC-BY-4.0, Zone 2 DuckLake Parquet)',
    columns: [
      { name: 'cohort_record_id', type: 'string', label: '样本编号', isDimension: true, isMetric: false },
      { name: 'age_years', type: 'number', label: '年龄', unit: '岁', isDimension: false, isMetric: true },
      { name: 'age_band', type: 'string', label: '年龄分层', isDimension: true, isMetric: false },
      { name: 'sex', type: 'string', label: '性别', isDimension: true, isMetric: false },
      { name: 'chest_pain_type', type: 'string', label: '胸痛表型', isDimension: true, isMetric: false },
      { name: 'resting_bp_mmhg', type: 'number', label: '静息收缩压', unit: 'mmHg', isDimension: false, isMetric: true },
      { name: 'cholesterol_mgdl', type: 'number', label: '总胆固醇', unit: 'mg/dL', isDimension: false, isMetric: true },
      { name: 'ldl_mmol', type: 'number', label: '估算 LDL-C', unit: 'mmol/L', isDimension: false, isMetric: true },
      { name: 'max_heart_rate', type: 'number', label: '最大心率', unit: 'bpm', isDimension: false, isMetric: true },
      { name: 'st_depression', type: 'number', label: 'ST 段压低', unit: 'mm', isDimension: false, isMetric: true },
      { name: 'bp_stage', type: 'string', label: '血压分级', isDimension: true, isMetric: false },
      { name: 'risk_tier', type: 'string', label: '心血管风险分层', isDimension: true, isMetric: false },
      { name: 'coronary_disease_flag', type: 'number', label: '冠心病阳性标记', isDimension: false, isMetric: true },
      { name: 'bp_controlled_flag', type: 'number', label: '血压控制 (<140 mmHg)', isDimension: false, isMetric: true },
    ],
  },
  specialty_ckd_cohort: {
    id: 'specialty_ckd_cohort',
    title: '慢性肾脏病（CKD）KDIGO 分期演示合成队列',
    description: '面向 /apps 教学演示的模拟 KDIGO 2024 G1-G5 / A1-A3 风险分期 DuckDB Parquet 队列（nature=simulated，非纯观测数据集；科研请使用 open_uci_ckd）。',
    sourceKind: 'duckdb-lakehouse-cohort',
    tableName: 'specialty_ckd_cohort',
    grain: 'patient_followup',
    classification: 'synthetic',
    license: 'CC0-1.0 / ClinMesh Simulated KDIGO CKD Demo Cohort (aligned to UCI CKD Schema)',
    attribution: 'ClinMesh Simulated KDIGO CKD Demo Cohort (nature=simulated, non-research; aligned to UCI CKD schema; use open_uci_ckd for observed research; Zone 2 DuckLake Parquet)',
    columns: [
      { name: 'cohort_record_id', type: 'string', label: '样本编号', isDimension: true, isMetric: false },
      { name: 'age_years', type: 'number', label: '年龄', unit: '岁', isDimension: false, isMetric: true },
      { name: 'age_band', type: 'string', label: '年龄分层', isDimension: true, isMetric: false },
      { name: 'kdigo_g_stage', type: 'string', label: 'KDIGO G 分期', isDimension: true, isMetric: false },
      { name: 'albuminuria_stage', type: 'string', label: '白蛋白尿 A 分期', isDimension: true, isMetric: false },
      { name: 'comorbidity_group', type: 'string', label: '合并症分组', isDimension: true, isMetric: false },
      { name: 'risk_tier', type: 'string', label: 'KDIGO 风险等级', isDimension: true, isMetric: false },
      { name: 'egfr_ml_min', type: 'number', label: 'eGFR', unit: 'mL/min/1.73m²', isDimension: false, isMetric: true },
      { name: 'uacr_mg_g', type: 'number', label: 'UACR', unit: 'mg/g', isDimension: false, isMetric: true },
      { name: 'serum_creatinine_umol', type: 'number', label: '血肌酐', unit: 'μmol/L', isDimension: false, isMetric: true },
      { name: 'potassium_mmol', type: 'number', label: '血钾', unit: 'mmol/L', isDimension: false, isMetric: true },
      { name: 'hemoglobin_g_dl', type: 'number', label: '血红蛋白', unit: 'g/dL', isDimension: false, isMetric: true },
      { name: 'high_risk_flag', type: 'number', label: '高/极高危标记', isDimension: false, isMetric: true },
    ],
  },
}

export interface DynamicSemanticModelSpec {
  readonly id: string
  readonly title: string
  readonly description?: string | undefined
  readonly sourceKind: 'his-live-view' | 'duckdb-lakehouse-cohort' | 'catalog-asset'
  readonly tableName: string
  readonly grain?: string | undefined
  readonly classification: DataClassification
  readonly nature?: DataNature | undefined
  readonly license: string
  readonly attribution: string
  readonly columns: readonly AnalyticalColumnMeta[]
}

export interface CompiledSemanticQuery {
  readonly sql: string
  readonly params: readonly (string | number | boolean)[]
  readonly outputColumns: readonly string[]
  readonly model: DynamicSemanticModelSpec
  readonly canonicalKey: string
}

export class SemanticCompileError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SemanticCompileError'
    this.code = code
  }
}

function quoteIdent(name: string, allowExtendedColumnChars = false): string {
  const valid = allowExtendedColumnChars
    ? /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(name)
    : /^[a-z][a-z0-9_]{0,63}$/.test(name)
  if (!valid) {
    throw new SemanticCompileError('INVALID_IDENTIFIER', `非法标识符 "${name}"。`)
  }
  return `"${name.replaceAll('"', '""')}"`
}

function assertAllowedColumn(model: DynamicSemanticModelSpec, colName: string): AnalyticalColumnMeta {
  const found = model.columns.find(c => c.name === colName)
  if (!found) {
    throw new SemanticCompileError(
      'UNKNOWN_COLUMN',
      `数据集 "${model.id}" 不包含字段 "${colName}"（可用字段：${model.columns.map(c => c.name).slice(0, 24).join(', ')}）。`,
    )
  }
  return found
}

function compileFilterClause(
  filter: AnalyticalFilter,
  model: DynamicSemanticModelSpec,
  params: (string | number | boolean)[],
  allowExtendedColumnChars: boolean,
): string {
  assertAllowedColumn(model, filter.field)
  const ident = quoteIdent(filter.field, allowExtendedColumnChars)
  const nextPlaceholder = (val: string | number | boolean): string => {
    params.push(val)
    return `$${params.length}`
  }

  switch (filter.op) {
    case 'is_null':
      return `${ident} IS NULL`
    case 'not_null':
      return `${ident} IS NOT NULL`
    case 'eq':
      if (filter.value === undefined || Array.isArray(filter.value)) {
        throw new SemanticCompileError('INVALID_FILTER_VALUE', `筛选条件 "${filter.field} eq" 需要标量值。`)
      }
      return `${ident} = ${nextPlaceholder(filter.value)}`
    case 'neq':
      if (filter.value === undefined || Array.isArray(filter.value)) {
        throw new SemanticCompileError('INVALID_FILTER_VALUE', `筛选条件 "${filter.field} neq" 需要标量值。`)
      }
      return `${ident} != ${nextPlaceholder(filter.value)}`
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (typeof filter.value !== 'number' && typeof filter.value !== 'string') {
        throw new SemanticCompileError('INVALID_FILTER_VALUE', `筛选条件 "${filter.field} ${filter.op}" 需要数值或日期字符串。`)
      }
      const sqlOp = filter.op === 'gt' ? '>' : filter.op === 'gte' ? '>=' : filter.op === 'lt' ? '<' : '<='
      return `${ident} ${sqlOp} ${nextPlaceholder(filter.value)}`
    }
    case 'contains': {
      if (typeof filter.value !== 'string') {
        throw new SemanticCompileError('INVALID_FILTER_VALUE', `筛选条件 "${filter.field} contains" 需要字符串。`)
      }
      return `LOWER(CAST(${ident} AS VARCHAR)) LIKE LOWER(${nextPlaceholder(`%${filter.value}%`)})`
    }
    case 'in': {
      if (!Array.isArray(filter.value) || filter.value.length === 0) {
        throw new SemanticCompileError('INVALID_FILTER_VALUE', `筛选条件 "${filter.field} in" 需要非空数组。`)
      }
      const placeholders = filter.value.map(v => nextPlaceholder(v)).join(', ')
      return `${ident} IN (${placeholders})`
    }
  }
}

function compileMeasureExpr(
  measure: AnalyticalMeasure,
  model: DynamicSemanticModelSpec,
  params: (string | number | boolean)[],
  allowExtendedColumnChars: boolean,
): string {
  const alias = quoteIdent(measure.id, allowExtendedColumnChars)
  const precision = measure.precision ?? 2
  const round = (expr: string) => `ROUND(CAST(${expr} AS DOUBLE), ${precision})`

  switch (measure.agg) {
    case 'count':
      if (measure.field) {
        assertAllowedColumn(model, measure.field)
        return `CAST(COUNT(${quoteIdent(measure.field, allowExtendedColumnChars)}) AS BIGINT) AS ${alias}`
      }
      return `CAST(COUNT(*) AS BIGINT) AS ${alias}`
    case 'count_distinct': {
      if (!measure.field) {
        throw new SemanticCompileError('MISSING_MEASURE_FIELD', `指标 "${measure.id}" (count_distinct) 必须指定 field。`)
      }
      assertAllowedColumn(model, measure.field)
      return `CAST(COUNT(DISTINCT ${quoteIdent(measure.field, allowExtendedColumnChars)}) AS BIGINT) AS ${alias}`
    }
    case 'sum':
    case 'avg':
    case 'min':
    case 'max': {
      if (!measure.field) {
        throw new SemanticCompileError('MISSING_MEASURE_FIELD', `指标 "${measure.id}" (${measure.agg}) 必须指定数值 field。`)
      }
      const col = assertAllowedColumn(model, measure.field)
      if (col.type !== 'number') {
        throw new SemanticCompileError('NON_NUMERIC_MEASURE', `指标 "${measure.id}" 的字段 "${measure.field}" 不是数值列，不能执行 ${measure.agg}。`)
      }
      const fn = measure.agg.toUpperCase()
      return `${round(`${fn}(${quoteIdent(measure.field, allowExtendedColumnChars)})`)} AS ${alias}`
    }
    case 'ratio': {
      // Prevents average-of-averages bug by computing SUM(numerator) / NULLIF(SUM(denominator), 0)
      if (measure.numeratorField && measure.denominatorField) {
        const numCol = assertAllowedColumn(model, measure.numeratorField)
        const denCol = assertAllowedColumn(model, measure.denominatorField)
        if (numCol.type !== 'number' || denCol.type !== 'number') {
          throw new SemanticCompileError('NON_NUMERIC_RATIO', `比率指标 "${measure.id}" 的分子/分母字段必须为数值型。`)
        }
        return `${round(`SUM(${quoteIdent(measure.numeratorField, allowExtendedColumnChars)}) * 100.0 / NULLIF(SUM(${quoteIdent(measure.denominatorField, allowExtendedColumnChars)}), 0)`)} AS ${alias}`
      }
      if (!measure.field) {
        throw new SemanticCompileError('MISSING_RATIO_FIELD', `比率指标 "${measure.id}" 必须提供 field 或 numeratorField+denominatorField。`)
      }
      assertAllowedColumn(model, measure.field)
      const colIdent = quoteIdent(measure.field, allowExtendedColumnChars)
      if (measure.numeratorEquals !== undefined) {
        params.push(measure.numeratorEquals)
        const p = `$${params.length}`
        return `${round(`SUM(CASE WHEN ${colIdent} = ${p} THEN 1.0 ELSE 0.0 END) * 100.0 / NULLIF(COUNT(${colIdent}), 0)`)} AS ${alias}`
      }
      if (measure.numeratorThresholdOp !== undefined && measure.numeratorThresholdValue !== undefined) {
        params.push(measure.numeratorThresholdValue)
        const p = `$${params.length}`
        const op = measure.numeratorThresholdOp === 'lt'
          ? '<'
          : measure.numeratorThresholdOp === 'lte'
            ? '<='
            : measure.numeratorThresholdOp === 'gt'
              ? '>'
              : '>='
        return `${round(`SUM(CASE WHEN ${colIdent} ${op} ${p} THEN 1.0 ELSE 0.0 END) * 100.0 / NULLIF(COUNT(${colIdent}), 0)`)} AS ${alias}`
      }
      throw new SemanticCompileError(
        'INVALID_RATIO_DEFINITION',
        `比率指标 "${measure.id}" 必须指定 numeratorEquals、numeratorThresholdOp+numeratorThresholdValue 或 numeratorField+denominatorField。`,
      )
    }
  }
}

/**
 * Deterministic semantic compiler converting declarative `AnalyticalQueryDefinition` into
 * strictly parameterized DuckDB SQL against a single verified source table (`__cm_source`).
 * Supports both built-in semantic models and arbitrary schema-whitelisted Data Catalog assets
 * (including uppercase NHANES columns like `LBXGH`, `WTMEC2YR`, `SEQN`).
 */
export function compileAnalyticalQueryToDuckDbSqlForSpec(
  query: AnalyticalQueryDefinition,
  model: DynamicSemanticModelSpec,
  sourceTableIdentifier = '__cm_source',
): CompiledSemanticQuery {
  const allowExtended = model.sourceKind === 'catalog-asset'
  const params: (string | number | boolean)[] = []

  const isAggregated = query.measures.length > 0 || query.dimensions.length > 0
  const selectParts: string[] = []
  const outputColumns: string[] = []

  if (isAggregated) {
    const seenIds = new Set<string>()
    for (const dim of query.dimensions) {
      assertAllowedColumn(model, dim)
      if (seenIds.has(dim)) continue
      seenIds.add(dim)
      selectParts.push(quoteIdent(dim, allowExtended))
      outputColumns.push(dim)
    }
    const effectiveMeasures: readonly AnalyticalMeasure[] = query.measures.length > 0
      ? query.measures
      : [{ id: 'record_count', label: '例数', agg: 'count' }]
    for (const measure of effectiveMeasures) {
      if (seenIds.has(measure.id)) {
        throw new SemanticCompileError('DUPLICATE_OUTPUT_COLUMN', `查询 "${query.id}" 输出列 "${measure.id}" 重复。`)
      }
      seenIds.add(measure.id)
      selectParts.push(compileMeasureExpr(measure, model, params, allowExtended))
      outputColumns.push(measure.id)
    }
  } else {
    const requested = query.selectFields && query.selectFields.length > 0
      ? query.selectFields
      : model.columns.map(c => c.name)
    for (const field of requested) {
      assertAllowedColumn(model, field)
      selectParts.push(quoteIdent(field, allowExtended))
      outputColumns.push(field)
    }
  }

  const whereParts = query.filters.map(f => compileFilterClause(f, model, params, allowExtended))
  const whereSql = whereParts.length > 0 ? ` WHERE ${whereParts.join(' AND ')}` : ''
  const groupBySql = isAggregated && query.dimensions.length > 0
    ? ` GROUP BY ${query.dimensions.map(d => quoteIdent(d, allowExtended)).join(', ')}`
    : ''

  const allowedOrderFields = new Set(outputColumns)
  const orderParts = query.orderBy.map((item) => {
    if (!allowedOrderFields.has(item.field)) {
      throw new SemanticCompileError(
        'INVALID_ORDER_FIELD',
        `排序字段 "${item.field}" 不在查询 "${query.id}" 的输出列中。`,
      )
    }
    return `${quoteIdent(item.field, allowExtended)} ${item.direction === 'asc' ? 'ASC' : 'DESC'} NULLS LAST`
  })
  const orderBySql = orderParts.length > 0 ? ` ORDER BY ${orderParts.join(', ')}` : ''
  const limitSql = ` LIMIT ${Math.max(1, Math.min(500, query.limit))}`

  const datasetKey = resolveAnalyticalQueryDatasetKey(query)
  const sql = `SELECT ${selectParts.join(', ')} FROM ${sourceTableIdentifier}${whereSql}${groupBySql}${orderBySql}${limitSql}`
  const canonicalKey = JSON.stringify({
    datasetKey,
    dimensions: query.dimensions,
    measures: query.measures,
    selectFields: query.selectFields ?? null,
    filters: query.filters,
    orderBy: query.orderBy,
    limit: query.limit,
  })

  return {
    sql,
    params,
    outputColumns,
    model,
    canonicalKey,
  }
}

export function compileAnalyticalQueryToDuckDbSql(
  query: AnalyticalQueryDefinition,
  sourceTableIdentifier = '__cm_source',
): CompiledSemanticQuery {
  const key = resolveAnalyticalQueryDatasetKey(query)
  const model = (SEMANTIC_MODEL_SPECS as Record<string, SemanticModelSpec | undefined>)[key]
  if (model === undefined) {
    throw new SemanticCompileError(
      'DYNAMIC_DATASET_REQUIRES_SCHEMA',
      `数据集 "${key}" 不是内置语义模型，需要从 Data Catalog 运行时解析字段 Schema 后编译。`,
    )
  }
  return compileAnalyticalQueryToDuckDbSqlForSpec(query, model, sourceTableIdentifier)
}

/**
 * Computes a consolidation group key so multiple queries sharing the exact same
 * `(datasetKey, dimensions, filters)` can be merged into ONE physical DuckDB scan.
 */
export function computeConsolidationKey(query: AnalyticalQueryDefinition): string | null {
  if (query.measures.length === 0) return null
  return JSON.stringify({
    datasetKey: resolveAnalyticalQueryDatasetKey(query),
    dimensions: [...query.dimensions].sort(),
    filters: query.filters,
  })
}

export function sortAnalyticalRows(
  rows: Array<Record<string, string | number | boolean | null>>,
  orderBy: readonly AnalyticalQueryDefinition['orderBy'][number][],
): void {
  if (orderBy.length === 0) return
  rows.sort((a, b) => {
    for (const ord of orderBy) {
      const av = a[ord.field]
      const bv = b[ord.field]
      if (av === bv) continue
      if (av === null || av === undefined) return 1
      if (bv === null || bv === undefined) return -1
      const cmp = typeof av === 'number' && typeof bv === 'number'
        ? av - bv
        : String(av).localeCompare(String(bv))
      if (cmp !== 0) return ord.direction === 'asc' ? cmp : -cmp
    }
    return 0
  })
}

/**
 * Pure JavaScript evaluator for live HIS read rows (avoids spinning up DuckDB for tiny in-memory
 * operational SQLite projections while preserving exact identical semantic rules & ratio math).
 */
export function evaluateAnalyticalQueryInMemory(
  query: AnalyticalQueryDefinition,
  rows: readonly Readonly<Record<string, string | number | boolean | null>>[],
): {
  readonly columns: readonly string[]
  readonly rows: readonly Record<string, string | number | boolean | null>[]
  readonly sampleSizeN: number
  readonly missingCounts: Record<string, number>
} {
  const compiled = compileAnalyticalQueryToDuckDbSql(query)
  const filtered = rows.filter(row => matchesFilters(row, query.filters))

  const missingCounts: Record<string, number> = {}
  for (const col of compiled.model.columns) {
    let missing = 0
    for (const r of filtered) {
      const v = r[col.name]
      if (v === null || v === undefined || v === '') missing += 1
    }
    if (missing > 0) missingCounts[col.name] = missing
  }

  const isAggregated = query.measures.length > 0 || query.dimensions.length > 0
  let resultRows: Record<string, string | number | boolean | null>[] = []

  if (!isAggregated) {
    resultRows = filtered.map((r) => {
      const projected: Record<string, string | number | boolean | null> = {}
      for (const col of compiled.outputColumns) {
        projected[col] = r[col] ?? null
      }
      return projected
    })
  } else {
    const effectiveMeasures: readonly AnalyticalMeasure[] = query.measures.length > 0
      ? query.measures
      : [{ id: 'record_count', label: '例数', agg: 'count' }]
    const groups = new Map<string, { dimValues: Record<string, string | number | boolean | null>; items: typeof filtered }>()
    for (const r of filtered) {
      const dimValues: Record<string, string | number | boolean | null> = {}
      for (const d of query.dimensions) dimValues[d] = r[d] ?? null
      const key = JSON.stringify(dimValues)
      const existing = groups.get(key)
      if (existing) existing.items.push(r)
      else groups.set(key, { dimValues, items: [r] })
    }
    if (groups.size === 0 && query.dimensions.length === 0) {
      groups.set('{}', { dimValues: {}, items: [] })
    }
    for (const group of groups.values()) {
      const out: Record<string, string | number | boolean | null> = { ...group.dimValues }
      for (const m of effectiveMeasures) {
        out[m.id] = computeMeasureInMemory(m, group.items)
      }
      resultRows.push(out)
    }
  }

  sortAnalyticalRows(resultRows, query.orderBy)

  return {
    columns: compiled.outputColumns,
    rows: resultRows.slice(0, query.limit),
    sampleSizeN: filtered.length,
    missingCounts,
  }
}

function matchesFilters(
  row: Readonly<Record<string, string | number | boolean | null>>,
  filters: readonly AnalyticalFilter[],
): boolean {
  for (const f of filters) {
    const val = row[f.field]
    switch (f.op) {
      case 'is_null':
        if (val !== null && val !== undefined && val !== '') return false
        break
      case 'not_null':
        if (val === null || val === undefined || val === '') return false
        break
      case 'eq':
        if (val !== f.value) return false
        break
      case 'neq':
        if (val === f.value) return false
        break
      case 'gt':
        if (val === null || val === undefined || !(Number(val) > Number(f.value))) return false
        break
      case 'gte':
        if (val === null || val === undefined || !(Number(val) >= Number(f.value))) return false
        break
      case 'lt':
        if (val === null || val === undefined || !(Number(val) < Number(f.value))) return false
        break
      case 'lte':
        if (val === null || val === undefined || !(Number(val) <= Number(f.value))) return false
        break
      case 'contains':
        if (val === null || val === undefined || !String(val).toLowerCase().includes(String(f.value ?? '').toLowerCase())) return false
        break
      case 'in':
        if (!Array.isArray(f.value) || !f.value.some(item => item === val)) return false
        break
    }
  }
  return true
}

function computeMeasureInMemory(
  m: AnalyticalMeasure,
  items: readonly Readonly<Record<string, string | number | boolean | null>>[],
): number | null {
  const precision = m.precision ?? 2
  const round = (n: number) => Number(n.toFixed(precision))
  switch (m.agg) {
    case 'count':
      if (!m.field) return items.length
      return items.filter(r => r[m.field!] !== null && r[m.field!] !== undefined).length
    case 'count_distinct': {
      const set = new Set<string>()
      for (const r of items) {
        const v = r[m.field!]
        if (v !== null && v !== undefined) set.add(String(v))
      }
      return set.size
    }
    case 'sum':
    case 'avg':
    case 'min':
    case 'max': {
      const nums = items
        .map(r => r[m.field!])
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
      if (nums.length === 0) return null
      if (m.agg === 'sum') return round(nums.reduce((a, b) => a + b, 0))
      if (m.agg === 'avg') return round(nums.reduce((a, b) => a + b, 0) / nums.length)
      if (m.agg === 'min') return round(Math.min(...nums))
      return round(Math.max(...nums))
    }
    case 'ratio': {
      if (m.numeratorField && m.denominatorField) {
        let num = 0
        let den = 0
        for (const r of items) {
          const nv = r[m.numeratorField]
          const dv = r[m.denominatorField]
          if (typeof nv === 'number' && Number.isFinite(nv)) num += nv
          if (typeof dv === 'number' && Number.isFinite(dv)) den += dv
        }
        return den === 0 ? null : round((num * 100) / den)
      }
      let matched = 0
      let total = 0
      for (const r of items) {
        const v = r[m.field!]
        if (v === null || v === undefined) continue
        total += 1
        if (m.numeratorEquals !== undefined && v === m.numeratorEquals) {
          matched += 1
        } else if (
          m.numeratorThresholdOp !== undefined
          && m.numeratorThresholdValue !== undefined
          && typeof v === 'number'
        ) {
          const ok = m.numeratorThresholdOp === 'lt'
            ? v < m.numeratorThresholdValue
            : m.numeratorThresholdOp === 'lte'
              ? v <= m.numeratorThresholdValue
              : m.numeratorThresholdOp === 'gt'
                ? v > m.numeratorThresholdValue
                : v >= m.numeratorThresholdValue
          if (ok) matched += 1
        }
      }
      return total === 0 ? null : round((matched * 100) / total)
    }
  }
}
