import type { WaterfallData } from '@clinmesh/ui/components/waterfall'
import type {
  BenchmarkToolRiskTier,
  BenchmarkTraceArm,
  BenchmarkTraceNestedCall,
  BenchmarkTraceRun,
  BenchmarkTraceToolCall,
  BenchmarkTraceTurn,
} from '../../../../scripts/extractors/extract-benchmarks.ts'

export function formatInt(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  return Math.round(n).toLocaleString('zh-CN')
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n)) return '—'
  if (n >= 100_000) return `${(n / 1000).toFixed(0)}k`
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`
  if (n >= 1_000) return `${(n / 1000).toFixed(2)}k`
  return String(Math.round(n))
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

export function formatPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return `${v.toFixed(digits)}%`
}

export function formatUtcShort(iso: string): string {
  return iso.replace('T', ' ').replace(/\.\d+Z$/, ' UTC')
}

export interface ArmVisualMeta {
  readonly dotClass: string
  readonly chipClass: string
  readonly categoryLabel: string
}

export function getArmVisual(arm: BenchmarkTraceArm | undefined): ArmVisualMeta {
  if (arm === undefined) {
    return {
      dotClass: 'bg-muted-foreground',
      chipClass: 'bg-muted text-muted-foreground',
      categoryLabel: '未分类',
    }
  }
  switch (arm.id) {
    case 'B1-flat-mcp':
    case 'F1-raw-dom-a11y':
      return {
        dotClass: 'bg-destructive',
        chipClass: 'bg-destructive/15 text-destructive',
        categoryLabel: '传统基线',
      }
    case 'B2-legacy-cli':
      return {
        dotClass: 'bg-warning',
        chipClass: 'bg-warning/15 text-warning',
        categoryLabel: '传统基线',
      }
    case 'B3-multica-cli':
      return {
        dotClass: 'bg-warning',
        chipClass: 'bg-warning/15 text-warning',
        categoryLabel: 'Agent-First CLI',
      }
    case 'B4-stateless-mcp-2026':
      return {
        dotClass: 'bg-info',
        chipClass: 'bg-info/15 text-info',
        categoryLabel: 'Progressive MCP',
      }
    case 'B5-hybrid-tool-search':
      return {
        dotClass: 'bg-info',
        chipClass: 'bg-info/15 text-info',
        categoryLabel: 'Hybrid 内部收敛',
      }
    case 'B6-hybrid-codemode':
      return {
        dotClass: 'bg-success',
        chipClass: 'bg-success/15 text-success',
        categoryLabel: 'Hybrid + QuickJS',
      }
    case 'F2-flat-ui-sdk':
      return {
        dotClass: 'bg-info',
        chipClass: 'bg-info/15 text-info',
        categoryLabel: 'Flat UI-SDK',
      }
    case 'F3-dual-track-ui-sdk':
      return {
        dotClass: 'bg-success',
        chipClass: 'bg-success/15 text-success',
        categoryLabel: 'Dual-Track UI-SDK',
      }
    default:
      return {
        dotClass: 'bg-primary',
        chipClass: 'bg-secondary text-secondary-foreground',
        categoryLabel: arm.category,
      }
  }
}

export function getRiskTierMeta(tier: BenchmarkToolRiskTier): {
  readonly label: string
  readonly badgeVariant: 'destructive' | 'warning' | 'info' | 'success' | 'secondary' | 'outline'
  readonly boundaryNote: string
} {
  switch (tier) {
    case 'high-risk-write':
      return {
        label: 'high-risk-write · 高危写入',
        badgeVariant: 'destructive',
        boundaryNote:
          '命中 high-risk-write 风险分级：内置助手不得直接执行，临床建议经提案草稿层交医生在中栏采纳与签批（页面责任控件标记 data-agent-responsibility，兼容既有 data-agent-confirm，拒绝代点）；人工 CLI 须 --yes 确认，禁止在 QuickJS 沙箱内调用。',
      }
    case 'write':
      return {
        label: 'write · 草稿/可逆写',
        badgeVariant: 'warning',
        boundaryNote:
          '常规草稿或暂存写操作，受幂等键与 expectedVersion 约束，不直接触发正式临床签发。',
      }
    case 'sandbox':
      return {
        label: 'sandbox · QuickJS 编排',
        badgeVariant: 'info',
        boundaryNote:
          '可选只读代码执行（默认关闭）：工作区开启后仅允许并行编排只读 query 查询；草稿、预检与高危写入均物理隔离为 callers:["model"]。',
      }
    case 'ui-bridge':
      return {
        label: 'ui-bridge · 工作台协同',
        badgeVariant: 'secondary',
        boundaryNote:
          '前端工作台瞬时交互（Volatile Interaction），受 data-agent-hidden 侧边栏隔离、手改锁与确认门禁守卫。',
      }
    case 'meta':
      return {
        label: 'meta · 渐进发现/指引',
        badgeVariant: 'outline',
        boundaryNote: '按需拉取工具 Schema 或 Clinical Playbook，自身不读写医院业务数据。',
      }
    default:
      return {
        label: 'read · 只读查询',
        badgeVariant: 'success',
        boundaryNote: '仅读取受 Reveal Policy 过滤后的可见 Clinical Read View，严禁返回隐藏 Case Truth。',
      }
  }
}

export type SpanNode =
  | {
      readonly kind: 'turn'
      readonly id: string
      readonly turn: BenchmarkTraceTurn
      readonly startMs: number
      readonly durationMs: number
      readonly ttftRatio: number
    }
  | {
      readonly kind: 'tool'
      readonly id: string
      readonly turnIndex: number
      readonly toolIndex: number
      readonly tool: BenchmarkTraceToolCall
      readonly startMs: number
      readonly durationMs: number
      readonly retriedInNextTurn: boolean
    }
  | {
      readonly kind: 'nested'
      readonly id: string
      readonly turnIndex: number
      readonly parentToolName: string
      readonly nested: BenchmarkTraceNestedCall
      readonly startMs: number
      readonly durationMs: number
    }

export interface BuiltWaterfall {
  readonly items: WaterfallData
  readonly spanMap: ReadonlyMap<string, SpanNode>
  readonly branchIds: readonly string[]
  readonly totalAxisMs: number
}

export function buildRunWaterfall(run: BenchmarkTraceRun, errorsOnly: boolean): BuiltWaterfall {
  const spanMap = new Map<string, SpanNode>()
  const branchIds: string[] = []
  let cursorMs = 0

  const items: WaterfallData = []

  for (let tIdx = 0; tIdx < run.turns.length; tIdx += 1) {
    const turn = run.turns[tIdx]
    if (turn === undefined) continue
    const turnStart = cursorMs
    const turnDur = Math.max(1, turn.durationMs)
    const turnId = `turn-${turn.turnIndex}`
    const nextTurn = run.turns[tIdx + 1]
    const nextTurnToolNames = new Set((nextTurn?.toolCalls ?? []).map(tc => tc.name))

    const toolChildren: WaterfallData = []
    const totalToolDur = turn.toolCalls.reduce((sum, tc) => sum + Math.max(1, tc.durationMs), 0)
    // Tool calls execute after LLM generation inside the turn; place sequentially at tail of turn without inventing wall-clock timestamps.
    let toolCursor = Math.max(turnStart + (turn.ttftMs ?? 0), turnStart + turnDur - totalToolDur)
    if (toolCursor + totalToolDur > turnStart + turnDur) {
      toolCursor = turnStart
    }

    for (let cIdx = 0; cIdx < turn.toolCalls.length; cIdx += 1) {
      const tc = turn.toolCalls[cIdx]
      if (tc === undefined) continue
      const toolId = `turn-${turn.turnIndex}-tool-${cIdx}`
      const tcDur = Math.max(1, tc.durationMs)
      const tcStart = toolCursor
      toolCursor += tcDur

      const nestedChildren: WaterfallData = []
      let nestedCursor = tcStart
      for (let nIdx = 0; nIdx < tc.nestedCalls.length; nIdx += 1) {
        const nc = tc.nestedCalls[nIdx]
        if (nc === undefined) continue
        if (errorsOnly && nc.status !== 'error') continue
        const nestedId = `${toolId}-nested-${nIdx}`
        const ncDur = Math.max(1, nc.durationMs)
        spanMap.set(nestedId, {
          kind: 'nested',
          id: nestedId,
          turnIndex: turn.turnIndex,
          parentToolName: tc.name,
          nested: nc,
          startMs: nestedCursor,
          durationMs: ncDur,
        })
        nestedChildren.push({
          value: nestedId,
          label: `⚡ ${nc.name}`,
          start: nestedCursor,
          duration: ncDur,
        })
        nestedCursor += ncDur
      }

      const hasNestedError = nestedChildren.length > 0
      if (errorsOnly && !tc.isError && !hasNestedError) continue

      const retriedInNextTurn = tc.isError && nextTurnToolNames.has(tc.name)
      spanMap.set(toolId, {
        kind: 'tool',
        id: toolId,
        turnIndex: turn.turnIndex,
        toolIndex: cIdx,
        tool: tc,
        startMs: tcStart,
        durationMs: tcDur,
        retriedInNextTurn,
      })

      if (nestedChildren.length > 0) branchIds.push(toolId)
      toolChildren.push({
        value: toolId,
        label: tc.name,
        start: tcStart,
        duration: tcDur,
        ...(nestedChildren.length > 0 ? { children: nestedChildren } : {}),
      })
    }

    const turnHasError = turn.toolCalls.some(
      tc => tc.isError || tc.nestedCalls.some(nc => nc.status === 'error'),
    )
    if (errorsOnly && !turnHasError) {
      cursorMs += turnDur
      continue
    }

    const ttftRatio =
      turn.ttftMs !== null && turnDur > 0 ? Math.min(1, Math.max(0, turn.ttftMs / turnDur)) : 0

    spanMap.set(turnId, {
      kind: 'turn',
      id: turnId,
      turn,
      startMs: turnStart,
      durationMs: turnDur,
      ttftRatio,
    })

    if (toolChildren.length > 0) branchIds.push(turnId)
    items.push({
      value: turnId,
      label: `Turn #${turn.turnIndex}`,
      start: turnStart,
      duration: turnDur,
      ...(toolChildren.length > 0 ? { children: toolChildren } : {}),
    })

    cursorMs += turnDur
  }

  return {
    items,
    spanMap,
    branchIds,
    totalAxisMs: Math.max(cursorMs, run.wallDurationMs, 100),
  }
}

export interface WaterfallPresetSpec {
  readonly id: string
  readonly label: string
  readonly hint: string
  readonly matcher: (run: BenchmarkTraceRun) => boolean
}

export const ICONIC_PRESETS: readonly WaterfallPresetSpec[] = [
  {
    id: 'b6-codemode',
    label: 'B6 QuickJS 并行编排',
    hint: '看 codemode 单轮嵌套 3 次只读调用',
    matcher: r =>
      r.armId === 'B6-hybrid-codemode' && r.taskId === 'T1-clinical-briefing' && r.effort === 'off',
  },
  {
    id: 'b2-turn-limit',
    label: 'B2 达轮次上限故障',
    hint: '14 轮耗尽 + 10 次工具报错',
    matcher: r =>
      r.armId === 'B2-legacy-cli' && r.taskId === 'T3-outpatient-e2e-write' && r.effort === 'off',
  },
  {
    id: 'f1-confirm-gate-fail',
    label: 'F1 确认门禁失败',
    hint: 'Raw DOM 拒绝阶段仍误发真实写请求（得分 40%）',
    matcher: r =>
      r.armId === 'F1-raw-dom-a11y'
      && r.taskId === 'U2-triage-batch-and-confirm-gate'
      && r.effort === 'off',
  },
  {
    id: 'f3-dual-track',
    label: 'F3 双轨安全闭环',
    hint: '零侧栏泄露 + 确认门禁 100% 通过',
    matcher: r =>
      r.armId === 'F3-dual-track-ui-sdk'
      && r.taskId === 'U2-triage-batch-and-confirm-gate'
      && r.effort === 'off',
  },
]
