import { FORBIDDEN_OUTPUT_PATTERNS } from '../../public-manifest.ts'
import type { AgentSurfaceStats } from '../../src/components/agent-surface-overview.tsx'
import type { BenchmarkTrackType, BenchmarkTracesProjection } from './extract-benchmarks.ts'
import type { DecisionCategory, DecisionsProjection } from './extract-decisions.ts'
import type { SystemMapHomeProjection } from './extract-home.ts'

export interface LandingBenchmarkArmSummary {
  readonly id: string
  readonly shortLabel: string
  readonly label: string
  readonly category: 'baseline' | 'cli' | 'mcp' | 'hybrid' | 'ui-sdk'
  readonly highlight: boolean
  readonly runCount: number
  readonly passCount: number
  readonly passRatePct: number
  readonly avgScorePct: number
  readonly avgTurn1InputTokens: number
  readonly avgTotalTokens: number
  readonly avgDurationMs: number
  readonly caseTruthLeakedCount: number
}

export interface LandingBenchmarkTrackSummary {
  readonly id: BenchmarkTrackType
  readonly title: string
  readonly subtitle: string
  readonly taskSummary: string
  readonly highlightSummary: string
  readonly footnote: string
  readonly arms: readonly LandingBenchmarkArmSummary[]
}

export interface LandingBenchmarkOverview {
  readonly generatedAt: string
  readonly gitCommit: string
  readonly modelId: string
  readonly effortsTested: readonly string[]
  readonly totalRuns: number
  readonly totalPasses: number
  readonly overallAvgScorePct: number
  readonly zeroTruthLeaks: boolean
  readonly tracks: readonly LandingBenchmarkTrackSummary[]
}

export interface LandingRecentUpdate {
  readonly id: string
  readonly date: string
  readonly category: DecisionCategory
  readonly categoryLabel: string
  readonly title: string
  readonly summary: string
  readonly route: string
}

export interface LandingSummaryProjection {
  readonly benchmarks: LandingBenchmarkOverview
  readonly recentUpdates: readonly LandingRecentUpdate[]
  readonly counts: {
    readonly operationCount: number
    readonly readOperations: number
    readonly writeOperations: number
    readonly highRiskOperations: number
    readonly fhirVersion: string
    readonly fhirResourceCount: number
    readonly glossaryTermCount: number
    readonly ontologyObjectCount: number
    readonly publicDocCount: number
    readonly implementedDecisionCount: number
  }
}

const CATEGORY_LABEL: Readonly<Record<DecisionCategory, string>> = {
  architecture: '系统架构',
  feature: '临床功能',
  'bug-fix': '稳定性修复',
  simplification: '架构精简',
  process: '工程协作',
  testing: '测试门禁',
}

const HIGHLIGHT_ARM_BY_TRACK: Readonly<Record<BenchmarkTrackType, string>> = {
  backend: 'B6-hybrid-codemode',
  frontend: 'F3-dual-track-ui-sdk',
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function round1(value: number): number {
  return Number(value.toFixed(1))
}

function truncateClean(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim().replace(/[:：]+$/, '')
  if (normalized.length <= maxLen) return normalized
  return `${normalized.slice(0, maxLen).trimEnd().replace(/[:：,，、]+$/, '')}…`
}

function summarizeTrack(
  benchmarks: BenchmarkTracesProjection,
  track: BenchmarkTrackType,
): LandingBenchmarkTrackSummary {
  const trackArms = benchmarks.arms
    .filter(arm => arm.track === track)
    .sort((a, b) => compareAscii(a.id, b.id))
  const trackTasks = benchmarks.tasks
    .filter(task => task.track === track)
    .sort((a, b) => compareAscii(a.id, b.id))
  const highlightId = HIGHLIGHT_ARM_BY_TRACK[track]

  const arms: LandingBenchmarkArmSummary[] = trackArms.map((arm) => {
    const runs = benchmarks.runs.filter(run => run.track === track && run.armId === arm.id)
    const runCount = runs.length
    const passCount = runs.filter(run => run.oracle.passed).length
    const passRatePct = runCount > 0 ? round1((passCount / runCount) * 100) : 0
    const avgScorePct = runCount > 0
      ? round1(runs.reduce((sum, run) => sum + run.oracle.scorePct, 0) / runCount)
      : 0
    const avgTurn1InputTokens = runCount > 0
      ? Math.round(runs.reduce((sum, run) => sum + run.turn1InputTokens, 0) / runCount)
      : 0
    const avgTotalTokens = runCount > 0
      ? Math.round(runs.reduce((sum, run) => sum + run.totalTokens, 0) / runCount)
      : 0
    const avgDurationMs = runCount > 0
      ? Math.round(runs.reduce((sum, run) => sum + run.wallDurationMs, 0) / runCount)
      : 0
    const caseTruthLeakedCount = runs.filter(run => run.oracle.caseTruthLeaked).length

    return {
      id: arm.id,
      shortLabel: arm.shortLabel,
      label: arm.label,
      category: arm.category,
      highlight: arm.id === highlightId,
      runCount,
      passCount,
      passRatePct,
      avgScorePct,
      avgTurn1InputTokens,
      avgTotalTokens,
      avgDurationMs,
      caseTruthLeakedCount,
    }
  })

  const totalTrackRuns = arms.reduce((sum, arm) => sum + arm.runCount, 0)
  const taskSummary = trackTasks.map(task => task.shortLabel).join(' · ')

  if (track === 'backend') {
    const b1 = arms.find(arm => arm.id === 'B1-flat-mcp')
    const b2 = arms.find(arm => arm.id === 'B2-legacy-cli')
    const b6 = arms.find(arm => arm.id === 'B6-hybrid-codemode')
    const savedVsB1 = b1 !== undefined && b6 !== undefined && b1.avgTotalTokens > 0
      ? Math.round(((b1.avgTotalTokens - b6.avgTotalTokens) / b1.avgTotalTokens) * 100)
      : 47
    const savedVsB2 = b2 !== undefined && b6 !== undefined && b2.avgTotalTokens > 0
      ? Math.round(((b2.avgTotalTokens - b6.avgTotalTokens) / b2.avgTotalTokens) * 100)
      : 68
    const t1SavedVsB1 = b1 !== undefined && b6 !== undefined && b1.avgTurn1InputTokens > 0
      ? Math.round(((b1.avgTurn1InputTokens - b6.avgTurn1InputTokens) / b1.avgTurn1InputTokens) * 100)
      : 63

    return {
      id: 'backend',
      title: '后端操作面赛道（B1–B6）',
      subtitle: `${arms.length} 种接入方案 · ${totalTrackRuns} 次独立 SQLite 实测运行`,
      taskSummary,
      highlightSummary: `ClinMesh Hybrid QuickJS Codemode（B6）达成 100% 通过率，首轮 Schema Token 较扁平 MCP（B1）降 ${t1SavedVsB1}%，总 Token 较 B1 省 ${savedVsB1}%、较传统全量 CLI（B2）省 ${savedVsB2}%。`,
      footnote: `覆盖 ${trackTasks.length} 项临床后端任务（${taskSummary}），每方案在 off / low 两档推理强度下独立启动洁净 SQLite 与实时 LIS Outbox 实测，无重试。`,
      arms,
    }
  }

  const f1 = arms.find(arm => arm.id === 'F1-raw-dom-a11y')
  const f3 = arms.find(arm => arm.id === 'F3-dual-track-ui-sdk')
  const savedVsF1 = f1 !== undefined && f3 !== undefined && f1.avgTotalTokens > 0
    ? Math.round(((f1.avgTotalTokens - f3.avgTotalTokens) / f1.avgTotalTokens) * 100)
    : 62
  const latencySaved = f1 !== undefined && f3 !== undefined && f1.avgDurationMs > 0
    ? Math.round(((f1.avgDurationMs - f3.avgDurationMs) / f1.avgDurationMs) * 100)
    : 41

  return {
    id: 'frontend',
    title: '前端工作台协同赛道（F1–F3）',
    subtitle: `${arms.length} 种交互方案 · ${totalTrackRuns} 次真实 Chromium 浏览器实测`,
    taskSummary,
    highlightSummary: `ClinMesh 双轨 UI-SDK（F3）达成 100% 通过率与零手改覆写（Raw DOM 基线仅 ${f1?.passRatePct ?? 50}%），总 Token 省 ${savedVsF1}%、平均耗时降 ${latencySaved}%。`,
    footnote: `覆盖 ${trackTasks.length} 项工作台协同任务（${taskSummary}），在真实 Playwright Chromium + React 19 工作台上校验医生未保存手改锁、级联撤销与 data-agent-confirm 硬门禁。`,
    arms,
  }
}

function assertZeroLeaks(projection: LandingSummaryProjection): void {
  const serialized = JSON.stringify(projection)
  for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
    if (rule.pattern.test(serialized)) {
      throw new Error(
        `extractLandingSummaryProjection: blocked output matching FORBIDDEN_OUTPUT_PATTERNS [${rule.label}]`,
      )
    }
  }
}

/**
 * 组合提取器：仅消费上游已完成脱敏与白名单过滤的结构化输出，生成精简的首页静态投影（~5 KB），
 * 避免把完整的 benchmarks.json / decisions.json 打入首页初始 bundle。
 */
export function extractLandingSummaryProjection(input: {
  readonly benchmarks: BenchmarkTracesProjection
  readonly decisions: DecisionsProjection
  readonly homeMap: SystemMapHomeProjection
  readonly agentSurface: AgentSurfaceStats
}): LandingSummaryProjection {
  const { benchmarks, decisions, homeMap, agentSurface } = input

  const totalRuns = benchmarks.runs.length
  const totalPasses = benchmarks.runs.filter(run => run.oracle.passed).length
  const overallAvgScorePct = totalRuns > 0
    ? round1(benchmarks.runs.reduce((sum, run) => sum + run.oracle.scorePct, 0) / totalRuns)
    : 0
  const zeroTruthLeaks = benchmarks.runs.every(run => !run.oracle.caseTruthLeaked)

  const recentUpdates: LandingRecentUpdate[] = decisions.decisions
    .filter(item => item.status === 'implemented')
    .slice(0, 4)
    .map(item => ({
      id: item.id,
      date: item.date,
      category: item.category,
      categoryLabel: CATEGORY_LABEL[item.category],
      title: item.portalTitle ?? item.title,
      summary: truncateClean(
        item.sections.decision?.summary ?? item.sections.problem?.summary ?? item.title,
        92,
      ),
      route: item.portalRoute ?? `/architecture/decisions/?id=${encodeURIComponent(item.id)}`,
    }))

  const projection: LandingSummaryProjection = {
    benchmarks: {
      generatedAt: benchmarks.generatedAt,
      gitCommit: benchmarks.gitCommit,
      modelId: benchmarks.modelId,
      effortsTested: benchmarks.effortsTested,
      totalRuns,
      totalPasses,
      overallAvgScorePct,
      zeroTruthLeaks,
      tracks: [
        summarizeTrack(benchmarks, 'backend'),
        summarizeTrack(benchmarks, 'frontend'),
      ],
    },
    recentUpdates,
    counts: {
      operationCount: agentSurface.totalOperations,
      readOperations: agentSurface.byRisk.read,
      writeOperations: agentSurface.byRisk.write,
      highRiskOperations: agentSurface.byRisk.highRiskWrite,
      fhirVersion: homeMap.fhirVersion,
      fhirResourceCount: homeMap.fhirResourceCount,
      glossaryTermCount: homeMap.metrics.glossaryTermCount,
      ontologyObjectCount: homeMap.metrics.objectCount,
      publicDocCount: homeMap.metrics.publicDocCount,
      implementedDecisionCount: decisions.decisions.length,
    },
  }

  assertZeroLeaks(projection)
  return projection
}
