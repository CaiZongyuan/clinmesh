import { modelCallDetailResponseSchema, previsitChatDetailSchema, type PrevisitChatDetail } from '@clinmesh/contracts/agent-sessions'
import { Button } from '@clinmesh/ui/components/button'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { ContextInspectorOverlay } from '../../features/assistant/index.ts'
import { apiGet } from '../api-client.ts'
import { previsitStatus } from './chat-session-list.tsx'

type Turn = PrevisitChatDetail['turns'][number]

function TurnTrace({ turn, zh, inInspector = false }: { turn: Turn; zh: boolean; inInspector?: boolean }) {
  const trace = turn.trace
  if (!trace) return null
  const state = trace.patientState
  const rows = [
    [zh ? '问诊重点' : 'Focus', state && (zh ? { ent: '耳鼻喉科', cardiology: '心内科', both: '耳鼻喉科与心内科', general: '通用问诊', clarify: '主诉待确认' }[state.focus] : state.focus)],
    [zh ? '选择依据' : 'Reason', state?.reason],
    [zh ? '事实操作' : 'Fact tools', state?.changes.join(' · ')],
    [zh ? '患者实际看到的回复' : 'Reply shown to patient', inInspector ? turn.assistant : undefined],
    [zh ? '问答方式' : 'Interaction', trace.interaction],
    [zh ? '读取工具' : 'Context tools', trace.reads.join(' · ')],
    ['Skills', trace.skills.join(' · ')],
    [zh ? '已有字段' : 'Collected', trace.collected.join('、')],
    [zh ? '待核对字段' : 'Pending', trace.pending.join('、')],
    [zh ? '快捷选项' : 'Options', turn.options.join(' · ')],
  ]
  return (
    <details className="my-1 w-full rounded-lg border bg-muted/30 px-3 py-2 text-xs" data-testid="previsit-turn-trace" open={inInspector}>
      <summary className="cursor-pointer font-medium">
        {zh ? '本轮工具与 Skills' : 'Tools and skills'} · {trace.interaction}
      </summary>
      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 leading-relaxed">
        {rows.map(([label, content]) => content ? (
          <div className="contents" key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="wrap-anywhere">{content}</dd>
          </div>
        ) : null)}
      </dl>
      {state?.facts.length ? (
        <section className="mt-3 border-t pt-2" data-testid="previsit-facts">
          <h4 className="font-medium">{zh ? '患者自述 · 待医生核实' : 'Patient-reported facts'}</h4>
          <ul className="divide-y">
            {state.facts.map((fact, i) => (
              <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1 py-2" key={i}>
                <span className={fact.status === 'conflict' ? 'font-semibold text-destructive' : 'text-muted-foreground'}>
                  {zh ? { reported: '自述', denied: '明确否认', confirmed: '已核对', uncertain: '不确定', conflict: '有冲突' }[fact.status] : fact.status}
                </span>
                <span>{fact.field} · {fact.value}</span>
                <span className="w-full wrap-anywhere text-muted-foreground">
                  #{fact.turn} · {fact.respondent === 'family' ? (zh ? '家属' : 'Family') : (zh ? '本人' : 'Patient')} 「{fact.quote}」
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </details>
  )
}

export function PrevisitChat({ id, scope, zh }: { id: string; scope: string; zh: boolean }) {
  const [inspect, setInspect] = useState<string | null>(null)
  const path = '/api/agents/previsit/' + encodeURIComponent(id)
  const key = ['previsit-chat', scope, id]
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => apiGet(path, previsitChatDetailSchema, signal),
    refetchInterval: 4000, gcTime: 0, retry: false,
  })
  if (query.isError) return <p className="p-6" role="alert">{zh ? '预问诊会话不可用' : 'Intake unavailable'}</p>
  const detail = query.data
  if (!detail) return <p className="p-6">{zh ? '加载中…' : 'Loading…'}</p>
  return (
    <section className="relative flex min-w-0 flex-1 flex-col" data-agent-hidden="true">
      <div className="flex items-center gap-2 border-b px-4 py-2 text-xs text-muted-foreground">
        <strong className="truncate text-foreground">{detail.title}</strong>
        {previsitStatus(detail.status, zh)} · {zh ? '只读' : 'Read only'}
        {detail.calls.length ? (
          <Button className="ml-auto" onClick={() => setInspect('')} size="sm" variant="outline">
            {zh ? '上下文窗口' : 'Context window'}
          </Button>
        ) : null}
      </div>
      <div className="cm-assistant-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-3xl flex-col gap-6 p-5 text-sm leading-relaxed wrap-anywhere">
          {!detail.turns.length ? <p>{zh ? '该会话未采集逐轮对话和上下文' : 'No turn history or context captured'}</p> : null}
          {detail.turns.map((turn, index) => (
            <article className="flex flex-col items-start gap-2" key={turn.callId ?? index}>
              <p className="max-w-[85%] self-end rounded-xl bg-muted px-4 py-2 whitespace-pre-wrap">{turn.patient}</p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{zh ? '预问诊' : 'Intake'} · {turn.source === 'llm' ? 'AI' : (zh ? '规则' : 'Rules')}</span>
                {turn.reason ? <span>{zh ? { timeout: '请求超时', validation: '输出未通过校验', failure: '模型调用失败' }[turn.reason] : turn.reason}</span> : null}
                {turn.callId ? (
                  <Button onClick={() => setInspect(turn.callId ?? '')} size="xs" variant="outline">
                    {zh ? '查看上下文' : 'Inspect context'}
                  </Button>
                ) : <span>{turn.trace?.omittedImageContext
                  ? (zh ? '图片轮次不保存模型快照' : 'No snapshots for image turns')
                  : (zh ? '无模型调用记录' : 'No model call recorded')}</span>}
              </div>
              <p className="whitespace-pre-wrap">{turn.assistant}</p>
              <div className="flex flex-wrap gap-2">
                {turn.options.map((option, i) => <span className="rounded-md border px-2 py-1 text-xs" key={i}>{option}</span>)}
              </div>
              <TurnTrace turn={turn} zh={zh} />
            </article>
          ))}
          {detail.summary ? <p className="border-t pt-4 whitespace-pre-wrap">{detail.summary}</p> : null}
        </div>
      </div>
      {inspect !== null ? (
        <ContextInspectorOverlay
          initialSelectedCallId={inspect || null}
          onClose={() => setInspect(null)}
          open
          readOnlySource={{
            calls: detail.calls, key,
            renderCallInfo: callId => {
              const turn = detail.turns.find(item => item.trace?.callIds.includes(callId))
              if (!turn) return null
              if (turn.callId !== callId) {
                return <p className="p-2 text-xs text-muted-foreground">{zh ? '此尝试未采纳，最终问答见本轮最后一次调用。' : 'Attempt discarded. See the last call of this turn.'}</p>
              }
              return <TurnTrace inInspector key={callId} turn={turn} zh={zh} />
            },
            load: (_, callId, signal) => apiGet(path + '/' + encodeURIComponent(callId), modelCallDetailResponseSchema, signal),
            refresh: () => { void query.refetch() },
          }}
          sessionId={id}
          sessionTitle={detail.title}
          sidebarWidth={0}
          zh={zh}
        />
      ) : null}
    </section>
  )
}
