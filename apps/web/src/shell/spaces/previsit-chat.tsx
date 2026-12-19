import { modelCallDetailResponseSchema, previsitChatDetailSchema } from '@clinmesh/contracts/agent-sessions'
import { Button } from '@clinmesh/ui/components/button'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { ContextInspectorOverlay } from '../../features/assistant/index.ts'
import { apiGet } from '../api-client.ts'
import { previsitStatus } from './chat-session-list.tsx'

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
                ) : <span>{zh ? '无模型调用记录' : 'No model call recorded'}</span>}
              </div>
              <p className="whitespace-pre-wrap">{turn.assistant}</p>
              <div className="flex flex-wrap gap-2">
                {turn.options.map((option, i) => <span className="rounded-md border px-2 py-1 text-xs" key={i}>{option}</span>)}
              </div>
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
