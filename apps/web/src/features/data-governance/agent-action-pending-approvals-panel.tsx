import type {
  AgentActionApproveItemResult,
  AgentActionProposal,
} from '@clinmesh/contracts/agent-actions'
import type { RoleCode, SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  XCircleIcon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { SettingsCard } from '../../shell/settings-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  approveAgentActionProposals,
  dataGovernanceQueryKeys,
  listAgentActionProposals,
  rejectAgentActionProposal,
} from './api.ts'

const ROLE_LABELS: Readonly<Record<RoleCode, { readonly zh: string; readonly en: string }>> = {
  administrator: { zh: '管理员', en: 'Administrator' },
  cashier: { zh: '收费员', en: 'Cashier' },
  'followup-nurse': { zh: '随访护士', en: 'Follow-up Nurse' },
  'inpatient-doctor': { zh: '住院医生', en: 'Inpatient Doctor' },
  'medical-insurance': { zh: '医保办', en: 'Medical Insurance' },
  'medical-records': { zh: '病案室', en: 'Medical Records' },
  'outpatient-doctor': { zh: '门诊医生', en: 'Outpatient Doctor' },
  pharmacist: { zh: '药师', en: 'Pharmacist' },
  registrar: { zh: '挂号员', en: 'Registrar' },
  'triage-nurse': { zh: '分诊护士', en: 'Triage Nurse' },
  'ward-nurse': { zh: '病区护士', en: 'Ward Nurse' },
}

function makeClientIdempotencyKey(prefix: string): string {
  const randomPart = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  return `${prefix}-${randomPart}`
}

export interface AgentActionPendingApprovalsPanelProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
  readonly scope: 'non-patient' | 'role-summary'
}

export function AgentActionPendingApprovalsPanel(
  props: AgentActionPendingApprovalsPanelProps,
): React.JSX.Element {
  const { scope, session } = props
  const queryScopeKey = `${scope}:${session.actor.workspaceId}:${session.actor.epoch}:${session.actor.practitionerRoleId}`
  return <AgentActionPendingApprovalsPanelContent key={queryScopeKey} {...props} queryScopeKey={queryScopeKey} />
}

function AgentActionPendingApprovalsPanelContent({
  locale,
  session,
  scope,
  queryScopeKey,
}: AgentActionPendingApprovalsPanelProps & { readonly queryScopeKey: string }): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const [selectedBatchIds, setSelectedBatchIds] = useState<string[]>([])
  const [lastBatchResults, setLastBatchResults] = useState<readonly AgentActionApproveItemResult[] | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const proposalsQuery = useQuery({
    queryKey: dataGovernanceQueryKeys.agentActionProposals(queryScopeKey),
    queryFn: ({ signal }) => listAgentActionProposals(
      {
        status: 'pending',
        ...(scope === 'non-patient' ? { nonPatientOnly: true } : {}),
        limit: 100,
      },
      signal,
    ),
    retry: false,
  })

  const items = useMemo(() => proposalsQuery.data?.items ?? [], [proposalsQuery.data?.items])
  const batchEligibleItems = useMemo(
    () => items.filter(item => item.approvalMode === 'batch'),
    [items],
  )
  const validSelectedIds = useMemo(() => {
    const eligibleSet = new Set(batchEligibleItems.map(item => item.proposalId))
    return selectedBatchIds.filter(id => eligibleSet.has(id))
  }, [batchEligibleItems, selectedBatchIds])

  const groupedByRole = useMemo(() => {
    if (scope === 'non-patient') {
      return [{
        roleKey: session.actor.roleCode,
        label: ROLE_LABELS[session.actor.roleCode]?.[zh ? 'zh' : 'en'] ?? session.actor.roleCode,
        proposals: items,
      }]
    }
    const groups = new Map<string, AgentActionProposal[]>()
    for (const proposal of items) {
      const groupRole = proposal.allowedRoles.includes(session.actor.roleCode)
        ? session.actor.roleCode
        : (proposal.allowedRoles[0] ?? session.actor.roleCode)
      const existing = groups.get(groupRole)
      if (existing === undefined) {
        groups.set(groupRole, [proposal])
      } else {
        existing.push(proposal)
      }
    }
    return [...groups.entries()].map(([roleKey, proposals]) => ({
      roleKey,
      label: ROLE_LABELS[roleKey as RoleCode]?.[zh ? 'zh' : 'en'] ?? roleKey,
      proposals,
    }))
  }, [items, scope, session.actor.roleCode, zh])

  const invalidateProposals = async () => {
    await queryClient.invalidateQueries({
      queryKey: ['data-governance', 'agent-action-proposals'],
    })
  }

  const approveMutation = useMutation({
    mutationFn: (proposalIds: readonly string[]) => approveAgentActionProposals(
      { proposalIds: [...proposalIds] },
      makeClientIdempotencyKey('proposal-approve'),
    ),
    onSuccess: async (response) => {
      setActionError(null)
      setLastBatchResults(response.data.results)
      const doneIds = new Set(response.data.results.filter(r => r.ok).map(r => r.proposalId))
      setSelectedBatchIds(current => current.filter(id => !doneIds.has(id)))
      await invalidateProposals()
    },
    onError: (error) => {
      setActionError(error instanceof Error ? error.message : (zh ? '批准提议失败' : 'Failed to approve proposal'))
    },
  })

  const rejectMutation = useMutation({
    mutationFn: (proposalId: string) => rejectAgentActionProposal(
      { proposalId },
      makeClientIdempotencyKey('proposal-reject'),
    ),
    onSuccess: async (response) => {
      setActionError(null)
      setSelectedBatchIds(current => current.filter(id => id !== response.data.proposal.proposalId))
      await invalidateProposals()
    },
    onError: (error) => {
      setActionError(error instanceof Error ? error.message : (zh ? '拒绝提议失败' : 'Failed to reject proposal'))
    },
  })

  const MAX_BATCH_APPROVE_COUNT = 50
  const mutationPending = approveMutation.isPending || rejectMutation.isPending
  const maxSelectableBatchCount = Math.min(batchEligibleItems.length, MAX_BATCH_APPROVE_COUNT)
  const batchCapReached = validSelectedIds.length >= MAX_BATCH_APPROVE_COUNT

  const toggleSelection = (proposalId: string, checked: boolean) => {
    setSelectedBatchIds((current) => {
      if (checked) {
        if (current.includes(proposalId) || current.length >= MAX_BATCH_APPROVE_COUNT) {
          return current
        }
        return [...current, proposalId]
      }
      return current.filter(id => id !== proposalId)
    })
  }

  const allBatchSelected = maxSelectableBatchCount > 0
    && validSelectedIds.length === maxSelectableBatchCount

  const toggleAllBatch = (checked: boolean) => {
    if (checked) {
      setSelectedBatchIds(
        batchEligibleItems.slice(0, MAX_BATCH_APPROVE_COUNT).map(item => item.proposalId),
      )
    } else {
      setSelectedBatchIds([])
    }
  }

  const testId = scope === 'non-patient'
    ? 'non-patient-pending-approvals-panel'
    : 'role-grouped-pending-approvals-panel'

  return (
    <div className="space-y-3" data-testid={testId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldCheckIcon aria-hidden="true" className="size-4 text-primary" />
          <span className="text-sm font-semibold text-foreground">
            {scope === 'non-patient'
              ? (zh ? '非患者待批准列表' : 'Non-Patient Pending Approvals')
              : (zh ? '按岗位汇总的待批准列表' : 'Pending Approvals by Role')}
          </span>
          {items.length > 0 ? (
            <Badge variant="secondary">{items.length}</Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {batchEligibleItems.length > 0 ? (
            <Button
              data-agent-confirm={zh ? '批量批准已选第 ② 档操作提议' : 'Batch approve selected Tier-2 proposals'}
              data-testid={`${scope}-batch-approve-btn`}
              disabled={validSelectedIds.length === 0 || mutationPending}
              onClick={() => approveMutation.mutate(validSelectedIds)}
              size="sm"
              type="button"
            >
              <CheckCircle2Icon aria-hidden="true" className="size-3.5" />
              {zh
                ? `批量批准已选（${validSelectedIds.length} 条）`
                : `Batch Approve Selected (${validSelectedIds.length})`}
            </Button>
          ) : null}
          <Button
            disabled={proposalsQuery.isFetching || mutationPending}
            onClick={() => void proposalsQuery.refetch()}
            size="sm"
            type="button"
            variant="outline"
          >
            <RefreshCwIcon aria-hidden="true" className="size-3.5" />
            {zh ? '刷新' : 'Refresh'}
          </Button>
        </div>
      </div>

      {actionError !== null ? (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '审批操作失败' : 'Approval action failed'}</AlertTitle>
          <AlertDescription>{actionError}</AlertDescription>
        </Alert>
      ) : null}

      {lastBatchResults !== null && lastBatchResults.length > 0 ? (
        <Alert data-testid={`${scope}-approval-results`}>
          <CheckCircle2Icon aria-hidden="true" />
          <AlertTitle>
            {zh
              ? `已处理 ${lastBatchResults.length} 条提议（成功 ${lastBatchResults.filter(r => r.ok).length} 条，失败 ${lastBatchResults.filter(r => !r.ok).length} 条）`
              : `Processed ${lastBatchResults.length} proposals (${lastBatchResults.filter(r => r.ok).length} succeeded, ${lastBatchResults.filter(r => !r.ok).length} failed)`}
          </AlertTitle>
          <AlertDescription>
            <ul className="mt-1 space-y-1 text-xs">
              {lastBatchResults.map(result => (
                <li key={result.proposalId}>
                  <span className="font-mono">{result.proposalId.slice(0, 8)}</span>
                  {' · '}
                  {result.ok
                    ? (zh ? '已执行' : 'Executed')
                    : `${result.error?.code ?? 'FAILED'}: ${result.error?.message ?? ''}`}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {proposalsQuery.isPending ? (
        <SettingsCard>
          <div className="space-y-2 p-4">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-12 w-full" />
          </div>
        </SettingsCard>
      ) : proposalsQuery.isError ? (
        <SettingsCard>
          <div className="p-4 text-xs text-muted-foreground">
            {zh ? '当前无法加载待批准提议列表。' : 'Unable to load pending action proposals.'}
          </div>
        </SettingsCard>
      ) : items.length === 0 ? (
        <SettingsCard>
          <div className="p-4 text-xs text-muted-foreground" data-testid={`${scope}-empty-proposals`}>
            {scope === 'non-patient'
              ? (zh ? '当前没有待批准的非患者运维或集成操作提议。' : 'No pending non-patient operational proposals.')
              : (zh ? '当前岗位暂无待批准的第 ② 档操作提议。' : 'No pending Tier-2 action proposals for this role.')}
          </div>
        </SettingsCard>
      ) : (
        <div className="space-y-3">
          {batchEligibleItems.length > 0 ? (
            <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
              <Checkbox
                aria-label={zh ? '全选可批量批准提议' : 'Select all batch-approvable proposals'}
                checked={allBatchSelected}
                data-testid={`${scope}-select-all-batch`}
                disabled={mutationPending}
                onCheckedChange={checked => toggleAllBatch(checked)}
              />
              <span>
                {batchEligibleItems.length > MAX_BATCH_APPROVE_COUNT
                  ? (zh
                      ? `全选前 ${MAX_BATCH_APPROVE_COUNT} 条可批量确认项（单次批量批准上限 ${MAX_BATCH_APPROVE_COUNT} 条，共 ${batchEligibleItems.length} 条）`
                      : `Select first ${MAX_BATCH_APPROVE_COUNT} batch-approvable items (max ${MAX_BATCH_APPROVE_COUNT} per batch, ${batchEligibleItems.length} total)`)
                  : (zh
                      ? `全选可批量确认项（共 ${batchEligibleItems.length} 条支持批量批准）`
                      : `Select all batch-approvable items (${batchEligibleItems.length})`)}
              </span>
            </div>
          ) : null}

          {groupedByRole.map(group => (
            <SettingsCard key={group.roleKey}>
              <div className="flex items-center justify-between border-b bg-muted/20 px-4 py-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold text-foreground">{group.label}</span>
                  <Badge className="font-mono text-[11px]" variant="outline">{group.roleKey}</Badge>
                </div>
                <Badge variant="secondary">{group.proposals.length}</Badge>
              </div>
              <div className="divide-y">
                {group.proposals.map((proposal) => {
                  const isBatchable = proposal.approvalMode === 'batch'
                  const isChecked = validSelectedIds.includes(proposal.proposalId)
                  return (
                    <div
                      className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                      data-testid={`proposal-row-${proposal.proposalId}`}
                      key={proposal.proposalId}
                    >
                      <div className="flex min-w-0 items-start gap-3">
                        <div className="pt-0.5">
                          <Checkbox
                            aria-label={zh
                              ? `选择提议 ${proposal.operationId}`
                              : `Select proposal ${proposal.operationId}`}
                            checked={isChecked}
                            data-testid={`proposal-select-${proposal.proposalId}`}
                            disabled={!isBatchable || mutationPending || (!isChecked && batchCapReached)}
                            onCheckedChange={checked => toggleSelection(proposal.proposalId, checked)}
                          />
                        </div>
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-xs font-semibold text-foreground">
                              {proposal.operationId}
                            </span>
                            <Badge variant={isBatchable ? 'secondary' : 'outline'}>
                              {isBatchable
                                ? (zh ? '批量确认' : 'Batch')
                                : (zh ? '逐条审批' : 'Per-item')}
                            </Badge>
                            {proposal.subjectKind !== null ? (
                              <Badge className="font-mono text-[10px]" variant="outline">
                                {proposal.subjectKind}:{proposal.subjectId}
                              </Badge>
                            ) : (
                              <Badge className="text-[10px]" variant="outline">
                                {zh ? '非患者运维' : 'Non-patient'}
                              </Badge>
                            )}
                          </div>
                          <p className="text-xs text-foreground">{proposal.rationale}</p>
                          <p className="text-[11px] text-muted-foreground">
                            {proposal.operationSummary}
                          </p>
                          <p className="font-mono text-[11px] text-muted-foreground">
                            {zh ? '提出者：' : 'Proposer: '}
                            {proposal.proposedByActorId}
                          </p>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2 self-end sm:self-center">
                        <Button
                          data-agent-confirm={zh
                            ? `批准第 ② 档操作提议 ${proposal.operationId}`
                            : `Approve proposal ${proposal.operationId}`}
                          data-testid={`proposal-approve-${proposal.proposalId}`}
                          disabled={mutationPending}
                          onClick={() => approveMutation.mutate([proposal.proposalId])}
                          size="sm"
                          type="button"
                        >
                          <CheckCircle2Icon aria-hidden="true" className="size-3.5" />
                          {zh ? '批准' : 'Approve'}
                        </Button>
                        <Button
                          data-agent-confirm={zh
                            ? `拒绝第 ② 档操作提议 ${proposal.operationId}`
                            : `Reject proposal ${proposal.operationId}`}
                          data-testid={`proposal-reject-${proposal.proposalId}`}
                          disabled={mutationPending}
                          onClick={() => rejectMutation.mutate(proposal.proposalId)}
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          <XCircleIcon aria-hidden="true" className="size-3.5" />
                          {zh ? '拒绝' : 'Reject'}
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </SettingsCard>
          ))}
        </div>
      )}
    </div>
  )
}
