import { Button } from '@clinmesh/ui/components/button'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ArrowUpRightIcon, ListChecksIcon, WorkflowIcon } from 'lucide-react'
import { useEffect } from 'react'
import { z } from 'zod'

const snapshot = z.object({
  manual: z.boolean(), locked: z.boolean(), stopped: z.boolean(), message: z.string(),
  task: z.string().nullable(), doctor: z.boolean(), history: z.array(z.string()),
})
type Action = 'auto' | 'manual' | 'task' | 'doctor' | 'status'

async function request(action: Action) {
  const bridge: unknown = Reflect.get(window, 'clinmeshJourney')
  return typeof bridge === 'function' ? snapshot.parse(await bridge(action)) : null
}

export function JourneyControl({ zh }: { zh: boolean }) {
  const { data, refetch, isError } = useQuery({
    queryKey: ['journey-control'], queryFn: () => request('status'), retry: false,
  })
  useEffect(() => {
    const refresh = () => { void refetch() }
    window.addEventListener('journey-change', refresh)
    return () => window.removeEventListener('journey-change', refresh)
  }, [refetch])
  const action = useMutation({ mutationFn: request, retry: false, onSuccess: () => refetch() })
  if (isError || action.isError) return <p role="alert" className="w-full text-sm text-destructive">
    {zh ? '岗位连接失效，请核对原任务和回执。' : 'Connection lost. Check the original task and receipt.'}
  </p>
  if (!data) return <p className="w-full text-sm text-muted-foreground">
    {zh ? '当前由各岗位独立办理。要启用仿真交接，请在本机沙盒运行 ' : 'For guided handoffs, run '}
    <code className="rounded bg-muted px-1.5 py-0.5">pnpm dev:journey</code>
    {zh ? '，在新开的管理员窗口选例。' : ' and choose a case in the new administrator window.'}
  </p>
  const disabled = action.isPending || data.locked
  return <div className="w-full space-y-3 border-t pt-3">
    <div className="flex flex-wrap items-center gap-3">
      <div role="group" aria-label={zh ? '岗位交接' : 'Handoff'} className="inline-flex gap-1 rounded-xl bg-muted p-1">
        <Button agentResponsibility type="button" variant={data.manual ? 'ghost' : 'default'} aria-pressed={!data.manual}
          disabled={disabled} onClick={() => action.mutate('auto')}>
          <WorkflowIcon />{zh ? '自动交接' : 'Automatic'}
        </Button>
        <Button agentResponsibility type="button" variant={data.manual ? 'default' : 'ghost'} aria-pressed={data.manual}
          disabled={disabled} onClick={() => action.mutate('manual')}>
          <ListChecksIcon />{zh ? '逐岗核对' : 'Manual'}
        </Button>
      </div>
      <span className="text-sm text-muted-foreground">{data.manual
        ? zh ? '在独立岗位窗口核对挂号、分诊与收费。' : 'Verify each task in its own role window.'
        : zh ? '各岗位自动办理挂号、分诊与检查收费。患者填写，医生本人签署。' : 'Automated registration, triage and test payments. Patient input and clinician signature required.'}</span>
    </div>
    <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/50 px-3 py-2 text-sm">
      <span role="status" className={data.stopped ? 'mr-auto text-destructive' : 'mr-auto font-medium'}>{data.message}</span>
      {data.task && <Button agentResponsibility type="button" variant="outline" disabled={action.isPending} onClick={() => action.mutate('task')}>{data.task}<ArrowUpRightIcon /></Button>}
      {data.doctor && <Button agentResponsibility type="button" variant="outline" disabled={action.isPending} onClick={() => action.mutate('doctor')}>{zh ? '返回医生站' : 'Return to clinician'}<ArrowUpRightIcon /></Button>}
    </div>
    {data.history.length > 0 && <details className="text-sm text-muted-foreground">
      <summary className="cursor-pointer">{zh ? '交接记录' : 'History'} · {data.history.length}</summary>
      <ol className="mt-2 ml-5 list-decimal space-y-1">{data.history.map((line, index) => <li key={index}>{line}</li>)}</ol>
    </details>}
  </div>
}
