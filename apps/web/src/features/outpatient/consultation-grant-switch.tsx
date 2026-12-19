import { Switch } from '@clinmesh/ui/components/switch'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { apiGet, apiMutation } from '../../shell/api-client.ts'

const state = z.object({ available: z.boolean(), enabled: z.boolean() }).strict()

export function ConsultationGrantSwitch({ encounterId, scope, zh }: {
  encounterId: string
  scope: string
  zh: boolean
}) {
  const client = useQueryClient()
  const path = `/api/agents/consultation/${encodeURIComponent(encounterId)}/grant`
  const queryKey = ['consultation-grant', scope, encounterId]
  const grant = useQuery({ queryKey, queryFn: ({ signal }) => apiGet(path, state, signal) })
  const change = useMutation({
    mutationFn: (enabled: boolean) => apiMutation(path, state, { enabled }, { idempotencyKey: crypto.randomUUID() }),
    onSuccess: data => client.setQueryData(queryKey, data),
    onSettled: () => client.invalidateQueries({ queryKey }),
  })
  if (!grant.data?.available || grant.isError) return null
  return (
    <label className="inline-flex shrink-0 items-center gap-1 text-xs font-medium" data-agent-hidden="" onPointerDown={event => event.stopPropagation()}>
      <Switch data-agent-responsibility="" checked={grant.data.enabled} disabled={change.isPending} onCheckedChange={enabled => change.mutate(enabled)} />
      {zh ? '允许助手直接提问' : 'Allow direct questions'}
      {change.isError && <span role="alert" className="text-destructive">{zh ? '操作失败' : 'Failed'}</span>}
    </label>
  )
}
