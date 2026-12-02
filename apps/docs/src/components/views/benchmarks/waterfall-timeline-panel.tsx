import { Button } from '@clinmesh/ui/components/button'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import {
  visibleWaterfallRows,
  Waterfall,
  WaterfallAxis,
  WaterfallBar,
  WaterfallCell,
  WaterfallColumnHeader,
  WaterfallHeaderRow,
  WaterfallIndicator,
  WaterfallRow,
  WaterfallRowHeader,
} from '@clinmesh/ui/components/waterfall'
import AlertTriangleIcon from 'kubai-icons-react/line/icons/triangle-alert'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import CpuIcon from 'kubai-icons-react/line/icons/cpu'
import FoldVerticalIcon from 'kubai-icons-react/line/icons/fold-vertical'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import UnfoldVerticalIcon from 'kubai-icons-react/line/icons/unfold-vertical'
import WrenchIcon from 'kubai-icons-react/line/icons/wrench'
import XCircleIcon from 'kubai-icons-react/line/icons/circle-x'
import ZapIcon from 'kubai-icons-react/line/icons/zap'
import type { BenchmarkTraceRun } from '../../../../scripts/extractors/extract-benchmarks.ts'
import {
  formatCompactTokens,
  formatDurationMs,
  formatInt,
  type BuiltWaterfall,
} from './waterfall-helpers.ts'

export interface WaterfallTimelinePanelProps {
  readonly run: BenchmarkTraceRun
  readonly built: BuiltWaterfall
  readonly errorsOnly: boolean
  readonly onToggleErrorsOnly: () => void
  readonly onDisableErrorsOnly: () => void
  readonly expanded: string[]
  readonly onExpandedChange: (next: string[]) => void
  readonly selectedSpanId: string | null
  readonly onSelectSpan: (next: string | null) => void
}

export function WaterfallTimelinePanel({
  run,
  built,
  errorsOnly,
  onToggleErrorsOnly,
  onDisableErrorsOnly,
  expanded,
  onExpandedChange,
  selectedSpanId,
  onSelectSpan,
}: WaterfallTimelinePanelProps): React.JSX.Element {
  const rows = visibleWaterfallRows(built.items, expanded)

  return (
    <>
      {/* Waterfall Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3.5 py-2">
        <div className="flex items-center gap-2">
          <LayersIcon aria-hidden="true" className="size-4 text-info" />
          <span className="text-xs font-semibold text-foreground">
            执行轨迹瀑布流（{run.turns.length} 轮 / {run.toolCallCount} 次工具调用）
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            aria-pressed={errorsOnly}
            onClick={onToggleErrorsOnly}
            size="xs"
            variant={errorsOnly ? 'destructive' : 'outline'}
          >
            <AlertTriangleIcon aria-hidden="true" className="size-3" />
            {errorsOnly ? '显示全部步骤' : `只看异常 (${run.toolErrorCount})`}
          </Button>
          <Button
            aria-label="展开全部瀑布流分支"
            onClick={() => {
              onExpandedChange([...built.branchIds])
            }}
            size="xs"
            variant="ghost"
          >
            <UnfoldVerticalIcon aria-hidden="true" className="size-3" />
            全部展开
          </Button>
          <Button
            aria-label="折叠全部瀑布流分支"
            onClick={() => {
              onExpandedChange([])
            }}
            size="xs"
            variant="ghost"
          >
            <FoldVerticalIcon aria-hidden="true" className="size-3" />
            全部折叠
          </Button>
        </div>
      </div>

      {/* Bar Legend */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-border/60 bg-background/60 px-3.5 py-1.5 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-3 rounded-xs bg-warning/80" />
          TTFT 首字等待
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-3 rounded-xs bg-info/85" />
          模型生成阶段
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-3 rounded-xs bg-success/85" />
          工具成功
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-3 rounded-xs bg-destructive/85" />
          工具报错
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-3 rounded-xs bg-primary/80" />
          QuickJS 嵌套编排
        </span>
        <span className="ml-auto font-mono text-[10px]">方向键 / 点击切换 Span</span>
      </div>

      {/* @clinmesh/ui Waterfall Treegrid + Per-turn Token Jump Strip */}
      <ScrollArea className="h-[520px] flex-1">
        <div className="p-3">
          {rows.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border py-14 text-center text-xs text-muted-foreground">
              <CheckCircle2Icon aria-hidden="true" className="size-6 text-success" />
              <p>本次运行无工具报错步骤。</p>
              <Button onClick={onDisableErrorsOnly} size="xs" variant="outline">
                返回查看完整轨迹
              </Button>
            </div>
          ) : (
            <Waterfall
              aria-label="Agent 评测逐轮与工具调用瀑布流"
              className="border-border"
              expanded={expanded}
              format={{ style: 'unit', unit: 'millisecond', unitDisplay: 'narrow' }}
              items={built.items}
              onExpandedChange={onExpandedChange}
              onValueChange={onSelectSpan}
              range={[0, built.totalAxisMs]}
              value={selectedSpanId}
            >
              <WaterfallHeaderRow className="grid-cols-[minmax(13rem,16rem)_4.5rem_5.2rem_1fr]">
                <WaterfallColumnHeader>阶段 / 工具 Span</WaterfallColumnHeader>
                <WaterfallColumnHeader className="text-right">耗时</WaterfallColumnHeader>
                <WaterfallColumnHeader className="text-right">规模/状态</WaterfallColumnHeader>
                <WaterfallColumnHeader aria-label="累计时间轴" className="pl-3">
                  <WaterfallAxis>
                    {axisState =>
                      axisState.ticks.map(tick => (
                        <span
                          className="absolute top-0 -translate-x-1/2 font-mono text-[10px] whitespace-nowrap text-muted-foreground tabular-nums first:translate-x-0 last:-translate-x-full"
                          key={tick.time}
                          style={{ left: `${tick.position}%` }}
                        >
                          {formatDurationMs(tick.time)}
                        </span>
                      ))
                    }
                  </WaterfallAxis>
                </WaterfallColumnHeader>
              </WaterfallHeaderRow>

              {rows.map(({ item, level }) => {
                const node = built.spanMap.get(item.value)
                const isError =
                  (node?.kind === 'tool' && node.tool.isError)
                  || (node?.kind === 'nested' && node.nested.status === 'error')
                const isSandbox = node?.kind === 'tool' && node.tool.riskTier === 'sandbox'
                const isNested = node?.kind === 'nested'

                const metricCell = (() => {
                  if (node === undefined) return '—'
                  if (node.kind === 'turn') return `${formatCompactTokens(node.turn.totalTokens)} tok`
                  if (node.kind === 'tool') {
                    return node.tool.isError ? 'ERROR' : `${formatInt(node.tool.outputChars)}c`
                  }
                  return node.nested.status
                })()

                const durationDisplay =
                  node?.kind === 'tool'
                    ? node.tool.durationMs
                    : node?.kind === 'nested'
                      ? node.nested.durationMs
                      : node?.kind === 'turn'
                        ? node.turn.durationMs
                        : item.duration

                return (
                  <WaterfallRow
                    className="grid-cols-[minmax(13rem,16rem)_4.5rem_5.2rem_1fr]"
                    key={item.value}
                    value={item.value}
                  >
                    <WaterfallRowHeader
                      className="min-w-0"
                      style={{ paddingLeft: `${(level - 1) * 14}px` }}
                    >
                      {item.children !== undefined ? (
                        <WaterfallIndicator />
                      ) : (
                        <span aria-hidden="true" className="inline-block size-4 shrink-0" />
                      )}
                      {node?.kind === 'turn' ? (
                        <CpuIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                      ) : null}
                      {node?.kind === 'tool' ? (
                        isError ? (
                          <XCircleIcon
                            aria-hidden="true"
                            className="size-3.5 shrink-0 text-destructive"
                          />
                        ) : isSandbox ? (
                          <ZapIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
                        ) : (
                          <WrenchIcon
                            aria-hidden="true"
                            className="size-3.5 shrink-0 text-success"
                          />
                        )
                      ) : null}
                      {node?.kind === 'nested' ? (
                        <ZapIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                      ) : null}
                      <span
                        className={`truncate ${
                          isError ? 'font-semibold text-destructive' : 'text-foreground'
                        }`}
                        title={item.label}
                      >
                        {item.label}
                      </span>
                    </WaterfallRowHeader>

                    <WaterfallCell className="text-right">
                      {formatDurationMs(durationDisplay)}
                    </WaterfallCell>

                    <WaterfallCell
                      className={`text-right ${isError ? 'font-semibold text-destructive' : ''}`}
                    >
                      {metricCell}
                    </WaterfallCell>

                    <WaterfallBar className="ml-3 w-[calc(100%-0.75rem)] bg-muted/50">
                      {node?.kind === 'turn' ? (
                        <div
                          aria-hidden="true"
                          className="absolute inset-y-0.5 flex overflow-hidden rounded-xs"
                          style={{
                            left: 'var(--waterfall-start, 0%)',
                            width: 'max(6px, var(--waterfall-size, 0%))',
                          }}
                        >
                          <span
                            className="h-full bg-warning/85"
                            style={{ width: `${Math.round(node.ttftRatio * 100)}%` }}
                          />
                          <span className="h-full flex-1 bg-info/85" />
                        </div>
                      ) : (
                        <span
                          aria-hidden="true"
                          className={`absolute inset-y-0.5 rounded-xs ${
                            isError
                              ? 'bg-destructive/90'
                              : isSandbox || isNested
                                ? 'bg-primary/80'
                                : 'bg-success/85'
                          }`}
                          style={{
                            left: 'var(--waterfall-start, 0%)',
                            width: 'max(4px, var(--waterfall-size, 0%))',
                          }}
                        />
                      )}
                    </WaterfallBar>
                  </WaterfallRow>
                )
              })}
            </Waterfall>
          )}

          {/* Per-turn Token & Latency Breakdown Strip */}
          <div className="mt-4 rounded-lg border border-border bg-muted/20 p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="font-semibold text-foreground">
                逐轮 Token 构成与耗时占比（点击跳转到该 Turn Span）
              </span>
              <span className="font-mono text-muted-foreground">
                Input {formatCompactTokens(run.totalInputTokens)} · Cache{' '}
                {formatCompactTokens(run.totalCacheReadTokens)} · Out{' '}
                {formatCompactTokens(run.totalOutputTokens)}
              </span>
            </div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {run.turns.map((turn) => {
                const turnId = `turn-${turn.turnIndex}`
                const isSelected = selectedSpanId === turnId
                const total = Math.max(1, turn.inputTokens + turn.cacheReadTokens + turn.outputTokens)
                const inPct = Math.round((turn.inputTokens / total) * 100)
                const cachePct = Math.round((turn.cacheReadTokens / total) * 100)
                const outPct = Math.max(1, 100 - inPct - cachePct)
                const errCnt = turn.toolCalls.filter(tc => tc.isError).length
                return (
                  <button
                    aria-label={`跳转到 Turn #${turn.turnIndex}（${formatDurationMs(turn.durationMs)}，${formatCompactTokens(turn.totalTokens)} tok）`}
                    className={`flex flex-col gap-1 rounded-md border px-2.5 py-1.5 text-left text-[11px] transition-colors ${
                      isSelected
                        ? 'border-info bg-info/10'
                        : 'border-border/70 bg-card hover:border-info/50'
                    }`}
                    key={turnId}
                    onClick={() => {
                      if (errorsOnly && !built.spanMap.has(turnId)) {
                        onDisableErrorsOnly()
                      }
                      onSelectSpan(turnId)
                    }}
                    type="button"
                  >
                    <div className="flex items-center justify-between gap-1 font-mono">
                      <span className="font-semibold text-foreground">
                        T#{turn.turnIndex} · {formatDurationMs(turn.durationMs)}
                      </span>
                      <span
                        className={
                          errCnt > 0 ? 'font-semibold text-destructive' : 'text-muted-foreground'
                        }
                      >
                        {formatCompactTokens(turn.totalTokens)} tok
                        {errCnt > 0 ? ` · ${errCnt}错` : ''}
                      </span>
                    </div>
                    <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <span
                        className="h-full bg-info/80"
                        style={{ width: `${inPct}%` }}
                        title={`Input ${inPct}%`}
                      />
                      <span
                        className="h-full bg-success/80"
                        style={{ width: `${cachePct}%` }}
                        title={`Cache ${cachePct}%`}
                      />
                      <span
                        className="h-full bg-warning/80"
                        style={{ width: `${outPct}%` }}
                        title={`Output ${outPct}%`}
                      />
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </ScrollArea>
    </>
  )
}
