import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { planDraftSchema, planListOutput, type PlanCandidate, type PlanDraft, type PlanSource } from '@clinmesh/contracts/care-plan'
import { workItemListOutput, type CareWorkItemStatus, type CareWorkItemTier } from '@clinmesh/contracts/care-work-item'
import { subjectPackWriteResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { apiGet, apiMutation, newIdempotencyKey } from '../../shell/api-client.ts'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import { clinicalProposalQueryKeys, previewClinicalChangesetSign, signClinicalChangeset, useClinicalChangeset } from '../clinical-proposal/index.ts'
import type { PlanProps } from './care-plan-actions.tsx'
import { ProtocolFields } from './protocol-fields.tsx'

type Activation = PlanDraft['actions'][number]

const WORK_ITEM_STATUS_LABELS: Readonly<Record<CareWorkItemStatus, string>> = {
  scheduled: '已排期',
  'pending-contact': '待联系',
  dispatched: '已外发',
  'awaiting-patient': '等待患者',
  'auto-completed': '自动完成',
  'pending-escalation': '待认领升级',
  'in-progress': '处理中',
  resolved: '医护已处置',
  'cancelled-opt-out': '退订取消',
  'superseded-by-revision': '被修订取代',
  cancelled: '已取消',
}

const WORK_ITEM_TIER_LABELS: Readonly<Record<CareWorkItemTier, string>> = {
  'urgent-red-flag': '紧急红旗',
  'conflict-and-recall': '冲突与追回',
  'unreachable-overdue': '失联逾期',
  'same-day-manual': '当日人工',
  routine: '常规',
  scheduled: '已排期',
}

export default function CarePlanPanel(props: PlanProps & { close: () => void }) {
  const [id, setId] = useState('')
  const [patientId, setPatient] = useState(props.patientId)
  return <Dialog open onOpenChange={open => { if (!open) props.close() }}>
    <DialogContent className="max-h-[85svh] overflow-y-auto sm:max-w-3xl">
      <DialogHeader><DialogTitle>照护计划</DialogTitle><DialogDescription>核对患者、责任人及随访方案后，由责任医生本人签批。</DialogDescription></DialogHeader>
      {!props.patientId && <form className="flex gap-2" onSubmit={event => { event.preventDefault(); setPatient(id.trim()) }}>
        <Input aria-label="患者编号" placeholder="患者编号" value={id} onChange={event => { setId(event.target.value); setPatient(undefined) }} />
        <Button type="submit" disabled={!id.trim()}>读取计划</Button>
      </form>}
      {patientId && <PatientPlans {...props} key={patientId} patientId={patientId} />}
    </DialogContent>
  </Dialog>
}

function PatientPlans({ session, patientId, caseId, controller }: PlanProps & { patientId: string }) {
  const client = useQueryClient()
  const source: PlanSource = caseId ? { subjectKind: 'outpatient', subjectId: caseId } : { subjectKind: 'patient', subjectId: patientId }
  const key = ['care-plans', session.actor, patientId, source]
  const params = new URLSearchParams({ patientId, ...source })
  const query = useQuery({ queryKey: key, retry: false, queryFn: ({ signal }) => apiGet(`/api/his/v1/longitudinal/care-plans?${params}`, planListOutput, signal) })
  const readOnly = useQuery({ queryKey: [...key, 'read-only'], retry: false, enabled: query.isError,
    queryFn: ({ signal }) => apiGet(`/api/his/v1/longitudinal/care-plans?${new URLSearchParams({ patientId })}`, planListOutput, signal) })
  const workItemsKey = ['care-work-items', session.actor, patientId]
  const workItemsQuery = useQuery({ queryKey: workItemsKey, retry: false,
    queryFn: ({ signal }) => apiGet(`/api/his/v1/longitudinal/work-items?${new URLSearchParams({ patientId })}`, workItemListOutput, signal) })
  const local = useClinicalChangeset({ ...source, enabled: !controller, patientId })
  const editor = controller ?? local
  const changes = editor.changesetQuery
  const row = changes.data?.changeset
  const group = row?.groups.find(item => item.groupKind === 'longitudinal-action' && item.status === 'draft')
  const saved = planDraftSchema.safeParse(group?.payload)
  const suggestion = group?.agentDrafts[0]
  const proposed = planDraftSchema.safeParse(suggestion?.value)
  const [edited, setLocal] = useState<{ actions: Activation[]; rev: number; groupId?: string | undefined; changesetId?: string | undefined }>()
  const setEdited = (actions: Activation[]) => setLocal(previous => ({ ...(previous ?? {
    rev: row?.rev ?? 0, groupId: group?.groupId, changesetId: row?.changesetId,
  }), actions }))
  const conflict = !!edited && (edited.rev !== (row?.rev ?? 0) || edited.groupId !== group?.groupId || edited.changesetId !== row?.changesetId)
  const actions = edited?.actions ?? saved.data?.actions ?? proposed.data?.actions ?? []
  const committed = row?.groups.some(item => item.groupKind === 'longitudinal-action' && item.status === 'committed')
  const [signatureKey, setSignatureKey] = useState(newIdempotencyKey)
  const submit = useMutation({ retry: false, mutationFn: async (intent: 'preview' | 'sign' | 'discard' | PlanCandidate) => {
    if (typeof intent !== 'string') {
      const { packId, packVersion, bindingRevision } = intent
      await apiMutation(`/api/his/v1/patients/${encodeURIComponent(patientId)}/disease-pack-bindings/adopt`, subjectPackWriteResponseSchema,
        { input: { ...source, packId, packVersion, expectedRevision: bindingRevision, reason: '医生确认本次随访采用' } }, { method: 'POST', idempotencyKey: newIdempotencyKey() })
      return 'adopt'
    }
    if (conflict) throw new Error('变更已更新')
    const expectedRev = edited?.rev ?? row?.rev ?? 0
    if (intent === 'discard') {
      if (!row || !group) throw new Error('草稿已变化')
      await editor.enqueueEdit([{ action: 'discard-group', groupKind: 'longitudinal-action', groupId: group.groupId }], { expectedRev })
      return 'discard'
    }
    if (intent === 'sign') {
      if (!row?.lastPreview || !group || edited) throw new Error('请重新预演')
      await signClinicalChangeset({ ...source, expectedRev: row.rev, selectedGroupIds: [group.groupId],
        previewDigest: row.lastPreview.payloadDigest, expectedVersions: row.lastPreview.expectedVersions }, signatureKey)
      return 'sign'
    }
    const value = planDraftSchema.parse({ patientId, actions })
    const changeset = await editor.enqueueEdit([{
      action: 'patch', groupKind: 'longitudinal-action', groupId: group?.groupId,
      operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value, adoptedFromDraftId: suggestion?.draftId }],
    }], { expectedRev })
    const target = changeset.groups.find(item => item.groupKind === 'longitudinal-action' && item.status === 'draft')!
    setLocal({ actions, rev: changeset.rev, groupId: target.groupId, changesetId: changeset.changesetId })
    await previewClinicalChangesetSign({ ...source, expectedRev: changeset.rev, selectedGroupIds: [target.groupId] })
    return 'preview'
  }, onSuccess: result => {
    if (result !== 'adopt') { setLocal(undefined); setSignatureKey(newIdempotencyKey()) }
  }, onSettled: async () => {
    await Promise.all([client.invalidateQueries({ queryKey: key }), client.invalidateQueries({ queryKey: workItemsKey }), client.invalidateQueries({ queryKey: clinicalProposalQueryKeys.all }),
      client.invalidateQueries({ queryKey: ['patient-pack-management'] })])
  } })
  const data = query.isError ? readOnly.data : query.data
  if (query.isError && readOnly.isError) return <p role="alert">无法核验患者责任或方案，请检查编号及当前岗位。</p>
  if (!data || changes.isPending) return <p>正在核验患者责任…</p>
  const candidates = data.candidates ?? []
  const workItems = workItemsQuery.data?.workItems ?? []
  return <section className="grid min-w-0 gap-3">
    <h3>患者 {patientId} · 已签批 {data.plans.length} 份</h3>
    {data.plans.map(plan => <details key={plan.planId} className="rounded-md border p-3">
      <summary>{plan.protocol.titleZh} · {plan.status} · 第 {plan.version} 版</summary>
      <p>{plan.planId} · {plan.packId} {plan.packVersion} · {plan.effectiveAt}</p>
      <p>签批岗位 {plan.authorRoleId} · 主诊 {plan.attendingRoleId} · {plan.goals.join('；')}</p>
      <ProtocolFields protocol={plan.protocol} />
    </details>)}
    {workItems.length > 0 && <section aria-label="随访工作项摘要" className="grid gap-2 rounded-md border p-3">
      <h4>随访工作项 · {workItems.length} 项</h4>
      <ul className="grid gap-1.5 text-sm">
        {workItems.map(item => <li key={item.workItemId} className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5">
          <span>{item.followupCard.timepointLabelZh}</span>
          <span>{WORK_ITEM_STATUS_LABELS[item.status]} · {WORK_ITEM_TIER_LABELS[item.tier]}</span>
          <time dateTime={item.dueAt}>{formatShanghaiMinute(item.dueAt)}</time>
        </li>)}
      </ul>
    </section>}
    {conflict && <div role="alert">其他窗口已更新变更，本地修改已保留。
      <Button variant="outline" onClick={() => setLocal(undefined)}>放弃本地修改并核对最新版</Button></div>}
    {query.isError || changes.isError ? <p>当前仅可查看获授权的计划，无法核验起草权限或方案。</p> : committed && !edited ? null :
    <fieldset disabled={conflict || submit.isPending || query.isFetching || changes.isFetching} className="grid min-w-0 gap-3">
      <legend>选择随访方案</legend>
      {suggestion && <p>助手建议尚未采纳，请核对或编辑后再保存。</p>}
      {!candidates.length && <p>暂无可用随访方案</p>}
      {candidates.map(candidate => {
        const { packId, packVersion, bindingRevision, protocol } = candidate
        const decisionId = candidate.decisionId ?? `followup.${packId}.${protocol.id}`
        return <div key={`${packId}/${protocol.id}`} role="group" aria-label={protocol.titleZh} className="flex items-center justify-between gap-2">
          <span>{protocol.titleZh} · {packVersion}</span>
          {candidate.adopted ? <Button variant="outline" size="sm" disabled={actions.some(action => action.decisionId === decisionId)}
            onClick={() => setEdited([...actions, { kind: 'activate', packId, packVersion,
            bindingRevision, decisionId, protocol, goals: [''], reason: '初次制定随访计划' }])}>加入计划</Button>
            : <Button variant="outline" size="sm" agentResponsibility data-agent-confirm="确认采用专病包" onClick={() => submit.mutate(candidate)}>确认采用</Button>}
        </div>
      })}
      {actions.map((item, index) => {
        const patch = (fields: Partial<Activation>) => setEdited(actions.map((action, position) => position === index ? { ...item, ...fields } : action))
        return <section key={`${index}/${item.packId}`} className="grid gap-2 rounded-md border p-3">
          <h4>{item.protocol.titleZh} · {item.protocol.version}</h4>
          <label>个体目标（每行一项）<Textarea value={item.goals.join('\n')} onChange={event => patch({ goals: event.target.value.split('\n') })} /></label>
          <label>签批缘由<Input value={item.reason} onChange={event => patch({ reason: event.target.value })} /></label>
          <label>主诊岗位编号（默认本人）<Input value={item.attendingRoleId ?? ''} onChange={event => patch({ attendingRoleId: event.target.value || undefined })} /></label>
          <label>随访护士岗位编号<Input value={item.nurseRoleId ?? ''} onChange={event => patch({ nurseRoleId: event.target.value || undefined })} /></label>
          <Button variant="outline" aria-pressed={!!item.unitPool} onClick={() => patch({ unitPool: !item.unitPool })}>{item.unitPool ? '已加入科室单元池' : '加入科室单元池'}</Button>
          <ProtocolFields protocol={item.protocol} update={protocol => patch({ protocol })} />
          <Button variant="ghost" onClick={() => setEdited(actions.filter((_, position) => position !== index))}>移除此项</Button>
        </section>
      })}
      {actions.length > 0 && <Button agentResponsibility disabled={!planDraftSchema.safeParse({ patientId, actions }).success} onClick={() => submit.mutate('preview')}>{suggestion ? '采纳并保存预演' : '保存并预演'}</Button>}
      {group && !actions.length && <Button agentResponsibility variant="outline" onClick={() => submit.mutate('discard')}>丢弃已保存的计划草稿</Button>}
      {!edited && group && row?.lastPreview?.canSign && row.lastPreview.selectedGroupIds[0] === group.groupId && <>
        <p>预演通过 · {actions.length} 份计划将同时生效</p>
        {row.lastPreview.degraded && <p role="alert">{row.lastPreview.degradedMessage}</p>}
        <Button agentResponsibility data-agent-confirm="本人签批照护计划" onClick={() => submit.mutate('sign')}>本人签批照护计划</Button>
      </>}
    </fieldset>}
    {submit.isError && <p role="alert">操作未确认，请核对责任、方案版本和预演结果后重试。</p>}
    {submit.data === 'sign' && <p role="status">计划已生效</p>}
  </section>
}
