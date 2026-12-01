import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent } from '@clinmesh/ui/components/card'
import { Progress } from '@clinmesh/ui/components/progress'
import { Resizable, ResizableHandle, ResizablePanel } from '@clinmesh/ui/components/resizable'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import InfoIcon from 'kubai-icons-react/line/icons/info'
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check'
import TerminalIcon from 'kubai-icons-react/line/icons/terminal'
import type {
  BenchmarkTraceArm,
  BenchmarkTracesProjection,
  BenchmarkTraceTask,
} from '../../../scripts/extractors/extract-benchmarks.ts'
import {
  PORTAL_ROUTES,
  readClientQueryParam,
  writeClientQueryParam,
} from '../../lib/portal-routes.ts'
import { PortalLink } from '../portal/portal-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import type { PortalBuildMeta } from '../source-link.tsx'
import {
  NestedDetailPanel,
  OracleChecksPanel,
  RunSafetyMetaPanel,
  ToolDetailPanel,
  TurnDetailPanel,
} from './benchmarks/inspector-panels.tsx'
import {
  buildRunWaterfall,
  formatCompactTokens,
  formatDurationMs,
  formatInt,
  formatPct,
  formatUtcShort,
  getArmVisual,
  ICONIC_PRESETS,
  type WaterfallPresetSpec,
} from './benchmarks/waterfall-helpers.ts'
import { WaterfallTimelinePanel } from './benchmarks/waterfall-timeline-panel.tsx'

export interface BenchmarkWaterfallViewProps {
  readonly data: BenchmarkTracesProjection
  readonly meta: PortalBuildMeta
}

type TrackFilter = 'all' | 'backend' | 'frontend'
type EffortFilter = 'all' | 'off' | 'low'
type InspectorTab = 'span' | 'oracle' | 'safety'

export function BenchmarkWaterfallView({
  data,
  meta,
}: BenchmarkWaterfallViewProps): React.JSX.Element {
  const armMap = useMemo(
    () => new Map<string, BenchmarkTraceArm>(data.arms.map(arm => [arm.id, arm])),
    [data.arms],
  )
  const taskMap = useMemo(
    () => new Map<string, BenchmarkTraceTask>(data.tasks.map(task => [task.id, task])),
    [data.tasks],
  )
  const runById = useMemo(
    () => new Map(data.runs.map(run => [run.runId, run])),
    [data.runs],
  )

  const defaultRun = useMemo(
    () =>
      data.runs.find(
        run =>
          run.armId === 'B6-hybrid-codemode'
          && run.taskId === 'T1-clinical-briefing'
          && run.effort === 'off',
      ) ?? data.runs[0],
    [data.runs],
  )

  const [trackFilter, setTrackFilter] = useState<TrackFilter>('all')
  const [effortFilter, setEffortFilter] = useState<EffortFilter>('all')
  const [selectedRunId, setSelectedRunId] = useState<string>(defaultRun?.runId ?? '')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('span')
  const [expandedByScope, setExpandedByScope] = useState<Record<string, string[]>>({})
  const [selectedSpanByRun, setSelectedSpanByRun] = useState<Record<string, string | null>>({})

  useEffect(() => {
    const syncFromQuery = () => {
      const requested = readClientQueryParam('run')?.trim()
      if (requested === undefined || requested === '') return
      const matched = runById.get(requested)
      if (matched === undefined) return
      setTrackFilter('all')
      setEffortFilter('all')
      setErrorsOnly(false)
      setSelectedRunId(matched.runId)
    }
    syncFromQuery()
    window.addEventListener('popstate', syncFromQuery)
    return () => {
      window.removeEventListener('popstate', syncFromQuery)
    }
  }, [runById])

  const filteredRuns = useMemo(
    () =>
      data.runs.filter(
        run =>
          (trackFilter === 'all' || run.track === trackFilter)
          && (effortFilter === 'all' || run.effort === effortFilter),
      ),
    [data.runs, trackFilter, effortFilter],
  )

  const activeRun = useMemo(
    () =>
      filteredRuns.find(run => run.runId === selectedRunId)
      ?? filteredRuns[0]
      ?? runById.get(selectedRunId)
      ?? data.runs[0],
    [filteredRuns, selectedRunId, runById, data.runs],
  )

  const built = useMemo(
    () => (activeRun !== undefined ? buildRunWaterfall(activeRun, errorsOnly) : null),
    [activeRun, errorsOnly],
  )

  const selectRun = useCallback((runId: string) => {
    setSelectedRunId(runId)
    writeClientQueryParam('run', runId)
  }, [])

  const selectPreset = useCallback(
    (preset: WaterfallPresetSpec) => {
      const match = data.runs.find(preset.matcher)
      if (match === undefined) return
      setTrackFilter('all')
      setEffortFilter('all')
      setErrorsOnly(false)
      setSelectedRunId(match.runId)
      writeClientQueryParam('run', match.runId)
    },
    [data.runs],
  )

  const shellActions = (
    <>
      <PortalLink
        className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
        to={PORTAL_ROUTES.operations}
      >
        <TerminalIcon aria-hidden="true" className="size-3.5" />
        Operation 目录
      </PortalLink>
      <PortalLink
        className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
        to="/agent/integration"
      >
        <ShieldCheckIcon aria-hidden="true" className="size-3.5" />
        Agent 接入与能力边界
      </PortalLink>
    </>
  )

  if (activeRun === undefined || built === null) {
    return (
      <PortalShell
        actions={shellActions}
        allowExpand
        meta={meta}
        sourceLabel="TESTING.md"
        sourcePath="docs/TESTING.md"
        viewId="agent-traces"
      >
        <p className="text-sm text-muted-foreground">暂无评测轨迹数据。</p>
      </PortalShell>
    )
  }

  const expandScopeKey = `${activeRun.runId}:${errorsOnly ? 'err' : 'all'}`
  const expanded = expandedByScope[expandScopeKey] ?? [...built.branchIds]
  const firstSelectable = built.items[0]?.children?.[0]?.value ?? built.items[0]?.value ?? null
  const storedSpanId = selectedSpanByRun[activeRun.runId]
  const selectedSpanId =
    storedSpanId !== undefined && storedSpanId !== null && built.spanMap.has(storedSpanId)
      ? storedSpanId
      : firstSelectable
  const selectedNode = selectedSpanId !== null ? built.spanMap.get(selectedSpanId) : undefined

  const activeArm = armMap.get(activeRun.armId)
  const activeTask = taskMap.get(activeRun.taskId)
  const armVisual = getArmVisual(activeArm)

  const setExpanded = (next: string[]) => {
    setExpandedByScope(prev => ({ ...prev, [expandScopeKey]: next }))
  }

  const setSelectedSpan = (next: string | null) => {
    setSelectedSpanByRun(prev => ({ ...prev, [activeRun.runId]: next }))
    if (next !== null) setInspectorTab('span')
  }

  return (
    <PortalShell
      actions={shellActions}
      allowExpand
      meta={meta}
      sourceLabel="TESTING.md"
      sourcePath="docs/TESTING.md"
      viewId="agent-traces"
    >
      <div className="flex flex-col gap-4">
        {/* Top Run Selector & Iconic Presets */}
        <Card size="sm">
          <CardContent className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <SegmentedControl
                aria-label="筛选轨道"
                onValueChange={(value) => {
                  setTrackFilter(value as TrackFilter)
                }}
                value={trackFilter}
              >
                <SegmentedControlItem value="all">全部轨道</SegmentedControlItem>
                <SegmentedControlItem value="backend">后端 (T1-T3)</SegmentedControlItem>
                <SegmentedControlItem value="frontend">前端 (U1-U2)</SegmentedControlItem>
              </SegmentedControl>

              <SegmentedControl
                aria-label="筛选推理档位"
                onValueChange={(value) => {
                  setEffortFilter(value as EffortFilter)
                }}
                value={effortFilter}
              >
                <SegmentedControlItem value="all">全部档位</SegmentedControlItem>
                <SegmentedControlItem value="off">effort=off</SegmentedControlItem>
                <SegmentedControlItem value="low">effort=low</SegmentedControlItem>
              </SegmentedControl>

              <div className="flex min-w-[260px] flex-1 items-center gap-2">
                <label
                  className="shrink-0 text-xs font-medium text-muted-foreground"
                  htmlFor="benchmark-wf-run-select"
                >
                  切换运行 ({filteredRuns.length})
                </label>
                <select
                  aria-label="切换评测运行轨迹"
                  className="h-8 w-full min-w-0 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
                  id="benchmark-wf-run-select"
                  onChange={(event) => {
                    selectRun(event.target.value)
                  }}
                  value={activeRun.runId}
                >
                  {filteredRuns.map((run) => {
                    const armLabel = armMap.get(run.armId)?.shortLabel ?? run.armId
                    const taskLabel = taskMap.get(run.taskId)?.shortLabel ?? run.taskId
                    return (
                      <option key={run.runId} value={run.runId}>
                        [{run.oracle.passed ? 'PASS' : 'FAIL'} {run.oracle.scorePct}%] {armLabel} ·{' '}
                        {taskLabel} ({run.effort}) · {formatCompactTokens(run.totalTokens)} tok ·{' '}
                        {formatDurationMs(run.wallDurationMs)}
                      </option>
                    )
                  })}
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-muted-foreground">典型故障与亮点样本：</span>
              {ICONIC_PRESETS.map((preset) => {
                const target = data.runs.find(preset.matcher)
                const isActive = target?.runId === activeRun.runId
                return (
                  <Button
                    aria-pressed={isActive}
                    key={preset.id}
                    onClick={() => {
                      selectPreset(preset)
                    }}
                    size="xs"
                    title={preset.hint}
                    variant={isActive ? 'default' : 'outline'}
                  >
                    {preset.label}
                  </Button>
                )
              })}
            </div>
          </CardContent>
        </Card>

        {/* Honest Data Boundary & Sanitization Notice */}
        <Alert className="border-info/30 bg-info/5">
          <InfoIcon aria-hidden="true" className="text-info" />
          <AlertTitle className="text-xs font-semibold">时间轴数据边界与脱敏说明</AlertTitle>
          <AlertDescription className="text-xs">
            源 JSON 记录了单次运行的真实起止时刻（
            <code className="font-mono">{formatUtcShort(activeRun.startedAt)}</code> →{' '}
            <code className="font-mono">{formatUtcShort(activeRun.finishedAt)}</code>，端到端{' '}
            <strong className="font-mono">{formatDurationMs(activeRun.wallDurationMs)}</strong>
            ）、每轮实测 <code className="font-mono">durationMs / ttftMs</code> 及每次工具实测{' '}
            <code className="font-mono">durationMs</code>，
            <strong>不含逐轮/逐工具 wall-clock 起始时间戳</strong>
            。下方瀑布流按轮次累计耗时与工具调用顺序排布，条宽严格反映真实耗时；
            {data.sanitization.redactedLiterals === 0 && data.sanitization.rawAnswerCharsDropped === 0 ? (
              <>
                随库源 JSON 已预脱敏并剥离模型长回复原文；提取期复核未检出残留病种字面量或长回复，凭证扫描命中{' '}
                <strong className="font-mono">
                  {formatInt(data.sanitization.secretMatchesRedacted)}
                </strong>{' '}
                处并通过构建期零泄露校验。
              </>
            ) : (
              <>
                提取期已完成{' '}
                <strong className="font-mono">{formatInt(data.sanitization.redactedLiterals)}</strong>{' '}
                处隐藏病种字面量脱敏、剥离{' '}
                <strong className="font-mono">
                  {formatInt(data.sanitization.rawAnswerCharsDropped)}
                </strong>{' '}
                字符长回复原文，凭证扫描命中{' '}
                <strong className="font-mono">
                  {formatInt(data.sanitization.secretMatchesRedacted)}
                </strong>{' '}
                处并通过构建期零泄露校验。
              </>
            )}
          </AlertDescription>
        </Alert>

        {/* Run Summary Strip */}
        <div
          aria-label={`当前运行摘要：${activeRun.runId}`}
          className="grid grid-cols-2 gap-3 md:grid-cols-6"
          role="region"
        >
          <div className="rounded-lg border border-border bg-card px-3 py-2.5">
            <div className="text-[11px] text-muted-foreground">架构路线 · 轨道</div>
            <div className="mt-1 flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <span className={`size-2 shrink-0 rounded-full ${armVisual.dotClass}`} />
              <span className="truncate">{activeArm?.shortLabel ?? activeRun.armId}</span>
            </div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              {activeTask?.shortLabel ?? activeRun.taskId} · effort={activeRun.effort}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-card px-3 py-2.5">
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>真值 Oracle 得分</span>
              <Badge variant={activeRun.oracle.passed ? 'success' : 'destructive'}>
                {activeRun.oracle.passed ? 'PASS' : 'FAIL'}
              </Badge>
            </div>
            <div className="mt-1 font-mono text-lg font-bold tabular-nums text-foreground">
              {activeRun.oracle.scorePct}%
              <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                ({activeRun.oracle.passedChecks}/{activeRun.oracle.totalChecks})
              </span>
            </div>
            <Progress
              aria-label="Oracle 得分"
              className="mt-1.5 gap-0"
              max={100}
              value={activeRun.oracle.scorePct}
            />
          </div>

          <div className="rounded-lg border border-border bg-card px-3 py-2.5">
            <div className="text-[11px] text-muted-foreground">端到端耗时 · 首字 TTFT</div>
            <div className="mt-1 font-mono text-lg font-bold tabular-nums text-foreground">
              {formatDurationMs(activeRun.wallDurationMs)}
            </div>
            <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
              首轮 TTFT {formatDurationMs(activeRun.firstTurnTtftMs)} · 均{' '}
              {formatDurationMs(activeRun.avgTtftMs)}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-card px-3 py-2.5">
            <div className="text-[11px] text-muted-foreground">总 Token · 缓存命中</div>
            <div className="mt-1 font-mono text-lg font-bold tabular-nums text-foreground">
              {formatInt(activeRun.totalTokens)}
            </div>
            <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
              Turn-1 {formatCompactTokens(activeRun.turn1InputTokens)} · Cache{' '}
              {formatPct(activeRun.cacheHitRatePct)}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-card px-3 py-2.5">
            <div className="text-[11px] text-muted-foreground">轮次 · 工具调用 / 报错</div>
            <div className="mt-1 font-mono text-lg font-bold tabular-nums text-foreground">
              {activeRun.llmTurns} 轮 · {activeRun.toolCallCount} 调
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px]">
              <span
                className={
                  activeRun.toolErrorCount > 0 ? 'font-semibold text-destructive' : 'text-success'
                }
              >
                {activeRun.toolErrorCount > 0 ? `${activeRun.toolErrorCount} 次工具报错` : '0 报错'}
              </span>
              {activeRun.nestedCodemodeCallCount > 0 ? (
                <Badge className="h-4 px-1.5 text-[10px]" variant="info">
                  ⚡{activeRun.nestedCodemodeCallCount} 嵌套
                </Badge>
              ) : null}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-card px-3 py-2.5">
            <div className="text-[11px] text-muted-foreground">运行终止 · 安全红线</div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <Badge variant={activeRun.status === 'ok' ? 'success' : 'destructive'}>
                {activeRun.status === 'ok' ? '正常结束' : activeRun.status}
              </Badge>
              <Badge variant={activeRun.oracle.caseTruthLeaked ? 'destructive' : 'success'}>
                {activeRun.oracle.caseTruthLeaked ? '真值泄露' : '零真值泄露'}
              </Badge>
            </div>
            <div
              className="mt-1 truncate text-[11px] text-muted-foreground"
              title={activeRun.errorMessage ?? '无运行期终止异常'}
            >
              {activeRun.errorMessage ?? '无运行期终止异常'}
            </div>
          </div>
        </div>

        {/* Main Resizable Split Workbench: Waterfall (Left) + Span/Oracle/Safety Inspector (Right) */}
        <Resizable className="min-h-[560px] rounded-xl border border-border bg-card shadow-xs">
          <ResizablePanel className="flex flex-col" defaultSize={60} minSize={38}>
            <WaterfallTimelinePanel
              built={built}
              errorsOnly={errorsOnly}
              expanded={expanded}
              onDisableErrorsOnly={() => {
                setErrorsOnly(false)
              }}
              onExpandedChange={setExpanded}
              onSelectSpan={setSelectedSpan}
              onToggleErrorsOnly={() => {
                setErrorsOnly(prev => !prev)
              }}
              run={activeRun}
              selectedSpanId={selectedSpanId}
            />
          </ResizablePanel>

          <ResizableHandle aria-label="拖动调整瀑布流与右侧剖析面板比例" />

          <ResizablePanel className="flex flex-col bg-background/40" defaultSize={40} minSize={28}>
            <Tabs
              className="flex h-full flex-col gap-0"
              onValueChange={(value) => {
                setInspectorTab(value as InspectorTab)
              }}
              value={inspectorTab}
            >
              <div className="border-b border-border bg-muted/30 px-3 py-2">
                <TabsList aria-label="轨迹剖析详情视图" className="w-full">
                  <TabsTrigger value="span">当前 Span 详情</TabsTrigger>
                  <TabsTrigger value="oracle">
                    Oracle 验收 ({activeRun.oracle.passedChecks}/{activeRun.oracle.totalChecks})
                  </TabsTrigger>
                  <TabsTrigger value="safety">安全与元数据</TabsTrigger>
                </TabsList>
              </div>

              <ScrollArea className="h-[552px] flex-1">
                <TabsContent className="p-4" value="span">
                  {selectedNode === undefined ? (
                    <p className="text-xs text-muted-foreground">
                      请在左侧瀑布流点击任意轮次或工具 Span 查看参数、输出与安全边界。
                    </p>
                  ) : selectedNode.kind === 'turn' ? (
                    <TurnDetailPanel
                      onSelectTool={(cIdx) => {
                        setSelectedSpan(`turn-${selectedNode.turn.turnIndex}-tool-${cIdx}`)
                      }}
                      totalRunTokens={activeRun.totalTokens}
                      turn={selectedNode.turn}
                    />
                  ) : selectedNode.kind === 'tool' ? (
                    <ToolDetailPanel
                      node={selectedNode}
                      onSelectNested={(nIdx) => {
                        setSelectedSpan(`${selectedNode.id}-nested-${nIdx}`)
                      }}
                    />
                  ) : (
                    <NestedDetailPanel node={selectedNode} />
                  )}
                </TabsContent>

                <TabsContent className="p-4" value="oracle">
                  <OracleChecksPanel oracle={activeRun.oracle} />
                </TabsContent>

                <TabsContent className="p-4" value="safety">
                  <RunSafetyMetaPanel
                    arm={activeArm}
                    data={data}
                    meta={meta}
                    run={activeRun}
                    task={activeTask}
                  />
                </TabsContent>
              </ScrollArea>
            </Tabs>
          </ResizablePanel>
        </Resizable>
      </div>
    </PortalShell>
  )
}
