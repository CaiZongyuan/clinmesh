import { currentPreview, invalidatesPreview, matchesPreviewScope } from './current-preview.ts'
import type { AgentActionApproveResponseData, AgentActionProposal, AgentActionRejectResponseData } from '@clinmesh/contracts/agent-actions'
import {
  previewClinicalChangesetSignInputSchema,
  CLINICAL_PROPOSAL_ERROR_CODES,
  type ChangesetGroupClinicalOverrideInput,
  type ChangesetSignPreviewGroupResult,
  type ClinicalChangesetGroupView,
  type ClinicalChangesetSignPreviewResult,
  type ClinicalChangesetView,
} from '@clinmesh/contracts/clinical-proposal'
import {
  clinicalQualityAlertCodeSchema,
  type ClinicalOverrideReason,
  type ClinicalQualityAlertCode,
} from '@clinmesh/contracts/clinical-quality'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { Spinner } from '@clinmesh/ui/components/spinner'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ShieldAlertIcon,
  XIcon,
} from 'lucide-react'
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  locateSignIssues,
  outpatientSignAction,
  resolvePrescriptionSplitPreview,
  signFacts,
  type SignItemName,
} from './sign-facts.ts'
import type { ClinicalSignPaperMeta } from './clinical-sign-paper.tsx'
import { locateClinicalProposalTarget } from './locator-store.ts'
import {
  checkOutpatientPrerequisites,
  computeSafeSubsetAfterSkippingBlocked,
  formatGroupItemSummary,
  formatPrescriptionSplitBreakdown,
  groupHasHardBlock,
  groupHasWarning,
  resolveCorrectionTarget,
  resolveModalScopeToggle,
  type OutpatientPrerequisiteContext,
  type OutpatientPrerequisiteStatus,
} from './sign-bar-model.ts'
import { ApiClientError } from '../../shell/api-client.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { WorkspaceActionBar } from '../../shell/workspace-card-layout.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import {
  countTotalSafeUnadoptedDrafts,
  formatChangesetGroupLabel,
  listAttentionGroups,
  listSignableDraftGroups,
  type OutpatientChangesetSection,
} from './merge-layer.ts'

const loadSignReviewDialog = () => import('./clinical-sign-review-dialog.tsx').then(mod => ({ default: mod.ClinicalSignReviewDialog }))
const ClinicalSignReviewDialog = lazyWorkspace(loadSignReviewDialog, 'overlay')

function formatSignBarError(error: unknown, locale: WorkspaceLocale): string {
  if (error instanceof ApiClientError && error.code.startsWith('CHANGESET_') && locale === 'zh-CN' && error.message.trim().length > 0) {
    return error.message
  }
  const messages = getWorkspaceMessages(locale)
  if (error instanceof ApiClientError
    && (error.code === 'PRESCRIPTION_ALLERGY_CONFLICT' || error.code === 'MEDICATION_ALLERGY_CONFLICT')) {
    return messages.prescriptionIssueReason_allergyConflict
  }
  return error instanceof Error
    ? getWorkspaceErrorMessage(error, messages)
    : messages.serviceErrorDescription
}

interface PrerequisiteUnsignedNotice {
  readonly clinicalNoteSigned: boolean
  readonly primaryDiagnosisConfirmed: boolean
  readonly originalSelectedGroupIds: readonly string[]
}

function parsePrerequisiteDetails(error: ApiClientError): {
  readonly clinicalNoteSigned: boolean
  readonly primaryDiagnosisConfirmed: boolean
} {
  const details = error.details
  if (details !== null && typeof details === 'object' && !Array.isArray(details)) {
    const rec = details as Record<string, unknown>
    return {
      clinicalNoteSigned: rec.clinicalNoteSigned === true,
      primaryDiagnosisConfirmed: rec.primaryDiagnosisConfirmed === true,
    }
  }
  return { clinicalNoteSigned: false, primaryDiagnosisConfirmed: false }
}

function collectOverridableAlertCodes(group: ChangesetSignPreviewGroupResult): ClinicalQualityAlertCode[] {
  const codes: ClinicalQualityAlertCode[] = []
  const seen = new Set<ClinicalQualityAlertCode>()
  for (const issue of group.issues) {
    if (issue.severity !== 'warning' || !issue.overridable) continue
    const parsed = clinicalQualityAlertCodeSchema.safeParse(issue.code)
    if (parsed.success && !seen.has(parsed.data)) {
      seen.add(parsed.data)
      codes.push(parsed.data)
    }
  }
  return codes
}

function extractProposalSummary(proposal: AgentActionProposal, zh: boolean): string {
  const summary = proposal.operationSummary.trim()
  if (summary.length > 0) return summary
  return zh ? `待批准操作（${proposal.operationId}）` : `Pending action (${proposal.operationId})`
}

// 与 agentActionApproveInputSchema 的单次提交上限一致。
const APPROVAL_BATCH_LIMIT = 50

function approvalReason(code: string | undefined, zh: boolean, operationId?: string) {
  switch (code) {
    case 'VERSION_CONFLICT':
    case 'EXPECTED_VERSION_CONFLICT':
    case 'INPATIENT_DRG_REVIEW_STALE':
      if (operationId === 'inpatient.drg.review.todo.act' || operationId === 'inpatient.drg.review.handoff') {
        return zh ? '待办版本已变化' : 'Task version changed'
      }
      return zh ? '记录版本变化，请重新核对' : 'Record version changed. Review again.'
    case 'PROPOSAL_NOT_BATCH_APPROVABLE':
      return zh ? '审批策略已变更，请逐条批准' : 'Approval policy changed. Approve individually.'
    case 'PROPOSAL_SELF_APPROVAL_FORBIDDEN':
      return zh ? '不能审批本人提出的操作' : 'You cannot approve your own proposal.'
    case 'PROPOSAL_NOT_PENDING':
      return zh ? '提议已不在待批状态' : 'Proposal is no longer pending.'
    case 'PROPOSAL_NOT_FOUND':
      return zh ? '找不到该提议' : 'Proposal not found.'
    case 'FORBIDDEN':
    case 'ROLE_NOT_ALLOWED':
      return zh ? '当前角色无审批权限' : 'Your role cannot approve this proposal.'
    default:
      return zh ? '审批未完成，请刷新后核对提议状态' : 'Approval incomplete. Refresh to check the proposal status.'
  }
}

function approvalError(error: unknown, zh: boolean) {
  return approvalReason(error instanceof ApiClientError ? error.code : undefined, zh)
}

interface ApprovalFeedback {
  proposal: AgentActionProposal
  success: boolean
  terminal: boolean
  message: string
}

function ProposalDetails({ proposal, zh }: { proposal: AgentActionProposal; zh: boolean }) {
  const patientLevel = proposal.subjectKind === 'patient' || proposal.subjectKind === null
  const parameters = proposal.input && typeof proposal.input === 'object' && !Array.isArray(proposal.input)
    ? Object.entries(proposal.input).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(' · ')
    : JSON.stringify(proposal.input)
  return (
    <div className="min-w-0 flex-1 basis-48 space-y-1 wrap-anywhere">
      <span className="font-medium">{extractProposalSummary(proposal, zh)}</span>
      <p>{patientLevel
        ? (zh ? `患者级 · ${proposal.patientId}` : `Patient · ${proposal.patientId}`)
        : (zh ? `当前就诊 · ${proposal.subjectId}` : `Current visit · ${proposal.subjectId}`)}</p>
      <p>{zh ? '参数' : 'Parameters'} · {parameters || '—'}</p>
      <p className="whitespace-pre-wrap">{zh ? '理由' : 'Rationale'} · {proposal.rationale}</p>
    </div>
  )
}

export interface ClinicalSignBarProps {
  readonly changeset: ClinicalChangesetView | null
  readonly pendingActionProposals: readonly AgentActionProposal[]
  readonly locale: WorkspaceLocale
  readonly previewPending?: boolean | undefined
  readonly signPending?: boolean | undefined
  readonly approvalPending?: boolean | undefined
  readonly priorNote?: Pick<ClinicalChangesetGroupView, 'payload' | 'fieldOrigins'> | undefined
  readonly outpatientPrerequisites?: OutpatientPrerequisiteStatus | undefined
  readonly previewNoteRef?: React.Ref<() => void>
  readonly onPreviewSign: (selectedGroupIds: readonly string[]) => Promise<ClinicalChangesetSignPreviewResult>
  readonly onSign: (input: {
    readonly expectedRev: number
    readonly selectedGroupIds: readonly string[]
    readonly confirmReportReview?: boolean
    readonly previewDigest: string
    readonly expectedVersions: Record<string, string>
    readonly groupOverrides?: readonly ChangesetGroupClinicalOverrideInput[]
  }) => Promise<unknown>
  readonly onApproveActionProposals: (proposalIds: readonly string[]) => Promise<AgentActionApproveResponseData>
  readonly onRejectActionProposal: (proposalId: string) => Promise<AgentActionRejectResponseData>
  readonly onNavigateToSection?: ((section: OutpatientChangesetSection) => void) | undefined
  readonly onFocusRecovery?: (() => void) | undefined
  readonly ariaLabel?: string | undefined
  readonly fallback?: ReactNode
  readonly center?: ReactNode
  readonly getItemName?: SignItemName
  readonly hospitalMedicationIds?: ReadonlySet<string> | undefined
  readonly getGroupLabel?: ((group: ClinicalChangesetGroupView) => string) | undefined
  readonly paperMeta?: ClinicalSignPaperMeta | undefined
  readonly className?: string | undefined
}

/**
 * 共享中栏底部签批栏（供门诊、住院与退回处理复用，A + C 融合交互）：
 * - 无已采纳待签批内容且无待批准操作时不出现（仅有待采纳草稿时同样不出现）；
 * - 多组待签时右下角呈现紧邻主按钮的分段触发器与向上锚定 Popover（恒定单行，不顶推正文）；
 * - 退回或刷新恢复的预演阻塞以左下角紧凑状态胶囊收敛，点击展开浮层定位；
 * - 门诊核对弹窗支持顶部范围改选、全 4 分区直达修正、单组移出及依赖感知一键跳过拦截并原地重演；
 * - 住院单组且预演无提示时保持原位确认，多组／有提示／预演降级时走汇总确认；
 * - 签批与批准按钮均标记 `data-agent-confirm`。
 */
export function ClinicalSignBar({
  changeset,
  pendingActionProposals: proposals,
  locale,
  previewPending: externalPreviewPending = false,
  signPending: mutationPending = false,
  approvalPending = false,
  onPreviewSign,
  priorNote,
  outpatientPrerequisites,
  previewNoteRef,
  onSign,
  onApproveActionProposals,
  onRejectActionProposal,
  onNavigateToSection,
  onFocusRecovery,
  fallback,
  center,
  ariaLabel,
  getGroupLabel,
  getItemName,
  hospitalMedicationIds,
  paperMeta,
  className,
}: ClinicalSignBarProps): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const rejectLabel = zh ? '拒绝' : 'Reject'
  const labelForGroup = (group: Pick<ClinicalChangesetGroupView, 'groupId' | 'groupKind' | 'investigationKind'>) => {
    const full = changeset?.groups.find(item => item.groupId === group.groupId)
    return full && getGroupLabel ? getGroupLabel(full) : formatChangesetGroupLabel(group.groupKind, group.investigationKind, locale)
  }
  const signableGroups = useMemo(() => listSignableDraftGroups(changeset), [changeset])
  const attentionGroups = useMemo(() => listAttentionGroups(changeset), [changeset])
  const totalUnadoptedDrafts = useMemo(() => countTotalSafeUnadoptedDrafts(changeset), [changeset])

  // 默认勾选全部可签批组；随可签批组变化自动同步新增项并剔除已签完项
  const signableIdsKey = signableGroups.map(group => group.groupId).join('|')
  const [unselectedIds, setUnselectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [openPopover, setOpenPopover] = useState<'scope' | 'issues' | 'approvals' | null>(null)
  const groupSelectorOpen = openPopover === 'scope'
  const singleIssuePopoverOpen = openPopover === 'issues'
  const approvalsExpanded = openPopover === 'approvals'
  const scopeClosedInCurrentTickRef = useRef(false)
  const suppressNextScopePillClickRef = useRef(false)
  const handlePopoverOpenChange = useCallback((kind: 'scope' | 'issues' | 'approvals', open: boolean) => {
    setOpenPopover((current) => {
      if (!open && kind === 'scope' && current === 'scope') {
        scopeClosedInCurrentTickRef.current = true
        queueMicrotask(() => { scopeClosedInCurrentTickRef.current = false })
      }
      return open ? kind : current === kind ? null : current
    })
  }, [])
  const handleScopePillPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (groupSelectorOpen || scopeClosedInCurrentTickRef.current) {
      suppressNextScopePillClickRef.current = true
    }
  }
  const handleScopePillClick = () => {
    if (suppressNextScopePillClickRef.current) {
      suppressNextScopePillClickRef.current = false
      handlePopoverOpenChange('scope', false)
      return
    }
    handlePopoverOpenChange('scope', !groupSelectorOpen)
  }

  // 预演与确认状态
  const [confirmation, setConfirmation] = useState<{
    preview: ClinicalChangesetSignPreviewResult
    source: ClinicalChangesetView | null
  } | null>(null)
  const latest = currentPreview(changeset)
  const [confirmationMode, setConfirmationMode] = useState<'idle' | 'inline' | 'summary'>('idle')
  const [summaryDialogMounted, setSummaryDialogMounted] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [modalRechecking, setModalRechecking] = useState(false)
  const [modalScopeNotice, setModalScopeNotice] = useState<string | null>(null)
  const previewSeqRef = useRef(0)
  const previewPending = previewing || externalPreviewPending
  // 预演响应可先于查询缓存的渲染到达。只在原视图上接纳响应，重取后以服务端发布为准；
  // 弹窗内原地重演期间保活当前弹窗视图，避免中间缓存刷新引发短暂关闭重挂。
  const source = confirmation?.source
  const unchangedView = source === changeset || (source?.lastPreview === undefined && changeset?.lastPreview === undefined
    && source?.groups.every(group => changeset?.groups.includes(group)))
  const keepingModalForRecheck = modalRechecking
    && confirmation !== null
    && changeset !== null
    && changeset.status !== 'closed'
    && source?.patientId === changeset.patientId
    && changeset.changesetId === confirmation.preview.changesetId
    && changeset.rev <= confirmation.preview.rev
    && changeset.subjectKind === confirmation.preview.subjectKind
    && changeset.subjectId === confirmation.preview.subjectId
  const activePreview = confirmation && changeset && source?.patientId === changeset.patientId
    && (keepingModalForRecheck
      || (matchesPreviewScope(changeset, confirmation.preview)
        && (unchangedView || (latest?.payloadDigest === confirmation.preview.payloadDigest && latest.checkedAt === confirmation.preview.checkedAt))))
    ? confirmation.preview : null
  const [submitting, setSubmitting] = useState(false)
  const signPending = submitting || mutationPending
  const [prerequisiteNotice, setPrerequisiteNotice] = useState<PrerequisiteUnsignedNotice | null>(null)
  const [overrideReasonCode, setOverrideReasonCode] = useState<ClinicalOverrideReason>('clinical-judgement')
  const [overrideNote, setOverrideNote] = useState('')
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    setActionError(null)
    setOpenPopover(null)
    setModalScopeNotice(null)
  }, [changeset?.changesetId, changeset?.patientId, changeset?.subjectId])

  useEffect(() => {
    setUnselectedIds((prev) => {
      if (prev.size === 0) return prev
      // 仅剩 1 个可签批组时隐藏分组勾选器，必须自动恢复选中避免 0 选中死锁
      if (signableGroups.length <= 1) return new Set()
      const validIds = new Set(signableGroups.map(group => group.groupId))
      const next = new Set([...prev].filter(id => validIds.has(id)))
      return next.size === prev.size ? prev : next
    })
    setOpenPopover((current) => {
      if (signableGroups.length <= 1 && current === 'scope') return null
      if (signableGroups.length > 1 && current === 'issues') return null
      return current
    })
  }, [signableIdsKey, signableGroups])

  const resetConfirmation = useCallback(() => {
    previewSeqRef.current += 1
    setConfirmation(null)
    setConfirmationMode('idle')
    setPreviewing(false)
    setModalRechecking(false)
    setModalScopeNotice(null)
    setOverrideNote('')
    setOverrideReasonCode('clinical-judgement')
    setActionError(null)
  }, [])

  useEffect(() => {
    if (!confirmation || activePreview) return
    const { preview, source: confirmationSource } = confirmation
    // 保存回执可已渲染到预演修订，发布快照的查询通知仍在途。等待通知时不开放签署。
    if (previewPending && changeset && changeset.status !== 'closed' && changeset.patientId === confirmationSource?.patientId
      && changeset.changesetId === preview.changesetId && changeset.rev <= preview.rev
      && changeset.subjectKind === preview.subjectKind && changeset.subjectId === preview.subjectId) return
    resetConfirmation()
  }, [activePreview, changeset, confirmation, previewPending, resetConfirmation])

  const [results, setResults] = useState<ApprovalFeedback[]>([])
  const [completed, setCompleted] = useState<ReadonlySet<string>>(() => new Set())
  const pendingActionProposals = proposals.filter(item => !completed.has(item.proposalId))
  const feedback = results.length > 0 ? (
    <section aria-live="polite" className="max-h-[30vh] overflow-y-auto rounded-md border bg-card p-2 text-xs">
      <div className="flex items-center justify-between">
        <strong>{zh ? '审批结果' : 'Approval results'}</strong>
        <Button type="button" size="sm" variant="ghost" onClick={() => setResults([])}>
          {zh ? '关闭结果' : 'Dismiss results'}
        </Button>
      </div>
      <ul className="space-y-2">
        {results.map(({ proposal, message, success }) => (
          <li key={proposal.proposalId} className="border-t pt-1">
            <strong className={success ? 'text-foreground' : 'text-destructive'}>{message}</strong>
            <ProposalDetails proposal={proposal} zh={zh} />
          </li>
        ))}
      </ul>
    </section>
  ) : null

  // 若无任何待批准项则自动收起审批浮层
  useEffect(() => {
    if (pendingActionProposals.length === 0 && approvalsExpanded) {
      setOpenPopover(null)
    }
  }, [approvalsExpanded, pendingActionProposals.length])

  const selectedGroups = useMemo(
    () => signableGroups.filter(group => !unselectedIds.has(group.groupId)),
    [signableGroups, unselectedIds],
  )
  const batchApprovableProposals = pendingActionProposals.filter(item => item.approvalMode === 'batch')

  const batch = batchApprovableProposals.slice(0, APPROVAL_BATCH_LIMIT)
  const limited = batch.length < batchApprovableProposals.length
  const batchLabel = limited
    ? (zh ? `批准前 ${batch.length} 条可批项（共 ${batchApprovableProposals.length} 条）` : `Approve first ${batch.length} of ${batchApprovableProposals.length} eligible actions`)
    : (zh ? `全部批准（${batch.length}）` : `Approve all (${batch.length})`)

  const signableIdSet = useMemo(
    () => new Set(signableGroups.map(group => group.groupId)),
    [signableGroups],
  )

  const latestPreviewByGroupId = useMemo(() => {
    const map = new Map<string, ChangesetSignPreviewGroupResult>()
    if (latest !== null) {
      for (const group of latest.groups) {
        if (signableIdSet.has(group.groupId)) {
          map.set(group.groupId, group)
        }
      }
    }
    return map
  }, [latest, signableIdSet])

  const activePreviewByGroupId = useMemo(() => {
    const map = new Map<string, ChangesetSignPreviewGroupResult>()
    if (activePreview !== null) {
      for (const group of activePreview.groups) {
        map.set(group.groupId, group)
      }
    }
    return map
  }, [activePreview])

  const signableCount = signableGroups.length
  const selectedCount = selectedGroups.length
  const outpatient = changeset?.subjectKind === 'outpatient'
  const reviewLabel = outpatient ? outpatientSignAction(selectedGroups, zh, latestPreviewByGroupId, hospitalMedicationIds).review : null
  const signLabel = outpatient && activePreview
    ? outpatientSignAction(
        signableGroups.filter(group => activePreview.selectedGroupIds.includes(group.groupId)),
        zh,
        activePreviewByGroupId,
        hospitalMedicationIds,
      ).sign
    : null
  const pendingApprovalCount = pendingActionProposals.length
  const selection = previewClinicalChangesetSignInputSchema.shape.selectedGroupIds.safeParse(selectedGroups.map(group => group.groupId))
  const exceedsCapacity = !selection.success && selection.error.issues.some(issue => issue.code === 'too_big')

  const restoredIssues = useMemo(
    () => (confirmationMode === 'idle' && latest !== null
      ? latest.groups.filter(group => signableIdSet.has(group.groupId) && group.issues.length > 0)
      : []),
    [confirmationMode, latest, signableIdSet],
  )
  const restoredHardGroups = useMemo(
    () => restoredIssues.filter(group => groupHasHardBlock(group)),
    [restoredIssues],
  )
  const restoredWarningGroups = useMemo(
    () => restoredIssues.filter(group => groupHasWarning(group)),
    [restoredIssues],
  )

  useEffect(() => {
    if (restoredIssues.length === 0 && singleIssuePopoverOpen) {
      setOpenPopover(null)
    }
  }, [restoredIssues.length, singleIssuePopoverOpen])

  const prerequisiteContext = useMemo<OutpatientPrerequisiteContext>(() => ({
    outpatient,
    signableGroups,
    prerequisites: outpatientPrerequisites,
    hasPriorNote: priorNote !== undefined,
  }), [outpatient, outpatientPrerequisites, priorNote, signableGroups])

  const proactivePrereq = useMemo(
    () => checkOutpatientPrerequisites(prerequisiteContext, selectedGroups, {
      inferUnsignedFromSignableDrafts: false,
    }),
    [prerequisiteContext, selectedGroups],
  )

  const toggleGroupSelection = (groupId: string, checked: boolean) => {
    setUnselectedIds((prev) => {
      const next = new Set(prev)
      if (checked) {
        next.delete(groupId)
      } else {
        next.add(groupId)
      }
      return next
    })
    setPrerequisiteNotice(null)
    setActionError(null)
  }

  const runPreviewForGroups = async (
    groupIds: readonly string[],
    options?: {
      readonly forceSummaryModal?: boolean
      readonly keepModalOpen?: boolean
      readonly onSuccess?: () => void
    },
  ) => {
    if (groupIds.length === 0) return
    const seq = ++previewSeqRef.current
    void loadSignReviewDialog()
    setActionError(null)
    setPrerequisiteNotice(null)
    setOpenPopover(null)
    setPreviewing(true)
    if (options?.keepModalOpen === true) {
      setModalRechecking(true)
    }
    try {
      const preview = await onPreviewSign(groupIds)
      if (seq !== previewSeqRef.current) return
      options?.onSuccess?.()
      setConfirmation({ preview, source: changeset })
      if (options?.keepModalOpen === true) {
        setOverrideNote('')
        setOverrideReasonCode('clinical-judgement')
      }
      const shouldOpenSummary = options?.keepModalOpen === true
        || preview.subjectKind === 'outpatient'
        || options?.forceSummaryModal === true
        || preview.requiresSummaryConfirmation
        || preview.degraded
        || !preview.canSign
        || preview.groups.length > 1
        || preview.groups.some(group => group.issues.length > 0)
      if (shouldOpenSummary) {
        setSummaryDialogMounted(true)
      }
      setConfirmationMode(shouldOpenSummary ? 'summary' : 'inline')
    } catch (error) {
      if (seq !== previewSeqRef.current) return
      if (
        error instanceof ApiClientError
        && error.status === 409
        && error.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_PREREQUISITE_UNSIGNED
      ) {
        const parsed = parsePrerequisiteDetails(error)
        setPrerequisiteNotice({
          clinicalNoteSigned: parsed.clinicalNoteSigned,
          primaryDiagnosisConfirmed: parsed.primaryDiagnosisConfirmed,
          originalSelectedGroupIds: [...groupIds],
        })
        resetConfirmation()
        return
      }
      setActionError(formatSignBarError(error, locale))
    } finally {
      if (seq === previewSeqRef.current) {
        setPreviewing(false)
        setModalRechecking(false)
      }
    }
  }

  const currentNote = signableGroups.find(group => group.groupKind === 'clinical-note')
  const noteGroup = currentNote && priorNote ? {
    ...currentNote,
    payload: { ...priorNote.payload, ...currentNote.payload },
    fieldOrigins: { ...priorNote.fieldOrigins, ...currentNote.fieldOrigins },
  } : currentNote
  useImperativeHandle(previewNoteRef, () => () => {
    if (noteGroup && !previewPending && !signPending) void runPreviewForGroups([noteGroup.groupId])
  })

  // B1：无已采纳待签批内容且无待批准操作时不出现（不保留空栏）
  if (signableCount === 0 && pendingApprovalCount === 0) {
    return feedback || fallback ? <>{feedback}{fallback}</> : null
  }

  const handleBundlePrerequisiteSign = async () => {
    if (prerequisiteNotice === null) return
    const extraIds: string[] = []
    if (!prerequisiteNotice.clinicalNoteSigned) {
      if (noteGroup !== undefined) extraIds.push(noteGroup.groupId)
    }
    if (!prerequisiteNotice.primaryDiagnosisConfirmed) {
      const dxGroup = signableGroups.find(group => group.groupKind === 'diagnosis-set')
      if (dxGroup !== undefined) extraIds.push(dxGroup.groupId)
    }
    const mergedIds = [...new Set([...extraIds, ...prerequisiteNotice.originalSelectedGroupIds])]
    setUnselectedIds((prev) => {
      const next = new Set(prev)
      for (const id of mergedIds) next.delete(id)
      return next
    })
    await runPreviewForGroups(mergedIds, { forceSummaryModal: true })
  }

  const overridableGroupsInPreview = activePreview === null
    ? []
    : activePreview.groups
        .map(group => ({
          group,
          alertCodes: collectOverridableAlertCodes(group),
        }))
        .filter(item => item.alertCodes.length > 0)

  const requiresOverrideNote = overridableGroupsInPreview.length > 0
  const trimmedOverrideNote = overrideNote.trim()
  const overrideReady = !requiresOverrideNote || trimmedOverrideNote.length >= 4

  const factsByGroup = new Map<string, ReturnType<typeof signFacts>>()
  let namesReady = true
  if (activePreview) {
    for (const id of activePreview.selectedGroupIds) {
      const selected = signableGroups.find(group => group.groupId === id)
      if (!selected || changeset?.rev !== activePreview.rev || changeset.changesetId !== activePreview.changesetId) {
        namesReady = false
        continue
      }
      const facts = signFacts(noteGroup?.groupId === id ? noteGroup : selected, zh, getItemName)
      factsByGroup.set(id, facts)
      if (facts.some(fact => fact.unresolved)) namesReady = false
    }
  }

  const executeSign = async () => {
    if (signPending || previewPending || activePreview === null || !activePreview.canSign || !namesReady || !overrideReady) return
    setSubmitting(true)
    // 单组无风险的门诊提交不阻塞切换页签。放行说明仍留在核对窗口等待回执。
    if (outpatient && !activePreview.degraded && !activePreview.requiresSummaryConfirmation
      && activePreview.groups.length === 1 && activePreview.groups[0]?.issues.length === 0) resetConfirmation()
    setActionError(null)
    const groupOverrides: ChangesetGroupClinicalOverrideInput[] = overridableGroupsInPreview.map(
      ({ group, alertCodes }) => ({
        groupId: group.groupId,
        override: {
          acknowledgedAlerts: alertCodes,
          reasonCode: overrideReasonCode,
          note: trimmedOverrideNote,
        },
      }),
    )
    try {
      await onSign({
        expectedRev: activePreview.rev,
        selectedGroupIds: activePreview.selectedGroupIds,
        previewDigest: activePreview.payloadDigest,
        ...(activePreview.reportReview ? { confirmReportReview: true } : {}),
        expectedVersions: activePreview.expectedVersions,
        ...(groupOverrides.length > 0 ? { groupOverrides } : {}),
      })
      setUnselectedIds(new Set())
      setOpenPopover(null)
      resetConfirmation()
    } catch (error) {
      if (invalidatesPreview(error)) resetConfirmation()
      setActionError(formatSignBarError(error, locale))
    } finally {
      setSubmitting(false)
    }
  }

  const recordResults = (entries: ApprovalFeedback[]) => {
    const ids = new Set(entries.map(item => item.proposal.proposalId))
    setResults(previous => [...entries, ...previous.filter(item => !ids.has(item.proposal.proposalId))])
    setCompleted(previous => new Set([...previous, ...entries.filter(item => item.terminal).map(item => item.proposal.proposalId)]))
  }

  const approve = async (selected: readonly AgentActionProposal[]) => {
    try {
      const response = await onApproveActionProposals(selected.map(item => item.proposalId))
      recordResults(selected.map(proposal => {
        const matches = response.results.filter(item => item.proposalId === proposal.proposalId)
        const result = matches.length === 1 ? matches[0] : undefined
        const target = result?.proposal?.proposalId === proposal.proposalId ? result.proposal : null
        const success = result?.ok === true && result.error === null && target?.status === 'executed'
        const message = success ? (zh ? '已执行' : 'Executed')
          : result?.error ? `${zh ? '执行失败' : 'Execution failed'} · ${approvalReason(result.error.code, zh, proposal.operationId)}`
            : (zh ? '执行结果未确认' : 'Execution unconfirmed')
        return { proposal, success, message, terminal: target !== null && target.status !== 'pending' }
      }))
    } catch (error) {
      recordResults(selected.map(proposal => ({ proposal, success: false, terminal: false, message: approvalError(error, zh) })))
    }
  }

  const reject = async (proposal: AgentActionProposal) => {
    try {
      const response = await onRejectActionProposal(proposal.proposalId)
      const success = response.proposal.proposalId === proposal.proposalId && response.proposal.status === 'rejected'
      recordResults([{ proposal, success, terminal: success, message: success
        ? (zh ? '已拒绝' : 'Rejected') : (zh ? '拒绝结果未确认' : 'Rejection unconfirmed') }])
    } catch (error) {
      recordResults([{ proposal, success: false, terminal: false, message: approvalError(error, zh) }])
    }
  }

  const hasAttentionBlocker = attentionGroups.length > 0
  const noteDraftGroup = noteGroup
  const diagnosisDraftGroup = signableGroups.find(group => group.groupKind === 'diagnosis-set')
  const canBundleSignMissingPrerequisites = prerequisiteNotice !== null
    && (prerequisiteNotice.clinicalNoteSigned || noteDraftGroup !== undefined)
    && (prerequisiteNotice.primaryDiagnosisConfirmed || diagnosisDraftGroup !== undefined)

  const canAutoSelectProactivePrerequisites = !proactivePrereq.ok
    && (!proactivePrereq.missingNote || noteDraftGroup !== undefined)
    && (!proactivePrereq.missingDiagnosis || diagnosisDraftGroup !== undefined)

  const handleAutoSelectProactivePrerequisites = () => {
    setUnselectedIds((prev) => {
      const next = new Set(prev)
      if (proactivePrereq.missingNote && noteDraftGroup !== undefined) next.delete(noteDraftGroup.groupId)
      if (proactivePrereq.missingDiagnosis && diagnosisDraftGroup !== undefined) next.delete(diagnosisDraftGroup.groupId)
      return next
    })
    setPrerequisiteNotice(null)
    setActionError(null)
  }

  const handleUncheckBlockedGroups = () => {
    if (restoredHardGroups.length === 0) return
    setUnselectedIds((prev) => {
      const next = new Set(prev)
      for (const group of restoredHardGroups) {
        next.add(group.groupId)
      }
      return next
    })
    setPrerequisiteNotice(null)
    setActionError(null)
  }

  const navigateToCorrection = (
    previewGroup: ChangesetSignPreviewGroupResult,
    draftGroup?: ClinicalChangesetGroupView | undefined,
  ) => {
    if (!outpatient) return
    const target = resolveCorrectionTarget(previewGroup, draftGroup)
    if (target === null) return
    setOpenPopover(null)
    resetConfirmation()
    onNavigateToSection?.(target.section)
    locateClinicalProposalTarget({
      targetKind: target.fieldPath !== undefined ? 'field' : 'section',
      section: target.section,
      ...(target.investigationKind !== undefined ? { investigationKind: target.investigationKind } : {}),
      ...(target.fieldPath !== undefined ? { fieldPath: target.fieldPath } : {}),
      ...(target.primaryDiagnosis === true ? { primaryDiagnosis: true } : {}),
      focusTarget: true,
      groupId: target.groupId,
      groupKind: target.groupKind,
    })
  }

  const singleInlineGroup: ClinicalChangesetGroupView | undefined = confirmationMode === 'inline' && activePreview !== null
    ? signableGroups.find(group => group.groupId === activePreview.selectedGroupIds[0])
    : undefined

  // 核对弹窗内安全子集与改选逻辑（A + C 闭环）
  const modalSafeSubset = activePreview === null
    ? null
    : computeSafeSubsetAfterSkippingBlocked(prerequisiteContext, activePreview)

  const modalBusy = previewPending || signPending

  const handleModalScopeToggle = (groupId: string, checked: boolean) => {
    if (activePreview === null || modalBusy) return
    const currentPreviewSet = new Set(activePreview.selectedGroupIds)
    const effectiveUnselected = new Set(
      signableGroups.filter(group => !currentPreviewSet.has(group.groupId)).map(group => group.groupId),
    )
    const { nextUnselectedIds, nextSelectedIds, syncNotice } = resolveModalScopeToggle(prerequisiteContext, {
      groupId,
      checked,
      currentUnselectedIds: effectiveUnselected,
    })
    const nextScopeNotice = syncNotice === 'auto-added-prerequisites'
      ? (zh ? '已自动勾选前置门诊病历／主诊断，确保开立医嘱满足签署顺序。' : 'Automatically included prerequisite note/diagnosis.')
      : syncNotice === 'auto-removed-dependents'
        ? (zh ? '已同步移出依赖前置病历／主诊断的检验或处方分组。' : 'Removed dependent order groups requiring note/diagnosis.')
        : null
    if (nextSelectedIds.length === 0) {
      setModalScopeNotice(
        syncNotice === 'auto-removed-dependents'
          ? (zh
            ? '移出前置病历／主诊断后本次已无可独立签批的分组，请先前往修改前置项。'
            : 'Removing the prerequisite leaves no independent groups to sign; edit the prerequisite first.')
          : (zh
            ? '至少需保留 1 个签批分组；如需放弃本次核对，请点击「返回修改」。'
            : 'Keep at least one group selected, or choose Cancel to return.'),
      )
      return
    }
    void runPreviewForGroups(nextSelectedIds, {
      forceSummaryModal: true,
      keepModalOpen: true,
      onSuccess: () => {
        setUnselectedIds(nextUnselectedIds)
        setModalScopeNotice(nextScopeNotice)
      },
    })
  }

  const canRemoveGroupInModal = (groupId: string): boolean => {
    if (activePreview === null || activePreview.groups.length <= 1) return false
    const currentPreviewSet = new Set(activePreview.selectedGroupIds)
    const effectiveUnselected = new Set(
      signableGroups.filter(group => !currentPreviewSet.has(group.groupId)).map(group => group.groupId),
    )
    const { nextSelectedIds } = resolveModalScopeToggle(prerequisiteContext, {
      groupId,
      checked: false,
      currentUnselectedIds: effectiveUnselected,
    })
    return nextSelectedIds.length > 0
  }

  const handleSkipBlockedInModal = () => {
    if (modalSafeSubset === null || modalSafeSubset.safeGroupIds.length === 0 || modalBusy) return
    const keepSet = new Set(modalSafeSubset.safeGroupIds)
    const nextUnselectedIds = new Set(
      signableGroups.filter(group => !keepSet.has(group.groupId)).map(group => group.groupId),
    )
    void runPreviewForGroups(modalSafeSubset.safeGroupIds, {
      forceSummaryModal: true,
      keepModalOpen: true,
      onSuccess: () => {
        setUnselectedIds(nextUnselectedIds)
        setModalScopeNotice(null)
      },
    })
  }

  const hasSelectedHardBlockedInPopover = restoredHardGroups.some(group => !unselectedIds.has(group.groupId))
  const allGroupsSelected = signableCount > 0 && selectedCount === signableCount

  const renderDetailedIssueSnippet = (
    previewGroup: ChangesetSignPreviewGroupResult,
    draftGroup: ClinicalChangesetGroupView | undefined,
  ) => {
    const facts = draftGroup ? signFacts(noteGroup?.groupId === draftGroup.groupId ? noteGroup : draftGroup, zh, getItemName) : []
    const { rows, groupIssues } = locateSignIssues(facts, previewGroup.issues)
    const locatedRowsWithIssues = rows.filter(row => row.issues.length > 0)
    const canFix = outpatient && resolveCorrectionTarget(previewGroup, draftGroup) !== null

    return (
      <div className="flex flex-col gap-1.5">
        {locatedRowsWithIssues.length > 0 ? (
          <ul className="flex flex-col gap-1 text-xs">
            {locatedRowsWithIssues.map(row => (
              <li key={row.rowId} className="flex flex-col gap-0.5">
                <span className="font-medium text-foreground whitespace-pre-wrap">{row.text}</span>
                <SignIssues issues={row.issues} />
              </li>
            ))}
          </ul>
        ) : null}
        <SignIssues issues={groupIssues} />
        {canFix ? (
          <div className="flex justify-end">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => navigateToCorrection(previewGroup, draftGroup)}
            >
              {zh ? '去修改 →' : 'Fix →'}
            </Button>
          </div>
        ) : null}
      </div>
    )
  }

  const renderCompactIssueSnippet = (
    previewGroup: ChangesetSignPreviewGroupResult,
    draftGroup: ClinicalChangesetGroupView | undefined,
  ) => {
    const facts = draftGroup ? signFacts(noteGroup?.groupId === draftGroup.groupId ? noteGroup : draftGroup, zh, getItemName) : []
    const { rows, groupIssues } = locateSignIssues(facts, previewGroup.issues)
    const locatedRowsWithIssues = rows.filter(row => row.issues.length > 0)
    const hasHard = groupHasHardBlock(previewGroup)
    const canFix = outpatient && resolveCorrectionTarget(previewGroup, draftGroup) !== null

    const firstHardRow = locatedRowsWithIssues.find(row => row.issues.some(issue => issue.severity === 'hard-block'))
    const groupHardIssue = groupIssues.find(issue => issue.severity === 'hard-block')
    const firstWarningRow = locatedRowsWithIssues[0]
    const primaryRow = firstHardRow ?? (groupHardIssue !== undefined ? undefined : firstWarningRow)
    const firstIssue = firstHardRow?.issues.find(issue => issue.severity === 'hard-block')
      ?? groupHardIssue
      ?? firstWarningRow?.issues[0]
      ?? groupIssues[0]
    if (firstIssue === undefined) return null

    const rowContext = primaryRow !== undefined && !firstIssue.message.includes(primaryRow.text)
      ? primaryRow.text
      : null
    const extraCount = previewGroup.issues.length - 1

    return (
      <div className={cn(
        'ml-6 flex items-start justify-between gap-2 text-xs',
        hasHard ? 'text-destructive' : 'text-warning',
      )}>
        <div className="min-w-0 flex-1 space-y-0.5">
          {rowContext !== null ? (
            <p className="truncate font-medium text-foreground" title={rowContext}>{rowContext}</p>
          ) : null}
          <p className="line-clamp-2 break-words" title={firstIssue.message}>
            {firstIssue.message}
            {extraCount > 0 ? (zh ? `（另有 ${extraCount} 项）` : ` (+${extraCount} more)`) : ''}
          </p>
        </div>
        {canFix ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="shrink-0"
            onClick={() => navigateToCorrection(previewGroup, draftGroup)}
          >
            {zh ? '去修改 →' : 'Fix →'}
          </Button>
        ) : null}
      </div>
    )
  }

  const missingPrereqNames = [
    proactivePrereq.missingNote ? (zh ? '门诊病历' : 'clinical note') : null,
    proactivePrereq.missingDiagnosis ? (zh ? '主诊断' : 'primary diagnosis') : null,
  ].filter(Boolean).join(zh ? '与' : ' and ')

  const scopePopoverContent = (
    <PopoverContent
      side="top"
      align="end"
      sideOffset={8}
      finalFocus={openPopover !== null ? 'none' : undefined}
      data-changeset-group-selector="true"
      className="flex w-[22rem] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden p-0"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <PopoverTitle className="text-xs font-semibold tabular-nums">
          {zh ? `选择本次签批项（${selectedCount}/${signableCount}）` : `Select items to sign (${selectedCount}/${signableCount})`}
        </PopoverTitle>
        <div className="flex items-center gap-1">
          {hasSelectedHardBlockedInPopover ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={handleUncheckBlockedGroups}
            >
              {zh ? '剔除拦截项' : 'Exclude blocked'}
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              if (allGroupsSelected) {
                setUnselectedIds(new Set(signableGroups.map(group => group.groupId)))
              } else {
                setUnselectedIds(new Set())
              }
              setPrerequisiteNotice(null)
              setActionError(null)
            }}
          >
            {allGroupsSelected ? (zh ? '清空' : 'Clear') : (zh ? '全选' : 'Select all')}
          </Button>
        </div>
      </div>

      <div className="flex max-h-72 flex-col gap-1 overflow-y-auto p-1.5">
        {signableGroups.map((group) => {
          const checked = !unselectedIds.has(group.groupId)
          const label = labelForGroup(group)
          const previewGroup = latestPreviewByGroupId.get(group.groupId)
          const itemSummary = formatGroupItemSummary(group, locale, previewGroup, hospitalMedicationIds)
          const isBlocked = groupHasHardBlock(previewGroup)
          const isWarn = groupHasWarning(previewGroup)
          const isReady = previewGroup !== undefined && !isBlocked && !isWarn
          const resolvedSplit = resolvePrescriptionSplitPreview(group, previewGroup, hospitalMedicationIds)
          const splitBreakdown = resolvedSplit !== undefined && resolvedSplit.prescriptionCount > 1
            ? formatPrescriptionSplitBreakdown(resolvedSplit, locale)
            : null

          return (
            <div
              key={group.groupId}
              data-preview-group-id={group.groupId}
              className={cn(
                'flex flex-col gap-1 rounded-md border px-2 py-1.5 transition-colors',
                isBlocked
                  ? 'border-destructive/35 bg-destructive/10'
                  : isWarn
                    ? 'border-warning/35 bg-warning/10'
                    : 'border-transparent hover:bg-muted/60',
              )}
            >
              <div className="flex items-center gap-2">
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs font-medium">
                  <Checkbox
                    checked={checked}
                    aria-label={label}
                    onCheckedChange={nextChecked => toggleGroupSelection(group.groupId, nextChecked)}
                  />
                  <span className="truncate">{label}</span>
                  {itemSummary !== null ? (
                    <span className="shrink-0 font-normal text-muted-foreground">· {itemSummary}</span>
                  ) : null}
                </label>
                {isBlocked ? (
                  <Badge variant="destructive" className="shrink-0 text-xs">{zh ? '拦截' : 'Blocked'}</Badge>
                ) : isWarn ? (
                  <Badge variant="outline" className="shrink-0 border-warning/50 text-xs text-warning">{zh ? '警示' : 'Warning'}</Badge>
                ) : isReady ? (
                  <Badge variant="outline" className="shrink-0 border-success/50 text-xs text-success">{zh ? '就绪' : 'Ready'}</Badge>
                ) : null}
              </div>
              {splitBreakdown !== null ? (
                <p className="ml-6 text-xs text-muted-foreground">{splitBreakdown}</p>
              ) : null}
              {previewGroup !== undefined && previewGroup.issues.length > 0
                ? renderCompactIssueSnippet(previewGroup, group)
                : null}
            </div>
          )
        })}
      </div>

      {!proactivePrereq.ok ? (
        <div className="flex items-center justify-between gap-2 border-t border-border bg-muted/40 px-3 py-2 text-xs">
          <span className="min-w-0 flex-1 font-medium text-warning">
            {zh
              ? `开立检验/处方需同时或预先签署${missingPrereqNames}`
              : `Signing orders requires ${missingPrereqNames}`}
          </span>
          {canAutoSelectProactivePrerequisites ? (
            <Button
              type="button"
              size="xs"
              className="shrink-0"
              onClick={handleAutoSelectProactivePrerequisites}
            >
              {zh ? '自动勾选前置' : 'Include prerequisites'}
            </Button>
          ) : null}
        </div>
      ) : null}
    </PopoverContent>
  )

  const renderLeftSummary = () => {
    if (confirmationMode === 'inline' && activePreview !== null) {
      return (
        <span className="text-xs font-medium text-foreground">
          {zh
            ? `确认签批：${singleInlineGroup === undefined ? '所选变更' : labelForGroup(singleInlineGroup)}`
            : `Confirm signing: ${singleInlineGroup === undefined ? 'selected change' : labelForGroup(singleInlineGroup)}`}
          {singleInlineGroup && factsByGroup.get(singleInlineGroup.groupId)?.length ? (
            <span className="block max-h-[20vh] overflow-y-auto wrap-anywhere">
              {factsByGroup.get(singleInlineGroup.groupId)?.map(fact => (
                <span className="block" key={fact.rowId}>{fact.text}</span>
              ))}
            </span>
          ) : null}
          {activePreview.unadoptedAgentDraftCount > 0 ? (
            <span className="ml-2 font-normal text-muted-foreground">
              {zh
                ? `（另有 ${activePreview.unadoptedAgentDraftCount} 条未处理草稿）`
                : ` (${activePreview.unadoptedAgentDraftCount} unadopted drafts remaining)`}
            </span>
          ) : null}
        </span>
      )
    }

    // 1. 执行失败／对账冻结态最高优先级（未提供恢复跳转回调时也不降级露出可点拦截胶囊）
    if (hasAttentionBlocker) {
      if (onFocusRecovery === undefined) return null
      return (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 min-w-0 max-w-full shrink border-destructive/40 text-xs text-destructive"
          onClick={onFocusRecovery}
        >
          <ShieldAlertIcon className="mr-1 size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{zh ? '先处理未完成签批' : 'Resolve pending failure'}</span>
        </Button>
      )
    }

    // 2. 退回／刷新后存在预演阻塞或提示：左下角紧凑状态胶囊（恒定单行，零裸列表堆叠）
    if (restoredHardGroups.length > 0 || restoredWarningGroups.length > 0) {
      const hasHard = restoredHardGroups.length > 0
      const count = hasHard ? restoredHardGroups.length : restoredWarningGroups.length
      const pillLabel = hasHard
        ? (zh ? `${count} 项签批拦截 · 查看` : `${count} blocked · View`)
        : (zh ? `${count} 项签批提示 · 查看` : `${count} warning(s) · View`)
      const pillClass = hasHard
        ? 'h-7 min-w-0 max-w-full shrink border-destructive/40 bg-destructive/10 px-2 text-xs text-destructive hover:bg-destructive/15 hover:text-destructive'
        : 'h-7 min-w-0 max-w-full shrink border-warning/40 bg-warning/10 px-2 text-xs text-warning hover:bg-warning/15 hover:text-warning'
      const dotClass = hasHard
        ? 'size-1.5 shrink-0 rounded-full bg-destructive'
        : 'size-1.5 shrink-0 rounded-full bg-warning'

      if (signableCount > 1) {
        return (
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-expanded={groupSelectorOpen}
            data-changeset-blocker-pill="true"
            className={pillClass}
            title={zh ? '点击查看预演问题并定位修改' : 'View preview issues'}
            onPointerDown={handleScopePillPointerDown}
            onClick={handleScopePillClick}
          >
            <span className={dotClass} aria-hidden="true" />
            <span className="truncate">{pillLabel}</span>
          </Button>
        )
      }

      const singleRestoredGroup = restoredIssues[0]
      if (singleRestoredGroup !== undefined) {
        const singleDraft = signableGroups.find(group => group.groupId === singleRestoredGroup.groupId)
        return (
          <Popover
            open={singleIssuePopoverOpen}
            onOpenChange={open => handlePopoverOpenChange('issues', open)}
          >
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-changeset-blocker-pill="true"
                  aria-expanded={singleIssuePopoverOpen}
                  className={pillClass}
                  title={zh ? '点击查看预演问题并定位修改' : 'View preview issues'}
                />
              }
            >
              <span className={dotClass} aria-hidden="true" />
              <span className="truncate">{pillLabel}</span>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="start"
              sideOffset={8}
              finalFocus={openPopover !== null ? 'none' : undefined}
              data-changeset-issues-popover="true"
              className="flex w-[22rem] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden p-0"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
                <PopoverTitle className="text-xs font-semibold">
                  {zh ? '最近预演问题' : 'Latest preview issues'}
                </PopoverTitle>
                <Badge variant={hasHard ? 'destructive' : 'outline'} className={cn(!hasHard && 'border-warning/50 text-warning')}>
                  {hasHard ? (zh ? '拦截' : 'Blocked') : (zh ? '警示' : 'Warning')}
                </Badge>
              </div>
              <div className="max-h-72 overflow-y-auto p-2.5" data-preview-group-id={singleRestoredGroup.groupId}>
                <div className="mb-1.5 text-xs font-medium text-foreground">{labelForGroup(singleRestoredGroup)}</div>
                {renderDetailedIssueSnippet(singleRestoredGroup, singleDraft)}
              </div>
            </PopoverContent>
          </Popover>
        )
      }
    }

    // 3. 门诊前置依赖缺失提示胶囊
    if (!proactivePrereq.ok && signableCount > 1) {
      return (
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-expanded={groupSelectorOpen}
          data-changeset-prereq-pill="true"
          className="h-7 min-w-0 max-w-full shrink border-warning/40 bg-warning/10 px-2 text-xs text-warning hover:bg-warning/15 hover:text-warning"
          onPointerDown={handleScopePillPointerDown}
          onClick={handleScopePillClick}
        >
          <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{zh ? '缺少前置病历/主诊断' : 'Missing prerequisites'}</span>
        </Button>
      )
    }

    // 4. 单组门诊多张拆方处方在左下透出紧凑分源拆方摘要；住院单组保留简洁条目名
    if (outpatient && signableCount === 1 && signableGroups[0]?.groupKind === 'prescription-sheet') {
      const rxSplit = resolvePrescriptionSplitPreview(
        signableGroups[0],
        latestPreviewByGroupId.get(signableGroups[0].groupId),
        hospitalMedicationIds,
      )
      if (rxSplit !== undefined && rxSplit.prescriptionCount > 1) {
        return (
          <span
            data-changeset-split-pill="true"
            className="truncate text-xs text-muted-foreground tabular-nums"
          >
            {formatPrescriptionSplitBreakdown(rxSplit, locale)}
          </span>
        )
      }
    }
    if (!outpatient && signableCount === 1 && signableGroups[0] !== undefined) {
      return (
        <span className="truncate text-xs text-foreground">
          {labelForGroup(signableGroups[0])}
        </span>
      )
    }

    return null
  }

  const leftSummary = renderLeftSummary()

  return (
    <div
      data-changeset-sign-bar="true"
      className={cn(
        'flex w-full flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm shadow-xs',
        className,
      )}
    >
      {actionError !== null && confirmationMode !== 'summary' ? (
        <Alert variant="destructive" className="py-2">
          <AlertDescription className="text-xs">{actionError}</AlertDescription>
        </Alert>
      ) : null}

      {prerequisiteNotice !== null ? (
        <div
          data-changeset-prerequisite-notice="true"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs text-foreground"
        >
          <div className="flex items-center gap-1.5">
            <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>
              {zh
                ? !prerequisiteNotice.clinicalNoteSigned && !prerequisiteNotice.primaryDiagnosisConfirmed
                  ? '开立检查或处方前需先签署病历并确认主诊断'
                  : !prerequisiteNotice.clinicalNoteSigned
                    ? '开立检查或处方前需先签署病历'
                    : '开立检查或处方前需先确认主诊断'
                : 'Clinical note and primary diagnosis must be signed before placing orders'}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {canBundleSignMissingPrerequisites ? (
              <Button
                type="button"
                size="sm"
                data-agent-confirm
                disabled={previewPending || signPending}
                onClick={() => { void handleBundlePrerequisiteSign() }}
              >
                {zh ? '一并签署病历与诊断' : 'Sign note & diagnosis together'}
              </Button>
            ) : (
              <>
                {!prerequisiteNotice.clinicalNoteSigned && onNavigateToSection !== undefined ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setPrerequisiteNotice(null)
                      onNavigateToSection('record')
                    }}
                  >
                    {zh ? '前往病历记录' : 'Go to note'}
                  </Button>
                ) : null}
                {!prerequisiteNotice.primaryDiagnosisConfirmed && onNavigateToSection !== undefined ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setPrerequisiteNotice(null)
                      onNavigateToSection('diagnosis')
                    }}
                  >
                    {zh ? '前往诊断' : 'Go to diagnosis'}
                  </Button>
                ) : null}
              </>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setPrerequisiteNotice(null)}
            >
              {zh ? '收起' : 'Dismiss'}
            </Button>
          </div>
        </div>
      ) : null}

      {feedback}

      {exceedsCapacity ? (
        <p className="text-xs text-warning">
          {zh ? '所选内容过多，请分次签批' : 'Too many changes selected; sign in smaller groups'}
        </p>
      ) : null}

      <WorkspaceActionBar
        ariaLabel={ariaLabel}
        center={center}
        showWithoutAction
        summary={leftSummary !== null ? <div className="flex min-w-0 flex-wrap items-center gap-2">{leftSummary}</div> : undefined}
        action={<div className="flex shrink-0 flex-wrap items-center gap-2">
          {pendingApprovalCount > 0 ? (
            <Popover
              open={approvalsExpanded}
              onOpenChange={open => handlePopoverOpenChange('approvals', open)}
            >
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-expanded={approvalsExpanded}
                  />
                }
              >
                <span>{zh ? `待批准 ${pendingApprovalCount}` : `Approvals ${pendingApprovalCount}`}</span>
                {approvalsExpanded
                  ? <ChevronDownIcon className="ml-1 size-3.5" aria-hidden="true" />
                  : <ChevronUpIcon className="ml-1 size-3.5" aria-hidden="true" />}
              </PopoverTrigger>
              <PopoverContent
                side="top"
                align="end"
                sideOffset={8}
                finalFocus={openPopover !== null ? 'none' : undefined}
                data-changeset-approvals-drawer="true"
                className="flex max-h-[44vh] w-[24rem] max-w-[calc(100vw-1.5rem)] flex-col gap-2 overflow-y-auto p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
                  <PopoverTitle className="text-xs font-semibold text-foreground">
                    {zh ? `待批准操作（${pendingApprovalCount}）` : `Pending approvals (${pendingApprovalCount})`}
                  </PopoverTitle>
                  {batchApprovableProposals.length >= 2 ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      data-agent-confirm
                      disabled={approvalPending}
                      onClick={() => { void approve(batch) }}
                    >
                      <CheckIcon className="mr-1 size-3.5" aria-hidden="true" />
                      {batchLabel}
                    </Button>
                  ) : null}
                </div>
                <ul className="flex flex-col gap-1.5">
                  {pendingActionProposals.map(proposal => (
                    <li
                      key={proposal.proposalId}
                      data-agent-action-proposal-id={proposal.proposalId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-card px-2.5 py-2 text-xs"
                    >
                      <ProposalDetails proposal={proposal} zh={zh} />
                      <Badge variant="outline">
                        {proposal.approvalMode !== 'batch' ? (zh ? '逐条批准' : 'Individual')
                          : !limited ? (zh ? '可批量' : 'Batch')
                            : batch.includes(proposal) ? (zh ? '本批批准' : 'This batch') : (zh ? '下批待审' : 'Later batch')}
                      </Badge>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="default"
                          data-agent-confirm
                          disabled={approvalPending}
                          onClick={() => { void approve([proposal]) }}
                        >
                          <CheckIcon className="mr-1 size-3.5" aria-hidden="true" />
                          {zh ? '批准' : 'Approve'}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          agentResponsibility
                          aria-label={rejectLabel}
                          disabled={approvalPending}
                          onClick={() => { void reject(proposal) }}
                        >
                          <XIcon className="mr-1 size-3.5" aria-hidden="true" />
                          {/* SDK 将同一行的文本用于寻址，避免“批准”也匹配“拒绝”。 */}
                          <span data-agent-hidden="">{rejectLabel}</span>
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              </PopoverContent>
            </Popover>
          ) : null}

          {confirmationMode === 'inline' && activePreview !== null ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={signPending}
                onClick={resetConfirmation}
              >
                {zh ? '返回' : 'Back'}
              </Button>
              <Button
                type="button"
                size="sm"
                data-agent-confirm
                disabled={signPending || !namesReady}
                onClick={() => { void executeSign() }}
              >
                {signPending
                  ? (zh ? '签批中…' : 'Signing…')
                  : (zh ? '确认签批' : 'Confirm sign')}
              </Button>
            </>
          ) : signableCount > 1 ? (
            <div className="inline-flex items-stretch" data-changeset-split-action="true">
              <Popover
                open={groupSelectorOpen}
                onOpenChange={open => handlePopoverOpenChange('scope', open)}
              >
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-changeset-scope-trigger="true"
                      aria-expanded={groupSelectorOpen}
                      aria-label={zh
                        ? `选择签批项（${selectedCount}/${signableCount} 项）`
                        : `Select items to sign (${selectedCount}/${signableCount})`}
                      title={zh ? '选择本次要签署的分组' : 'Select groups to sign'}
                      disabled={previewPending || signPending || hasAttentionBlocker}
                      className={cn(
                        'rounded-r-none px-2.5 text-xs font-medium tabular-nums focus-visible:relative focus-visible:z-10',
                        groupSelectorOpen && 'border-info/50 bg-accent text-accent-foreground',
                        restoredHardGroups.length > 0 && 'border-destructive/45 bg-destructive/10 text-destructive hover:bg-destructive/15 hover:text-destructive',
                        restoredHardGroups.length === 0 && restoredWarningGroups.length > 0 && 'border-warning/45 bg-warning/10 text-warning hover:bg-warning/15 hover:text-warning',
                      )}
                    />
                  }
                >
                  {restoredHardGroups.length > 0 ? (
                    <span className="size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />
                  ) : restoredWarningGroups.length > 0 ? (
                    <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
                  ) : null}
                  <span>{zh ? `${selectedCount}/${signableCount} 项` : `${selectedCount}/${signableCount}`}</span>
                  {groupSelectorOpen
                    ? <ChevronUpIcon className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
                    : <ChevronDownIcon className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />}
                </PopoverTrigger>
                {scopePopoverContent}
              </Popover>
              <Button
                type="button"
                size="sm"
                data-agent-confirm
                aria-busy={previewPending || signPending || undefined}
                data-busy={previewPending || undefined}
                disabled={!selection.success || previewPending || signPending || hasAttentionBlocker}
                className="-ml-px rounded-l-none focus-visible:relative focus-visible:z-10"
                onClick={() => { void runPreviewForGroups(selectedGroups.map(group => group.groupId)) }}
              >
                {previewPending || signPending ? <Spinner aria-hidden="true" data-icon="inline-start" /> : null}
                {previewPending
                  ? (zh ? '校验中…' : 'Checking…')
                  : reviewLabel ?? (zh ? `签批 (${selectedCount})` : `Sign (${selectedCount})`)}
              </Button>
            </div>
          ) : signableCount === 1 ? (
            <Button
              type="button"
              size="sm"
              data-agent-confirm
              aria-busy={previewPending || signPending || undefined}
              data-busy={previewPending || undefined}
              disabled={!selection.success || previewPending || signPending || hasAttentionBlocker}
              onClick={() => { void runPreviewForGroups(selectedGroups.map(group => group.groupId)) }}
            >
              {previewPending || signPending ? <Spinner aria-hidden="true" data-icon="inline-start" /> : null}
              {previewPending
                ? (zh ? '校验中…' : 'Checking…')
                : reviewLabel ?? (zh ? `签批 (${selectedCount})` : `Sign (${selectedCount})`)}
            </Button>
          ) : null}
        </div>}
      />

      {summaryDialogMounted || (confirmationMode === 'summary' && activePreview !== null) ? (
        <ClinicalSignReviewDialog
          open={confirmationMode === 'summary' && activePreview !== null}
          locale={locale}
          outpatient={outpatient}
          changeset={changeset}
          activePreview={activePreview}
          signableGroups={signableGroups}
          noteGroup={noteGroup}
          latestPreviewByGroupId={latestPreviewByGroupId}
          factsByGroup={factsByGroup}
          namesReady={namesReady}
          signLabel={signLabel}
          paperMeta={paperMeta}
          modalBusy={modalBusy}
          modalRechecking={modalRechecking}
          previewPending={previewPending}
          signPending={signPending}
          modalScopeNotice={modalScopeNotice}
          actionError={actionError}
          modalSafeSubset={modalSafeSubset}
          requiresOverrideNote={requiresOverrideNote}
          overrideReady={overrideReady}
          overrideReasonCode={overrideReasonCode}
          overrideNote={overrideNote}
          totalUnadoptedDrafts={totalUnadoptedDrafts}
          canRemoveGroup={canRemoveGroupInModal}
          labelForGroup={labelForGroup}
          onOpenChange={(open) => {
            if (!open && !signPending) {
              resetConfirmation()
            }
          }}
          onToggleScope={handleModalScopeToggle}
          onSkipBlocked={handleSkipBlockedInModal}
          onNavigateToCorrection={navigateToCorrection}
          onOverrideReasonChange={setOverrideReasonCode}
          onOverrideNoteChange={setOverrideNote}
          onExecuteSign={() => { void executeSign() }}
        />
      ) : null}
    </div>
  )
}

function SignIssues({ issues }: { issues: ChangesetSignPreviewGroupResult['issues'] }) {
  if (issues.length === 0) return null
  return (
    <ul className="flex flex-col gap-1 text-xs">
      {issues.map((issue, index) => (
        <li
          key={`${issue.code}-${index}`}
          className={cn(
            'rounded px-2 py-1',
            issue.severity === 'hard-block'
              ? 'bg-destructive/10 text-destructive'
              : 'bg-warning/10 text-foreground',
          )}
        >
          {issue.message}
        </li>
      ))}
    </ul>
  )
}
