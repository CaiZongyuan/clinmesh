import {
  previsitMonitorContextResponseSchema,
  previsitMonitorSessionDetailSchema,
  type PrevisitMonitorTokenUsage,
  type PrevisitMonitorTurn,
} from '@clinmesh/contracts/previsit-monitor'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { ContextInspectorOverlay } from '../../features/assistant/index.ts'
import { apiGet } from '../api-client.ts'
import { formatPrevisitMonitorStatus } from './chat-session-list.tsx'

const NOT_CAPTURED_ZH = '未采集'
const NOT_CAPTURED_EN = 'Not captured'

function formatDuration(durationMs: number | null, zh: boolean): string {
  if (durationMs === null) return zh ? NOT_CAPTURED_ZH : NOT_CAPTURED_EN
  const safe = Math.max(0, Math.round(durationMs))
  if (safe < 1000) return `${safe}ms`
  return `${(safe / 1000).toFixed(1)}s`
}

function formatUsage(usage: PrevisitMonitorTokenUsage, zh: boolean): string {
  if (!usage.captured) return zh ? NOT_CAPTURED_ZH : NOT_CAPTURED_EN
  const missing = zh ? NOT_CAPTURED_ZH : NOT_CAPTURED_EN
  const inputLabel = usage.inputTokens !== null ? String(usage.inputTokens) : missing
  const outputLabel = usage.outputTokens !== null ? String(usage.outputTokens) : missing
  const totalLabel = usage.totalTokens !== null ? String(usage.totalTokens) : missing
  return zh
    ? `输入 ${inputLabel} / 输出 ${outputLabel} / 总计 ${totalLabel}`
    : `In ${inputLabel} / Out ${outputLabel} / Total ${totalLabel}`
}

function TurnDiagnostics({
  turn,
  zh,
  inInspector = false,
}: {
  turn: PrevisitMonitorTurn
  zh: boolean
  inInspector?: boolean
}): React.JSX.Element {
  const missing = zh ? NOT_CAPTURED_ZH : NOT_CAPTURED_EN
  const rows: ReadonlyArray<{ label: string; value: string }> = [
    {
      label: zh ? '调用耗时' : 'Latency',
      value: formatDuration(turn.durationMs, zh),
    },
    {
      label: zh ? 'Token 用量' : 'Token usage',
      value: formatUsage(turn.usage, zh),
    },
    {
      label: 'Skills',
      value: turn.skills === null
        ? missing
        : turn.skills.length > 0
          ? turn.skills.join(' · ')
          : (zh ? '无' : 'None'),
    },
    {
      label: zh ? '调用工具' : 'Tools used',
      value: turn.toolsUsed === null
        ? missing
        : turn.toolsUsed.length > 0
          ? turn.toolsUsed.join(' · ')
          : (zh ? '无' : 'None'),
    },
    ...(turn.fallbackReason
      ? [{ label: zh ? '降级 / 回退原因' : 'Fallback reason', value: turn.fallbackReason }]
      : []),
    ...(turn.rejectionReasons.length > 0
      ? [{ label: zh ? '拦截原因' : 'Rejections', value: turn.rejectionReasons.join(' · ') }]
      : []),
    ...(inInspector
      ? [{ label: zh ? '患者看到回复' : 'Reply shown', value: turn.assistantReply }]
      : []),
  ]

  return (
    <details
      className="my-1 w-full rounded-lg border bg-muted/30 px-3 py-2 text-xs"
      data-testid="previsit-turn-trace"
      open={inInspector}
    >
      <summary className="cursor-pointer font-medium">
        {zh ? '本轮监控与诊断明细' : 'Turn monitoring details'}
      </summary>
      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 leading-relaxed">
        {rows.map(row => (
          <div className="contents" key={row.label}>
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className="wrap-anywhere">{row.value}</dd>
          </div>
        ))}
      </dl>

      <div className="mt-3 border-t pt-2">
        <h4 className="font-medium text-foreground">
          {zh ? '工具结果摘要' : 'Tool result summaries'}
        </h4>
        {turn.toolResults === null ? (
          <p className="mt-1 text-muted-foreground">{missing}</p>
        ) : turn.toolResults.length === 0 ? (
          <p className="mt-1 text-muted-foreground">{zh ? '无工具调用' : 'No tool calls'}</p>
        ) : (
          <ul className="mt-1 space-y-1" data-testid="previsit-tool-results">
            {turn.toolResults.map((result, idx) => (
              <li className="flex flex-wrap items-baseline gap-2" key={`${result.toolName}-${idx}`}>
                <Badge className="font-mono text-[0.6875rem]" variant={result.ok ? 'secondary' : 'destructive'}>
                  {result.toolName}
                </Badge>
                <span className="wrap-anywhere text-muted-foreground">{result.summary}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {turn.factChanges.length > 0 ? (
        <section className="mt-3 border-t pt-2" data-testid="previsit-facts">
          <h4 className="font-medium text-foreground">
            {zh ? '本轮事实变化' : 'Fact changes'}
          </h4>
          <ul className="divide-y">
            {turn.factChanges.map(fact => (
              <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1 py-1.5" key={`${fact.factId}-${fact.version}`}>
                <Badge variant={fact.status === 'absent' ? 'outline' : 'secondary'}>
                  {fact.status}
                </Badge>
                <span>{fact.conceptName ?? fact.concept} · v{fact.version}</span>
                {fact.time ? <span className="text-muted-foreground">{fact.time}</span> : null}
                {fact.quote ? (
                  <span className="w-full wrap-anywhere text-muted-foreground">
                    「{fact.quote}」
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </details>
  )
}

export function PrevisitChat({
  id,
  scope,
  zh,
}: {
  id: string
  scope: string
  zh: boolean
}): React.JSX.Element {
  const [inspectCallId, setInspectCallId] = useState<string | null>(null)
  const basePath = `/api/his/v1/previsit/monitor/sessions/${encodeURIComponent(id)}`
  const queryKey = ['previsit-monitor-detail', scope, id] as const

  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiGet(basePath, previsitMonitorSessionDetailSchema, signal),
    refetchInterval: 4000,
    gcTime: 0,
    retry: false,
  })

  if (query.isError) {
    return (
      <p className="p-6 text-sm text-destructive" data-testid="previsit-chat-error" role="alert">
        {zh ? '预问诊监控会话不可用或无权访问' : 'Previsit monitor session unavailable or forbidden'}
      </p>
    )
  }

  const detail = query.data
  if (!detail) {
    return (
      <p className="p-6 text-sm text-muted-foreground">
        {zh ? '正在加载预问诊只读记录…' : 'Loading read-only previsit session…'}
      </p>
    )
  }

  const missing = zh ? NOT_CAPTURED_ZH : NOT_CAPTURED_EN
  const hasUncapturedUsage = !detail.totalUsage.captured || detail.totalDurationMs === null

  return (
    <section
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      data-agent-hidden="true"
      data-testid="previsit-chat-viewer"
    >
      <div className="flex flex-wrap items-center gap-2 border-b bg-card px-4 py-2 text-xs text-muted-foreground">
        <strong className="truncate text-foreground">{detail.session.title}</strong>
        <Badge variant="secondary">
          {formatPrevisitMonitorStatus(detail.session.status, zh)}
        </Badge>
        <Badge variant="outline">{zh ? '只读' : 'Read only'}</Badge>
        {detail.session.kind === 'trial' && detail.session.slotNumber !== null ? (
          <Badge variant="outline">
            {zh ? `试诊槽位 #${detail.session.slotNumber}` : `Trial slot #${detail.session.slotNumber}`}
          </Badge>
        ) : null}
        <span className="tabular-nums">
          {zh ? '耗时：' : 'Latency: '}{formatDuration(detail.totalDurationMs, zh)}
        </span>
        <span className="tabular-nums">
          {zh ? '用量：' : 'Usage: '}{formatUsage(detail.totalUsage, zh)}
        </span>
        {detail.calls.length > 0 ? (
          <Button
            className="ml-auto"
            data-testid="previsit-open-context-btn"
            onClick={() => setInspectCallId('')}
            size="sm"
            type="button"
            variant="outline"
          >
            {zh ? '上下文窗口' : 'Context window'}
          </Button>
        ) : null}
      </div>

      <div className="cm-assistant-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-3xl flex-col gap-5 p-5 text-sm leading-relaxed wrap-anywhere">
          <section
            className="rounded-lg border bg-muted/20 p-3 text-xs"
            data-testid="previsit-authorized-context"
          >
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold text-foreground">
                {zh ? '授权上下文' : 'Authorized context'}
              </h3>
              <Badge variant="outline">
                {detail.authorizedContext.captured
                  ? (zh ? '已记录' : 'Captured')
                  : missing}
              </Badge>
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              <dt className="text-muted-foreground">{zh ? '挂号 / 会话范围' : 'Registration'}</dt>
              <dd>{detail.authorizedContext.registrationSummary ?? missing}</dd>
              <dt className="text-muted-foreground">{zh ? '授权记录数' : 'Authorized records'}</dt>
              <dd>
                {detail.authorizedContext.authorizedRecordCount !== null
                  ? String(detail.authorizedContext.authorizedRecordCount)
                  : missing}
              </dd>
              {detail.authorizedContext.authorizedRecordLabels.length > 0 ? (
                <>
                  <dt className="text-muted-foreground">{zh ? '记录摘要' : 'Record labels'}</dt>
                  <dd>{detail.authorizedContext.authorizedRecordLabels.join('、')}</dd>
                </>
              ) : null}
              {detail.authorizedContext.attachmentSummaries.length > 0 ? (
                <>
                  <dt className="text-muted-foreground">{zh ? '附件元数据' : 'Attachments'}</dt>
                  <dd>
                    {detail.authorizedContext.attachmentSummaries
                      .map(att => `${att.mediaType} · ${att.status} · ${att.sizeBytes}B`)
                      .join('；')}
                  </dd>
                </>
              ) : null}
            </dl>
            {detail.authorizedContext.note ? (
              <p className="mt-1.5 text-muted-foreground">{detail.authorizedContext.note}</p>
            ) : null}
          </section>

          {detail.turns.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {zh ? '该会话暂无已确认问答（未采集逐轮记录）。' : 'No confirmed Q&A turns recorded.'}
            </p>
          ) : (
            detail.turns.map(turn => (
              <article className="flex flex-col items-start gap-2" data-testid="previsit-turn-item" key={turn.callId ?? turn.turnIndex}>
                <p className="max-w-[85%] self-end rounded-xl bg-muted px-4 py-2 whitespace-pre-wrap">
                  {turn.patientText}
                </p>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant={turn.mode === 'model' ? 'secondary' : 'outline'}>
                    {turn.mode === 'model' ? 'AI' : (zh ? '规则' : 'Rules')}
                  </Badge>
                  <span>
                    {turn.provider || turn.model
                      ? `${turn.provider ?? missing} / ${turn.model ?? missing}`
                      : missing}
                  </span>
                  <span className="tabular-nums">{formatDuration(turn.durationMs, zh)}</span>
                  <span className="tabular-nums">{formatUsage(turn.usage, zh)}</span>
                  {turn.fallbackReason ? (
                    <Badge variant="destructive">
                      {zh ? `降级：${turn.fallbackReason}` : `Fallback: ${turn.fallbackReason}`}
                    </Badge>
                  ) : null}
                  {turn.callId ? (
                    <Button
                      onClick={() => setInspectCallId(turn.callId)}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      {zh ? '查看上下文' : 'Inspect context'}
                    </Button>
                  ) : (
                    <span>{zh ? '上下文未采集' : 'Context not captured'}</span>
                  )}
                </div>
                <p className="whitespace-pre-wrap">{turn.assistantReply}</p>
                {turn.guides.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {turn.guides.map((guide, i) => (
                      <Badge key={i} variant="outline">{guide}</Badge>
                    ))}
                  </div>
                ) : null}
                <TurnDiagnostics turn={turn} zh={zh} />
              </article>
            ))
          )}

          {detail.supplements.length > 0 ? (
            <section className="border-t pt-3 text-xs" data-testid="previsit-supplements">
              <h3 className="mb-2 font-semibold text-foreground">
                {zh ? '交接后补充' : 'Post-handoff supplements'}
              </h3>
              <ul className="space-y-1.5">
                {detail.supplements.map(item => (
                  <li className="rounded-md border bg-muted/20 px-3 py-2" key={item.supplementId}>
                    <div className="mb-0.5 text-muted-foreground">
                      {item.author === 'family' ? (zh ? '家属' : 'Family') : (zh ? '患者' : 'Patient')} · {item.source}
                    </div>
                    <p className="whitespace-pre-wrap text-foreground">{item.text}</p>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {detail.chiefComplaint || detail.summary ? (
            <section className="border-t pt-3 text-xs">
              {detail.chiefComplaint ? (
                <p>
                  <strong className="text-foreground">{zh ? '主诉：' : 'Chief complaint: '}</strong>
                  {detail.chiefComplaint}
                </p>
              ) : null}
              {detail.summary ? (
                <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{detail.summary}</p>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>

      {inspectCallId !== null ? (
        <ContextInspectorOverlay
          initialSelectedCallId={inspectCallId || null}
          onClose={() => setInspectCallId(null)}
          open
          readOnlySource={{
            key: queryKey,
            calls: detail.calls,
            usageNotCaptured: hasUncapturedUsage,
            renderCallInfo: callId => {
              const matchedTurn = detail.turns.find(item => item.callId === callId)
              if (!matchedTurn) return null
              return <TurnDiagnostics inInspector key={callId} turn={matchedTurn} zh={zh} />
            },
            load: async (_sessionId, callId, signal) => {
              const resp = await apiGet(
                `${basePath}/context?callId=${encodeURIComponent(callId)}`,
                previsitMonitorContextResponseSchema,
                signal,
              )
              if (!resp.selectedCallDetail) {
                throw new Error(zh ? '该调用上下文快照未采集' : 'Context snapshot not captured')
              }
              return { modelCall: resp.selectedCallDetail }
            },
            refresh: () => {
              void query.refetch()
            },
          }}
          sessionId={id}
          sessionTitle={detail.session.title}
          sidebarWidth={0}
          zh={zh}
        />
      ) : null}
    </section>
  )
}
