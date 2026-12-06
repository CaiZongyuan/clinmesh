import type { AssetOrigin } from '@clinmesh/contracts/data-foundation'
import type {
  DataUsagePolicy,
  FieldDerivation,
  PolicyEnforcementMode,
  PolicyEvaluationResult,
  PolicyOperationKind,
} from '@clinmesh/contracts/data-policy'
import {
  verifierGateCheckSchema,
  type ExperimentMetricItem,
  type ExperimentOutputPayload,
  type ExperimentSubgroupRow,
  type Layer2VerifierVerdict,
  type LockedDatasetEntry,
  type StudyProtocol,
  type StudySurveyDesign,
  type VerifierGateCheck,
} from '@clinmesh/contracts/research-studio'
import {
  evaluateDataPolicy,
  inferEffectiveDataNature,
} from '@clinmesh/data-foundation/policy-evaluator'

const FORBIDDEN_FUTURE_FEATURE_PATTERNS: readonly RegExp[] = [
  /^post[_-]/i,
  /^future[_-]/i,
  /follow[_-]?up[_-]?(?:outcome|death|event|label)/i,
  /discharge[_-]?(?:death|mortality|disposition)/i,
  /case[_-]?truth/i,
  /hidden[_-]?fact/i,
  /next[_-]?visit[_-]?outcome/i,
]

const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const IDENT_CHAR_RE = /[A-Za-z0-9_]/
const TWO_CHAR_STRING_PREFIXES: ReadonlySet<string> = new Set(['rb', 'br', 'rf', 'fr'])
const ONE_CHAR_STRING_PREFIXES: ReadonlySet<string> = new Set(['r', 'u', 'b', 'f'])

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJsonStringify(item)).join(',')}]`
  }
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonStringify(v)}`).join(',')}}`
}

function normalizeHashScalar(value: number | string | boolean | null | undefined): string | boolean | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') {
    // Normalize -0 to 0 and format to 6 decimals so JS and Python produce identical canonical strings.
    const normalizedZero = Object.is(value, -0) ? 0 : value
    return normalizedZero.toFixed(6)
  }
  return value
}

/**
 * Produces a deterministic, cross-language (Node + Python) canonical payload from
 * structured experiment metrics and subgroup estimates, stripping volatile timestamps.
 */
export function normalizeMetricsForReproducibilityHash(
  outputs: Pick<ExperimentOutputPayload, 'metrics' | 'subgroups'>,
): {
  readonly metrics: readonly {
    readonly key: string
    readonly value: string | boolean | null
    readonly unit: string | null
    readonly ciLower: string | boolean | null
    readonly ciUpper: string | boolean | null
    readonly pValue: string | boolean | null
    readonly weighted: boolean | null
  }[]
  readonly subgroups: readonly {
    readonly group: string
    readonly n: number
    readonly weightedN: string | boolean | null
    readonly estimate: string | boolean | null
    readonly se: string | boolean | null
    readonly ciLower: string | boolean | null
    readonly ciUpper: string | boolean | null
    readonly unit: string | null
  }[]
} {
  const sortedMetrics = [...outputs.metrics]
    .toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(m => ({
      key: m.key,
      value: normalizeHashScalar(m.value),
      unit: m.unit ?? null,
      ciLower: normalizeHashScalar(m.ciLower),
      ciUpper: normalizeHashScalar(m.ciUpper),
      pValue: normalizeHashScalar(m.pValue),
      weighted: m.weighted ?? null,
    }))

  const sortedSubgroups = [...outputs.subgroups]
    .toSorted((a, b) => (a.group < b.group ? -1 : a.group > b.group ? 1 : 0))
    .map(s => ({
      group: s.group,
      n: s.n,
      weightedN: normalizeHashScalar(s.weightedN),
      estimate: normalizeHashScalar(s.estimate),
      se: normalizeHashScalar(s.se),
      ciLower: normalizeHashScalar(s.ciLower),
      ciUpper: normalizeHashScalar(s.ciUpper),
      unit: s.unit ?? null,
    }))

  return {
    metrics: sortedMetrics,
    subgroups: sortedSubgroups,
  }
}

export interface ScannedPythonSource {
  /** Python source with `#` line comments and triple-quoted strings stripped. */
  readonly codeWithoutCommentsAndDocstrings: string
  /** Python source with `#` comments, triple-quoted strings, and quoted string literal contents blanked out. */
  readonly codeWithoutStrings: string
  /** Exact contents of non-triple-quoted string literals appearing inside executable expressions. */
  readonly executableStringLiterals: readonly string[]
}

/**
 * Stateful multi-line Python scanner that strips `#` line comments and triple-quoted
 * docstrings (`"""..."""` / `'''...'''`), blanks single/double-quoted string literals
 * in `codeWithoutStrings`, and captures string literals used in executable expressions.
 */
export function scanPythonSource(
  script: string,
  options?: { readonly weightSentinelColumns?: ReadonlySet<string> },
): ScannedPythonSource {
  const withoutComments: string[] = []
  const withoutStrings: string[] = []
  const executableStringLiterals: string[] = []
  const sentinelLower = options?.weightSentinelColumns
    ? new Set([...options.weightSentinelColumns].map(c => c.toLowerCase()))
    : undefined

  let i = 0
  const len = script.length
  let bracketDepth = 0
  let hasCodeTokenOnLine = false

  while (i < len) {
    const ch = script[i]!

    // Line comment outside strings
    if (ch === '#') {
      while (i < len && script[i] !== '\n') {
        i += 1
      }
      withoutComments.push(' ')
      withoutStrings.push(' ')
      continue
    }

    // Detect optional string prefix (r, u, b, f, rb, br, rf, fr) + quote
    let quoteStart = -1
    if (ch === '\'' || ch === '"') {
      quoteStart = i
    } else {
      const prev = i > 0 ? script[i - 1]! : ''
      if (!IDENT_CHAR_RE.test(prev)) {
        const next2 = script.slice(i, i + 2).toLowerCase()
        const after2 = script[i + 2]
        if (TWO_CHAR_STRING_PREFIXES.has(next2) && (after2 === '\'' || after2 === '"')) {
          quoteStart = i + 2
        } else {
          const next1 = ch.toLowerCase()
          const after1 = script[i + 1]
          if (ONE_CHAR_STRING_PREFIXES.has(next1) && (after1 === '\'' || after1 === '"')) {
            quoteStart = i + 1
          }
        }
      }
    }

    if (quoteStart !== -1) {
      const quoteChar = script[quoteStart]!
      const isTriple =
        script[quoteStart + 1] === quoteChar && script[quoteStart + 2] === quoteChar

      if (isTriple) {
        let cursor = quoteStart + 3
        withoutComments.push(' ')
        withoutStrings.push(' ')
        while (cursor < len) {
          const cur = script[cursor]!
          if (cur === '\\' && cursor + 1 < len) {
            if (script[cursor + 1] === '\n') {
              withoutComments.push('\n')
              withoutStrings.push('\n')
              hasCodeTokenOnLine = false
            }
            cursor += 2
            continue
          }
          if (
            cur === quoteChar
            && script[cursor + 1] === quoteChar
            && script[cursor + 2] === quoteChar
          ) {
            cursor += 3
            break
          }
          if (cur === '\n') {
            withoutComments.push('\n')
            withoutStrings.push('\n')
            hasCodeTokenOnLine = false
          }
          cursor += 1
        }
        i = cursor
        continue
      }

      // Single-line single/double-quoted string literal
      let cursor = quoteStart + 1
      const literalChars: string[] = []
      while (cursor < len) {
        const cur = script[cursor]!
        if (cur === '\\' && cursor + 1 < len) {
          const escapedNext = script[cursor + 1]!
          if (escapedNext === '\n') {
            withoutComments.push('\n')
            withoutStrings.push('\n')
            cursor += 2
            continue
          }
          literalChars.push(escapedNext)
          cursor += 2
          continue
        }
        if (cur === quoteChar) {
          cursor += 1
          break
        }
        if (cur === '\n') {
          break
        }
        literalChars.push(cur)
        cursor += 1
      }

      const literalValue = literalChars.join('')
      let lookahead = cursor
      while (lookahead < len && (script[lookahead] === ' ' || script[lookahead] === '\t')) {
        lookahead += 1
      }
      const nextNonSpace = lookahead < len ? script[lookahead] : undefined
      const hasTrailingCodeOnLine =
        nextNonSpace !== undefined
        && nextNonSpace !== '\n'
        && nextNonSpace !== '\r'
        && nextNonSpace !== '#'
        && nextNonSpace !== ';'
      const isExecutableString = bracketDepth > 0 || hasCodeTokenOnLine || hasTrailingCodeOnLine

      if (isExecutableString) {
        executableStringLiterals.push(literalValue)
        withoutComments.push(script.slice(i, cursor))
        if (sentinelLower !== undefined && sentinelLower.has(literalValue.toLowerCase())) {
          withoutStrings.push('__SURVEY_WEIGHT_COL__')
        } else {
          withoutStrings.push(`${quoteChar}${quoteChar}`)
        }
      } else {
        withoutComments.push(' ')
        withoutStrings.push(' ')
      }
      hasCodeTokenOnLine = true
      i = cursor
      continue
    }

    if (ch === '\n') {
      hasCodeTokenOnLine = false
    } else if (ch === ';') {
      hasCodeTokenOnLine = false
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      hasCodeTokenOnLine = true
      if (ch === '(' || ch === '[' || ch === '{') {
        bracketDepth += 1
      } else if ((ch === ')' || ch === ']' || ch === '}') && bracketDepth > 0) {
        bracketDepth -= 1
      }
    }

    withoutComments.push(ch)
    withoutStrings.push(ch)
    i += 1
  }

  return {
    codeWithoutCommentsAndDocstrings: withoutComments.join(''),
    codeWithoutStrings: withoutStrings.join(''),
    executableStringLiterals,
  }
}

export function stripPythonLineComments(script: string): string {
  return scanPythonSource(script).codeWithoutCommentsAndDocstrings
}

export function requiresSurveyWeightGate(
  protocol: StudyProtocol,
  datasetLock: readonly LockedDatasetEntry[],
): boolean {
  if (protocol.surveyDesign?.required === true) return true
  if (protocol.datasetRefs.some(ref => /nhanes/i.test(ref.assetId) || /nhanes/i.test(ref.alias))) {
    return true
  }
  return datasetLock.some(entry => /nhanes/i.test(entry.assetId) || /nhanes/i.test(entry.alias))
}

export interface SurveyWeightScriptInspection {
  readonly hasWeightRef: boolean
  readonly hasStrataRef: boolean
  readonly hasPsuRef: boolean
  readonly appliesWeightMath: boolean
  readonly expectedWeightColumn: string
  readonly expectedStrataColumn: string
  readonly expectedPsuColumn: string
}

const WEIGHT_MATH_PATTERNS: readonly RegExp[] = [
  // Subscripted weight access in multiplication/division (e.g. r[WEIGHT_COL] * r[y], r["WTMEC2YR"] * y)
  /\b\w+\s*\[\s*(?:__SURVEY_WEIGHT_COL__|WEIGHT_COL|weight_col|wt_col|wtmec2yr|wtint2yr|[\w]*(?:weight|wt)[\w]*)\s*\]\s*[*/]/i,
  /[*/]\s*\w+\s*\[\s*(?:__SURVEY_WEIGHT_COL__|WEIGHT_COL|weight_col|wt_col|wtmec2yr|wtint2yr|[\w]*(?:weight|wt)[\w]*)\s*\]/i,
  // Summation over subscripted/named weight values (e.g. sum(r[WEIGHT_COL] for r in rows), df["WTMEC2YR"].sum())
  /\bsum\s*\([^)\n]*(?:__SURVEY_WEIGHT_COL__|\bWEIGHT_COL\b|\bweight_col\b|\bwt_col\b|\bwtmec2yr\b|\bwtint2yr\b|\bsurvey_weight\b|\bsample_weight\b|\bweights?\b|\bwt\b)/i,
  /\[\s*__SURVEY_WEIGHT_COL__\s*\]\s*\.\s*(?:sum|mul|multiply|div|divide)\s*\(/i,
  // Float coercion / direct weight multiplication or division (e.g. w * y, wt * x, / total_w)
  /\b(?:w|wt|weight|weights|wt_col|weight_col|wtmec2yr|wtint2yr|survey_weight|sample_weight|sampling_weight|mec_weight)\s*[*/]/i,
  /[*/]\s*(?:w|wt|weight|weights|wt_col|weight_col|wtmec2yr|wtint2yr|survey_weight|sample_weight|sampling_weight|mec_weight)\b/i,
  /\/\s*(?:total_w|sum_w|sum_wt|total_weight|weight_sum|wt_sum|w_sum|w_total)\b/i,
  /\b(?:total_w|sum_w|sum_wt|total_weight|weight_sum|wt_sum)\s*\+=/i,
  // Standard statistical weighting APIs / keyword arguments
  /\b(?:sample_weight|freq_weights|var_weights|weights)\s*=/i,
  /\b(?:svydesign|svymean|svyglm|DescrStatsW|WLS)\s*\(/i,
  /\bWeightedLeastSquares\b/,
]

export function inspectScriptForSurveyWeightUsage(
  analysisScript: string,
  surveyDesign?: StudySurveyDesign,
): SurveyWeightScriptInspection {
  const explicitWeight = surveyDesign?.weightColumn?.trim()
  const explicitStrata = surveyDesign?.strataColumn?.trim()
  const explicitPsu = surveyDesign?.psuColumn?.trim()

  const expectedWeightColumn = explicitWeight || 'WTMEC2YR'
  const expectedStrataColumn = explicitStrata || 'SDMVSTRA'
  const expectedPsuColumn = explicitPsu || 'SDMVPSU'

  const weightCandidates = new Set(
    explicitWeight ? [explicitWeight] : ['WTMEC2YR', 'WTINT2YR'],
  )
  const strataCandidates = new Set(
    explicitStrata ? [explicitStrata] : ['SDMVSTRA'],
  )
  const psuCandidates = new Set(
    explicitPsu ? [explicitPsu] : ['SDMVPSU'],
  )

  const scanned = scanPythonSource(analysisScript, {
    weightSentinelColumns: weightCandidates,
  })
  const executableLiteralsLower = new Set(
    scanned.executableStringLiterals.map(lit => lit.trim().toLowerCase()),
  )

  const containsColumnRef = (candidates: ReadonlySet<string>): boolean => {
    for (const candidate of candidates) {
      if (executableLiteralsLower.has(candidate.toLowerCase())) {
        return true
      }
      const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(scanned.codeWithoutStrings)) {
        return true
      }
    }
    return false
  }

  const hasWeightRef = containsColumnRef(weightCandidates)
  const hasStrataRef = containsColumnRef(strataCandidates)
  const hasPsuRef = containsColumnRef(psuCandidates)

  // Verify real weighting arithmetic on code with comments, docstrings, and string literals blanked out.
  const hasWeightFloatCoercionWithMath =
    /\b(?:w|wt|weight)\s*=\s*(?:float|to_float)\s*\(/i.test(scanned.codeWithoutStrings)
    && /(?:\+=\s*(?:w|wt|weight)\b|\b(?:w|wt|weight)\s*[*/]|[*/]\s*(?:w|wt|weight)\b)/i.test(
      scanned.codeWithoutStrings,
    )

  const appliesWeightMath =
    WEIGHT_MATH_PATTERNS.some(pattern => pattern.test(scanned.codeWithoutStrings))
    || hasWeightFloatCoercionWithMath

  return {
    hasWeightRef,
    hasStrataRef,
    hasPsuRef,
    appliesWeightMath,
    expectedWeightColumn,
    expectedStrataColumn,
    expectedPsuColumn,
  }
}

export interface LockedDatasetPolicyContext {
  readonly entry: LockedDatasetEntry
  readonly catalogFound?: boolean | undefined
  readonly origin?: AssetOrigin | undefined
  readonly usagePolicy?: DataUsagePolicy | undefined
  readonly fieldDerivations?: readonly FieldDerivation[] | undefined
  readonly licenseRedistribution?: boolean | undefined
  readonly deidentificationNoDirectIdentifiers?: boolean | undefined
  readonly containsCaseTruth?: boolean | undefined
  readonly containsRawPhi?: boolean | undefined
}

export interface Layer1DeterministicVerifierInput {
  readonly protocol: StudyProtocol
  readonly datasetLock: readonly LockedDatasetEntry[]
  readonly datasetPolicyContexts?: readonly LockedDatasetPolicyContext[] | undefined
  readonly enforcementMode?: PolicyEnforcementMode | undefined
  readonly analysisScript: string
  readonly outputs: ExperimentOutputPayload
  readonly computedPrimaryHash: string
  readonly computedRerunHash?: string | undefined
  readonly evaluatedAt?: string | undefined
}

export interface Layer1DeterministicVerificationResult {
  readonly layer1Passed: boolean
  readonly layer1Checks: readonly VerifierGateCheck[]
}

function makeCheck(
  code: VerifierGateCheck['code'],
  status: VerifierGateCheck['status'],
  message: string,
  details?: Record<string, unknown>,
): VerifierGateCheck {
  return verifierGateCheckSchema.parse({
    code,
    status,
    blocking: status === 'fail',
    message,
    ...(details !== undefined ? { details } : {}),
  })
}

/**
 * Layer 1 Independent Verifier (100% deterministic pure code, ZERO LLM).
 * Every failing check sets `blocking: true` and forces `layer1Passed = false`.
 */
export function evaluateLayer1DeterministicGates(
  input: Layer1DeterministicVerifierInput,
): Layer1DeterministicVerificationResult {
  const checks: VerifierGateCheck[] = []
  const { protocol, datasetLock, analysisScript, outputs } = input
  const { telemetry } = outputs

  // ── Gate 1: JOIN_ROW_INFLATION ──────────────────────────────────────────
  const inflationIssues: string[] = []
  if (telemetry.sourceRowCount <= 0) {
    inflationIssues.push(`sourceRowCount (${telemetry.sourceRowCount}) 必须大于 0（禁止空输入数据集通过校验）`)
  }
  if (telemetry.analyticRowCount <= 0) {
    inflationIssues.push(`analyticRowCount (${telemetry.analyticRowCount}) 必须大于 0（禁止 0 行分析队列通过校验）`)
  }
  if (telemetry.analyticRowCount > telemetry.sourceRowCount) {
    inflationIssues.push(
      `analyticRowCount (${telemetry.analyticRowCount}) exceeds sourceRowCount (${telemetry.sourceRowCount})`,
    )
  }
  if (telemetry.duplicateEntityCount !== undefined && telemetry.duplicateEntityCount > 0) {
    inflationIssues.push(`detected ${telemetry.duplicateEntityCount} duplicate entity/patient key(s)`)
  }
  if (
    telemetry.uniqueEntityCount !== undefined
    && telemetry.analyticRowCount > telemetry.uniqueEntityCount
  ) {
    inflationIssues.push(
      `analyticRowCount (${telemetry.analyticRowCount}) exceeds uniqueEntityCount (${telemetry.uniqueEntityCount})`,
    )
  }
  if (
    protocol.expectedPrimaryRowCount !== undefined
    && telemetry.analyticRowCount > protocol.expectedPrimaryRowCount
  ) {
    inflationIssues.push(
      `analyticRowCount (${telemetry.analyticRowCount}) exceeds protocol.expectedPrimaryRowCount (${protocol.expectedPrimaryRowCount})`,
    )
  }

  if (inflationIssues.length > 0) {
    checks.push(
      makeCheck(
        'JOIN_ROW_INFLATION',
        'fail',
        `检测到空样本、Join 行数膨胀或重复实体主键：${inflationIssues.join('；')}。`,
        {
          sourceRowCount: telemetry.sourceRowCount,
          analyticRowCount: telemetry.analyticRowCount,
          uniqueEntityCount: telemetry.uniqueEntityCount ?? null,
          duplicateEntityCount: telemetry.duplicateEntityCount ?? null,
        },
      ),
    )
  } else {
    checks.push(
      makeCheck(
        'JOIN_ROW_INFLATION',
        'pass',
        `行数核验通过：主表 ${telemetry.sourceRowCount} 行 → 分析队列 ${telemetry.analyticRowCount} 行，无重复实体膨胀。`,
        {
          sourceRowCount: telemetry.sourceRowCount,
          analyticRowCount: telemetry.analyticRowCount,
          uniqueEntityCount: telemetry.uniqueEntityCount ?? telemetry.analyticRowCount,
        },
      ),
    )
  }

  // ── Gate 2: UNIT_AND_CODE_CONSISTENCY ───────────────────────────────────
  const metricUnitMap = new Map<string, Set<string>>()
  for (const m of outputs.metrics) {
    if (m.unit && m.unit.trim().length > 0) {
      const existing = metricUnitMap.get(m.key) ?? new Set<string>()
      existing.add(m.unit.trim())
      metricUnitMap.set(m.key, existing)
    }
  }
  const metricUnitConflicts = [...metricUnitMap.entries()]
    .filter(([, units]) => units.size > 1)
    .map(([key, units]) => ({ variable: key, observedUnits: [...units] }))

  const subgroupUnits = new Set<string>()
  for (const s of outputs.subgroups) {
    if (s.unit && s.unit.trim().length > 0) {
      subgroupUnits.add(s.unit.trim())
    }
  }
  const subgroupUnitConflicts = subgroupUnits.size > 1
    ? [{ variable: `subgroups:${protocol.outcomeVariable}`, observedUnits: [...subgroupUnits] }]
    : []

  const allUnitConflicts = [
    ...telemetry.unitConflicts,
    ...metricUnitConflicts,
    ...subgroupUnitConflicts,
  ]
  if (allUnitConflicts.length > 0) {
    const summary = allUnitConflicts
      .map(c => `${c.variable} (${c.observedUnits.join(' vs ')})`)
      .join(', ')
    checks.push(
      makeCheck(
        'UNIT_AND_CODE_CONSISTENCY',
        'fail',
        `检测到未统一单位或编码冲突：${summary}。`,
        { unitConflicts: allUnitConflicts },
      ),
    )
  } else {
    checks.push(
      makeCheck(
        'UNIT_AND_CODE_CONSISTENCY',
        'pass',
        '变量单位与医学编码体系一致，未发现混用单位冲突。',
        {
          checkedMetricCount: outputs.metrics.length,
          checkedSubgroupCount: outputs.subgroups.length,
        },
      ),
    )
  }

  // ── Gate 3: AVAILABLE_AT_FUTURE_LEAK ────────────────────────────────────
  const forbiddenFeatures = telemetry.featureColumns.filter((col) => {
    if (FORBIDDEN_FUTURE_FEATURE_PATTERNS.some(pattern => pattern.test(col))) {
      return true
    }
    if (
      (protocol.studyDesign === 'prediction-model' || protocol.studyDesign === 'diagnostic-accuracy')
      && col.toLowerCase() === protocol.outcomeVariable.toLowerCase()
    ) {
      return true
    }
    return false
  })

  if (telemetry.futureLeakRowCount > 0 || forbiddenFeatures.length > 0) {
    const parts: string[] = []
    if (telemetry.futureLeakRowCount > 0) {
      parts.push(`存在 ${telemetry.futureLeakRowCount} 条记录的特征可用时间（availableAt）晚于 indexTime`)
    }
    if (forbiddenFeatures.length > 0) {
      parts.push(`特征列包含疑似未来/结局泄漏字段：${forbiddenFeatures.join(', ')}`)
    }
    checks.push(
      makeCheck(
        'AVAILABLE_AT_FUTURE_LEAK',
        'fail',
        `检测到时间旅行/未来信息泄漏：${parts.join('；')}。`,
        {
          futureLeakRowCount: telemetry.futureLeakRowCount,
          forbiddenFeatures,
          indexTimeColumn: protocol.indexTimeColumn ?? null,
        },
      ),
    )
  } else {
    checks.push(
      makeCheck(
        'AVAILABLE_AT_FUTURE_LEAK',
        'pass',
        '未检测到晚于 indexTime 的未来特征或结局泄漏列（futureLeakRowCount = 0）。',
        {
          futureLeakRowCount: 0,
          checkedFeatureCount: telemetry.featureColumns.length,
        },
      ),
    )
  }

  // ── Gate 4: PATIENT_SPLIT_LEAKAGE ───────────────────────────────────────
  const splits = telemetry.splitPatientIds
  if (splits !== undefined) {
    const normalizeId = (id: string): string => id.trim().toLowerCase()
    const trainSet = new Set(splits.train.map(normalizeId).filter(Boolean))
    const valSet = new Set(splits.val.map(normalizeId).filter(Boolean))
    const testSet = new Set(splits.test.map(normalizeId).filter(Boolean))
    const trainValOverlap = [...trainSet].filter(id => valSet.has(id))
    const trainTestOverlap = [...trainSet].filter(id => testSet.has(id))
    const valTestOverlap = [...valSet].filter(id => testSet.has(id))
    const totalOverlaps = new Set([...trainValOverlap, ...trainTestOverlap, ...valTestOverlap])

    const splitIssues: string[] = []
    if (trainSet.size === 0 || testSet.size === 0) {
      splitIssues.push(`数据集划分无效：train（${trainSet.size}）与 test（${testSet.size}）均不能为空集`)
    }
    if (totalOverlaps.size > 0) {
      splitIssues.push(`train/val/test 之间存在 ${totalOverlaps.size} 名重叠患者（忽略大小写与首尾空白后）`)
    }

    if (splitIssues.length > 0) {
      checks.push(
        makeCheck(
          'PATIENT_SPLIT_LEAKAGE',
          'fail',
          `检测到患者级数据集划分异常或泄漏：${splitIssues.join('；')}。`,
          {
            overlapCount: totalOverlaps.size,
            trainValOverlapCount: trainValOverlap.length,
            trainTestOverlapCount: trainTestOverlap.length,
            valTestOverlapCount: valTestOverlap.length,
            trainCount: trainSet.size,
            valCount: valSet.size,
            testCount: testSet.size,
          },
        ),
      )
    } else {
      checks.push(
        makeCheck(
          'PATIENT_SPLIT_LEAKAGE',
          'pass',
          `患者级划分隔离校验通过（train=${trainSet.size}, val=${valSet.size}, test=${testSet.size}，交集为 0）。`,
          {
            overlapCount: 0,
            trainCount: trainSet.size,
            valCount: valSet.size,
            testCount: testSet.size,
          },
        ),
      )
    }
  } else if (protocol.studyDesign === 'prediction-model' || protocol.splitPolicy !== undefined) {
    checks.push(
      makeCheck(
        'PATIENT_SPLIT_LEAKAGE',
        'fail',
        '预测模型研究或声明了 splitPolicy 的研究必须提供 train/val/test 患者级划分明细（splitPatientIds），无法省略划分证明。',
      ),
    )
  } else {
    checks.push(
      makeCheck(
        'PATIENT_SPLIT_LEAKAGE',
        'pass',
        '当前研究未进行模型训练/测试集划分，无患者级划分交叉风险。',
        { overlapCount: 0 },
      ),
    )
  }

  // ── Gate 5: NHANES_SURVEY_WEIGHT_REQUIRED ───────────────────────────────
  const needsSurveyWeights = requiresSurveyWeightGate(protocol, datasetLock)
  if (needsSurveyWeights) {
    const scriptCheck = inspectScriptForSurveyWeightUsage(analysisScript, protocol.surveyDesign)
    const hasWeightedMetricOrSubgroup =
      outputs.metrics.some(m => m.weighted === true)
      || outputs.subgroups.some(s => s.weightedN !== undefined && s.weightedN > 0)

    const explicitWeight = protocol.surveyDesign?.weightColumn?.trim()
    const explicitStrata = protocol.surveyDesign?.strataColumn?.trim()
    const explicitPsu = protocol.surveyDesign?.psuColumn?.trim()

    const allowedTelemetryWeights = new Set(
      (explicitWeight ? [explicitWeight] : ['WTMEC2YR', 'WTINT2YR']).map(c => c.toLowerCase()),
    )
    const allowedTelemetryStrata = new Set(
      (explicitStrata ? [explicitStrata] : ['SDMVSTRA']).map(c => c.toLowerCase()),
    )
    const allowedTelemetryPsu = new Set(
      (explicitPsu ? [explicitPsu] : ['SDMVPSU']).map(c => c.toLowerCase()),
    )

    const missingReasons: string[] = []
    if (!scriptCheck.hasWeightRef) {
      missingReasons.push(`分析代码未引用抽样权重列（${scriptCheck.expectedWeightColumn}）`)
    }
    if (!scriptCheck.hasStrataRef) {
      missingReasons.push(`分析代码未引用分层列（${scriptCheck.expectedStrataColumn}）`)
    }
    if (!scriptCheck.hasPsuRef) {
      missingReasons.push(`分析代码未引用初级抽样单元列（${scriptCheck.expectedPsuColumn}）`)
    }
    if (!scriptCheck.appliesWeightMath) {
      missingReasons.push('分析代码未检测到实际加权运算逻辑')
    }
    if (telemetry.surveyWeightsApplied !== true) {
      missingReasons.push('输出遥测未声明 surveyWeightsApplied=true')
    }
    if (!telemetry.surveyWeightColumnUsed) {
      missingReasons.push('输出遥测缺失 surveyWeightColumnUsed')
    } else if (!allowedTelemetryWeights.has(telemetry.surveyWeightColumnUsed.trim().toLowerCase())) {
      missingReasons.push(
        `输出遥测 surveyWeightColumnUsed（${telemetry.surveyWeightColumnUsed}）与协议预期权重列（${scriptCheck.expectedWeightColumn}）不匹配`,
      )
    }
    if (!telemetry.surveyStrataColumnUsed) {
      missingReasons.push('输出遥测缺失 surveyStrataColumnUsed')
    } else if (!allowedTelemetryStrata.has(telemetry.surveyStrataColumnUsed.trim().toLowerCase())) {
      missingReasons.push(
        `输出遥测 surveyStrataColumnUsed（${telemetry.surveyStrataColumnUsed}）与协议预期分层列（${scriptCheck.expectedStrataColumn}）不匹配`,
      )
    }
    if (!telemetry.surveyPsuColumnUsed) {
      missingReasons.push('输出遥测缺失 surveyPsuColumnUsed')
    } else if (!allowedTelemetryPsu.has(telemetry.surveyPsuColumnUsed.trim().toLowerCase())) {
      missingReasons.push(
        `输出遥测 surveyPsuColumnUsed（${telemetry.surveyPsuColumnUsed}）与协议预期 PSU 列（${scriptCheck.expectedPsuColumn}）不匹配`,
      )
    }
    if (!hasWeightedMetricOrSubgroup) {
      missingReasons.push('输出指标/分层结果未包含加权估计值（weighted=true 或 weightedN）')
    }

    if (missingReasons.length > 0) {
      checks.push(
        makeCheck(
          'NHANES_SURVEY_WEIGHT_REQUIRED',
          'fail',
          `NHANES / 复杂抽样调查硬门禁未通过：${missingReasons.join('；')}。`,
          {
            scriptCheck,
            telemetryWeightsApplied: telemetry.surveyWeightsApplied ?? false,
            weightColumnUsed: telemetry.surveyWeightColumnUsed ?? null,
            strataColumnUsed: telemetry.surveyStrataColumnUsed ?? null,
            psuColumnUsed: telemetry.surveyPsuColumnUsed ?? null,
            hasWeightedMetricOrSubgroup,
          },
        ),
      )
    } else {
      checks.push(
        makeCheck(
          'NHANES_SURVEY_WEIGHT_REQUIRED',
          'pass',
          `复杂抽样权重校验通过：代码与输出均已纳入权重（${telemetry.surveyWeightColumnUsed}）、分层（${telemetry.surveyStrataColumnUsed}）与 PSU（${telemetry.surveyPsuColumnUsed}）。`,
          {
            weightColumnUsed: telemetry.surveyWeightColumnUsed,
            strataColumnUsed: telemetry.surveyStrataColumnUsed,
            psuColumnUsed: telemetry.surveyPsuColumnUsed,
          },
        ),
      )
    }
  } else {
    checks.push(
      makeCheck(
        'NHANES_SURVEY_WEIGHT_REQUIRED',
        'pass',
        '本研究非复杂抽样调查设计，无需 NHANES 抽样权重门禁。',
        { required: false },
      ),
    )
  }

  // ── Gate 6 & 7: DATA_USAGE_POLICY_COMPLIANCE & OBSERVED_RESEARCH_DATA_NATURE ─
  const policyOperation: PolicyOperationKind =
    protocol.dataMode === 'exploratory-any'
      ? 'analysis'
      : protocol.studyDesign === 'prediction-model'
        ? 'observed-model-training'
        : 'observed-research'

  const policyContexts: readonly LockedDatasetPolicyContext[] =
    input.datasetPolicyContexts ?? datasetLock.map(entry => ({
      entry,
      catalogFound: true,
      deidentificationNoDirectIdentifiers:
        entry.classification === 'public-deidentified'
        || entry.classification === 'controlled-deidentified'
          ? true
          : undefined,
    }))

  const policyViolations: Array<{ assetId: string; version: string; reasonCode: string; message: string }> = []
  const natureViolations: Array<{ assetId: string; version: string; nature: string; classification: string }> = []
  const policyResults: PolicyEvaluationResult[] = []

  for (const ctx of policyContexts) {
    if (ctx.catalogFound === false) {
      policyViolations.push({
        assetId: ctx.entry.assetId,
        version: ctx.entry.version,
        reasonCode: 'DATASET_NOT_FOUND_IN_CATALOG',
        message: `数据集资产 ${ctx.entry.assetId}@${ctx.entry.version} 未在 Data Catalog 中登记，禁止绕过策略网关。`,
      })
      if (protocol.dataMode !== 'exploratory-any') {
        natureViolations.push({
          assetId: ctx.entry.assetId,
          version: ctx.entry.version,
          nature: 'unverified-missing-catalog',
          classification: ctx.entry.classification,
        })
      }
      continue
    }

    const evalResult = evaluateDataPolicy({
      asset: {
        assetId: ctx.entry.assetId,
        assetVersion: ctx.entry.version,
        classification: ctx.entry.classification,
        origin: ctx.origin,
        nature: ctx.entry.nature,
        usagePolicy: ctx.usagePolicy,
        licenseRedistribution: ctx.licenseRedistribution,
        deidentificationNoDirectIdentifiers: ctx.deidentificationNoDirectIdentifiers,
        containsCaseTruth: ctx.containsCaseTruth,
        containsRawPhi: ctx.containsRawPhi,
        fieldDerivations: ctx.fieldDerivations,
      },
      operation: policyOperation,
      enforcementMode: input.enforcementMode ?? 'advisory',
      targetEgressZone: 'self-hosted',
      fieldDerivations: ctx.fieldDerivations,
      evaluatedAt: input.evaluatedAt,
    })
    policyResults.push(evalResult)

    const effectiveRuleForOp =
      policyOperation === 'observed-model-training'
        ? evalResult.effectiveUsagePolicy.modelTraining
        : evalResult.effectiveUsagePolicy.analysis
    const explicitDenyBlocked =
      evalResult.effectiveUsagePolicy.read === 'deny' || effectiveRuleForOp === 'deny'

    if (!evalResult.allowed) {
      policyViolations.push({
        assetId: ctx.entry.assetId,
        version: ctx.entry.version,
        reasonCode: evalResult.reasonCode,
        message: evalResult.message,
      })
    } else if (explicitDenyBlocked) {
      policyViolations.push({
        assetId: ctx.entry.assetId,
        version: ctx.entry.version,
        reasonCode: 'POLICY_USAGE_RULE_BLOCKED',
        message: `Asset usagePolicy explicitly denies "${policyOperation}" or "read".`,
      })
    }

    if (protocol.dataMode !== 'exploratory-any') {
      const effectiveNature = inferEffectiveDataNature({
        classification: ctx.entry.classification,
        origin: ctx.origin,
        nature: ctx.entry.nature,
      })
      const hasSyntheticField = ctx.fieldDerivations?.includes('synthetic') === true
      if (effectiveNature === 'simulated' || effectiveNature === 'mixed' || hasSyntheticField) {
        natureViolations.push({
          assetId: ctx.entry.assetId,
          version: ctx.entry.version,
          nature: hasSyntheticField ? `${effectiveNature}(synthetic-field)` : effectiveNature,
          classification: ctx.entry.classification,
        })
      }
    }
  }

  if (policyContexts.length === 0) {
    checks.push(
      makeCheck(
        'DATA_USAGE_POLICY_COMPLIANCE',
        'fail',
        '实验未锁定任何输入数据集快照（datasetLock 为空），无法通过数据用途策略审计。',
      ),
    )
    checks.push(
      makeCheck(
        'OBSERVED_RESEARCH_DATA_NATURE',
        'fail',
        '实验未锁定任何输入数据集快照，无法核验观测数据真实性（Data Nature）。',
      ),
    )
  } else {
    if (policyViolations.length > 0) {
      checks.push(
        makeCheck(
          'DATA_USAGE_POLICY_COMPLIANCE',
          'fail',
          `Data Usage Policy 拦截 ${policyViolations.length} 项输入数据集：${policyViolations.map(v => `${v.assetId}@${v.version} [${v.reasonCode}]`).join('; ')}。`,
          { operation: policyOperation, violations: policyViolations },
        ),
      )
    } else {
      checks.push(
        makeCheck(
          'DATA_USAGE_POLICY_COMPLIANCE',
          'pass',
          `全部 ${policyContexts.length} 项锁定数据集通过 Data Usage Policy 门禁（${policyOperation}）。`,
          {
            operation: policyOperation,
            datasetCount: policyContexts.length,
            advisoryWarningCount: policyResults.reduce((sum, r) => sum + r.advisoryWarnings.length, 0),
          },
        ),
      )
    }

    if (natureViolations.length > 0) {
      checks.push(
        makeCheck(
          'OBSERVED_RESEARCH_DATA_NATURE',
          'fail',
          `真实观测科研禁止混入 simulated/mixed/synthetic 字段或未登记数据集：${natureViolations.map(v => `${v.assetId}@${v.version} (nature=${v.nature})`).join('; ')}。`,
          { violations: natureViolations },
        ),
      )
    } else {
      checks.push(
        makeCheck(
          'OBSERVED_RESEARCH_DATA_NATURE',
          'pass',
          protocol.dataMode === 'exploratory-any'
            ? `探索性分析模式已记录全部 ${policyContexts.length} 项数据集的 Data Nature。`
            : `全部 ${policyContexts.length} 项数据集均符合真实观测科研 Data Nature 要求（零 simulated/mixed 静默混入）。`,
          {
            dataMode: protocol.dataMode,
            natures: policyContexts.map(c => ({ assetId: c.entry.assetId, nature: c.entry.nature })),
          },
        ),
      )
    }
  }

  // ── Gate 8: FIXED_SNAPSHOT_REPRODUCIBILITY_HASH ─────────────────────────
  const primaryHash = input.computedPrimaryHash
  const rerunHash = input.computedRerunHash ?? outputs.rerunMetricsHash
  const declaredPrimary = outputs.primaryMetricsHash

  const primaryValid = SHA256_HEX_RE.test(primaryHash)
  const rerunValid = rerunHash !== undefined && SHA256_HEX_RE.test(rerunHash)
  const matchesRerun = primaryValid && rerunValid && primaryHash === rerunHash
  const matchesDeclared = declaredPrimary === undefined || declaredPrimary === primaryHash

  if (!primaryValid || !rerunValid || !matchesRerun || !matchesDeclared) {
    const reasons: string[] = []
    if (!primaryValid) reasons.push('主运行指标 SHA-256 缺失或格式无效')
    if (!rerunValid) reasons.push('缺少固定快照复跑哈希（rerunMetricsHash）')
    if (primaryValid && rerunValid && !matchesRerun) {
      reasons.push(`复跑哈希不一致（primary=${primaryHash.slice(0, 12)} vs rerun=${rerunHash.slice(0, 12)}）`)
    }
    if (!matchesDeclared) {
      reasons.push(`脚本声明哈希（${declaredPrimary?.slice(0, 12)}）与规范化指标计算哈希（${primaryHash.slice(0, 12)}）不一致`)
    }
    checks.push(
      makeCheck(
        'FIXED_SNAPSHOT_REPRODUCIBILITY_HASH',
        'fail',
        `固定快照确定性复现哈希校验失败：${reasons.join('；')}。`,
        {
          primaryHash,
          rerunHash: rerunHash ?? null,
          declaredPrimaryHash: declaredPrimary ?? null,
        },
      ),
    )
  } else {
    checks.push(
      makeCheck(
        'FIXED_SNAPSHOT_REPRODUCIBILITY_HASH',
        'pass',
        `固定快照复跑确定性哈希一致（sha256:${primaryHash.slice(0, 16)}…）。`,
        {
          reproducibilityHash: primaryHash,
        },
      ),
    )
  }

  const layer1Passed = checks.every(check => check.status !== 'fail')
  return {
    layer1Passed,
    layer1Checks: checks,
  }
}

/**
 * Pure deterministic fallback Layer 2 isolated methodology reviewer used when no external
 * LLM reviewer adapter is configured. Receives ONLY frozen protocol + sanitized aggregate
 * metrics + Layer 1 results (ZERO conversation history, ZERO write tools).
 */
export function buildDeterministicIsolatedMethodologyReview(input: {
  readonly protocol: StudyProtocol
  readonly datasetLock: readonly LockedDatasetEntry[]
  readonly sanitizedAggregateMetrics: readonly ExperimentMetricItem[]
  readonly subgroups: readonly ExperimentSubgroupRow[]
  readonly layer1Checks: readonly VerifierGateCheck[]
}): {
  readonly verdict: Layer2VerifierVerdict
  readonly methodologyLimitations: readonly string[]
  readonly counterexamples: readonly string[]
  readonly recommendations: readonly string[]
} {
  const limitations: string[] = []
  const counterexamples: string[] = []
  const recommendations: string[] = []

  const failedLayer1 = input.layer1Checks.filter(c => c.status === 'fail')

  if (input.protocol.studyDesign === 'cross-sectional-survey') {
    limitations.push(
      '横断面抽样调查（cross-sectional-survey）无法确立暴露与结局之间的时间先后因果顺序，结果仅反映现患关联。',
    )
    counterexamples.push(
      '反例提醒：部分肾功能减退患者可能继发贫血或红细胞寿命改变，从而影响 HbA1c 读数，造成反向因果偏倚。',
    )
    recommendations.push(
      '建议在敏感性分析中补充空腹血糖或口服糖耐量定义，并报告未加权样本量与加权总体外推规模。',
    )
  } else if (input.protocol.studyDesign === 'retrospective-cohort') {
    limitations.push(
      '回顾性队列研究易受未测量混杂因素与随访删失偏倚影响，需核查基线均衡性与竞争风险。',
    )
    recommendations.push(
      '建议开展倾向评分匹配/加权（IPTW）及 E-value 敏感性分析以评估残余混杂稳健性。',
    )
  } else if (input.protocol.studyDesign === 'prediction-model') {
    limitations.push(
      '内部划分验证尚不能等价于跨院区外推性能，模型默认维持 experimental 状态且严禁直接进入临床执行链。',
    )
    recommendations.push(
      '建议补充校准曲线（Calibration slope/intercept）、决策曲线分析（DCA）及时间/中心外部验证。',
    )
  } else {
    limitations.push('探索性统计结果仅用于假设生成与科研讨论，不得直接转化为临床诊疗规则。')
  }

  if (input.protocol.covariates.length < 2) {
    limitations.push(
      `当前协变量控制较少（仅 ${input.protocol.covariates.length} 项：${input.protocol.covariates.join(', ') || '无'}），存在显著残余混杂风险。`,
    )
    recommendations.push('建议在多因素模型中至少校正年龄、性别、血压及主要合并症协变量。')
  }

  const smallSubgroups = input.subgroups.filter(s => s.n < 30)
  if (smallSubgroups.length > 0) {
    counterexamples.push(
      `小样本分层不稳定：${smallSubgroups.map(s => `${s.group}(n=${s.n})`).join(', ')} 样本量偏小，置信区间与设计效应方差估计可能偏宽。`,
    )
  }

  if (failedLayer1.length > 0) {
    limitations.unshift(
      `Layer 1 确定性硬门禁存在 ${failedLayer1.length} 项失败（${failedLayer1.map(c => c.code).join(', ')}），在修复并通过全部硬门禁前不得发布 Research Bundle。`,
    )
    return {
      verdict: 'needs-revision',
      methodologyLimitations: limitations,
      counterexamples: counterexamples.length > 0
        ? counterexamples
        : ['存在确定性数据完整性或统计设计违规，当前估计量不可采信。'],
      recommendations: [
        '优先修复所有 Layer 1 失败项后重新运行固定快照校验。',
        ...recommendations,
      ],
    }
  }

  return {
    verdict: limitations.length > 0 ? 'pass-with-limitations' : 'pass',
    methodologyLimitations: limitations,
    counterexamples,
    recommendations,
  }
}
