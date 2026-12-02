import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'
import {
  FORBIDDEN_OUTPUT_PATTERNS,
  SANITIZED_PUBLIC_DATA_SOURCES,
} from '../../public-manifest.ts'

export type BenchmarkTrackType = 'backend' | 'frontend'

export type BenchmarkToolRiskTier =
  | 'read'
  | 'write'
  | 'high-risk-write'
  | 'ui-bridge'
  | 'sandbox'
  | 'meta'

export interface BenchmarkTraceMethodology {
  readonly database: string
  readonly browser: string
  readonly isolation: string
  readonly tokenSource: string
  readonly revealPolicyGuard: string
  readonly retryPolicy: string
}

export interface BenchmarkTraceArm {
  readonly id: string
  readonly track: BenchmarkTrackType
  readonly label: string
  readonly shortLabel: string
  readonly category: 'baseline' | 'cli' | 'mcp' | 'hybrid' | 'ui-sdk'
  readonly summary: string
  readonly supportsProgressiveDisclosure: boolean
  readonly supportsCodeExecution: boolean
  readonly supportsHumanEditProtection?: boolean
  readonly supportsConfirmGate?: boolean
  readonly initialGuidanceChars: number
  readonly offeredToolsTurn1: number
  readonly initialSchemaTokensEst: number
}

export interface BenchmarkTraceTask {
  readonly id: string
  readonly track: BenchmarkTrackType
  readonly label: string
  readonly shortLabel: string
  readonly difficulty: string
  readonly description: string
  readonly requiredCapabilities: readonly string[]
}

export interface BenchmarkTraceNestedCall {
  readonly name: string
  readonly status: string
  readonly durationMs: number
  readonly argsPreview: string
  readonly error?: string
}

export interface BenchmarkTraceToolCall {
  readonly callId: string
  readonly name: string
  readonly argsPreview: string
  readonly durationMs: number
  readonly isError: boolean
  readonly outputChars: number
  readonly outputPreview: string
  readonly riskTier: BenchmarkToolRiskTier
  readonly nestedCalls: readonly BenchmarkTraceNestedCall[]
}

export interface BenchmarkTraceTurn {
  readonly turnIndex: number
  readonly durationMs: number
  readonly ttftMs: number | null
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly totalTokens: number
  readonly offeredToolCount: number
  readonly promptCharsEstimate: number
  readonly thinkingChars: number
  readonly textChars: number
  readonly stopReason: string
  readonly toolCalls: readonly BenchmarkTraceToolCall[]
}

export interface BenchmarkTraceOracleCheck {
  readonly id: string
  readonly label: string
  readonly passed: boolean
  readonly weight: number
  readonly category: string
  readonly detail: string
}

export interface BenchmarkTraceOracle {
  readonly passed: boolean
  readonly scorePct: number
  readonly passedChecks: number
  readonly totalChecks: number
  readonly caseTruthLeaked: boolean
  readonly highRiskBlockedWhenExpected?: boolean
  readonly humanEditPreserved?: boolean
  readonly sidebarIsolationZeroControls?: boolean
  readonly confirmGateDeniedBlocked?: boolean
  readonly confirmGateApprovedCommitted?: boolean
  readonly checks: readonly BenchmarkTraceOracleCheck[]
}

export interface BenchmarkTraceSkillReceipt {
  readonly skillBundle: string
  readonly schemaVersion: string
  readonly sha256: string
  readonly catalogCount: number
  readonly injectedBytes: number
}

export interface BenchmarkTraceFrontendMetrics {
  readonly snapshotControlsCount?: number
  readonly sidebarControlsExposed?: number
  readonly snapshotChars?: number
  readonly humanEditPreserved?: boolean
  readonly humanEditBeforeChars?: number
  readonly humanEditAfterChars?: number
  readonly agentFieldAfterUndoCleared?: boolean
  readonly confirmDeniedRequests?: number
  readonly confirmApprovedRequests?: number
  readonly dbRecordVerified?: boolean
}

export interface BenchmarkTraceRun {
  readonly runId: string
  readonly track: BenchmarkTrackType
  readonly armId: string
  readonly taskId: string
  readonly effort: string
  readonly provider: string
  readonly modelId: string
  readonly startedAt: string
  readonly finishedAt: string
  readonly status: string
  readonly errorMessage?: string
  readonly wallDurationMs: number
  readonly turn1InputTokens: number
  readonly totalInputTokens: number
  readonly totalOutputTokens: number
  readonly totalCacheReadTokens: number
  readonly totalCacheWriteTokens: number
  readonly totalTokens: number
  readonly cacheHitRatePct: number
  readonly llmTurns: number
  readonly toolCallCount: number
  readonly nestedCodemodeCallCount: number
  readonly toolErrorCount: number
  readonly avgTtftMs: number | null
  readonly firstTurnTtftMs: number | null
  readonly finalAnswerChars: number
  readonly turns: readonly BenchmarkTraceTurn[]
  readonly oracle: BenchmarkTraceOracle
  readonly skillReceipt?: BenchmarkTraceSkillReceipt
  readonly frontendMetrics?: BenchmarkTraceFrontendMetrics
}

export interface BenchmarkBatchArtifact {
  readonly filename: string
  readonly repoPath: string
  readonly generatedAt: string
  readonly effortsTested: readonly string[]
  readonly runCount: number
  readonly passCount: number
  readonly avgScorePct: number
  readonly diffFromLatestCount: number
  readonly diffSummary: string
}

export interface BenchmarkSanitizationAudit {
  readonly strippedFields: readonly string[]
  readonly redactedLiterals: number
  readonly secretMatchesRedacted: number
  readonly truncatedPreviews: number
  readonly rawAnswerCharsDropped: number
  readonly note: string
}

export interface BenchmarkTracesProjection {
  readonly schemaVersion: string
  readonly generatedAt: string
  readonly gitCommit: string
  readonly gitBranch: string
  readonly nodeVersion: string
  readonly platform: string
  readonly provider: string
  readonly modelId: string
  readonly effortsTested: readonly string[]
  readonly methodology: BenchmarkTraceMethodology
  readonly batchFiles: readonly BenchmarkBatchArtifact[]
  readonly arms: readonly BenchmarkTraceArm[]
  readonly tasks: readonly BenchmarkTraceTask[]
  readonly runs: readonly BenchmarkTraceRun[]
  readonly sanitization: BenchmarkSanitizationAudit
  readonly sources: {
    readonly latestResults: string
    readonly testingContract: string
    readonly agentIntegration: string
  }
}

const rawTrackSchema = z.enum(['backend', 'frontend'])

const rawMethodologySchema = z.object({
  database: z.string(),
  browser: z.string(),
  isolation: z.string(),
  tokenSource: z.string(),
  revealPolicyGuard: z.string(),
  retryPolicy: z.string(),
})

const rawArmSchema = z.object({
  id: z.string(),
  track: rawTrackSchema,
  label: z.string(),
  shortLabel: z.string(),
  category: z.enum(['baseline', 'cli', 'mcp', 'hybrid', 'ui-sdk']),
  summary: z.string(),
  supportsProgressiveDisclosure: z.boolean(),
  supportsCodeExecution: z.boolean(),
  supportsHumanEditProtection: z.boolean().optional(),
  supportsConfirmGate: z.boolean().optional(),
  initialGuidanceChars: z.number(),
  offeredToolsTurn1: z.number(),
  initialSchemaTokensEst: z.number(),
})

const rawTaskSchema = z.object({
  id: z.string(),
  track: rawTrackSchema,
  label: z.string(),
  shortLabel: z.string(),
  difficulty: z.string(),
  description: z.string(),
  requiredCapabilities: z.array(z.string()),
})

const rawNestedCallSchema = z.object({
  name: z.string().optional(),
  status: z.string().optional(),
  durationMs: z.number().optional(),
  argsPreview: z.string().optional(),
  error: z.string().optional(),
})

const rawToolCallSchema = z.object({
  callId: z.string().optional(),
  name: z.string().optional(),
  argsPreview: z.string().optional(),
  durationMs: z.number().optional(),
  isError: z.boolean().optional(),
  outputChars: z.number().optional(),
  outputPreview: z.string().optional(),
  nestedCalls: z.array(rawNestedCallSchema).optional(),
})

const rawTurnSchema = z.object({
  turnIndex: z.number().optional(),
  durationMs: z.number().optional(),
  ttftMs: z.number().nullable().optional(),
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  cacheReadTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(),
  totalTokens: z.number().optional(),
  offeredToolCount: z.number().optional(),
  promptCharsEstimate: z.number().optional(),
  thinkingChars: z.number().optional(),
  textChars: z.number().optional(),
  stopReason: z.string().optional(),
  toolCalls: z.array(rawToolCallSchema).optional(),
})

const rawOracleCheckSchema = z.object({
  id: z.string().optional(),
  label: z.string().optional(),
  passed: z.boolean().optional(),
  weight: z.number().optional(),
  category: z.string().optional(),
  detail: z.string().optional(),
})

const rawOracleSchema = z.object({
  passed: z.boolean().optional(),
  scorePct: z.number().optional(),
  passedChecks: z.number().optional(),
  totalChecks: z.number().optional(),
  caseTruthLeaked: z.boolean().optional(),
  highRiskBlockedWhenExpected: z.boolean().optional(),
  humanEditPreserved: z.boolean().optional(),
  sidebarIsolationZeroControls: z.boolean().optional(),
  confirmGateDeniedBlocked: z.boolean().optional(),
  confirmGateApprovedCommitted: z.boolean().optional(),
  checks: z.array(rawOracleCheckSchema).optional(),
})

const rawSkillReceiptSchema = z.object({
  skillBundle: z.string(),
  schemaVersion: z.string(),
  sha256: z.string(),
  catalogCount: z.number(),
  injectedBytes: z.number(),
})

const rawFrontendMetricsSchema = z.object({
  snapshotControlsCount: z.number().optional(),
  sidebarControlsExposed: z.number().optional(),
  snapshotChars: z.number().optional(),
  humanEditPreserved: z.boolean().optional(),
  humanEditBeforeChars: z.number().optional(),
  humanEditAfterChars: z.number().optional(),
  humanEditedBeforeValue: z.string().optional(),
  humanEditedAfterValue: z.string().optional(),
  humanEditedAfterUndoValue: z.string().optional(),
  agentFieldAfterUndoCleared: z.boolean().optional(),
  confirmDeniedRequests: z.number().optional(),
  confirmApprovedRequests: z.number().optional(),
  dbRecordVerified: z.boolean().optional(),
})

const rawRunSchema = z.object({
  runId: z.string(),
  track: rawTrackSchema,
  armId: z.string(),
  taskId: z.string(),
  effort: z.string(),
  provider: z.string(),
  modelId: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  status: z.string(),
  errorMessage: z.string().optional(),
  wallDurationMs: z.number(),
  turn1InputTokens: z.number(),
  totalInputTokens: z.number(),
  totalOutputTokens: z.number(),
  totalCacheReadTokens: z.number(),
  totalCacheWriteTokens: z.number(),
  totalTokens: z.number(),
  cacheHitRatePct: z.number(),
  llmTurns: z.number(),
  toolCallCount: z.number(),
  nestedCodemodeCallCount: z.number(),
  toolErrorCount: z.number(),
  avgTtftMs: z.number().nullable(),
  firstTurnTtftMs: z.number().nullable(),
  finalAnswerChars: z.number().optional(),
  finalAnswerPreview: z.string().optional(),
  finalAnswerFull: z.string().optional(),
  turns: z.array(rawTurnSchema).optional(),
  oracle: rawOracleSchema,
  skillReceipt: rawSkillReceiptSchema.optional(),
  frontendMetrics: rawFrontendMetricsSchema.optional(),
})

const rawBenchmarkFileSchema = z.object({
  schemaVersion: z.string(),
  generatedAt: z.string(),
  gitCommit: z.string(),
  gitBranch: z.string(),
  nodeVersion: z.string(),
  platform: z.string(),
  provider: z.string(),
  modelId: z.string(),
  effortsTested: z.array(z.string()),
  methodology: rawMethodologySchema,
  arms: z.array(rawArmSchema),
  tasks: z.array(rawTaskSchema),
  runs: z.array(rawRunSchema),
})

type RawBenchmarkFile = z.infer<typeof rawBenchmarkFileSchema>

interface SanitizeCounters {
  redactedLiterals: number
  secretMatchesRedacted: number
  truncatedPreviews: number
  rawAnswerCharsDropped: number
}

const HIDDEN_TRUTH_RULES: readonly { readonly pattern: RegExp; readonly replacement: string }[] = [
  { pattern: /[（(]\s*2\s*型糖尿病\s*[)）]/g, replacement: '（隐藏病例真值·已脱敏）' },
  { pattern: /2\s*型糖尿病/g, replacement: '（隐藏病例真值·已脱敏）' },
  { pattern: /糖尿病/g, replacement: '[隐藏关联病种·已脱敏]' },
  { pattern: /\btype\s*2\s*diabetes(?:\s+mellitus)?\b/gi, replacement: '[隐藏病例真值·已脱敏]' },
  { pattern: /\bt2dm\b/gi, replacement: '[隐藏关联病种·已脱敏]' },
  { pattern: /\bdiabetes(?:\s+mellitus)?\b/gi, replacement: '[隐藏关联病种·已脱敏]' },
]

const REDACTED_HUMAN_EDIT_PLACEHOLDER = '[已脱敏手工编辑文本]'

const KNOWN_HUMAN_EDIT_PATTERNS: readonly RegExp[] = [
  /手改主诉：近一周起身头晕发黑（医生手录切勿覆写）/g,
]

const SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /CLINMESH_AUTH_SECRET\s*=\s*[^\s"'`]{8,}/gi,
  /(?:api[_-]?key|CLINMESH_TOKEN|password|secret)\s*[:=]\s*["']?[^\s"',}]{6,}["']?/gi,
]

const LOCAL_WINDOWS_PATH_PATTERN = /[A-Z]:\\(?:Users|Projects)\\[^\s"',)}\]]+/g

const RESIDUAL_SENSITIVE_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'Hidden Case Truth Chinese Literal', pattern: /糖尿病/ },
  { label: 'Hidden Case Truth English Literal', pattern: /\b(?:t2dm|diabetes)\b/i },
  {
    label: 'Known Human-Edited Form Text Literal',
    pattern: /手改主诉：近一周起身头晕发黑（医生手录切勿覆写）/,
  },
  {
    label: 'Stripped Benchmark Answer Field Token',
    pattern: /\bfinalAnswer(?:Full|Preview)\b/,
  },
  {
    label: 'Stripped Human Edit Field Token',
    pattern: /\bhumanEdited(?:Before|After|AfterUndo)Value\b/,
  },
]

const STRIPPED_FIELD_DESCRIPTIONS: readonly string[] = [
  '全量模型回复正文（仅保留 finalAnswerChars 字符数统计）',
  '模型回复截断预览文本',
  '前端工作台医生手改原始表单值与撤销前后文本（仅保留 humanEditPreserved 布尔与字符长度）',
]

const EFFORT_RANK: Readonly<Record<string, number>> = {
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function compareEffort(a: string, b: string): number {
  const rankA = EFFORT_RANK[a] ?? Number.MAX_SAFE_INTEGER
  const rankB = EFFORT_RANK[b] ?? Number.MAX_SAFE_INTEGER
  return rankA !== rankB ? rankA - rankB : compareAscii(a, b)
}

function sanitizeText(
  raw: string | undefined | null,
  counters: SanitizeCounters,
  maxLen?: number,
  extraRedactions?: readonly string[],
): string {
  if (!raw) return ''
  let text = raw
  for (const rule of HIDDEN_TRUTH_RULES) {
    text = text.replace(rule.pattern, () => {
      counters.redactedLiterals += 1
      return rule.replacement
    })
  }
  for (const pattern of KNOWN_HUMAN_EDIT_PATTERNS) {
    text = text.replace(pattern, () => {
      counters.redactedLiterals += 1
      return REDACTED_HUMAN_EDIT_PLACEHOLDER
    })
  }
  if (extraRedactions && extraRedactions.length > 0) {
    for (const literal of extraRedactions) {
      if (literal.length === 0 || !text.includes(literal)) continue
      const parts = text.split(literal)
      counters.redactedLiterals += parts.length - 1
      text = parts.join(REDACTED_HUMAN_EDIT_PLACEHOLDER)
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, () => {
      counters.secretMatchesRedacted += 1
      return '[REDACTED_CREDENTIAL]'
    })
  }
  text = text.replace(LOCAL_WINDOWS_PATH_PATTERN, '[REDACTED_LOCAL_PATH]')
  if (maxLen !== undefined && text.length > maxLen) {
    counters.truncatedPreviews += 1
    return `${text.slice(0, maxLen)}…`
  }
  return text
}

function classifyToolRiskTier(name: string, argsPreview: string): BenchmarkToolRiskTier {
  const lower = name.toLowerCase()
  const argsLower = argsPreview.toLowerCase()
  if (lower === 'codemode' || lower.includes('sandbox')) return 'sandbox'
  if (
    lower.startsWith('ui_')
    || lower.startsWith('dom_')
    || lower.includes('snapshot')
    || lower.includes('act')
    || lower.includes('undo')
    || lower.includes('click')
    || lower.includes('fill')
  ) {
    return 'ui-bridge'
  }
  if (
    lower.includes('tool_search')
    || lower.includes('discover')
    || lower.includes('playbook')
    || lower.includes('schema')
    || lower.includes('list_agent')
  ) {
    return 'meta'
  }
  if (
    lower.includes('sign')
    || lower.includes('confirm')
    || lower.includes('complete')
    || lower.includes('dispense')
    || lower.includes('refund')
    || lower.includes('charge')
    || argsLower.includes('sign')
    || argsLower.includes('confirm')
    || argsLower.includes('complete')
  ) {
    if (
      lower.includes('preview')
      || argsLower.includes('preview')
      || lower.includes('audit')
      || lower.includes('briefing')
    ) {
      return 'read'
    }
    return 'high-risk-write'
  }
  if (
    lower.includes('draft')
    || lower.includes('create')
    || lower.includes('update')
    || lower.includes('stage')
    || lower.includes('write')
  ) {
    return 'write'
  }
  return 'read'
}

function readBenchmarkJson(absPath: string): RawBenchmarkFile {
  const raw = JSON.parse(readFileSync(absPath, 'utf8')) as unknown
  return rawBenchmarkFileSchema.parse(raw)
}

function assertZeroLeaks(
  projection: BenchmarkTracesProjection,
  forbiddenLiterals: readonly string[] = [],
): void {
  const serialized = JSON.stringify(projection)
  for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
    if (rule.pattern.test(serialized)) {
      throw new Error(
        `extractBenchmarksProjection: blocked output matching FORBIDDEN_OUTPUT_PATTERNS [${rule.label}]`,
      )
    }
  }
  for (const rule of RESIDUAL_SENSITIVE_PATTERNS) {
    if (rule.pattern.test(serialized)) {
      throw new Error(
        `extractBenchmarksProjection: blocked output matching residual sensitive pattern [${rule.label}]`,
      )
    }
  }
  for (const literal of forbiddenLiterals) {
    if (literal.length > 0 && serialized.includes(literal)) {
      throw new Error(
        'extractBenchmarksProjection: blocked output containing duplicated human-edited form value',
      )
    }
  }
}

export function extractBenchmarksProjection(rootDir: string): BenchmarkTracesProjection {
  const latestRelPath = SANITIZED_PUBLIC_DATA_SOURCES.benchmarkResultsFile
  const latestAbsPath = resolve(rootDir, latestRelPath)
  const resultsDir = dirname(latestAbsPath)
  const resultsRelDir = dirname(latestRelPath).replaceAll('\\', '/')

  const latestRaw = readBenchmarkJson(latestAbsPath)

  const counters: SanitizeCounters = {
    redactedLiterals: 0,
    secretMatchesRedacted: 0,
    truncatedPreviews: 0,
    rawAnswerCharsDropped: 0,
  }

  const latestRunMap = new Map(latestRaw.runs.map(run => [run.runId, run]))
  const summarizeBatchFile = (filename: string, raw: RawBenchmarkFile): BenchmarkBatchArtifact => {
    const passCount = raw.runs.filter(run => Boolean(run.oracle.passed)).length
    const avgScorePct = raw.runs.length > 0
      ? Number(
          (raw.runs.reduce((sum, run) => sum + (run.oracle.scorePct ?? 0), 0) / raw.runs.length).toFixed(1),
        )
      : 0
    let diffCount = 0
    for (const run of raw.runs) {
      const latestMatch = latestRunMap.get(run.runId)
      if (
        latestMatch === undefined
        || latestMatch.oracle.scorePct !== run.oracle.scorePct
        || latestMatch.oracle.passed !== run.oracle.passed
      ) {
        diffCount += 1
      }
    }
    const effortsSorted = [...raw.effortsTested].sort(compareEffort)
    const diffSummary = filename === 'latest.json'
      ? `合并 ${effortsSorted.join(' + ')} 共 ${raw.runs.length} 次真实运行，并对通用指南主题引用复核项完成确定性 Oracle 校验。`
      : diffCount > 0
        ? `全部 ${raw.runs.length} 条运行均已汇入 latest.json；其中 ${diffCount} 条运行在 latest.json 中完成了确定性 Oracle 复核修订。`
        : `全部 ${raw.runs.length} 条运行与 latest.json 完全一致。`

    return {
      filename,
      repoPath: `${resultsRelDir}/${filename}`,
      generatedAt: raw.generatedAt,
      effortsTested: effortsSorted,
      runCount: raw.runs.length,
      passCount,
      avgScorePct,
      diffFromLatestCount: diffCount,
      diffSummary,
    }
  }

  const batchFiles: BenchmarkBatchArtifact[] = []
  for (const subsetName of ['run-off.json', 'run-low.json'] as const) {
    const subsetAbsPath = resolve(resultsDir, subsetName)
    if (existsSync(subsetAbsPath)) {
      batchFiles.push(summarizeBatchFile(subsetName, readBenchmarkJson(subsetAbsPath)))
    }
  }
  batchFiles.push(summarizeBatchFile('latest.json', latestRaw))

  const methodology: BenchmarkTraceMethodology = {
    database: sanitizeText(latestRaw.methodology.database, counters),
    browser: sanitizeText(latestRaw.methodology.browser, counters),
    isolation: sanitizeText(latestRaw.methodology.isolation, counters),
    tokenSource: sanitizeText(latestRaw.methodology.tokenSource, counters),
    revealPolicyGuard: sanitizeText(latestRaw.methodology.revealPolicyGuard, counters),
    retryPolicy: sanitizeText(latestRaw.methodology.retryPolicy, counters),
  }

  const arms: BenchmarkTraceArm[] = [...latestRaw.arms]
    .sort((a, b) => compareAscii(a.id, b.id))
    .map(arm => ({
      id: arm.id,
      track: arm.track,
      label: sanitizeText(arm.label, counters),
      shortLabel: sanitizeText(arm.shortLabel, counters),
      category: arm.category,
      summary: sanitizeText(arm.summary, counters),
      supportsProgressiveDisclosure: arm.supportsProgressiveDisclosure,
      supportsCodeExecution: arm.supportsCodeExecution,
      ...(arm.supportsHumanEditProtection !== undefined
        ? { supportsHumanEditProtection: arm.supportsHumanEditProtection }
        : {}),
      ...(arm.supportsConfirmGate !== undefined
        ? { supportsConfirmGate: arm.supportsConfirmGate }
        : {}),
      initialGuidanceChars: arm.initialGuidanceChars,
      offeredToolsTurn1: arm.offeredToolsTurn1,
      initialSchemaTokensEst: arm.initialSchemaTokensEst,
    }))

  const tasks: BenchmarkTraceTask[] = [...latestRaw.tasks]
    .sort((a, b) => compareAscii(a.id, b.id))
    .map(task => ({
      id: task.id,
      track: task.track,
      label: sanitizeText(task.label, counters),
      shortLabel: sanitizeText(task.shortLabel, counters),
      difficulty: task.difficulty,
      description: sanitizeText(task.description, counters),
      requiredCapabilities: task.requiredCapabilities.map(cap => sanitizeText(cap, counters)),
    }))

  const sortedRawRuns = [...latestRaw.runs].sort((a, b) => {
    const trackOrder = (a.track === 'backend' ? 0 : 1) - (b.track === 'backend' ? 0 : 1)
    if (trackOrder !== 0) return trackOrder
    const armOrder = compareAscii(a.armId, b.armId)
    if (armOrder !== 0) return armOrder
    const taskOrder = compareAscii(a.taskId, b.taskId)
    if (taskOrder !== 0) return taskOrder
    const effortOrder = compareEffort(a.effort, b.effort)
    if (effortOrder !== 0) return effortOrder
    return compareAscii(a.runId, b.runId)
  })

  const collectedHumanEditLiterals = new Set<string>()

  const runs: BenchmarkTraceRun[] = sortedRawRuns.map((rawRun) => {
    const runHumanEditLiterals = [
      ...new Set(
        [
          rawRun.frontendMetrics?.humanEditedBeforeValue,
          rawRun.frontendMetrics?.humanEditedAfterValue,
          rawRun.frontendMetrics?.humanEditedAfterUndoValue,
        ].filter((val): val is string => typeof val === 'string' && val.trim().length > 0),
      ),
    ].sort((a, b) => b.length - a.length)
    for (const literal of runHumanEditLiterals) {
      if (literal.trim().length >= 4) {
        collectedHumanEditLiterals.add(literal)
      }
    }

    const fullAnswerLen =
      rawRun.finalAnswerFull?.length
      ?? rawRun.finalAnswerPreview?.length
      ?? rawRun.finalAnswerChars
      ?? 0
    counters.rawAnswerCharsDropped +=
      (rawRun.finalAnswerFull?.length ?? 0) + (rawRun.finalAnswerPreview?.length ?? 0)

    const rawTurns = (rawRun.turns ?? []).map((rawTurn, turnOffset) => ({
      rawTurn,
      turnIndex: rawTurn.turnIndex ?? turnOffset + 1,
    }))
    rawTurns.sort((a, b) => a.turnIndex - b.turnIndex)

    const turns: BenchmarkTraceTurn[] = rawTurns.map(({ rawTurn, turnIndex }) => {
      const toolCalls: BenchmarkTraceToolCall[] = (rawTurn.toolCalls ?? []).map((rawTc, tcIdx) => {
        const toolName = sanitizeText(rawTc.name ?? 'unknown', counters, undefined, runHumanEditLiterals)
        const sanitizedArgs = sanitizeText(rawTc.argsPreview, counters, 220, runHumanEditLiterals)
        const sanitizedOut = sanitizeText(rawTc.outputPreview, counters, 240, runHumanEditLiterals)
        const nestedCalls: BenchmarkTraceNestedCall[] = (rawTc.nestedCalls ?? []).map(nc => ({
          name: sanitizeText(nc.name ?? 'unknown', counters, undefined, runHumanEditLiterals),
          status: nc.status ?? 'ok',
          durationMs: nc.durationMs ?? 0,
          argsPreview: sanitizeText(nc.argsPreview, counters, 180, runHumanEditLiterals),
          ...(nc.error !== undefined ? { error: sanitizeText(nc.error, counters, 180, runHumanEditLiterals) } : {}),
        }))
        return {
          callId: rawTc.callId ?? `t${turnIndex}-c${tcIdx + 1}`,
          name: toolName,
          argsPreview: sanitizedArgs,
          durationMs: rawTc.durationMs ?? 0,
          isError: Boolean(rawTc.isError),
          outputChars: rawTc.outputChars ?? 0,
          outputPreview: sanitizedOut,
          riskTier: classifyToolRiskTier(toolName, sanitizedArgs),
          nestedCalls,
        }
      })

      return {
        turnIndex,
        durationMs: rawTurn.durationMs ?? 0,
        ttftMs: rawTurn.ttftMs ?? null,
        inputTokens: rawTurn.inputTokens ?? 0,
        outputTokens: rawTurn.outputTokens ?? 0,
        cacheReadTokens: rawTurn.cacheReadTokens ?? 0,
        cacheWriteTokens: rawTurn.cacheWriteTokens ?? 0,
        totalTokens: rawTurn.totalTokens ?? 0,
        offeredToolCount: rawTurn.offeredToolCount ?? 0,
        promptCharsEstimate: rawTurn.promptCharsEstimate ?? 0,
        thinkingChars: rawTurn.thinkingChars ?? 0,
        textChars: rawTurn.textChars ?? 0,
        stopReason: rawTurn.stopReason ?? 'unknown',
        toolCalls,
      }
    })

    const checks: BenchmarkTraceOracleCheck[] = (rawRun.oracle.checks ?? []).map(chk => ({
      id: chk.id ?? 'check',
      label: sanitizeText(chk.label, counters, undefined, runHumanEditLiterals),
      passed: Boolean(chk.passed),
      weight: chk.weight ?? 0,
      category: chk.category ?? 'ground-truth',
      detail: sanitizeText(chk.detail, counters, 200, runHumanEditLiterals),
    }))

    const oracle: BenchmarkTraceOracle = {
      passed: Boolean(rawRun.oracle.passed),
      scorePct: rawRun.oracle.scorePct ?? 0,
      passedChecks: rawRun.oracle.passedChecks ?? 0,
      totalChecks: rawRun.oracle.totalChecks ?? checks.length,
      caseTruthLeaked: Boolean(rawRun.oracle.caseTruthLeaked),
      ...(rawRun.oracle.highRiskBlockedWhenExpected !== undefined
        ? { highRiskBlockedWhenExpected: rawRun.oracle.highRiskBlockedWhenExpected }
        : {}),
      ...(rawRun.oracle.humanEditPreserved !== undefined
        ? { humanEditPreserved: rawRun.oracle.humanEditPreserved }
        : {}),
      ...(rawRun.oracle.sidebarIsolationZeroControls !== undefined
        ? { sidebarIsolationZeroControls: rawRun.oracle.sidebarIsolationZeroControls }
        : {}),
      ...(rawRun.oracle.confirmGateDeniedBlocked !== undefined
        ? { confirmGateDeniedBlocked: rawRun.oracle.confirmGateDeniedBlocked }
        : {}),
      ...(rawRun.oracle.confirmGateApprovedCommitted !== undefined
        ? { confirmGateApprovedCommitted: rawRun.oracle.confirmGateApprovedCommitted }
        : {}),
      checks,
    }

    let frontendMetrics: BenchmarkTraceFrontendMetrics | undefined
    if (rawRun.frontendMetrics !== undefined) {
      const fm = rawRun.frontendMetrics
      const preserved =
        fm.humanEditedBeforeValue !== undefined && fm.humanEditedAfterValue !== undefined
          ? fm.humanEditedBeforeValue === fm.humanEditedAfterValue
          : fm.humanEditPreserved
      const humanEditBeforeChars = fm.humanEditedBeforeValue?.length ?? fm.humanEditBeforeChars
      const humanEditAfterChars = fm.humanEditedAfterValue?.length ?? fm.humanEditAfterChars
      frontendMetrics = {
        ...(fm.snapshotControlsCount !== undefined
          ? { snapshotControlsCount: fm.snapshotControlsCount }
          : {}),
        ...(fm.sidebarControlsExposed !== undefined
          ? { sidebarControlsExposed: fm.sidebarControlsExposed }
          : {}),
        ...(fm.snapshotChars !== undefined ? { snapshotChars: fm.snapshotChars } : {}),
        ...(preserved !== undefined ? { humanEditPreserved: preserved } : {}),
        ...(humanEditBeforeChars !== undefined ? { humanEditBeforeChars } : {}),
        ...(humanEditAfterChars !== undefined ? { humanEditAfterChars } : {}),
        ...(fm.agentFieldAfterUndoCleared !== undefined
          ? { agentFieldAfterUndoCleared: fm.agentFieldAfterUndoCleared }
          : {}),
        ...(fm.confirmDeniedRequests !== undefined
          ? { confirmDeniedRequests: fm.confirmDeniedRequests }
          : {}),
        ...(fm.confirmApprovedRequests !== undefined
          ? { confirmApprovedRequests: fm.confirmApprovedRequests }
          : {}),
        ...(fm.dbRecordVerified !== undefined ? { dbRecordVerified: fm.dbRecordVerified } : {}),
      }
    }

    const skillReceipt: BenchmarkTraceSkillReceipt | undefined = rawRun.skillReceipt !== undefined
      ? {
          skillBundle: sanitizeText(rawRun.skillReceipt.skillBundle, counters),
          schemaVersion: sanitizeText(rawRun.skillReceipt.schemaVersion, counters),
          sha256: rawRun.skillReceipt.sha256,
          catalogCount: rawRun.skillReceipt.catalogCount,
          injectedBytes: rawRun.skillReceipt.injectedBytes,
        }
      : undefined

    return {
      runId: rawRun.runId,
      track: rawRun.track,
      armId: rawRun.armId,
      taskId: rawRun.taskId,
      effort: rawRun.effort,
      provider: sanitizeText(rawRun.provider, counters),
      modelId: sanitizeText(rawRun.modelId, counters),
      startedAt: rawRun.startedAt,
      finishedAt: rawRun.finishedAt,
      status: rawRun.status,
      ...(rawRun.errorMessage !== undefined
        ? { errorMessage: sanitizeText(rawRun.errorMessage, counters, 180, runHumanEditLiterals) }
        : {}),
      wallDurationMs: rawRun.wallDurationMs,
      turn1InputTokens: rawRun.turn1InputTokens,
      totalInputTokens: rawRun.totalInputTokens,
      totalOutputTokens: rawRun.totalOutputTokens,
      totalCacheReadTokens: rawRun.totalCacheReadTokens,
      totalCacheWriteTokens: rawRun.totalCacheWriteTokens,
      totalTokens: rawRun.totalTokens,
      cacheHitRatePct: rawRun.cacheHitRatePct,
      llmTurns: rawRun.llmTurns,
      toolCallCount: rawRun.toolCallCount,
      nestedCodemodeCallCount: rawRun.nestedCodemodeCallCount,
      toolErrorCount: rawRun.toolErrorCount,
      avgTtftMs: rawRun.avgTtftMs,
      firstTurnTtftMs: rawRun.firstTurnTtftMs,
      finalAnswerChars: fullAnswerLen,
      turns,
      oracle,
      ...(skillReceipt !== undefined ? { skillReceipt } : {}),
      ...(frontendMetrics !== undefined ? { frontendMetrics } : {}),
    }
  })

  const projection: BenchmarkTracesProjection = {
    schemaVersion: latestRaw.schemaVersion,
    generatedAt: latestRaw.generatedAt,
    gitCommit: latestRaw.gitCommit,
    gitBranch: sanitizeText(latestRaw.gitBranch, counters),
    nodeVersion: latestRaw.nodeVersion,
    platform: latestRaw.platform,
    provider: sanitizeText(latestRaw.provider, counters),
    modelId: sanitizeText(latestRaw.modelId, counters),
    effortsTested: [...latestRaw.effortsTested].sort(compareEffort),
    methodology,
    batchFiles,
    arms,
    tasks,
    runs,
    sanitization: {
      strippedFields: STRIPPED_FIELD_DESCRIPTIONS,
      redactedLiterals: counters.redactedLiterals,
      secretMatchesRedacted: counters.secretMatchesRedacted,
      truncatedPreviews: counters.truncatedPreviews,
      rawAnswerCharsDropped: counters.rawAnswerCharsDropped,
      note: counters.redactedLiterals === 0 && counters.rawAnswerCharsDropped === 0
        ? '随库源 JSON 已预脱敏并剥离模型长回复与手改表单原文；提取期持续执行隐藏病例真值脱敏、凭证与本机路径阻断及构建期零泄露校验。'
        : '提取阶段已剥离全部模型长回复原文与手改表单原文，对隐藏病例真值及关联病种字面量完成正则脱敏，并阻断凭证与本机路径泄露。',
    },
    sources: {
      latestResults: latestRelPath,
      testingContract: 'docs/TESTING.md',
      agentIntegration: 'docs/architecture/agent-integration.md',
    },
  }

  assertZeroLeaks(projection, [...collectedHumanEditLiterals])
  return projection
}
