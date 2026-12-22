import { NoteOrigins, noteSignReview } from './note-sign-review.tsx'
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
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@clinmesh/ui/components/alert-dialog'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Spinner } from '@clinmesh/ui/components/spinner'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ShieldAlertIcon,
  XIcon,
} from 'lucide-react'
import { useImperativeHandle, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { locateSignIssues, outpatientSignAction, signFacts, type SignItemName } from './sign-facts.ts'
import { ClinicalSignPaperSheet, type ClinicalSignPaperMeta } from './clinical-sign-paper.tsx'
import { ApiClientError } from '../../shell/api-client.ts'
import {
  PaperImpressionDiagnosisSection,
  PaperVitalsStrip,
  resolvePaperPhysicalExamDisplay,
} from '../../shell/clinical-document-paper-chrome.tsx'
import { WorkspaceActionBar } from '../../shell/workspace-card-layout.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'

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
import {
  countTotalSafeUnadoptedDrafts,
  formatChangesetGroupLabel,
  listAttentionGroups,
  listSignableDraftGroups,
  type OutpatientChangesetSection,
} from './merge-layer.ts'

const DEGRADED_CLINICAL_COPY = {
  zh: '部分安全校验将在签批执行时进行',
  en: 'Some safety checks will run during signing execution',
} as const

const OVERRIDE_REASONS: ReadonlyArray<{
  readonly code: ClinicalOverrideReason
  readonly zh: string
  readonly en: string
}> = [
  { code: 'clinical-judgement', zh: '临床综合判断', en: 'Clinical judgement' },
  { code: 'documented-contraindication', zh: '已记录特殊情况／禁忌评估', en: 'Documented clinical justification' },
  { code: 'external-result-verified', zh: '已核实院外检查结果', en: 'External result verified' },
  { code: 'result-pending-follow-up', zh: '结果待回并将随访复核', en: 'Result pending follow-up' },
  { code: 'patient-informed-refusal', zh: '患者知情选择', en: 'Patient informed choice' },
  { code: 'emergency-care', zh: '急诊／紧急处置需要', en: 'Urgent clinical need' },
]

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
  readonly getGroupLabel?: ((group: ClinicalChangesetGroupView) => string) | undefined
  readonly paperMeta?: ClinicalSignPaperMeta | undefined
  readonly className?: string | undefined
}

/**
 * 共享中栏底部签批栏（供门诊、住院与退回处理复用）：
 * - 无已采纳待签批内容且无待批准操作时不出现（仅有待采纳草稿时同样不出现）；
 * - 门诊在固定入口核对已选项目，由医生在汇总中签署；
 * - 住院单组且预演无提示时原位确认，多组／有提示／预演降级／一并签署时弹出汇总确认；
 * - 签批与批准按钮均标记 `data-agent-confirm`。
 */
export function ClinicalSignBar({
  changeset,
  pendingActionProposals: proposals,
  locale,
  previewPending = false,
  signPending: mutationPending = false,
  approvalPending = false,
  onPreviewSign,
  priorNote,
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
  const [groupSelectorOpen, setGroupSelectorOpen] = useState(false)
  const [approvalsExpanded, setApprovalsExpanded] = useState(false)

  // 预演与确认状态
  const [confirmation, setConfirmation] = useState<{
    preview: ClinicalChangesetSignPreviewResult
    source: ClinicalChangesetView | null
  } | null>(null)
  const latest = currentPreview(changeset)
  // 预演响应可先于查询缓存的渲染到达。只在原视图上接纳响应，重取后以服务端发布为准。
  const source = confirmation?.source
  const unchangedView = source === changeset || (source?.lastPreview === undefined && changeset?.lastPreview === undefined
    && source?.groups.every(group => changeset?.groups.includes(group)))
  const activePreview = confirmation && changeset && source?.patientId === changeset.patientId
    && matchesPreviewScope(changeset, confirmation.preview)
    && (unchangedView || (latest?.payloadDigest === confirmation.preview.payloadDigest && latest.checkedAt === confirmation.preview.checkedAt))
    ? confirmation.preview : null
  const [confirmationMode, setConfirmationMode] = useState<'idle' | 'inline' | 'summary'>('idle')
  const [submitting, setSubmitting] = useState(false)
  const signPending = submitting || mutationPending
  const [prerequisiteNotice, setPrerequisiteNotice] = useState<PrerequisiteUnsignedNotice | null>(null)
  const [overrideReasonCode, setOverrideReasonCode] = useState<ClinicalOverrideReason>('clinical-judgement')
  const [overrideNote, setOverrideNote] = useState('')
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    setActionError(null)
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
  }, [signableIdsKey, signableGroups])

  const resetConfirmation = useCallback(() => {
    setConfirmation(null)
    setConfirmationMode('idle')
    setOverrideNote('')
    setOverrideReasonCode('clinical-judgement')
    setActionError(null)
  }, [])

  useEffect(() => {
    if (!confirmation || activePreview) return
    const { preview, source } = confirmation
    // 保存回执可已渲染到预演修订，发布快照的查询通知仍在途。等待通知时不开放签署。
    if (previewPending && changeset && changeset.status !== 'closed' && changeset.patientId === source?.patientId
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

  // 若无任何待批准项则自动收起审批展开区
  useEffect(() => {
    if (pendingActionProposals.length === 0 && approvalsExpanded) {
      setApprovalsExpanded(false)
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

  const signableCount = signableGroups.length
  const selectedCount = selectedGroups.length
  const outpatient = changeset?.subjectKind === 'outpatient'
  const reviewLabel = outpatient ? outpatientSignAction(selectedGroups, zh).review : null
  const signLabel = outpatient && activePreview
    ? outpatientSignAction(signableGroups.filter(group => activePreview.selectedGroupIds.includes(group.groupId)), zh).sign
    : null
  const pendingApprovalCount = pendingActionProposals.length
  const selection = previewClinicalChangesetSignInputSchema.shape.selectedGroupIds.safeParse(selectedGroups.map(group => group.groupId))
  const exceedsCapacity = !selection.success && selection.error.issues.some(issue => issue.code === 'too_big')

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
    options?: { readonly forceSummaryModal?: boolean },
  ) => {
    if (groupIds.length === 0) return
    setActionError(null)
    setPrerequisiteNotice(null)
    try {
      const preview = await onPreviewSign(groupIds)
      setConfirmation({ preview, source: changeset })
      const shouldOpenSummary = preview.subjectKind === 'outpatient'
        || options?.forceSummaryModal === true
        || preview.requiresSummaryConfirmation
        || preview.degraded
        || !preview.canSign
        || preview.groups.length > 1
        || preview.groups.some(group => group.issues.length > 0)
      setConfirmationMode(shouldOpenSummary ? 'summary' : 'inline')
    } catch (error) {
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
  const reviewingNote = outpatient && noteGroup && activePreview?.selectedGroupIds.includes(noteGroup.groupId)
    ? noteSignReview(noteGroup, zh) : null
  const conflicts = reviewingNote?.conflicts ?? 0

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
    if (signPending || activePreview === null || !activePreview.canSign || !namesReady || !overrideReady) return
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
      setGroupSelectorOpen(false)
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

  const singleInlineGroup: ClinicalChangesetGroupView | undefined = confirmationMode === 'inline' && activePreview !== null
    ? signableGroups.find(group => group.groupId === activePreview.selectedGroupIds[0])
    : undefined

  const correction = (group: ChangesetSignPreviewGroupResult) => {
    if (!onNavigateToSection || !outpatient) return null
    const primary = group.issues.some(issue => issue.code === 'DIAGNOSIS_PRIMARY_REQUIRED')
    const field = group.issues.find(issue => issue.fieldPath?.startsWith('clinicalNote.') && issue.severity === 'hard-block')?.fieldPath
    if (!primary && !field) return null
    return <Button type="button" size="xs" variant="outline" onClick={() => {
      resetConfirmation()
      onNavigateToSection(primary ? 'diagnosis' : 'record')
      requestAnimationFrame(() => {
        const target = primary
          ? document.querySelector<HTMLElement>('[data-diagnosis-action], [data-diagnosis-edit], [data-primary-verification]')
          : document.querySelector<HTMLElement>(`[data-changeset-field="${CSS.escape(field!)}"] textarea`)
        target?.focus()
        target?.scrollIntoView?.({ block: 'center' })
      })
    }}>{primary ? (zh ? '核对主诊断' : 'Review primary') : (zh ? '更新病历' : 'Update note')}</Button>
  }

  const restoredIssues = confirmationMode === 'idle'
    ? latest?.groups.filter(group => group.issues.length > 0) ?? []
    : []

  return (
    <div
      data-changeset-sign-bar="true"
      className={cn(
        'flex w-full flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm shadow-xs',
        className,
      )}
    >
      {restoredIssues.length > 0 ? (
        <ul aria-label={zh ? '最近预演问题' : 'Latest preview issues'} className="max-h-32 space-y-1 overflow-auto text-xs">
          {restoredIssues.map(group => {
            const draft = signableGroups.find(item => item.groupId === group.groupId)
            const facts = draft ? signFacts(draft, zh, getItemName) : []
            const { rows, groupIssues } = locateSignIssues(facts, group.issues)
            return (
              <li key={group.groupId} data-preview-group-id={group.groupId}>
                <span className="font-medium">{labelForGroup(group)}</span>
                <ul>{rows.filter(row => row.issues.length > 0).map(row => (
                  <li key={row.rowId}><span className="whitespace-pre-wrap">{row.text}</span><SignIssues issues={row.issues} /></li>
                ))}</ul>
                <SignIssues issues={groupIssues} />{correction(group)}
              </li>
            )
          })}
        </ul>
      ) : null}
      {actionError !== null ? (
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
      {approvalsExpanded && pendingApprovalCount > 0 ? (
        <div
          data-changeset-approvals-drawer="true"
          className="flex max-h-[40vh] flex-col gap-2 overflow-y-auto rounded-md border border-border bg-muted/30 p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              {zh ? `待批准操作（${pendingApprovalCount}）` : `Pending approvals (${pendingApprovalCount})`}
            </span>
            {batchApprovableProposals.length >= 2 ? (
              <Button
                type="button"
                size="sm"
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
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-card px-2.5 py-1.5 text-xs"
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
                    size="sm"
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
                    size="sm"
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
        </div>
      ) : null}

      {groupSelectorOpen && signableCount > 1 && confirmationMode === 'idle' ? (
        <div
          data-changeset-group-selector="true"
          className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-md border border-border/80 bg-muted/20 px-2.5 py-2 text-xs"
        >
          {signableGroups.map((group) => {
            const checked = !unselectedIds.has(group.groupId)
            const label = labelForGroup(group)
            return (
              <label key={group.groupId} className="inline-flex cursor-pointer items-center gap-1.5">
                <Checkbox
                  checked={checked}
                  aria-label={label}
                  onCheckedChange={nextChecked => toggleGroupSelection(group.groupId, nextChecked)}
                />
                <span>{label}</span>
              </label>
            )
          })}
        </div>
      ) : null}

      {exceedsCapacity ? <p className="text-xs text-warning">{zh ? '所选内容过多，请分次签批' : 'Too many changes selected; sign in smaller groups'}</p> : null}
      <WorkspaceActionBar
        ariaLabel={ariaLabel}
        center={center}
        showWithoutAction
        summary={<div className="flex min-w-0 flex-wrap items-center gap-2">
          {confirmationMode === 'inline' && activePreview !== null ? (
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
          ) : (
            <>
              {(() => {
                const showSummary = outpatient ? selectedCount > 1 : (signableCount === 1 || selectedCount === 0)
                const showSelector = signableCount > 1
                if (signableCount === 0 || (!showSummary && !showSelector)) return null
                return (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    {showSummary ? <span className="text-foreground">
                      {signableGroups
                        .filter(group => !unselectedIds.has(group.groupId))
                        .map(group => labelForGroup(group))
                        .join(' · ') || (zh ? '未选择签批项' : 'No groups selected')}
                    </span> : null}
                    {showSelector ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-1.5 text-xs"
                        onClick={() => setGroupSelectorOpen(open => !open)}
                      >
                        {groupSelectorOpen
                          ? (zh ? '收起选择' : 'Hide')
                          : (zh ? '选择签批项' : 'Select')}
                      </Button>
                    ) : null}
                  </div>
                )
              })()}
              {hasAttentionBlocker && onFocusRecovery !== undefined ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 border-destructive/40 text-xs text-destructive"
                  onClick={onFocusRecovery}
                >
                  <ShieldAlertIcon className="mr-1 size-3.5" aria-hidden="true" />
                  {zh ? '先处理未完成签批' : 'Resolve pending failure'}
                </Button>
              ) : null}
            </>
          )}
        </div>}
        action={<div className="flex shrink-0 flex-wrap items-center gap-2">
          {pendingApprovalCount > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-expanded={approvalsExpanded}
              onClick={() => setApprovalsExpanded(open => !open)}
            >
              <span>{zh ? `待批准 ${pendingApprovalCount}` : `Approvals ${pendingApprovalCount}`}</span>
              {approvalsExpanded
                ? <ChevronDownIcon className="ml-1 size-3.5" aria-hidden="true" />
                : <ChevronUpIcon className="ml-1 size-3.5" aria-hidden="true" />}
            </Button>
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
          ) : signableCount > 0 ? (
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

      <AlertDialog
        open={confirmationMode === 'summary' && activePreview !== null}
        pending={signPending}
        onOpenChange={(open) => {
          if (!open && !signPending) {
            resetConfirmation()
          }
        }}
      >
        <AlertDialogContent className={reviewingNote ? "data-[size=default]:sm:max-w-4xl" : outpatient ? "data-[size=default]:sm:max-w-2xl" : "sm:max-w-lg"}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {outpatient ? (zh ? '签署前核对' : 'Review before signing') : zh
                ? `签批确认（${activePreview?.groups.length ?? 0} 项）`
                : `Confirm signing (${activePreview?.groups.length ?? 0})`}
            </AlertDialogTitle>
            {activePreview?.subjectKind === 'outpatient' ? null : <AlertDialogDescription>
              {zh
                ? '请核对以下已采纳临床记录与医嘱内容，确认后将按临床顺序执行签批。'
                : 'Review the adopted clinical changes below before signing in clinical order.'}
            </AlertDialogDescription>}
          </AlertDialogHeader>

          {activePreview !== null ? (
            <div className="flex max-h-[65vh] flex-col gap-3 overflow-y-auto pr-1 text-sm">
              {activePreview.reportReview && <section className="rounded-lg border border-info/40 bg-info/5 p-3">
                <h3 className="font-semibold text-info">{zh ? '本次签署同时复核以下最新报告' : 'Review these current reports with this signature'}</h3>
                {activePreview.reportReview.reports.map(report => <p className="mt-0.5 text-xs text-foreground" key={report.reportId}>
                  {report.name} · {zh ? `第 ${report.revision} 版` : `Revision ${report.revision}`}
                </p>)}
              </section>}
              {activePreview.degraded ? (
                <Alert className="border-warning/40 bg-warning/10 py-2">
                  <AlertDescription className="text-xs text-foreground">
                    {zh ? DEGRADED_CLINICAL_COPY.zh : DEGRADED_CLINICAL_COPY.en}
                  </AlertDescription>
                </Alert>
              ) : null}

              {actionError !== null ? (
                <Alert variant="destructive" className="py-2">
                  <AlertDescription className="text-xs">{actionError}</AlertDescription>
                </Alert>
              ) : null}

              <ul className="flex flex-col gap-2">
                {activePreview.groups.map((group) => {
                  const label = labelForGroup(group)
                  const facts = factsByGroup.get(group.groupId) ?? []
                  const { rows, groupIssues } = locateSignIssues(facts, group.issues)
                  const hardBlocks = group.issues.filter(issue => issue.severity === 'hard-block')
                  const warnings = group.issues.filter(issue => issue.severity === 'warning')
                  const statusBadge = hardBlocks.length > 0 ? (
                    <Badge variant="destructive">{zh ? '拦截' : 'Blocked'}</Badge>
                  ) : warnings.length > 0 ? (
                    <Badge variant="outline" className="border-warning text-warning">
                      {zh ? '需确认提示' : 'Warning'}
                    </Badge>
                  ) : null
                  if (outpatient && group.groupKind === 'clinical-note') {
                    const diagnoses = (paperMeta?.diagnoses ?? []).map((entry, index) => ({
                      ...entry,
                      key: `${entry.code}:${index}`,
                    }))
                    const vitals = paperMeta?.vitalSigns
                    const hasExamRow = rows.some(row => row.rowId === 'physicalExamination')
                    const firstPostExamIndex = rows.findIndex(row =>
                      row.rowId === 'auxiliaryExamination'
                      || row.rowId === 'assessment'
                      || row.rowId === 'disposition'
                      || row.rowId === 'followUp',
                    )
                    const examInsertIndex = firstPostExamIndex === -1 ? rows.length : firstPostExamIndex
                    const firstConclusionIndex = rows.findIndex(row =>
                      row.rowId === 'assessment' || row.rowId === 'disposition' || row.rowId === 'followUp',
                    )
                    const diagnosisInsertIndex = firstConclusionIndex === -1 ? rows.length : firstConclusionIndex

                    const renderSignPaperRow = (row: (typeof rows)[number]) => {
                      const rowLabel = row.label
                      const rawBody = row.value ?? row.text
                      const examDisplay = row.rowId === 'physicalExamination'
                        ? resolvePaperPhysicalExamDisplay(rawBody, vitals)
                        : { bodyText: rawBody, showVitalsStrip: false }
                      const showBodyText = examDisplay.bodyText.trim().length > 0 || !examDisplay.showVitalsStrip
                      return (
                        <li key={row.rowId} className="cm-emr-row">
                          <div className="cm-emr-row-layout flex flex-col gap-0.5 @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5">
                            {rowLabel !== undefined ? (
                              <span className="cm-emr-label-col">
                                <span>{rowLabel}</span>
                                <span aria-hidden="true">{zh ? '：' : ': '}</span>
                              </span>
                            ) : null}
                            <div className="flex min-w-0 flex-1 flex-col gap-1">
                              {examDisplay.showVitalsStrip ? <PaperVitalsStrip locale={locale} vitals={vitals} /> : null}
                              {showBodyText ? <span className="whitespace-pre-wrap wrap-anywhere">{examDisplay.bodyText}</span> : null}
                              <SignIssues issues={row.issues} />
                            </div>
                          </div>
                        </li>
                      )
                    }

                    const fallbackExamRow = !hasExamRow && vitals !== undefined ? (
                      <div className="cm-emr-row" key="fallback-physical-exam">
                        <div className="cm-emr-row-layout flex flex-col gap-0.5 @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5">
                          <span className="cm-emr-label-col">
                            <span>{zh ? '体格检查' : 'Physical examination'}</span>
                            <span aria-hidden="true">{zh ? '：' : ': '}</span>
                          </span>
                          <PaperVitalsStrip locale={locale} vitals={vitals} />
                        </div>
                      </div>
                    ) : null

                    const preExamRows = fallbackExamRow ? rows.slice(0, examInsertIndex) : rows.slice(0, diagnosisInsertIndex)
                    const betweenExamAndDiagnosisRows = fallbackExamRow
                      ? rows.slice(examInsertIndex, diagnosisInsertIndex)
                      : []
                    const conclusionRows = rows.slice(diagnosisInsertIndex)

                    return (
                      <li
                        key={group.groupId}
                        data-preview-group-id={group.groupId}
                        aria-label={label}
                      >
                        <div className="grid items-start gap-4 sm:grid-cols-[minmax(0,1fr)_12rem]">
                          <ClinicalSignPaperSheet
                            label={label}
                            locale={locale}
                            meta={paperMeta}
                            statusBadge={statusBadge}
                          >
                            {preExamRows.length > 0 ? (
                              <ul className="flex flex-col gap-1.5 wrap-anywhere">
                                {preExamRows.map(renderSignPaperRow)}
                              </ul>
                            ) : null}
                            {fallbackExamRow}
                            {betweenExamAndDiagnosisRows.length > 0 ? (
                              <ul className="flex flex-col gap-1.5 wrap-anywhere">
                                {betweenExamAndDiagnosisRows.map(renderSignPaperRow)}
                              </ul>
                            ) : null}
                            <PaperImpressionDiagnosisSection diagnoses={diagnoses} locale={locale} showEmpty={false} />
                            {conclusionRows.length > 0 ? (
                              <ul className="flex flex-col gap-1.5 wrap-anywhere">
                                {conclusionRows.map(renderSignPaperRow)}
                              </ul>
                            ) : null}
                            {reviewingNote?.omitted.map(item => <p className="wrap-anywhere text-muted-foreground" key={item.id}>
                              {item.label} · <del>{item.text}</del>
                            </p>)}
                            <SignIssues issues={groupIssues} />{correction(group)}
                          </ClinicalSignPaperSheet>
                          {reviewingNote && <NoteOrigins review={reviewingNote} zh={zh} />}
                        </div>
                      </li>
                    )
                  }
                  return (
                    <li
                      key={group.groupId}
                      data-preview-group-id={group.groupId}
                      aria-label={label}
                      className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/20 px-3 py-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground">{label}</span>
                        {statusBadge}
                      </div>

                      {rows.length === 0 && (group.groupKind === 'inpatient-order' || group.groupKind === 'inpatient-discharge') ? <p className="whitespace-pre-wrap text-xs text-muted-foreground">{Object.entries(changeset?.groups.find(item => item.groupId === group.groupId)?.payload ?? {}).filter(([key, value]) => ['reason', 'doseText', 'followUpPlan', 'dischargeSummary', 'medicationsNote', 'indication'].includes(key) && typeof value === 'string').map(([, value]) => String(value)).join(' · ')}</p> : null}
                      {rows.length > 0 ? (
                        <ul className="space-y-1 wrap-anywhere">
                          {rows.map(row => (
                            <li key={row.rowId}>
                              <span className="whitespace-pre-wrap">{row.text}</span>
                              <SignIssues issues={row.issues} />
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      <SignIssues issues={groupIssues} />{correction(group)}
                    </li>
                  )
                })}
              </ul>

              {requiresOverrideNote ? (
                <div className="flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/5 p-2.5">
                  <span className="text-xs font-medium text-foreground">
                    {zh ? '临床放行理由（必填）' : 'Clinical override justification (required)'}
                  </span>
                  <Select
                    value={overrideReasonCode}
                    onValueChange={(value) => {
                      if (value !== null) {
                        setOverrideReasonCode(value as ClinicalOverrideReason)
                      }
                    }}
                  >
                    <SelectTrigger aria-label={zh ? '临床放行原因' : 'Override reason category'}>
                      <SelectValue>
                        {(() => {
                          const found = OVERRIDE_REASONS.find(item => item.code === overrideReasonCode)
                          return found === undefined ? overrideReasonCode : (zh ? found.zh : found.en)
                        })()}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {OVERRIDE_REASONS.map(reason => (
                        <SelectItem key={reason.code} value={reason.code}>
                          {zh ? reason.zh : reason.en}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Textarea
                    value={overrideNote}
                    rows={2}
                    placeholder={zh ? '请填写至少 4 个字的临床评估说明…' : 'Enter clinical rationale (min 4 characters)…'}
                    aria-label={zh ? '临床放行说明' : 'Clinical override note'}
                    onChange={event => setOverrideNote(event.target.value)}
                  />
                </div>
              ) : null}

              {(activePreview.unadoptedAgentDraftCount > 0 || totalUnadoptedDrafts > 0) ? (
                <p className="text-xs text-muted-foreground">
                  {zh
                    ? `另有 ${Math.max(activePreview.unadoptedAgentDraftCount, totalUnadoptedDrafts)} 条未处理草稿，不会随本次签批生效。`
                    : `${Math.max(activePreview.unadoptedAgentDraftCount, totalUnadoptedDrafts)} unadopted draft(s) will remain outside this sign action.`}
                </p>
              ) : null}
            </div>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogCancel disabled={signPending}>
              {zh ? '返回修改' : 'Cancel'}
            </AlertDialogCancel>
            <AlertDialogAction
              data-agent-confirm
              disabled={
                activePreview === null
                || !namesReady
                || conflicts > 0
                || !activePreview.canSign
                || !overrideReady
                || signPending
              }
              onClick={() => { void executeSign() }}
            >
              {conflicts > 0 ? (zh ? `还差：处理 ${conflicts} 处冲突` : `Resolve ${conflicts} conflicts`) : signPending
                ? (zh ? '签批中…' : 'Signing…')
                : activePreview?.reportReview
                  ? zh ? `复核 ${activePreview.reportReview.reports.length} 份报告并${signLabel}`
                    : `Review ${activePreview.reportReview.reports.length} reports and ${signLabel}`
                  : signLabel ?? (zh ? '确认签批' : 'Confirm sign')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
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
