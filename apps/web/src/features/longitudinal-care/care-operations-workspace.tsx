import {
  workItemListOutput,
  workItemMutationOutput,
  workItemOutreachListOutput,
  type CareOutreachAttempt,
  type CareOutreachChannel,
  type CareOutreachStatus,
  type CareOutreachTriggerSource,
  type CareWorkItem,
  type CareWorkItemContactOutcome,
  type CareWorkItemKind,
  type CareWorkItemManualDeliveryChannel,
  type CareWorkItemResolutionKind,
  type CareWorkItemStatus,
  type CareWorkItemTier,
} from '@clinmesh/contracts/care-work-item'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { workspaceClockSchema, type SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Field, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckCircle2Icon,
  ClipboardCheckIcon,
  ClockIcon,
  PhoneCallIcon,
  QrCodeIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ApiClientError, apiGet, apiMutation, newIdempotencyKey } from '../../shell/api-client.ts'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { patientEntryQr } from '../../shell/patient-entry-qr.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect, type WorkspaceSelectItem } from '../../shell/workspace-select.tsx'
import {
  careOperationsClockQueryKey,
  careOperationsListQueryKey,
  careOperationsOutreachQueryKey,
  careOperationsOutreachQueryPrefix,
  subscribeCareOperationsEvents,
} from './care-operations-events.ts'

export interface CareOperationsWorkspaceProps {
  readonly locale: WorkspaceLocale
  readonly onReturnToConsultation?: (() => void) | undefined
  readonly session: SessionContext
}

type QueueBucketId = 'urgent' | 'pending-contact' | 'routine' | 'scheduled'

const TERMINAL_STATUSES: ReadonlySet<CareWorkItemStatus> = new Set([
  'auto-completed',
  'resolved',
  'cancelled-opt-out',
  'superseded-by-revision',
  'cancelled',
])

const STATUS_LABELS: Readonly<Record<CareWorkItemStatus, { readonly zh: string; readonly en: string }>> = {
  scheduled: { zh: '已排期', en: 'Scheduled' },
  'pending-contact': { zh: '待联系', en: 'Pending contact' },
  dispatched: { zh: '已外发', en: 'Dispatched' },
  'awaiting-patient': { zh: '等待患者回复', en: 'Awaiting patient' },
  'auto-completed': { zh: '自动完成', en: 'Auto-completed' },
  'pending-escalation': { zh: '待认领升级', en: 'Pending escalation' },
  'in-progress': { zh: '处理中', en: 'In progress' },
  resolved: { zh: '医护已处置', en: 'Resolved' },
  'cancelled-opt-out': { zh: '退订取消', en: 'Opted out' },
  'superseded-by-revision': { zh: '被修订取代', en: 'Superseded' },
  cancelled: { zh: '已取消', en: 'Cancelled' },
}

const TIER_LABELS: Readonly<Record<CareWorkItemTier, { readonly zh: string; readonly en: string }>> = {
  'urgent-red-flag': { zh: '紧急红旗', en: 'Urgent red flag' },
  'conflict-and-recall': { zh: '冲突与追回', en: 'Conflict & recall' },
  'unreachable-overdue': { zh: '失联逾期', en: 'Unreachable overdue' },
  'same-day-manual': { zh: '当日人工', en: 'Same-day manual' },
  routine: { zh: '常规', en: 'Routine' },
  scheduled: { zh: '已排期', en: 'Scheduled' },
}

const KIND_LABELS: Readonly<Record<CareWorkItemKind, { readonly zh: string; readonly en: string }>> = {
  'symptom-check': { zh: '症状核查', en: 'Symptom check' },
  'medication-adherence': { zh: '用药依从', en: 'Medication adherence' },
  'recheck-reminder': { zh: '复查提醒', en: 'Recheck reminder' },
  education: { zh: '随访宣教', en: 'Education' },
  'abnormal-triage': { zh: '异常分流', en: 'Abnormal triage' },
  'cross-pack-conflict': { zh: '跨专病冲突', en: 'Cross-pack conflict' },
  'amendment-recall': { zh: '更正追回', en: 'Amendment recall' },
  'in-person-followup': { zh: '面对面随访', en: 'In-person follow-up' },
  'downstream-return': { zh: '下游退回', en: 'Downstream return' },
  'deceased-manual-review': { zh: '人工核对', en: 'Manual review' },
}

const CONTACT_OUTCOME_LABELS: Readonly<Record<CareWorkItemContactOutcome, { readonly zh: string; readonly en: string }>> = {
  unreachable: { zh: '未接通', en: 'Unreachable' },
  'notified-not-delivered': { zh: '已通知未交付', en: 'Notified, not delivered' },
  'entry-delivered': { zh: '已交付随访入口', en: 'Entry delivered' },
  'phone-verified': { zh: '电话核实', en: 'Phone verified' },
}

const CHANNEL_LABELS: Readonly<Record<CareWorkItemManualDeliveryChannel, { readonly zh: string; readonly en: string }>> = {
  'manual-phone': { zh: '电话联系', en: 'Phone' },
  'manual-in-person': { zh: '面对面交付', en: 'In-person' },
  'manual-other': { zh: '其他批准渠道', en: 'Other approved channel' },
}

const RESOLUTION_LABELS: Readonly<Record<CareWorkItemResolutionKind, { readonly zh: string; readonly en: string }>> = {
  'manual-resolved': { zh: '人工处置结案', en: 'Manual resolution' },
  'in-person-completed': { zh: '面对面复诊完成', en: 'In-person visit completed' },
  'phone-verified': { zh: '电话核实结案', en: 'Phone verified' },
  transferred: { zh: '已转介处理', en: 'Transferred' },
  'patient-declined': { zh: '患者拒访', en: 'Patient declined' },
  deceased: { zh: '人工核对终结', en: 'Deceased review closed' },
}

const OUTREACH_TRIGGER_LABELS: Readonly<Record<CareOutreachTriggerSource, { readonly zh: string; readonly en: string }>> = {
  'manual-contact': { zh: '人工联系交付', en: 'Manual contact & delivery' },
  'patient-channel-reply': { zh: '患者随访回复', en: 'Patient follow-up reply' },
  'patient-handoff': { zh: '患者申请转人工', en: 'Patient requested handoff' },
  'patient-plan-withdraw': { zh: '患者退出本专病随访', en: 'Patient withdrew plan' },
  scheduler: { zh: '定时随访外发', en: 'Scheduled outreach' },
  'external-port': { zh: '外部通道外发', en: 'External channel outreach' },
}

const OUTREACH_CHANNEL_LABELS: Readonly<Record<CareOutreachChannel, { readonly zh: string; readonly en: string }>> = {
  'patient-inbox': { zh: '患者端随访入口', en: 'Patient follow-up entry' },
  'manual-phone': { zh: '电话联系', en: 'Phone' },
  'manual-in-person': { zh: '面对面交付', en: 'In-person' },
  'manual-other': { zh: '其他批准渠道', en: 'Other approved channel' },
  'external-port': { zh: '外部通道', en: 'External channel' },
}

const OUTREACH_STATUS_LABELS: Readonly<Record<CareOutreachStatus, { readonly zh: string; readonly en: string }>> = {
  generated: { zh: '已生成', en: 'Generated' },
  queued: { zh: '排队中', en: 'Queued' },
  sent: { zh: '已发送', en: 'Sent' },
  delivered: { zh: '已交付', en: 'Delivered' },
  read: { zh: '患者已读', en: 'Read by patient' },
  replied: { zh: '患者已回复', en: 'Replied' },
  unreachable: { zh: '未接通', en: 'Unreachable' },
  failed: { zh: '外发失败', en: 'Failed' },
  cancelled: { zh: '已取消', en: 'Cancelled' },
}

interface IssuedFollowupEntry {
  readonly workItemId: string
  readonly link: string
  readonly expiresAt: string
  readonly reissued: boolean
}

function FollowupEntryQr({ link, zh }: { readonly link: string; readonly zh: boolean }) {
  const cells = patientEntryQr(link)
  if (cells.length === 0) return null
  const path = cells.flatMap((row, top) => row.map((dark, left) => (dark ? `M${left} ${top}h1v1h-1z` : ''))).join('')
  return (
    <svg
      aria-label={zh ? '患者随访入口二维码' : 'Patient follow-up QR code'}
      className="rounded-md border"
      data-agent-secret=""
      height="160"
      role="img"
      shapeRendering="crispEdges"
      viewBox="-4 -4 45 45"
      width="160"
    >
      <rect fill="white" height="45" width="45" x="-4" y="-4" />
      <path d={path} fill="black" />
    </svg>
  )
}

function outreachAttemptTimestamp(attempt: CareOutreachAttempt): string {
  return attempt.repliedAt ?? attempt.readAt ?? attempt.deliveredAt ?? attempt.sentAt ?? attempt.cancelledAt ?? attempt.generatedAt
}

function cleanClinicalName(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback
  const cleaned = raw.replace(/^合成/, '').replace(/^Synthetic\s+/i, '').trim()
  return cleaned.length > 0 ? cleaned : fallback
}

function shanghaiDayKey(iso: string): string | null {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
}

function classifyActiveBucket(item: CareWorkItem): QueueBucketId | null {
  if (TERMINAL_STATUSES.has(item.status)) return null
  if (item.tier === 'urgent-red-flag') return 'urgent'
  // 未交付入口的待联系任务严格归入待联系，不归入失联逾期
  if (item.status === 'pending-contact') return 'pending-contact'
  if (item.status === 'scheduled' || item.tier === 'scheduled') return 'scheduled'
  return 'routine'
}

function isResolvedToday(item: CareWorkItem, businessNowIso: string | undefined): boolean {
  const refDay = businessNowIso ? shanghaiDayKey(businessNowIso) : shanghaiDayKey(new Date().toISOString())
  if (!refDay) return false
  if (item.status === 'resolved' && item.resolvedAt !== null) {
    return shanghaiDayKey(item.resolvedAt) === refDay
  }
  if (item.status === 'auto-completed') {
    return shanghaiDayKey(item.updatedAt) === refDay
  }
  return false
}

export function CareOperationsWorkspace({
  locale,
  onReturnToConsultation,
  session,
}: CareOperationsWorkspaceProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const queryClient = useQueryClient()
  const isReadOnly = session.actor.roleCode !== 'followup-nurse'
  const listKey = careOperationsListQueryKey(session.actor)
  const clockKey = careOperationsClockQueryKey(session.actor)
  const outreachPrefix = careOperationsOutreachQueryPrefix(session.actor)

  useEffect(() => subscribeCareOperationsEvents(queryClient, session.actor), [queryClient, session.actor])

  const workItemsQuery = useQuery({
    queryKey: listKey,
    retry: false,
    queryFn: ({ signal }) => apiGet('/api/his/v1/longitudinal/work-items', workItemListOutput, signal),
  })

  const clockQuery = useQuery({
    queryKey: clockKey,
    retry: false,
    queryFn: ({ signal }) => apiGet('/api/his/v1/workspace/clock', workspaceClockSchema, signal),
  })

  const workItems = workItemsQuery.data?.workItems ?? []
  const buckets = useMemo(() => {
    const grouped: Record<QueueBucketId, CareWorkItem[]> = {
      urgent: [],
      'pending-contact': [],
      routine: [],
      scheduled: [],
    }
    for (const item of workItems) {
      const bucket = classifyActiveBucket(item)
      if (bucket !== null) grouped[bucket].push(item)
    }
    return grouped
  }, [workItems])

  const orderedActiveItems = useMemo(
    () => [
      ...buckets.urgent,
      ...buckets['pending-contact'],
      ...buckets.routine,
      ...buckets.scheduled,
    ],
    [buckets],
  )

  const resolvedTodayCount = useMemo(
    () => workItems.filter(item => isResolvedToday(item, clockQuery.data?.now)).length,
    [clockQuery.data?.now, workItems],
  )

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const effectiveSelectedId = useMemo(() => {
    if (selectedId && workItems.some(item => item.workItemId === selectedId)) return selectedId
    return orderedActiveItems[0]?.workItemId ?? workItems[0]?.workItemId ?? null
  }, [orderedActiveItems, selectedId, workItems])

  const selectedItem = useMemo(
    () => workItems.find(item => item.workItemId === effectiveSelectedId) ?? null,
    [effectiveSelectedId, workItems],
  )
  const selectedWorkItemIdRef = useRef<string | null>(selectedItem?.workItemId ?? null)
  useLayoutEffect(() => {
    selectedWorkItemIdRef.current = selectedItem?.workItemId ?? null
  }, [selectedItem?.workItemId])

  const outreachQuery = useQuery({
    queryKey: selectedItem
      ? careOperationsOutreachQueryKey(session.actor, selectedItem.workItemId)
      : [...outreachPrefix, '__none__'],
    enabled: selectedItem !== null,
    retry: false,
    queryFn: ({ signal }) => apiGet(
      `/api/his/v1/longitudinal/work-items/${encodeURIComponent(selectedItem!.workItemId)}/outreach-attempts`,
      workItemOutreachListOutput,
      signal,
    ),
  })
  const outreachAttempts = outreachQuery.data?.attempts ?? []

  // 一次性随访入口与二维码仅保存在当前组件内存中，切换工作项或卸载即清空，绝不写入本地存储或地址栏
  const [issuedEntry, setIssuedEntry] = useState<IssuedFollowupEntry | null>(null)

  const [contactOutcome, setContactOutcome] = useState<CareWorkItemContactOutcome>('unreachable')
  const [deliveryChannel, setDeliveryChannel] = useState<CareWorkItemManualDeliveryChannel>('manual-phone')
  const [deliveryBasis, setDeliveryBasis] = useState('')
  const [phoneSummary, setPhoneSummary] = useState('')
  const [phoneAlsoDelivered, setPhoneAlsoDelivered] = useState(false)
  const [escalateReason, setEscalateReason] = useState('')
  const [resolutionKind, setResolutionKind] = useState<CareWorkItemResolutionKind>('manual-resolved')
  const [resolutionNote, setResolutionNote] = useState('')
  const [validationError, setValidationError] = useState<string | null>(null)

  const [claimKey, setClaimKey] = useState(newIdempotencyKey)
  const [contactKey, setContactKey] = useState(newIdempotencyKey)
  const [escalateKey, setEscalateKey] = useState(newIdempotencyKey)
  const [resolveKey, setResolveKey] = useState(newIdempotencyKey)

  const invalidateQueue = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: listKey }),
      queryClient.invalidateQueries({ queryKey: outreachPrefix }),
      queryClient.invalidateQueries({ queryKey: clockKey }),
    ])
  }, [clockKey, listKey, outreachPrefix, queryClient])

  const issueEntryMutation = useMutation({
    gcTime: 0,
    retry: false,
    mutationFn: async (input: { readonly item: CareWorkItem; readonly isReissue: boolean }) => {
      const receipt = await apiMutation(
        '/api/his/v1/identity/patient-channel/entries',
        issueEntryResponseSchema,
        { input: { scopeKind: 'followup', scopeId: input.item.workItemId } },
        { method: 'POST', idempotencyKey: newIdempotencyKey() },
      )
      if (!receipt.entryPath?.startsWith('/p/followup#')) {
        throw new ApiClientError(502, 'UNEXPECTED_RESPONSE', 'Missing patient follow-up entry path')
      }
      return {
        workItemId: input.item.workItemId,
        link: `${window.location.origin}${receipt.entryPath}`,
        expiresAt: receipt.data.expiresAt,
        reissued: input.isReissue,
      } satisfies IssuedFollowupEntry
    },
    onSuccess: (entry, input) => {
      if (selectedWorkItemIdRef.current !== input.item.workItemId) return
      setValidationError(null)
      setIssuedEntry(entry)
    },
  })

  const claimMutation = useMutation({
    retry: false,
    mutationFn: async (item: CareWorkItem) => apiMutation(
      `/api/his/v1/longitudinal/work-items/${encodeURIComponent(item.workItemId)}/claim`,
      workItemMutationOutput,
      { input: { expectedRevision: item.revision } },
      { method: 'POST', idempotencyKey: claimKey },
    ),
    onSuccess: async (_data, item) => {
      if (selectedWorkItemIdRef.current === item.workItemId) {
        setValidationError(null)
        setClaimKey(newIdempotencyKey())
      }
      await invalidateQueue()
    },
  })

  const recordContactMutation = useMutation({
    retry: false,
    mutationFn: async (item: CareWorkItem) => {
      const connected = contactOutcome !== 'unreachable'
      const notified = connected
      const entryDelivered = contactOutcome === 'entry-delivered' || (contactOutcome === 'phone-verified' && phoneAlsoDelivered)
      return apiMutation(
        `/api/his/v1/longitudinal/work-items/${encodeURIComponent(item.workItemId)}/record-contact`,
        workItemMutationOutput,
        {
          input: {
            expectedRevision: item.revision,
            connected,
            notified,
            entryDelivered,
            ...(entryDelivered ? { deliveryChannel, deliveryBasis: deliveryBasis.trim() } : {}),
            ...(contactOutcome === 'phone-verified' ? { phoneVerificationSummary: phoneSummary.trim() } : {}),
            outcome: contactOutcome,
          },
        },
        { method: 'POST', idempotencyKey: contactKey },
      )
    },
    onSuccess: async (_data, item) => {
      if (selectedWorkItemIdRef.current === item.workItemId) {
        setValidationError(null)
        setDeliveryBasis('')
        setPhoneSummary('')
        setPhoneAlsoDelivered(false)
        setContactKey(newIdempotencyKey())
      }
      await invalidateQueue()
    },
  })

  const escalateMutation = useMutation({
    retry: false,
    mutationFn: async (item: CareWorkItem) => apiMutation(
      `/api/his/v1/longitudinal/work-items/${encodeURIComponent(item.workItemId)}/escalate`,
      workItemMutationOutput,
      { input: { expectedRevision: item.revision, reason: escalateReason.trim() } },
      { method: 'POST', idempotencyKey: escalateKey },
    ),
    onSuccess: async (_data, item) => {
      if (selectedWorkItemIdRef.current === item.workItemId) {
        setValidationError(null)
        setEscalateReason('')
        setEscalateKey(newIdempotencyKey())
      }
      await invalidateQueue()
    },
  })

  const resolveMutation = useMutation({
    retry: false,
    mutationFn: async (item: CareWorkItem) => apiMutation(
      `/api/his/v1/longitudinal/work-items/${encodeURIComponent(item.workItemId)}/resolve`,
      workItemMutationOutput,
      {
        input: {
          expectedRevision: item.revision,
          mode: 'manual',
          resolutionKind,
          resolutionNote: resolutionNote.trim(),
        },
      },
      { method: 'POST', idempotencyKey: resolveKey },
    ),
    onSuccess: async (_data, item) => {
      if (selectedWorkItemIdRef.current === item.workItemId) {
        setValidationError(null)
        setResolutionNote('')
        setResolveKey(newIdempotencyKey())
      }
      await invalidateQueue()
    },
  })

  const { reset: resetIssueEntry } = issueEntryMutation
  const { reset: resetClaim } = claimMutation
  const { reset: resetRecordContact } = recordContactMutation
  const { reset: resetEscalate } = escalateMutation
  const { reset: resetResolve } = resolveMutation

  const resetMutationStates = useCallback(() => {
    resetIssueEntry()
    resetClaim()
    resetRecordContact()
    resetEscalate()
    resetResolve()
  }, [resetIssueEntry, resetClaim, resetRecordContact, resetEscalate, resetResolve])

  // 切换选中工作项时重置全部处置表单状态、内存一次性入口与 5 个变更状态，防止跨患者串写或残留令牌
  useEffect(() => {
    setIssuedEntry(null)
    setContactOutcome('unreachable')
    setDeliveryChannel('manual-phone')
    setDeliveryBasis('')
    setPhoneSummary('')
    setPhoneAlsoDelivered(false)
    setEscalateReason('')
    setResolutionKind('manual-resolved')
    setResolutionNote('')
    setValidationError(null)
    resetMutationStates()
  }, [selectedItem?.workItemId, resetMutationStates])

  // 同工作项版本变化（含冲突刷新）时仅更新幂等键与清理过期错误，不覆盖正在编辑的字段
  useEffect(() => {
    setValidationError(null)
    resetMutationStates()
    setClaimKey(newIdempotencyKey())
    setContactKey(newIdempotencyKey())
    setEscalateKey(newIdempotencyKey())
    setResolveKey(newIdempotencyKey())
  }, [selectedItem?.workItemId, selectedItem?.revision, resetMutationStates])

  const refreshQueue = async () => {
    setValidationError(null)
    resetMutationStates()
    await invalidateQueue()
  }

  const currentWorkItemId = selectedItem?.workItemId ?? null
  const activeError = (issueEntryMutation.variables?.item.workItemId === currentWorkItemId ? issueEntryMutation.error : null)
    ?? (claimMutation.variables?.workItemId === currentWorkItemId ? claimMutation.error : null)
    ?? (recordContactMutation.variables?.workItemId === currentWorkItemId ? recordContactMutation.error : null)
    ?? (escalateMutation.variables?.workItemId === currentWorkItemId ? escalateMutation.error : null)
    ?? (resolveMutation.variables?.workItemId === currentWorkItemId ? resolveMutation.error : null)
  const isConflictError = activeError instanceof ApiClientError && activeError.status === 409

  const bucketDefinitions: ReadonlyArray<{
    readonly id: QueueBucketId
    readonly label: string
    readonly variant: 'destructive' | 'warning' | 'secondary' | 'outline'
  }> = [
    { id: 'urgent', label: zh ? '紧急红旗' : 'Urgent red flag', variant: 'destructive' },
    { id: 'pending-contact', label: zh ? '待联系（未交付入口）' : 'Pending contact', variant: 'warning' },
    { id: 'routine', label: zh ? '常规待处置' : 'Routine actionable', variant: 'secondary' },
    { id: 'scheduled', label: zh ? '已排期' : 'Scheduled', variant: 'outline' },
  ]

  const outcomeOptions: WorkspaceSelectItem<CareWorkItemContactOutcome>[] = [
    { value: 'unreachable', label: zh ? CONTACT_OUTCOME_LABELS.unreachable.zh : CONTACT_OUTCOME_LABELS.unreachable.en },
    { value: 'notified-not-delivered', label: zh ? CONTACT_OUTCOME_LABELS['notified-not-delivered'].zh : CONTACT_OUTCOME_LABELS['notified-not-delivered'].en },
    { value: 'entry-delivered', label: zh ? CONTACT_OUTCOME_LABELS['entry-delivered'].zh : CONTACT_OUTCOME_LABELS['entry-delivered'].en },
    { value: 'phone-verified', label: zh ? CONTACT_OUTCOME_LABELS['phone-verified'].zh : CONTACT_OUTCOME_LABELS['phone-verified'].en },
  ]

  const channelOptions: WorkspaceSelectItem<CareWorkItemManualDeliveryChannel>[] = [
    { value: 'manual-phone', label: zh ? CHANNEL_LABELS['manual-phone'].zh : CHANNEL_LABELS['manual-phone'].en },
    { value: 'manual-in-person', label: zh ? CHANNEL_LABELS['manual-in-person'].zh : CHANNEL_LABELS['manual-in-person'].en },
    { value: 'manual-other', label: zh ? CHANNEL_LABELS['manual-other'].zh : CHANNEL_LABELS['manual-other'].en },
  ]

  const resolutionOptions: WorkspaceSelectItem<CareWorkItemResolutionKind>[] = [
    { value: 'manual-resolved', label: zh ? RESOLUTION_LABELS['manual-resolved'].zh : RESOLUTION_LABELS['manual-resolved'].en },
    { value: 'in-person-completed', label: zh ? RESOLUTION_LABELS['in-person-completed'].zh : RESOLUTION_LABELS['in-person-completed'].en },
    { value: 'phone-verified', label: zh ? RESOLUTION_LABELS['phone-verified'].zh : RESOLUTION_LABELS['phone-verified'].en },
    { value: 'transferred', label: zh ? RESOLUTION_LABELS.transferred.zh : RESOLUTION_LABELS.transferred.en },
    { value: 'patient-declined', label: zh ? RESOLUTION_LABELS['patient-declined'].zh : RESOLUTION_LABELS['patient-declined'].en },
    { value: 'deceased', label: zh ? RESOLUTION_LABELS.deceased.zh : RESOLUTION_LABELS.deceased.en },
  ]

  const isTerminal = selectedItem !== null && TERMINAL_STATUSES.has(selectedItem.status)
  const claimedBySelf = selectedItem !== null && selectedItem.claimedByRoleId === session.actor.practitionerRoleId
  const claimedByOther = selectedItem !== null
    && selectedItem.claimedByRoleId !== null
    && selectedItem.claimedByRoleId !== session.actor.practitionerRoleId
  const canOperate = !isReadOnly && selectedItem !== null && !isTerminal && !claimedByOther
  const canSubmitPostClaimDisposition = canOperate && (
    claimedBySelf || selectedItem.assignedRoleId === session.actor.practitionerRoleId
  )
  const activeIssuedEntry = issuedEntry !== null && selectedItem !== null && !isTerminal && issuedEntry.workItemId === selectedItem.workItemId
    ? issuedEntry
    : null
  const hasExistingEntry = activeIssuedEntry !== null
    || (selectedItem !== null && selectedItem.deliveredAt !== null)
    || outreachAttempts.some(attempt => attempt.patientChannelSessionId !== null)
  const outreachReplyAttempts = useMemo(
    () => outreachAttempts.filter(attempt => attempt.qaPayload !== null),
    [outreachAttempts],
  )
  const triageGuidanceZh = selectedItem?.triageResult?.medicalGuidanceZh
    ?? outreachReplyAttempts.at(-1)?.qaPayload?.triageResult?.medicalGuidanceZh

  useEffect(() => {
    if (isTerminal) setIssuedEntry(null)
  }, [isTerminal])

  const handleRecordContactSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedItem) return
    setValidationError(null)
    const needsDelivery = contactOutcome === 'entry-delivered' || (contactOutcome === 'phone-verified' && phoneAlsoDelivered)
    if (needsDelivery && deliveryBasis.trim().length === 0) {
      setValidationError(zh ? '请填写入口交付依据。' : 'Enter delivery basis.')
      return
    }
    if (contactOutcome === 'phone-verified' && phoneSummary.trim().length === 0) {
      setValidationError(zh ? '请填写电话核实摘要。' : 'Enter phone verification summary.')
      return
    }
    resetMutationStates()
    recordContactMutation.mutate(selectedItem)
  }

  const handleEscalateSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedItem) return
    setValidationError(null)
    if (escalateReason.trim().length === 0) {
      setValidationError(zh ? '请填写升级给责任医生的原因。' : 'Enter escalation reason.')
      return
    }
    resetMutationStates()
    escalateMutation.mutate(selectedItem)
  }

  const handleResolveSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedItem) return
    setValidationError(null)
    if (resolutionNote.trim().length === 0) {
      setValidationError(zh ? '请填写人工处置结案说明。' : 'Enter resolution note.')
      return
    }
    resetMutationStates()
    resolveMutation.mutate(selectedItem)
  }

  const timelineEvents = useMemo(() => {
    if (!selectedItem) return []
    const entries: Array<{ readonly key: string; readonly label: string; readonly time: string; readonly detail?: string }> = [
      { key: 'created', label: zh ? '工作项生成' : 'Work item created', time: selectedItem.createdAt },
      { key: 'due', label: zh ? '计划随访到期' : 'Scheduled due', time: selectedItem.dueAt },
    ]
    if (selectedItem.claimedAt) {
      entries.push({
        key: 'claimed',
        label: zh ? '随访认领' : 'Claimed',
        time: selectedItem.claimedAt,
        ...(selectedItem.claimedByRoleId === session.actor.practitionerRoleId
          ? { detail: zh ? '当前岗位已认领' : 'Claimed by current role' }
          : {}),
      })
    }
    if (selectedItem.deliveredAt) {
      entries.push({
        key: 'delivered',
        label: zh ? '入口首次交付' : 'Entry delivered',
        time: selectedItem.deliveredAt,
        ...(selectedItem.deliveryBasis ? { detail: selectedItem.deliveryBasis } : {}),
      })
    }
    if (selectedItem.repliedAt) {
      entries.push({
        key: 'replied',
        label: zh ? '患者已回复' : 'Patient replied',
        time: selectedItem.repliedAt,
      })
    }
    if (selectedItem.escalatedAt) {
      entries.push({
        key: 'escalated',
        label: zh ? '升级给责任医生' : 'Escalated to attending doctor',
        time: selectedItem.escalatedAt,
        ...(selectedItem.escalationReason ? { detail: selectedItem.escalationReason } : {}),
      })
    }
    if (selectedItem.resolvedAt) {
      const kindLabel = selectedItem.resolutionKind
        ? (zh ? RESOLUTION_LABELS[selectedItem.resolutionKind].zh : RESOLUTION_LABELS[selectedItem.resolutionKind].en)
        : undefined
      entries.push({
        key: 'resolved',
        label: zh ? '处置结案' : 'Resolved',
        time: selectedItem.resolvedAt,
        detail: [kindLabel, selectedItem.resolutionNote].filter(Boolean).join(' · '),
      })
    }
    return entries
  }, [selectedItem, session.actor.practitionerRoleId, zh])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {/* 顶部工具条：只读标识与返回接诊台 / 刷新与当日已处理量 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-card px-4 py-2">
        <div className="flex items-center gap-2">
          {isReadOnly ? (
            <>
              <Badge variant="secondary">{zh ? '只读查看' : 'Read-only'}</Badge>
              {onReturnToConsultation ? (
                <Button onClick={onReturnToConsultation} size="sm" type="button" variant="outline">
                  <ArrowLeftIcon aria-hidden="true" data-icon="inline-start" />
                  {zh ? '返回接诊台' : 'Return to consultation'}
                </Button>
              ) : null}
            </>
          ) : null}
          {resolvedTodayCount > 0 ? (
            <div
              aria-label={zh ? '当日已处理量' : 'Resolved today'}
              className="inline-flex items-center gap-1.5 rounded-md border bg-muted/40 px-2.5 py-1 text-xs"
              role="status"
            >
              <CheckCircle2Icon aria-hidden="true" className="size-3.5 text-primary" />
              <span className="text-muted-foreground">{zh ? '当日已处理量' : 'Resolved today'}</span>
              <span className="font-semibold tabular-nums text-foreground">{resolvedTodayCount}</span>
            </div>
          ) : null}
        </div>
        <Button
          disabled={workItemsQuery.isFetching}
          onClick={() => void refreshQueue()}
          size="sm"
          type="button"
          variant="ghost"
        >
          <RefreshCwIcon aria-hidden="true" data-icon="inline-start" />
          {zh ? '刷新队列' : 'Refresh'}
        </Button>
      </div>

      {/* 主体三栏：左栏分档队列 / 中栏详情与处置 / 右栏回复、联系与流转 */}
      <div className="grid min-h-0 flex-1 grid-cols-1 divide-y overflow-y-auto lg:grid-cols-[18rem_minmax(0,1fr)_22rem] lg:divide-x lg:divide-y-0 lg:overflow-hidden">
        {/* 左栏：四档队列 */}
        <section
          aria-label={zh ? '随访队列' : 'Follow-up queue'}
          className="flex min-h-0 flex-col overflow-y-auto bg-card/40 p-3"
        >
          {workItemsQuery.isPending ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : workItemsQuery.isError ? (
            <Alert variant="destructive">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertTitle>{zh ? '无法读取随访队列' : 'Unable to load queue'}</AlertTitle>
              <AlertDescription>{getWorkspaceErrorMessage(workItemsQuery.error, messages)}</AlertDescription>
            </Alert>
          ) : (
            <div className="flex flex-col gap-4">
              {bucketDefinitions.map(bucket => {
                const list = buckets[bucket.id]
                return (
                  <div className="flex flex-col gap-1.5" key={bucket.id}>
                    <div className="flex items-center justify-between px-1">
                      <span className="text-xs font-semibold text-foreground">{bucket.label}</span>
                      {list.length > 0 ? (
                        <Badge variant={bucket.variant}>{list.length}</Badge>
                      ) : null}
                    </div>
                    {list.length > 0 ? (
                      <ul className="flex flex-col gap-1">
                        {list.map(item => {
                          const selected = item.workItemId === effectiveSelectedId
                          const displayName = cleanClinicalName(item.patientName, zh ? '随访患者' : 'Patient')
                          const statusLabel = zh ? STATUS_LABELS[item.status].zh : STATUS_LABELS[item.status].en
                          return (
                            <li className="list-none" key={item.workItemId}>
                              <Button
                                aria-current={selected ? 'true' : undefined}
                                className="h-auto w-full flex-col items-start gap-1 px-2.5 py-2 text-left font-normal"
                                onClick={() => setSelectedId(item.workItemId)}
                                size="sm"
                                type="button"
                                variant={selected ? 'secondary' : 'ghost'}
                              >
                                <div className="flex w-full items-center justify-between gap-2">
                                  <span className="truncate text-xs font-semibold text-foreground">{displayName}</span>
                                  <Badge variant="outline">{statusLabel}</Badge>
                                </div>
                                <span className="w-full truncate text-xs text-muted-foreground">
                                  {item.followupCard.timepointLabelZh}
                                </span>
                              </Button>
                            </li>
                          )
                        })}
                      </ul>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* 中栏：工作项详情与人工处置 */}
        <section
          aria-label={zh ? '工作项详情与处置' : 'Work item details and disposition'}
          className="flex min-h-0 flex-col gap-4 overflow-y-auto p-4"
        >
          {selectedItem === null ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ClipboardCheckIcon aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>{zh ? '当前无待处置随访工作项' : 'No active follow-up work items'}</EmptyTitle>
              </EmptyHeader>
            </Empty>
          ) : (
            <>
              <Card>
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle className="text-base">
                      {cleanClinicalName(selectedItem.patientName, zh ? '随访患者' : 'Patient')}
                    </CardTitle>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={selectedItem.tier === 'urgent-red-flag' ? 'destructive' : 'secondary'}>
                        {zh ? TIER_LABELS[selectedItem.tier].zh : TIER_LABELS[selectedItem.tier].en}
                      </Badge>
                      <Badge variant="outline">
                        {zh ? STATUS_LABELS[selectedItem.status].zh : STATUS_LABELS[selectedItem.status].en}
                      </Badge>
                      <Badge variant="outline">
                        {zh ? KIND_LABELS[selectedItem.kind].zh : KIND_LABELS[selectedItem.kind].en}
                      </Badge>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="flex flex-col gap-3 text-sm">
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div>
                      <div className="text-xs text-muted-foreground">{zh ? '随访方案' : 'Protocol'}</div>
                      <div className="font-medium text-foreground">{selectedItem.followupCard.protocolTitleZh}</div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">{zh ? '随访时点' : 'Timepoint'}</div>
                      <div className="font-medium text-foreground">{selectedItem.followupCard.timepointLabelZh}</div>
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">{zh ? '计划目标' : 'Plan goals'}</div>
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-foreground">
                      {selectedItem.followupCard.goals.map(goal => (
                        <li key={goal}>{goal}</li>
                      ))}
                    </ul>
                  </div>
                  <div className="grid gap-2 border-t pt-2 text-xs sm:grid-cols-3">
                    <div>
                      <span className="block text-muted-foreground">{zh ? '到期时间' : 'Due at'}</span>
                      <time dateTime={selectedItem.dueAt}>{formatClinicalDateTime(selectedItem.dueAt, locale)}</time>
                    </div>
                    {selectedItem.deliveredAt ? (
                      <div>
                        <span className="block text-muted-foreground">{zh ? '入口交付时间' : 'Delivered at'}</span>
                        <time dateTime={selectedItem.deliveredAt}>{formatClinicalDateTime(selectedItem.deliveredAt, locale)}</time>
                      </div>
                    ) : null}
                    {selectedItem.repliedAt ? (
                      <div>
                        <span className="block text-muted-foreground">{zh ? '患者回复时间' : 'Replied at'}</span>
                        <time dateTime={selectedItem.repliedAt}>{formatClinicalDateTime(selectedItem.repliedAt, locale)}</time>
                      </div>
                    ) : null}
                  </div>
                  {selectedItem.kind === 'in-person-followup' ? (
                    <Alert>
                      <ShieldAlertIcon aria-hidden="true" />
                      <AlertTitle>{zh ? '面对面随访禁自动完成' : 'In-person follow-up'}</AlertTitle>
                      <AlertDescription>
                        {zh
                          ? '该工作项须完成真实复诊核销或人工核对后结案。'
                          : 'This work item requires in-person verification or manual resolution.'}
                      </AlertDescription>
                    </Alert>
                  ) : null}
                </CardContent>
              </Card>

              {/* 患者随访一次性入口签发/换领（仅人类本人，一次性链接与二维码仅在内存中展示一次） */}
              <div data-slot="care-operations-patient-entry">
                {canOperate ? (
                  <Card data-agent-hidden="">
                    <CardHeader className="pb-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <CardTitle className="flex items-center gap-1.5 text-sm">
                          <QrCodeIcon aria-hidden="true" className="size-4" />
                          {zh ? '患者随访入口' : 'Patient follow-up entry'}
                        </CardTitle>
                        <Button
                          data-agent-confirm=""
                          disabled={issueEntryMutation.isPending}
                          onClick={() => {
                            resetMutationStates()
                            issueEntryMutation.mutate({ item: selectedItem, isReissue: hasExistingEntry })
                          }}
                          size="sm"
                          type="button"
                          variant={hasExistingEntry ? 'outline' : 'default'}
                        >
                          {hasExistingEntry
                            ? (zh ? '换领患者随访入口' : 'Reissue patient follow-up entry')
                            : (zh ? '签发患者随访入口' : 'Issue patient follow-up entry')}
                        </Button>
                      </div>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-3 text-xs">
                      <p className="text-muted-foreground">
                        {zh
                          ? '仅限本人签发并交给患者本人；换领后旧随访入口与原会话立即作废。'
                          : 'Issue in person and share only with the patient; reissuing immediately revokes the previous entry and session.'}
                      </p>
                      {activeIssuedEntry ? (
                        <div className="flex flex-col gap-3 border-t pt-3">
                          {activeIssuedEntry.reissued ? (
                            <Alert>
                              <AlertDescription>
                                {zh
                                  ? '已换领新随访入口，旧入口与原会话已作废。'
                                  : 'New follow-up entry issued; previous entry and session are revoked.'}
                              </AlertDescription>
                            </Alert>
                          ) : null}
                          <div className="flex flex-wrap items-start gap-4">
                            <FollowupEntryQr link={activeIssuedEntry.link} zh={zh} />
                            <div className="flex min-w-0 flex-1 flex-col gap-2">
                              <Field>
                                <FieldLabel htmlFor="care-ops-patient-entry-link">
                                  {zh ? '一次性随访链接' : 'Single-use follow-up link'}
                                </FieldLabel>
                                <Input
                                  autoComplete="off"
                                  data-agent-secret=""
                                  id="care-ops-patient-entry-link"
                                  onFocus={event => event.currentTarget.select()}
                                  readOnly
                                  type="text"
                                  value={activeIssuedEntry.link}
                                />
                              </Field>
                              <p className="text-muted-foreground">
                                {zh ? '有效期至 ' : 'Valid until '}
                                <time dateTime={activeIssuedEntry.expiresAt}>
                                  {formatClinicalDateTime(activeIssuedEntry.expiresAt, locale)}
                                </time>
                                {zh
                                  ? ' · 仅在当前页面内存中展示一次，不写入本地存储或地址栏。'
                                  : ' · Displayed once in memory only; never saved to storage or URL.'}
                              </p>
                            </div>
                          </div>
                        </div>
                      ) : null}
                    </CardContent>
                  </Card>
                ) : null}
              </div>

              {validationError ? (
                <Alert variant="destructive">
                  <AlertTriangleIcon aria-hidden="true" />
                  <AlertDescription>{validationError}</AlertDescription>
                </Alert>
              ) : null}

              {activeError ? (
                <Alert variant="destructive">
                  <AlertTriangleIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '处置未完成' : 'Action failed'}</AlertTitle>
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                    <span>{getWorkspaceErrorMessage(activeError, messages)}</span>
                    {isConflictError ? (
                      <Button onClick={() => void refreshQueue()} size="xs" type="button" variant="outline">
                        {zh ? '刷新工作项' : 'Refresh work item'}
                      </Button>
                    ) : null}
                  </AlertDescription>
                </Alert>
              ) : null}

              {!isReadOnly && !isTerminal ? (
                <div className="flex flex-col gap-3">
                  {claimedByOther ? (
                    <Alert>
                      <AlertDescription>{zh ? '该工作项已由其他人员认领。' : 'Claimed by another staff member.'}</AlertDescription>
                    </Alert>
                  ) : null}

                  {canOperate && !claimedBySelf ? (
                    <Card>
                      <CardContent className="flex items-center justify-between gap-3 pt-4">
                        <span className="text-sm font-medium text-foreground">
                          {zh ? '认领后方可登记人工联系、升级或结案' : 'Claim before recording contact, escalating, or resolving'}
                        </span>
                        <Button
                          data-agent-confirm=""
                          disabled={claimMutation.isPending}
                          onClick={() => {
                            resetMutationStates()
                            claimMutation.mutate(selectedItem)
                          }}
                          size="sm"
                          type="button"
                        >
                          {zh ? '认领工作项' : 'Claim work item'}
                        </Button>
                      </CardContent>
                    </Card>
                  ) : null}

                  {canSubmitPostClaimDisposition ? (
                    <>
                      <Card>
                        <CardHeader className="pb-2">
                          <CardTitle className="flex items-center gap-1.5 text-sm">
                            <PhoneCallIcon aria-hidden="true" className="size-4" />
                            {zh ? '登记人工联系与入口交付' : 'Record manual contact & delivery'}
                          </CardTitle>
                        </CardHeader>
                        <CardContent>
                          <form className="flex flex-col gap-3" onSubmit={handleRecordContactSubmit}>
                            <FieldGroup className="grid gap-3 sm:grid-cols-2">
                              <Field>
                                <FieldLabel htmlFor="care-ops-contact-outcome">{zh ? '联系结果' : 'Contact outcome'}</FieldLabel>
                                <WorkspaceSelect
                                  ariaLabel={zh ? '联系结果' : 'Contact outcome'}
                                  id="care-ops-contact-outcome"
                                  items={outcomeOptions}
                                  onValueChange={value => {
                                    if (value !== null) setContactOutcome(value)
                                  }}
                                  value={contactOutcome}
                                />
                              </Field>
                              {(contactOutcome === 'entry-delivered' || (contactOutcome === 'phone-verified' && phoneAlsoDelivered)) ? (
                                <Field>
                                  <FieldLabel htmlFor="care-ops-delivery-channel">{zh ? '交付渠道' : 'Delivery channel'}</FieldLabel>
                                  <WorkspaceSelect
                                    ariaLabel={zh ? '交付渠道' : 'Delivery channel'}
                                    id="care-ops-delivery-channel"
                                    items={channelOptions}
                                    onValueChange={value => {
                                      if (value !== null) setDeliveryChannel(value)
                                    }}
                                    value={deliveryChannel}
                                  />
                                </Field>
                              ) : null}
                            </FieldGroup>
                            {contactOutcome === 'phone-verified' ? (
                              <div className="flex items-center gap-2">
                                <Checkbox
                                  checked={phoneAlsoDelivered}
                                  id="care-ops-phone-delivered"
                                  onCheckedChange={checked => setPhoneAlsoDelivered(checked === true)}
                                />
                                <FieldLabel htmlFor="care-ops-phone-delivered">
                                  {zh ? '同步标记随访入口已交付' : 'Also mark entry delivered'}
                                </FieldLabel>
                              </div>
                            ) : null}
                            {(contactOutcome === 'entry-delivered' || (contactOutcome === 'phone-verified' && phoneAlsoDelivered)) ? (
                              <Field>
                                <FieldLabel htmlFor="care-ops-delivery-basis">{zh ? '交付依据' : 'Delivery basis'}</FieldLabel>
                                <Input
                                  id="care-ops-delivery-basis"
                                  onChange={event => setDeliveryBasis(event.currentTarget.value)}
                                  value={deliveryBasis}
                                />
                              </Field>
                            ) : null}
                            {contactOutcome === 'phone-verified' ? (
                              <Field>
                                <FieldLabel htmlFor="care-ops-phone-summary">{zh ? '电话核实摘要' : 'Phone verification summary'}</FieldLabel>
                                <Textarea
                                  id="care-ops-phone-summary"
                                  onChange={event => setPhoneSummary(event.currentTarget.value)}
                                  rows={2}
                                  value={phoneSummary}
                                />
                              </Field>
                            ) : null}
                            <div className="flex justify-end">
                              <Button
                                data-agent-confirm=""
                                disabled={recordContactMutation.isPending}
                                size="sm"
                                type="submit"
                              >
                                {zh ? '登记联系记录' : 'Record contact'}
                              </Button>
                            </div>
                          </form>
                        </CardContent>
                      </Card>

                      <Card>
                        <CardHeader className="pb-2">
                          <CardTitle className="text-sm">{zh ? '升级给责任医生' : 'Escalate to attending doctor'}</CardTitle>
                        </CardHeader>
                        <CardContent>
                          <form className="flex flex-col gap-3" onSubmit={handleEscalateSubmit}>
                            <Field>
                              <FieldLabel htmlFor="care-ops-escalate-reason">{zh ? '升级原因' : 'Escalation reason'}</FieldLabel>
                              <Input
                                id="care-ops-escalate-reason"
                                onChange={event => setEscalateReason(event.currentTarget.value)}
                                value={escalateReason}
                              />
                            </Field>
                            <div className="flex justify-end">
                              <Button
                                data-agent-confirm=""
                                disabled={escalateMutation.isPending}
                                size="sm"
                                type="submit"
                                variant="outline"
                              >
                                {zh ? '升级给责任医生' : 'Escalate'}
                              </Button>
                            </div>
                          </form>
                        </CardContent>
                      </Card>

                      <Card>
                        <CardHeader className="pb-2">
                          <CardTitle className="text-sm">{zh ? '处置结案' : 'Resolve work item'}</CardTitle>
                        </CardHeader>
                        <CardContent>
                          <form className="flex flex-col gap-3" onSubmit={handleResolveSubmit}>
                            <Field>
                              <FieldLabel htmlFor="care-ops-resolution-kind">{zh ? '结案类型' : 'Resolution type'}</FieldLabel>
                              <WorkspaceSelect
                                ariaLabel={zh ? '结案类型' : 'Resolution type'}
                                id="care-ops-resolution-kind"
                                items={resolutionOptions}
                                onValueChange={value => {
                                  if (value !== null) setResolutionKind(value)
                                }}
                                value={resolutionKind}
                              />
                            </Field>
                            <Field>
                              <FieldLabel htmlFor="care-ops-resolution-note">{zh ? '结案说明' : 'Resolution note'}</FieldLabel>
                              <Textarea
                                id="care-ops-resolution-note"
                                onChange={event => setResolutionNote(event.currentTarget.value)}
                                rows={2}
                                value={resolutionNote}
                              />
                            </Field>
                            <div className="flex justify-end">
                              <Button
                                data-agent-confirm=""
                                disabled={resolveMutation.isPending}
                                size="sm"
                                type="submit"
                              >
                                {zh ? '处置结案' : 'Resolve'}
                              </Button>
                            </div>
                          </form>
                        </CardContent>
                      </Card>
                    </>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </section>

        {/* 右栏：患者回复、人工联系记录与责任流转时间线 */}
        <aside
          aria-label={zh ? '回复与流转记录' : 'Replies and timeline'}
          className="flex min-h-0 flex-col gap-4 overflow-y-auto bg-card/30 p-4"
        >
          {selectedItem === null ? null : (
            <>
              <div className="flex flex-col gap-2" data-slot="care-operations-patient-replies">
                {triageGuidanceZh ? (
                  <Alert variant="destructive">
                    <AlertTriangleIcon aria-hidden="true" />
                    <AlertTitle>{zh ? '异常分流提醒' : 'Triage alert'}</AlertTitle>
                    <AlertDescription>{triageGuidanceZh}</AlertDescription>
                  </Alert>
                ) : null}
                {outreachQuery.isError ? (
                  <Alert variant="destructive">
                    <AlertTriangleIcon aria-hidden="true" />
                    <AlertTitle>{zh ? '无法读取外发与问答记录' : 'Unable to load outreach records'}</AlertTitle>
                    <AlertDescription>{getWorkspaceErrorMessage(outreachQuery.error, messages)}</AlertDescription>
                  </Alert>
                ) : null}
                {outreachReplyAttempts.length > 0 ? (
                  <Card>
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm">{zh ? '患者随访回复' : 'Patient reply'}</CardTitle>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-3 text-xs">
                      {outreachReplyAttempts.map(attempt => {
                        const qa = attempt.qaPayload!
                        const repliedTime = attempt.repliedAt ?? attempt.createdAt
                        return (
                          <div className="flex flex-col gap-2" key={attempt.attemptId}>
                            <time className="text-muted-foreground" dateTime={repliedTime}>
                              {formatClinicalDateTime(repliedTime, locale)}
                            </time>
                            {qa.items.map(replyItem => (
                              <div className="rounded-md border bg-background p-2" key={replyItem.collectionItemId}>
                                <div className="font-medium text-foreground">{replyItem.labelZh}</div>
                                <div className="mt-0.5 text-muted-foreground">{replyItem.rawAnswerText}</div>
                              </div>
                            ))}
                          </div>
                        )
                      })}
                    </CardContent>
                  </Card>
                ) : selectedItem.replyPayload ? (
                  <Card>
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm">{zh ? '患者随访回复' : 'Patient reply'}</CardTitle>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-2 text-xs">
                      <time className="text-muted-foreground" dateTime={selectedItem.replyPayload.repliedAt}>
                        {formatClinicalDateTime(selectedItem.replyPayload.repliedAt, locale)}
                      </time>
                      {selectedItem.replyPayload.items.map(replyItem => {
                        const cardItem = selectedItem.followupCard.collectionItems.find(c => c.id === replyItem.collectionItemId)
                        return (
                          <div className="rounded-md border bg-background p-2" key={replyItem.collectionItemId}>
                            <div className="font-medium text-foreground">{cardItem?.labelZh ?? (zh ? '随访回答' : 'Response')}</div>
                            <div className="mt-0.5 text-muted-foreground">{replyItem.rawAnswerText}</div>
                          </div>
                        )
                      })}
                    </CardContent>
                  </Card>
                ) : null}
              </div>

              <div className="flex flex-col gap-2" data-slot="care-operations-outreach-records">
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">{zh ? '外发与联系记录' : 'Outreach & contact records'}</CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-2 text-xs">
                    {outreachQuery.isPending ? (
                      <Skeleton className="h-12 w-full" />
                    ) : outreachAttempts.length > 0 ? (
                      outreachAttempts.map(attempt => {
                        const recordedTime = outreachAttemptTimestamp(attempt)
                        return (
                          <div className="rounded-md border bg-background p-2" key={attempt.attemptId}>
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-foreground">
                                {zh
                                  ? OUTREACH_TRIGGER_LABELS[attempt.triggerSource].zh
                                  : OUTREACH_TRIGGER_LABELS[attempt.triggerSource].en}
                              </span>
                              <Badge variant={attempt.status === 'unreachable' || attempt.status === 'failed' ? 'warning' : 'outline'}>
                                {zh ? OUTREACH_STATUS_LABELS[attempt.status].zh : OUTREACH_STATUS_LABELS[attempt.status].en}
                              </Badge>
                            </div>
                            <div className="mt-0.5 flex items-center justify-between gap-2 text-muted-foreground">
                              <span>
                                {zh ? OUTREACH_CHANNEL_LABELS[attempt.channel].zh : OUTREACH_CHANNEL_LABELS[attempt.channel].en}
                              </span>
                              <time dateTime={recordedTime}>{formatClinicalDateTime(recordedTime, locale)}</time>
                            </div>
                            {attempt.deliveryBasis ? (
                              <div className="mt-0.5 text-foreground">{attempt.deliveryBasis}</div>
                            ) : null}
                            {attempt.callSummary ? (
                              <div className="mt-0.5 text-foreground">{attempt.callSummary}</div>
                            ) : null}
                            {attempt.cancellationReason ? (
                              <div className="mt-0.5 text-muted-foreground">{attempt.cancellationReason}</div>
                            ) : null}
                          </div>
                        )
                      })
                    ) : selectedItem.contactRecords.length > 0 ? (
                      selectedItem.contactRecords.map(record => (
                        <div className="rounded-md border bg-background p-2" key={record.contactId}>
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground">
                              {zh ? CONTACT_OUTCOME_LABELS[record.outcome].zh : CONTACT_OUTCOME_LABELS[record.outcome].en}
                            </span>
                            <time className="text-muted-foreground" dateTime={record.recordedAt}>
                              {formatClinicalDateTime(record.recordedAt, locale)}
                            </time>
                          </div>
                          {record.deliveryChannel ? (
                            <div className="mt-0.5 text-muted-foreground">
                              {zh ? CHANNEL_LABELS[record.deliveryChannel].zh : CHANNEL_LABELS[record.deliveryChannel].en}
                            </div>
                          ) : null}
                          {record.deliveryBasis ? (
                            <div className="mt-0.5 text-foreground">{record.deliveryBasis}</div>
                          ) : null}
                          {record.phoneVerificationSummary ? (
                            <div className="mt-0.5 text-foreground">{record.phoneVerificationSummary}</div>
                          ) : null}
                        </div>
                      ))
                    ) : (
                      <p className="text-muted-foreground">{zh ? '暂无外发与联系记录' : 'No outreach or contact records'}</p>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="flex items-center gap-1.5 text-sm">
                      <ClockIcon aria-hidden="true" className="size-4" />
                      {zh ? '责任流转时间线' : 'Responsibility timeline'}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-2 text-xs">
                    {timelineEvents.map(event => (
                      <div className="flex flex-col gap-0.5 border-l-2 border-border pl-2.5" key={event.key}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-foreground">{event.label}</span>
                          <time className="text-muted-foreground" dateTime={event.time}>
                            {formatClinicalDateTime(event.time, locale)}
                          </time>
                        </div>
                        {event.detail ? (
                          <span className="text-muted-foreground">{event.detail}</span>
                        ) : null}
                      </div>
                    ))}
                  </CardContent>
                </Card>
              </div>
            </>
          )}
        </aside>
      </div>
    </div>
  )
}
