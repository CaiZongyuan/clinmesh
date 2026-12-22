import { closureItemTargetSchema, type ClosureItemTarget } from '@clinmesh/contracts/longitudinal-care'
import { ClosureApprovals } from './closure-approvals.tsx'
import { personalItemsResponseSchema, type PersonalReturn } from '@clinmesh/contracts/clinical-proposal'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { useQuery } from '@tanstack/react-query'
import { BellIcon } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { apiGet } from '../../shell/api-client.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { useModuleEnabled } from '../../shell/module-availability.ts'
import { WorkspaceHeaderActions } from '../../shell/workspace-card-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

const loadClosureReview = () => import('./closure-review-dialog.tsx').then(mod => ({ default: mod.ClosureReviewDialog }))
const ClosureReviewDialog = lazyWorkspace(loadClosureReview, 'overlay')
const path = '/api/his/v1/clinical-changesets/my-items'

export function PersonalItems({ session, locale, queueTab, selectedCaseId, onOpen }: {
  session: SessionContext
  locale: WorkspaceLocale
  queueTab: string
  selectedCaseId: string | undefined
  onOpen: (target: PersonalReturn['target']) => void
}) {
  const { workspaceId, epoch, actorId, practitionerRoleId, scenarioRunId } = session.actor
  const enabled = useModuleEnabled('clinical-proposal', session) && !!practitionerRoleId
  const options = { practitionerRoleId }
  const queryKey = ['personal-items', workspaceId, epoch, actorId, practitionerRoleId, scenarioRunId, session.user.id]
  const [review, setReview] = useState<ClosureItemTarget>()
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiGet(path, personalItemsResponseSchema, signal, options),
    enabled, retry: false, refetchInterval: 30000,
  })
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const request = useRef<AbortController | undefined>(undefined)
  useLayoutEffect(() => {
    setReview(undefined)
    setPending(false)
    setOpen(false)
    return () => request.current?.abort()
  }, [enabled, actorId, workspaceId, epoch, practitionerRoleId, scenarioRunId, session.user.id, queueTab, selectedCaseId])
  const items = query.data?.items.filter(item => item.kind === 'downstream-return' || item.kind === 'closure-review' || item.kind === 'previsit-red-flag') ?? []
  const longitudinal = useModuleEnabled('longitudinal-care', session)
  const zh = locale === 'zh-CN'
  const approvals = enabled && longitudinal && practitionerRoleId && session.actor.roleCode === 'outpatient-doctor'
    ? <ClosureApprovals key={JSON.stringify([session.user.id, session.actor])} session={session} scope={queryKey} role={practitionerRoleId} zh={zh} /> : null
  if (!enabled || query.isError || !items.length) return approvals
  const label = zh ? '本人事项' : 'My tasks'
  async function select(key: string) {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    try {
      const result = await apiGet(`${path}?key=${key}`, personalItemsResponseSchema, controller.signal, options)
      if (controller.signal.aborted) return
      const item = result.items[0]
      if (item?.key === key && item.kind === 'downstream-return') onOpen(item.target)
      else if (item?.key === key && item.kind === 'closure-review') setReview(closureItemTargetSchema.parse(item.target))
      else void query.refetch()
    } catch {
      if (!controller.signal.aborted) void query.refetch()
    } finally {
      if (!controller.signal.aborted) { setOpen(false); setPending(false) }
    }
  }
  const rows = items.map(item => <Button key={item.key} type="button" size="sm" variant="ghost" disabled={pending}
    className="h-auto w-full flex-wrap justify-start gap-y-0 whitespace-normal text-left" onClick={() => { void select(item.key) }}>
    {item.kind === 'previsit-red-flag' ? <span className="wrap-anywhere text-destructive">{zh ? '诊前红旗，请尽快核对挂号' : 'Urgent previsit flag'} · {item.target.reference}</span> : item.kind === 'closure-review' ? <>
      <span>{zh ? '报告复核' : 'Review report'} · v{item.target.revision}</span>
      <span className="basis-full text-xs wrap-anywhere text-muted-foreground">{closureItemTargetSchema.safeParse(item.target).data?.reportId}</span>
    </> : item.kind === 'downstream-return' && <>
    <span className="min-w-0 wrap-anywhere">{item.patientName}</span>
    <span className="text-warning-foreground">{item.target.section === 'prescription'
      ? (zh ? '处方退回' : 'Returned prescription') : (zh ? '检查退回' : 'Returned investigation')}</span>
    <span className="basis-full text-xs wrap-anywhere text-muted-foreground">{zh ? '组号：' : 'Group: '}{item.target.groupId}</span>
  </>}</Button>)
  return <>
    {approvals}
    {review && practitionerRoleId && <ClosureReviewDialog key={JSON.stringify(review)} scope={queryKey} role={practitionerRoleId} target={review} zh={zh}
      close={() => { setReview(undefined); void query.refetch() }} />}
    <WorkspaceHeaderActions>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger render={<Button size="sm" variant="ghost" title={label} aria-label={`${label} ${items.length}`} />}>
          <BellIcon aria-hidden="true" />{items.length}
        </PopoverTrigger>
        <PopoverContent data-agent-hidden="" role="dialog" aria-label={label} className="max-h-[60vh] overflow-auto p-1">
          <PopoverTitle className="px-2 py-1">{label}</PopoverTitle>{rows}
        </PopoverContent>
      </Popover>
    </WorkspaceHeaderActions>
    <section data-agent-hidden="" data-workspace-queue-items="" aria-label={label} className="mt-2 max-h-32 overflow-auto border-b pb-1">
      <h3 className="px-2 text-xs font-medium text-muted-foreground">{label}</h3>{rows}
    </section>
  </>
}
