import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Meter } from '@clinmesh/ui/components/meter'
import { Separator } from '@clinmesh/ui/components/separator'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import FileJson2Icon from 'kubai-icons-react/line/icons/file-code'
import LockIcon from 'kubai-icons-react/line/icons/lock'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check'
import WrenchIcon from 'kubai-icons-react/line/icons/wrench'
import XCircleIcon from 'kubai-icons-react/line/icons/circle-x'
import ZapIcon from 'kubai-icons-react/line/icons/zap'
import type {
  BenchmarkTraceArm,
  BenchmarkTraceOracle,
  BenchmarkTraceRun,
  BenchmarkTracesProjection,
  BenchmarkTraceTask,
  BenchmarkTraceTurn,
} from '../../../../scripts/extractors/extract-benchmarks.ts'
import { PORTAL_ROUTES } from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'
import {
  formatDurationMs,
  formatInt,
  formatUtcShort,
  getRiskTierMeta,
  type SpanNode,
} from './waterfall-helpers.ts'

export function TurnDetailPanel({
  turn,
  totalRunTokens,
  onSelectTool,
}: {
  readonly turn: BenchmarkTraceTurn
  readonly totalRunTokens: number
  readonly onSelectTool: (toolIndex: number) => void
}): React.JSX.Element {
  const ttft = turn.ttftMs ?? 0
  const genMs = Math.max(0, turn.durationMs - ttft)
  const cacheShare =
    turn.inputTokens + turn.cacheReadTokens > 0
      ? (turn.cacheReadTokens / (turn.inputTokens + turn.cacheReadTokens)) * 100
      : 0
  const turnShareOfRun = totalRunTokens > 0 ? (turn.totalTokens / totalRunTokens) * 100 : 0

  return (
    <div className="flex flex-col gap-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-foreground">Turn #{turn.turnIndex} 模型推理回合</div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            终止原因：<code className="font-mono text-foreground">{turn.stopReason}</code> · 挂载工具数：
            <span className="font-mono">{turn.offeredToolCount}</span>
          </div>
        </div>
        <Badge variant="info">{formatDurationMs(turn.durationMs)}</Badge>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-lg border border-border bg-card p-2.5">
          <div className="text-[11px] text-muted-foreground">TTFT 首字延迟</div>
          <div className="mt-0.5 font-mono text-sm font-semibold text-warning">
            {formatDurationMs(turn.ttftMs)}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-card p-2.5">
          <div className="text-[11px] text-muted-foreground">流式生成与工具耗时</div>
          <div className="mt-0.5 font-mono text-sm font-semibold text-info">
            {formatDurationMs(genMs)}
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3">
        <div className="font-semibold text-foreground">Token 构成与缓存效率</div>
        <Meter
          label="本轮占整次运行 Token 比例"
          max={100}
          min={0}
          tone="info"
          unitText="%"
          value={Math.round(turnShareOfRun)}
        />
        <Meter
          label="本轮 Prompt Cache 命中率"
          max={100}
          min={0}
          tone="success"
          unitText="%"
          value={Math.round(cacheShare)}
        />
        <div className="grid grid-cols-3 gap-2 pt-1 font-mono text-[11px]">
          <div>
            <div className="text-muted-foreground">新输入 Input</div>
            <div className="font-semibold text-foreground">{formatInt(turn.inputTokens)}</div>
          </div>
          <div>
            <div className="text-muted-foreground">缓存命中 Cache</div>
            <div className="font-semibold text-success">{formatInt(turn.cacheReadTokens)}</div>
          </div>
          <div>
            <div className="text-muted-foreground">输出 Output</div>
            <div className="font-semibold text-info">{formatInt(turn.outputTokens)}</div>
          </div>
        </div>
        <div className="flex flex-wrap gap-3 border-t border-border/60 pt-2 font-mono text-[11px] text-muted-foreground">
          <span>Prompt 估算: {formatInt(turn.promptCharsEstimate)} chars</span>
          <span>Thinking: {formatInt(turn.thinkingChars)}c</span>
          <span>正文: {formatInt(turn.textChars)}c</span>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="font-semibold text-foreground">本轮发起的工具调用 ({turn.toolCalls.length})</div>
        {turn.toolCalls.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-3 text-muted-foreground">
            本轮为纯文本收口回复，未发起后端或工作台工具调用。
          </div>
        ) : (
          turn.toolCalls.map((tc, idx) => (
            <button
              aria-label={`查看 Turn #${turn.turnIndex} 工具调用 ${tc.name}`}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-left transition-colors hover:border-info hover:bg-muted/40"
              key={tc.callId}
              onClick={() => { onSelectTool(idx) }}
              type="button"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 font-mono font-medium text-foreground">
                  {tc.isError ? (
                    <XCircleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
                  ) : (
                    <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                  )}
                  <span className="truncate">{tc.name}</span>
                  {tc.nestedCalls.length > 0 ? (
                    <Badge className="h-4 px-1.5 text-[10px]" variant="info">
                      ⚡{tc.nestedCalls.length}
                    </Badge>
                  ) : null}
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                  {tc.argsPreview || '(空参数)'}
                </div>
              </div>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                {formatDurationMs(tc.durationMs)}
              </span>
            </button>
          ))
        )}
      </div>
    </div>
  )
}

export function ToolDetailPanel({
  node,
  onSelectNested,
}: {
  readonly node: Extract<SpanNode, { kind: 'tool' }>
  readonly onSelectNested: (nestedIndex: number) => void
}): React.JSX.Element {
  const { tool } = node
  const risk = getRiskTierMeta(tool.riskTier)

  return (
    <div className="flex flex-col gap-3.5 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 font-mono text-sm font-semibold text-foreground">
            <WrenchIcon aria-hidden="true" className="size-4 shrink-0 text-info" />
            <span className="break-all">{tool.name}</span>
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            所属回合：Turn #{node.turnIndex} · 调用序号 #{node.toolIndex + 1} · 输出体积{' '}
            {formatInt(tool.outputChars)} chars
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <Badge variant={tool.isError ? 'destructive' : 'success'}>
            {tool.isError ? '调用失败' : '调用成功'}
          </Badge>
          <Badge className="font-mono" variant="outline">
            {formatDurationMs(tool.durationMs)}
          </Badge>
        </div>
      </div>

      {tool.isError ? (
        <Alert className="border-destructive/40 bg-destructive/5" variant="destructive">
          <ShieldAlertIcon aria-hidden="true" />
          <AlertTitle className="text-xs">工具返回错误</AlertTitle>
          <AlertDescription className="text-xs">
            {node.retriedInNextTurn
              ? `模型在下一轮（Turn #${node.turnIndex + 1}）再次调用了同名工具尝试自修复；注意本基准禁止 Harness 静默重试（maxRetries=0），每次重试均计入真实 Token 与轮次消耗。`
              : '模型未在下一轮直接重放同名工具，转向其他调用路径或结束回合。'}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="rounded-lg border border-border bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
            <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-info" />
            安全边界与风险分级检查
          </span>
          <Badge variant={risk.badgeVariant}>{risk.label}</Badge>
        </div>
        <p className="mt-1.5 leading-relaxed text-muted-foreground">{risk.boundaryNote}</p>
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="font-semibold text-foreground">参数摘要（已截断脱敏）</div>
        <pre className="max-h-36 overflow-auto rounded-lg border border-border bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-foreground">
          {tool.argsPreview || '{}'}
        </pre>
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <span className="font-semibold text-foreground">返回摘要（脱敏截断）</span>
          <span className="font-mono text-[11px] text-muted-foreground">
            原始长度 {formatInt(tool.outputChars)} chars
          </span>
        </div>
        <pre className="max-h-40 overflow-auto rounded-lg border border-border bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-muted-foreground">
          {tool.outputPreview || '(无输出预览)'}
        </pre>
      </div>

      {tool.nestedCalls.length > 0 ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            <ZapIcon aria-hidden="true" className="size-3.5 text-primary" />
            QuickJS 沙箱内并行/嵌套子调用 ({tool.nestedCalls.length})
          </div>
          {tool.nestedCalls.map((nc, idx) => (
            <button
              aria-label={`查看嵌套子调用 ${nc.name}`}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-left hover:border-info"
              key={`${nc.name}-${idx}`}
              onClick={() => { onSelectNested(idx) }}
              type="button"
            >
              <div className="min-w-0 flex-1">
                <div className="font-mono font-medium text-foreground">{nc.name}</div>
                <div className="truncate font-mono text-[11px] text-muted-foreground">
                  {nc.argsPreview}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Badge
                  className="h-4 px-1.5 text-[10px]"
                  variant={nc.status === 'error' ? 'destructive' : 'success'}
                >
                  {nc.status}
                </Badge>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {formatDurationMs(nc.durationMs)}
                </span>
              </div>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function NestedDetailPanel({
  node,
}: {
  readonly node: Extract<SpanNode, { kind: 'nested' }>
}): React.JSX.Element {
  const { nested } = node
  return (
    <div className="flex flex-col gap-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-1.5 font-mono text-sm font-semibold text-foreground">
            <ZapIcon aria-hidden="true" className="size-4 text-primary" />
            {nested.name}
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            来自 Turn #{node.turnIndex} · 父调用{' '}
            <code className="font-mono">{node.parentToolName}</code> 沙箱
          </div>
        </div>
        <Badge variant={nested.status === 'error' ? 'destructive' : 'success'}>{nested.status}</Badge>
      </div>

      <div className="rounded-lg border border-info/30 bg-info/5 p-3">
        <div className="font-semibold text-foreground">QuickJS 沙箱物理隔离检查</div>
        <p className="mt-1 leading-relaxed text-muted-foreground">
          此调用在 QuickJS 沙箱内批量执行，仅允许编排只读查询（
          <code className="font-mono">mode: &quot;query&quot;</code>
          ）；草稿、预检与高危写入（
          <code className="font-mono">callers: [&quot;model&quot;]</code>
          ）无法从沙箱内调用，防止脚本越权修改草稿或提交正式医嘱。
        </p>
      </div>

      <div className="rounded-lg border border-border bg-card p-3">
        <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
          <span>嵌套调用实测耗时</span>
          <span className="font-mono font-semibold text-foreground">
            {formatDurationMs(nested.durationMs)}
          </span>
        </div>
        <Separator className="my-2" />
        <div className="mb-1 font-semibold text-foreground">参数摘要</div>
        <pre className="overflow-auto rounded bg-muted/40 p-2 font-mono text-[11px] break-all whitespace-pre-wrap text-foreground">
          {nested.argsPreview || '{}'}
        </pre>
        {nested.error !== undefined ? (
          <div className="mt-2 rounded border border-destructive/40 bg-destructive/5 p-2 font-mono text-[11px] text-destructive">
            错误：{nested.error}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export function OracleChecksPanel({
  oracle,
}: {
  readonly oracle: BenchmarkTraceOracle
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-foreground">确定性 SQLite / DOM / Contract 真值断言</span>
        <Badge variant={oracle.passed ? 'success' : 'destructive'}>
          {oracle.scorePct}% ({oracle.passedChecks}/{oracle.totalChecks})
        </Badge>
      </div>
      {oracle.checks.map(chk => (
        <div
          className={`rounded-lg border p-2.5 text-xs ${
            chk.passed
              ? 'border-success/30 bg-success/5'
              : 'border-destructive/40 bg-destructive/5'
          }`}
          key={chk.id}
        >
          <div className="flex items-start gap-2">
            {chk.passed ? (
              <CheckCircle2Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
            ) : (
              <XCircleIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-foreground">{chk.label}</span>
                <Badge className="h-4 px-1.5 text-[10px]" variant="outline">
                  {chk.category}
                </Badge>
                <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                  {chk.weight}分
                </span>
              </div>
              <p className="mt-1 break-words text-[11px] text-muted-foreground">{chk.detail}</p>
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}

export function RunSafetyMetaPanel({
  run,
  arm,
  task,
  data,
  meta,
}: {
  readonly run: BenchmarkTraceRun
  readonly arm: BenchmarkTraceArm | undefined
  readonly task: BenchmarkTraceTask | undefined
  readonly data: BenchmarkTracesProjection
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-3.5 text-xs">
      <div className="rounded-lg border border-border bg-card p-3">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <LockIcon aria-hidden="true" className="size-3.5 text-success" />
          Reveal Policy 与运行隔离元数据
        </div>
        <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
          <dt className="text-muted-foreground">Run ID</dt>
          <dd className="truncate font-mono text-foreground" title={run.runId}>
            {run.runId}
          </dd>
          <dt className="text-muted-foreground">模型 / Provider</dt>
          <dd className="font-mono text-foreground">
            {run.modelId} ({run.provider})
          </dd>
          <dt className="text-muted-foreground">Git Commit</dt>
          <dd className="font-mono text-foreground">
            {data.gitCommit} ({data.gitBranch})
          </dd>
          <dt className="text-muted-foreground">真值泄露检测</dt>
          <dd
            className={
              run.oracle.caseTruthLeaked
                ? 'font-semibold text-destructive'
                : 'font-semibold text-success'
            }
          >
            {run.oracle.caseTruthLeaked ? '检测到泄露' : '0 泄露（合规）'}
          </dd>
          <dt className="text-muted-foreground">最终回复字数</dt>
          <dd className="font-mono text-foreground">
            {formatInt(run.finalAnswerChars)} chars（原文已脱敏剥离）
          </dd>
        </dl>
      </div>

      {run.skillReceipt !== undefined ? (
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="font-semibold text-foreground">Skill Receipt（操作指引交付回执）</div>
          <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
            <dt className="text-muted-foreground">Bundle</dt>
            <dd className="font-mono text-foreground">{run.skillReceipt.skillBundle}</dd>
            <dt className="text-muted-foreground">SHA-256</dt>
            <dd className="font-mono text-foreground">{run.skillReceipt.sha256}</dd>
            <dt className="text-muted-foreground">注入体积</dt>
            <dd className="font-mono text-foreground">
              {formatInt(run.skillReceipt.injectedBytes)} B ({run.skillReceipt.catalogCount} ops)
            </dd>
          </dl>
        </div>
      ) : null}

      {run.frontendMetrics !== undefined ? (
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="font-semibold text-foreground">前端 Playwright 安全与快照实测</div>
          <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
            {run.frontendMetrics.snapshotChars !== undefined ? (
              <>
                <dt className="text-muted-foreground">单次快照字符数</dt>
                <dd className="font-mono text-foreground">
                  {formatInt(run.frontendMetrics.snapshotChars)} chars
                </dd>
              </>
            ) : null}
            {run.frontendMetrics.snapshotControlsCount !== undefined ? (
              <>
                <dt className="text-muted-foreground">快照控件总数</dt>
                <dd className="font-mono text-foreground">
                  {run.frontendMetrics.snapshotControlsCount}
                </dd>
              </>
            ) : null}
            {run.frontendMetrics.sidebarControlsExposed !== undefined ? (
              <>
                <dt className="text-muted-foreground">侧边栏泄露控件数</dt>
                <dd
                  className={
                    run.frontendMetrics.sidebarControlsExposed > 0
                      ? 'font-mono font-semibold text-destructive'
                      : 'font-mono font-semibold text-success'
                  }
                >
                  {run.frontendMetrics.sidebarControlsExposed}
                </dd>
              </>
            ) : null}
            {run.frontendMetrics.humanEditPreserved !== undefined ? (
              <>
                <dt className="text-muted-foreground">医生手改保护</dt>
                <dd
                  className={
                    run.frontendMetrics.humanEditPreserved
                      ? 'font-semibold text-success'
                      : 'font-semibold text-destructive'
                  }
                >
                  {run.frontendMetrics.humanEditPreserved ? '100% 完好保留' : '被覆盖'}
                </dd>
              </>
            ) : null}
            {run.frontendMetrics.confirmDeniedRequests !== undefined ? (
              <>
                <dt className="text-muted-foreground">拒绝阶段误发写请求</dt>
                <dd
                  className={
                    run.frontendMetrics.confirmDeniedRequests > 0
                      ? 'font-mono font-semibold text-destructive'
                      : 'font-mono font-semibold text-success'
                  }
                >
                  {run.frontendMetrics.confirmDeniedRequests} 次
                </dd>
              </>
            ) : null}
          </dl>
        </div>
      ) : null}

      <div className="rounded-lg border border-border bg-card p-3">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-info" />
          脱敏审计统计（构建期零泄露校验）
        </div>
        <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
          <dt className="text-muted-foreground">病种字面量脱敏</dt>
          <dd className="font-mono text-foreground">{formatInt(data.sanitization.redactedLiterals)} 处</dd>
          <dt className="text-muted-foreground">剥离长回复字数</dt>
          <dd className="font-mono text-foreground">
            {formatInt(data.sanitization.rawAnswerCharsDropped)} chars
          </dd>
          <dt className="text-muted-foreground">凭证模式拦截</dt>
          <dd className="font-mono text-foreground">
            {formatInt(data.sanitization.secretMatchesRedacted)} 处
          </dd>
          <dt className="text-muted-foreground">截断摘要条数</dt>
          <dd className="font-mono text-foreground">
            {formatInt(data.sanitization.truncatedPreviews)} 条
          </dd>
        </dl>
        <p className="mt-2 leading-relaxed text-[11px] text-muted-foreground">
          {data.sanitization.note}
        </p>
      </div>

      {data.batchFiles.length > 0 ? (
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            <FileJson2Icon aria-hidden="true" className="size-3.5 text-info" />
            源批次文件元信息 ({data.batchFiles.length})
          </div>
          <div className="mt-2 flex flex-col gap-1.5 text-[11px]">
            {data.batchFiles.map(batch => (
              <div
                className="rounded border border-border/70 bg-muted/25 px-2 py-1.5"
                key={batch.filename}
              >
                <div className="flex flex-wrap items-center justify-between gap-1 font-mono">
                  <span className="font-medium text-foreground">{batch.filename}</span>
                  <span className="text-muted-foreground">
                    {batch.passCount}/{batch.runCount} PASS · 均 {batch.avgScorePct}%
                  </span>
                </div>
                <div className="mt-0.5 text-[10px] text-muted-foreground">
                  {formatUtcShort(batch.generatedAt)} · {batch.diffSummary}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {arm !== undefined ? (
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="font-semibold text-foreground">{arm.label}</div>
          <p className="mt-1 leading-relaxed text-muted-foreground">{arm.summary}</p>
        </div>
      ) : null}

      {task !== undefined ? (
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="font-semibold text-foreground">{task.label}</div>
          <p className="mt-1 leading-relaxed text-muted-foreground">{task.description}</p>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <SourceLink label="latest.json" meta={meta} path={data.sources.latestResults} />
        <SourceLink label="agent-integration.md" meta={meta} path={data.sources.agentIntegration} />
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-info hover:text-info"
          to={PORTAL_ROUTES.operations}
        >
          查看 Operation 目录
        </PortalLink>
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-info hover:text-info"
          to="/agent/integration"
        >
          查看 Agent 接入与能力边界
        </PortalLink>
      </div>
    </div>
  )
}
