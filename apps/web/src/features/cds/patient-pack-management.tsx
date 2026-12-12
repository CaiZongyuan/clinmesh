import type { DiseasePackRuntimeEntry } from '@clinmesh/contracts/disease-pack'
import { Button } from '@clinmesh/ui/components/button'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { ApiClientError, exitPatientPack, getPackExitImpact, getPatientPacks, newIdempotencyKey } from '../../shell/api-client.ts'

import { invalidateDiseasePackQueries } from './disease-pack-queries.ts'

type Context = { caseId: string; patientId: string; scope: unknown; zh: boolean }
const enrollmentKey = (scope: unknown, patientId: string) => ['patient-pack-management', scope, patientId] as const

export function PatientPackManagement({ caseId, patientId, scope, packs, zh }: Context & { packs: DiseasePackRuntimeEntry[] }) {
  const enrollments = useQuery({ queryKey: enrollmentKey(scope, patientId), queryFn: ({ signal }) => getPatientPacks(patientId, signal), retry: false })
  const [selected, select] = useState<string>()
  if (enrollments.isError) return <p role="alert">{zh ? '无法读取长期管理记录' : 'Could not load enrollments'}</p>
  if (enrollments.data?.patientId !== patientId) return null
  return enrollments.data.items.filter(item => item.status !== 'suggested').map(item => {
    const pack = packs.find(entry => entry.packId === item.packId)
    const title = pack ? zh ? pack.titleZh : pack.titleEn : item.packId
    return <section className="flex min-w-0 flex-col gap-1.5 break-words border-t pt-2" key={`${item.bindingId}:${item.revision}`}>
      <div className="flex items-center justify-between gap-1.5">
        <span>{title} · {item.status === 'exited' ? zh ? '已退出长期管理' : 'Enrollment ended' : zh ? '长期管理中' : 'Enrolled'}</span>
        {item.status === 'active' && !selected ? <Button type="button" size="sm" variant="link" onClick={() => select(item.packId)}>{zh ? '退出长期管理' : 'End enrollment'}</Button> : null}
      </div>
      {item.status === 'exited' ? <span className="text-muted-foreground">{item.exitReason}</span> : selected === item.packId ?
        <ExitReview caseId={caseId} patientId={patientId} scope={scope} zh={zh} packId={item.packId} close={() => select(undefined)} /> : null}
    </section>
  })
}

function ExitReview({ caseId, patientId, scope, zh, packId, close }: Context & { packId: string; close: () => void }) {
  const client = useQueryClient()
  const [reason, setReason] = useState('')
  const [key] = useState(newIdempotencyKey)
  const queryKey = enrollmentKey(scope, patientId)
  const preview = useQuery({
    queryKey: [...queryKey, packId, key], queryFn: ({ signal }) => getPackExitImpact(patientId, packId, signal),
    retry: false, staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false,
  })
  const impact = preview.data
  const exit = useMutation({
    mutationFn: () => {
      if (!impact || impact.patientId !== patientId || impact.packId !== packId) throw new Error('Invalid exit preview')
      return exitPatientPack(patientId, { packId, reason: reason.trim(), expectedRevision: impact.revision, fingerprint: impact.fingerprint }, key)
    },
    retry: false,
    onSuccess: async () => {
      close()
      await Promise.all([
        invalidateDiseasePackQueries(client, scope, { kind: 'outpatient', caseId }),
        client.invalidateQueries({ queryKey, exact: true }),
      ])
    },
  })
  const rejected = exit.error instanceof ApiClientError && exit.error.status >= 400 && exit.error.status < 500
  const valid = !preview.isError && impact?.patientId === patientId && impact.packId === packId
  return <>
    {preview.isPending ? <p>{zh ? '正在核验全部计划…' : 'Checking all plans…'}</p> : !valid ?
      <p role="alert">{zh ? '无法核验患者及全部计划的管理责任，不能退出。' : 'Unable to verify responsibility for this patient and all plans.'}</p> : <>
        <p>{zh ? `患者 ${patientId} · 入组修订 ${impact.revision}` : `Patient ${patientId} · Revision ${impact.revision}`}</p>
        {impact.plans.length === 0 ? <p>{zh ? '无受影响计划' : 'No affected plans'}</p> : <ul>
          {impact.plans.map(plan => <li key={plan.planId}>{plan.planId} · {plan.status} · {zh ? '版本' : 'Version'} {plan.version} · {zh ? '包' : 'Pack'} {plan.packVersion} · {plan.responsibility.organizationId}</li>)}
        </ul>}
        <p className="text-muted-foreground">{zh ? '退出不改变本次采用。有效计划仍需另行签批处置。' : 'Visit choices stay unchanged. Active plans require separate approval.'}</p>
        <Textarea aria-label={zh ? '退出理由' : 'Reason for leaving'} placeholder={zh ? '退出理由（必填）' : 'Reason (required)'} className="min-h-12 text-xs md:text-xs" maxLength={1000} value={reason} disabled={exit.isPending || exit.isError} onChange={event => setReason(event.currentTarget.value)} />
      </>}
    {exit.isError ? <p role="alert">{rejected ? zh ? '退出被拒绝，请取消后重新核对影响。' : 'Request rejected. Cancel and review again.' : zh ? '结果未确认，请用原请求重试。' : 'Result unknown. Retry the same request.'}</p> : null}
    <div className="flex justify-end gap-1.5">
      <Button size="sm" type="button" variant="ghost" disabled={exit.isPending} onClick={close}>{zh ? '取消' : 'Cancel'}</Button>
      {valid && !rejected ? <Button size="sm" type="button" variant="destructive" agentResponsibility data-agent-confirm={zh ? '退出长期管理' : 'End enrollment'} disabled={!reason.trim() || exit.isPending || exit.isSuccess} onClick={() => exit.mutate()}>{zh ? '本人确认退出' : 'Confirm exit'}</Button> : null}
    </div>
  </>
}
