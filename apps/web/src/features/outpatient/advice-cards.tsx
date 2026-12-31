import type { ClinicalChangesetInvestigationKind, ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import type {
  ClinicalPromptRuleOutItem,
  OutpatientAdviceCandidate,
  OutpatientAdviceRevision,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type { DoctorCaseSection } from '@clinmesh/contracts/doctor-history'
import type {
  CaseLaboratoryCatalogSearch,
  ClinicalCatalog,
  ClinicalDocumentContent,
  DoctorCaseDetail,
  EncounterCompletionPreview,
} from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@clinmesh/ui/components/dropdown-menu'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  BookOpenIcon,
  ChevronRightIcon,
  FileTextIcon,
  MoreHorizontalIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { create } from 'zustand'
import { SpecialtyDockPortal, useAssistantRailControls } from '../../shell/advice-slot.tsx'
import { formatClinicalTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { indicationLabel } from '../../shell/laboratory-indication.ts'
import { registerSignOutCleanup } from '../../shell/sign-out-cleanup.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { askAdvice, requestStageDrafts } from '../assistant/index.ts'
import { useDiseasePacks, useToggleDiseasePack } from '../cds/index.ts'
import { AdviceReports, type NewAdviceDocument } from './advice-reports.tsx'
import {
  ADVICE_ADD_BUTTON_CLASS,
  ADVICE_LINK_BUTTON_CLASS,
  AdviceCode,
  AdviceDone,
  AdviceEvidence,
  AdviceItem,
  AdviceRow,
  UpdatedBadge,
  type AdviceUpdatedMark,
} from './advice-row.tsx'
import { useFloatingConsultationStore } from './floating-consultation-store.ts'
import { OutpatientAdviceActionDock } from './outpatient-advice-action-dock.tsx'
import type { AdviceDomainSuggestions, AdviceDraftLocateTarget, AdviceDraftsView } from './outpatient-advice-drafts-section.tsx'
import {
  deriveOutpatientAdviceOverview,
  isInvestigationOptionAdded,
  ruleOutHeadline,
  type AdviceRowKey,
  type AdviceStageNextAction,
  type OutpatientAdviceStage,
} from './outpatient-advice-overview-model.ts'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'

const loadDraftsPanel = () => import('./outpatient-advice-drafts-section.tsx').then(mod => ({ default: mod.OutpatientAdviceDraftsPanel }))
const loadCandidatesList = () => import('./advice-candidates.tsx').then(mod => ({ default: mod.AdviceCandidatesList }))
const loadSpecialtyScoresBody = () => import('./advice-specialty-drawer.tsx').then(mod => ({ default: mod.OutpatientSpecialtyScoresBody }))
const loadGuidelineSheet = () => import('./advice-specialty-drawer.tsx').then(mod => ({ default: mod.OutpatientGuidelineSheet }))
const OutpatientAdviceDraftsPanel = lazyWorkspace(loadDraftsPanel, 'parent')
const AdviceCandidatesList = lazyWorkspace(loadCandidatesList, 'parent')
const OutpatientSpecialtyScoresBody = lazyWorkspace(loadSpecialtyScoresBody, 'parent')
const OutpatientGuidelineSheet = lazyWorkspace(loadGuidelineSheet, 'overlay')

/** 可收起的位置：五行，加上默认收起的摘要全文和排危原文。 */
type AdviceOpenKey = AdviceRowKey | 'summary' | 'ruleOut'

const ADVICE_OPEN_KEYS: readonly AdviceOpenKey[] = ['summary', 'ruleOut', 'report', 'ask', 'diagnosis', 'workup', 'treatment']
const SECTION_ROW: Readonly<Partial<Record<DoctorCaseSection, AdviceRowKey>>> = {
  record: 'ask',
  diagnosis: 'diagnosis',
  laboratory: 'workup',
  prescription: 'treatment',
}
const MAX_ACK_SCOPES = 64

/** 已展开的行收到新版建议后，保持高亮展示再平滑淡出消退的时序（共 6 秒）。 */
export const ADVICE_OPEN_CARD_FADE_DELAY_MS = 5_600
export const ADVICE_OPEN_CARD_FADE_DURATION_MS = 400

interface AdviceUpdateAckState {
  readonly byScope: Readonly<Record<string, readonly AdviceOpenKey[]>>
  readonly scopeOrder: readonly string[]
  readonly acknowledge: (scopeKey: string, cards: readonly AdviceOpenKey[]) => void
  readonly reset: () => void
}

const EMPTY_ACKED_CARDS: readonly AdviceOpenKey[] = []

export const useAdviceUpdateAckStore = create<AdviceUpdateAckState>(set => ({
  byScope: {},
  scopeOrder: [],
  acknowledge: (scopeKey, cards) => {
    if (cards.length === 0) return
    set(state => {
      const existing = state.byScope[scopeKey] ?? EMPTY_ACKED_CARDS
      const missing = cards.filter(card => !existing.includes(card))
      if (missing.length === 0) return state
      const nextCards = [...existing, ...missing]
      const nextByScope: Record<string, readonly AdviceOpenKey[]> = {
        ...state.byScope,
        [scopeKey]: nextCards,
      }
      const nextOrder = [...state.scopeOrder.filter(key => key !== scopeKey), scopeKey]
      while (nextOrder.length > MAX_ACK_SCOPES) {
        const evicted = nextOrder.shift()
        if (evicted !== undefined) delete nextByScope[evicted]
      }
      return { byScope: nextByScope, scopeOrder: nextOrder }
    })
  },
  reset: () => set({ byScope: {}, scopeOrder: [] }),
}))

registerSignOutCleanup(() => {
  useAdviceUpdateAckStore.getState().reset()
})

function summarizeChangesetDrafts(changeset: ClinicalChangesetView | null | undefined): {
  readonly hasContent: boolean
  readonly pendingDrafts: number
} {
  let hasContent = false
  let pendingDrafts = 0
  for (const group of changeset?.groups ?? []) {
    if (group.status !== 'draft' && group.status !== 'discarded') continue
    if ((group.dismissedAgentDrafts?.length ?? 0) > 0) hasContent = true
    if (group.status !== 'draft') continue
    pendingDrafts += group.agentDrafts.length
    if (group.agentDrafts.length > 0
      || Object.keys(group.fieldOrigins ?? {}).length > 0
      || group.payload.decision === 'no-medication'
      || (Array.isArray(group.payload.items) && group.payload.items.length > 0)) hasContent = true
  }
  return { hasContent, pendingDrafts }
}

function buildStageDraftRequest(
  stage: OutpatientAdviceStage,
  caseId: string,
  hasActivePack: boolean,
  zh: boolean,
): { readonly label: string; readonly prompt: string } | null {
  switch (stage) {
    case 'initial-interview':
    case 'sign-first-emr':
      return {
        label: zh ? '起草病历' : 'Draft EMR',
        prompt: `请基于当前门诊病例 ${caseId} 的可见分诊体征、既往史与问诊记录，通过 clinical_changeset_propose 提出首诊结构化病历草稿（不得覆盖医生已手改字段，不得执行签署）。`,
      }
    case 'preliminary-diagnosis':
      if (!hasActivePack) return null
      return {
        label: zh ? '起草诊断' : 'Draft diagnosis',
        prompt: `请基于当前门诊病例 ${caseId} 已签首版病历与启用的专病路径，通过 clinical_changeset_propose 提出初步诊断与待排鉴别草稿（仅起草不标记 confirmed，不得执行签批）。`,
      }
    case 'order-investigations':
      if (!hasActivePack) return null
      return {
        label: zh ? '起草检查' : 'Draft orders',
        prompt: `请基于当前门诊病例 ${caseId} 的初步诊断与本院可开立目录，通过 clinical_changeset_propose 提出建议检验检查草稿（不得执行签发）。`,
      }
    case 'confirm-diagnosis':
    case 'revise-emr':
      return {
        label: zh ? '起草修订' : 'Draft revision',
        prompt: `请结合当前门诊病例 ${caseId} 已回报的本院检查检验报告，通过 clinical_changeset_propose 提出病历辅助检查与评估修订草稿（保留医生手改内容，不得直接签署）。`,
      }
    case 'treatment-plan':
      if (!hasActivePack) return null
      return {
        label: zh ? '起草处方' : 'Draft prescription',
        prompt: `请结合当前门诊病例 ${caseId} 已确证诊断、过敏红线与本院药房目录，通过 clinical_changeset_propose 提出治疗与处方草稿供医生核对（不得直接签发）。`,
      }
    default:
      return null
  }
}

export { AdviceReports, type NewAdviceDocument } from './advice-reports.tsx'

export function AdviceCards({
  detail,
  newDocument,
  caseId,
  scope,
  revision,
  locale,
  revisions,
  updating,
  loading = false,
  refreshError,
  onRetry,
  onReadReport,
  onReviewAssessment,
  catalog,
  laboratoryCatalog,
  resolvedLaboratoryItems,
  investigationServiceNames,
  investigationServiceLookupPending,
  completion,
  workingDocument,
  onNavigateSection,
  onOpenCompletion,
  activeSection,
  ruleOutItems,
}: {
  detail: DoctorCaseDetail | undefined
  newDocument?: NewAdviceDocument | undefined
  caseId: string
  scope: string
  revision: string
  locale: WorkspaceLocale
  revisions: OutpatientAdviceRevision[]
  updating: boolean
  /** 首次读取建议尚未返回。 */
  loading?: boolean | undefined
  refreshError: boolean
  onRetry: () => void
  onReadReport?: ((reportId: string) => void) | undefined
  onReviewAssessment?: (() => void) | undefined
  catalog?: ClinicalCatalog | undefined
  laboratoryCatalog?: ClinicalCatalog['laboratory'] | undefined
  resolvedLaboratoryItems?: readonly CaseLaboratoryCatalogSearch['items'][number][] | undefined
  investigationServiceNames?: ReadonlyMap<string, string> | undefined
  investigationServiceLookupPending?: Readonly<Partial<Record<ClinicalChangesetInvestigationKind, boolean>>> | undefined
  completion?: EncounterCompletionPreview | undefined
  workingDocument?: ClinicalDocumentContent | undefined
  onNavigateSection?: ((target: AdviceDraftLocateTarget) => void) | undefined
  onOpenCompletion?: (() => void) | undefined
  activeSection?: DoctorCaseSection | undefined
  /** 专病包排危清单的规则结果，不经模型。 */
  ruleOutItems?: readonly ClinicalPromptRuleOutItem[] | undefined
}) {
  const zh = locale === 'zh-CN'
  const target = { kind: 'outpatient', caseId } as const
  const packs = useDiseasePacks(target, scope, { revision })
  const toggle = useToggleDiseasePack(target, scope)
  const entries = packs.data?.subjectKind === 'outpatient' && packs.data.subjectId === caseId ? packs.data.packs : []

  const current = revisions[0]
  const context = useOutpatientChangeset()
  const controller = context?.clinicalProposalEnabled ? context.controller : undefined
  const refresh = controller?.refreshChangeset
  useEffect(() => {
    if (current?.candidates?.some(item => item.draftId)) void refresh?.().catch(() => {})
  }, [current?.revision, current?.candidates, refresh])

  const packsSettled = packs.data !== undefined || packs.isError
  const active = entries.find(entry => entry.outpatientSelection?.forAdvice)
    ?? entries.find(entry => entry.packType !== 'recognition' && entry.outpatientSelection?.state === 'adopted')
  const recognitionPacks = entries.filter(
    entry => entry.packType === 'recognition'
      && (entry.activationStatus === 'active' || entry.bindingStatus === 'adopted'),
  )
  const matching = Boolean(active?.outpatientSelection?.forAdvice && current && active.packId === current.packId && active.version === current.packVersion)
  const [change, setChange] = useState(false)
  const [scoresExpanded, setScoresExpanded] = useState(false)
  const [guidelineOpen, setGuidelineOpen] = useState(false)
  const eligible = entries.filter(entry => entry.packType !== 'recognition' && entry.outpatientSelection?.actions.some(action => action === 'enable' || action === 'replace'))
  const suggestions = eligible.filter(entry => entry.outpatientSelection?.state === 'candidate')
  const recommendation = current?.suggestedPack
  const primary = recommendation
    ? suggestions.find(entry => entry.packId === recommendation.packId && entry.version === recommendation.packVersion)
    : suggestions.find(entry => entry.bindingStatus === 'suggested') ?? (eligible.length === 1 ? suggestions[0] : undefined)
  const choices = change ? eligible : !active && primary ? [primary] : []

  const togglePack = async (entry: typeof eligible[number], enable: boolean) => {
    if (toggle.isPending) return
    await toggle.mutateAsync({
      packId: entry.packId,
      expectedVersion: entry.manualOverrideVersion,
      overrideMode: enable ? 'enabled' : 'disabled',
      ...(active && enable && entry.outpatientSelection?.actions.includes('replace') && {
        replace: { packId: active.packId, expectedVersion: active.manualOverrideVersion },
      }),
    })
    setChange(false)
    await refresh?.()
  }

  const { differentialItems, investigationItems, managementItems } = useMemo(() => {
    if (!matching || !current?.candidates?.length) {
      return {
        differentialItems: [] as OutpatientAdviceCandidate[],
        investigationItems: [] as OutpatientAdviceCandidate[],
        managementItems: [] as OutpatientAdviceCandidate[],
      }
    }
    const ignored = new Set(current.ignoredCandidateSources ?? [])
    const differential: OutpatientAdviceCandidate[] = []
    const investigation: OutpatientAdviceCandidate[] = []
    const management: OutpatientAdviceCandidate[] = []
    for (const item of current.candidates) {
      if (ignored.has(item.source)) continue
      if (item.kind === 'differential') differential.push(item)
      else if (item.kind === 'investigation') investigation.push(item)
      else if (item.kind === 'management') management.push(item)
    }
    return {
      differentialItems: differential,
      investigationItems: investigation,
      managementItems: management,
    }
  }, [current?.candidates, current?.ignoredCandidateSources, matching])

  const drafts = useMemo(
    () => summarizeChangesetDrafts(controller?.changeset),
    [controller?.changeset],
  )

  const overview = useMemo(
    () => deriveOutpatientAdviceOverview({
      catalog,
      changeset: controller?.changeset,
      completion,
      detail,
      differentialCandidates: differentialItems,
      hasActiveSpecialtyPack: Boolean(active),
      investigationCandidates: investigationItems,
      locale,
      managementCandidates: managementItems,
      ruleOutItems,
      revision: current,
      workingDocument,
    }),
    [active, catalog, completion, controller?.changeset, current, detail, differentialItems, investigationItems, locale, managementItems, ruleOutItems, workingDocument],
  )

  // 只按行记住医生的选择：建议刷新、条数或阶段变化都不重置，切换病例时组件随 key 重建。
  const [manualOpen, setManualOpen] = useState<Partial<Record<AdviceOpenKey, boolean>>>({})
  const isOpen = (key: AdviceOpenKey) => manualOpen[key] ?? (key !== 'summary' && key !== 'ruleOut')

  const now = useClinicalNow()
  const time = current && formatClinicalTime(current.recordedAt, locale, now)
  const rail = useAssistantRailControls()
  const advicePaneVisible = rail === null || (rail.open && rail.mode === 'advice')
  const [askFailed, setAskFailed] = useState(false)
  const changed = zh ? '有更新' : 'Updated'
  const addedLabel = zh ? '新增' : 'New'

  const sectionUpdateLabel = (kind: 'differential' | 'investigation' | 'management'): string | undefined => {
    if (!current?.updatedSections?.includes(kind)) return undefined
    return revisions[1]?.candidates?.some(item => item.kind === kind) ? changed : addedLabel
  }

  const updatedSections: ReadonlySet<string> = new Set(current?.updatedSections ?? [])
  const rawUpdatedLabels: Readonly<Partial<Record<AdviceOpenKey, string | undefined>>> = {
    ...(updatedSections.has('judgment') ? { summary: changed } : {}),
    ...(updatedSections.has('questions') || updatedSections.has('missing') ? { ask: changed } : {}),
    diagnosis: sectionUpdateLabel('differential'),
    workup: sectionUpdateLabel('investigation'),
    ruleOut: sectionUpdateLabel('management'),
  }

  const ackScopeKey = current ? `${scope}|${caseId}|${current.encounterId}|${current.revision}` : null
  const ackedCardsList = useAdviceUpdateAckStore(state => (ackScopeKey ? (state.byScope[ackScopeKey] ?? EMPTY_ACKED_CARDS) : EMPTY_ACKED_CARDS))
  const acknowledgeCards = useAdviceUpdateAckStore(state => state.acknowledge)
  const ackedCards = useMemo(() => new Set<AdviceOpenKey>(ackedCardsList), [ackedCardsList])

  const [fadingState, setFadingState] = useState<{
    readonly scopeKey: string | null
    readonly cards: Partial<Record<AdviceOpenKey, boolean>>
  }>({ scopeKey: null, cards: {} })
  const activeFadingCards = fadingState.scopeKey === ackScopeKey ? fadingState.cards : {}

  const dismissUpdatedCards = useCallback((cards: readonly AdviceOpenKey[]) => {
    if (!ackScopeKey || cards.length === 0) return
    acknowledgeCards(ackScopeKey, cards)
    setFadingState(prev => {
      if (prev.scopeKey !== ackScopeKey) return prev
      const nextCards = { ...prev.cards }
      let changedFlag = false
      for (const card of cards) {
        if (nextCards[card]) {
          delete nextCards[card]
          changedFlag = true
        }
      }
      return changedFlag ? { scopeKey: ackScopeKey, cards: nextCards } : prev
    })
  }, [ackScopeKey, acknowledgeCards])

  const updatedMark = (key: AdviceOpenKey): AdviceUpdatedMark | undefined => {
    const label = rawUpdatedLabels[key]
    return label && !ackedCards.has(key) ? { label, fading: Boolean(activeFadingCards[key]) } : undefined
  }
  // 摘要不展开也能读到，按可见处理；排危原文要点开才算看过。
  const seenKeys = ADVICE_OPEN_KEYS.filter(key => key === 'summary' || isOpen(key))
  const timerSignature = seenKeys.filter(key => rawUpdatedLabels[key]).join(',')

  const openUpdateTimersRef = useRef<Map<string, { fadeTimer: ReturnType<typeof setTimeout>; ackTimer: ReturnType<typeof setTimeout> }>>(new Map())
  useEffect(() => {
    const timers = openUpdateTimersRef.current
    const eligible = new Set<string>()
    if (ackScopeKey !== null && advicePaneVisible && !updating) {
      for (const card of timerSignature ? timerSignature.split(',') as AdviceOpenKey[] : []) {
        if (!ackedCards.has(card)) {
          eligible.add(`${ackScopeKey}:${card}`)
        }
      }
    }
    for (const [timerKey, handles] of timers) {
      if (!eligible.has(timerKey)) {
        clearTimeout(handles.fadeTimer)
        clearTimeout(handles.ackTimer)
        timers.delete(timerKey)
        const sep = timerKey.lastIndexOf(':')
        const cardKey = timerKey.slice(sep + 1) as AdviceOpenKey
        setFadingState(prev => {
          if (!prev.cards[cardKey]) return prev
          const nextCards = { ...prev.cards }
          delete nextCards[cardKey]
          return { scopeKey: prev.scopeKey, cards: nextCards }
        })
      }
    }
    if (ackScopeKey !== null) {
      for (const timerKey of eligible) {
        if (timers.has(timerKey)) continue
        const cardKey = timerKey.slice(timerKey.lastIndexOf(':') + 1) as AdviceOpenKey
        const capturedScope = ackScopeKey
        const fadeTimer = setTimeout(() => {
          setFadingState(prev => ({
            scopeKey: capturedScope,
            cards: { ...(prev.scopeKey === capturedScope ? prev.cards : {}), [cardKey]: true },
          }))
        }, ADVICE_OPEN_CARD_FADE_DELAY_MS)
        const ackTimer = setTimeout(() => {
          timers.delete(timerKey)
          acknowledgeCards(capturedScope, [cardKey])
          setFadingState(prev => {
            if (prev.scopeKey !== capturedScope || !prev.cards[cardKey]) return prev
            const nextCards = { ...prev.cards }
            delete nextCards[cardKey]
            return { scopeKey: capturedScope, cards: nextCards }
          })
        }, ADVICE_OPEN_CARD_FADE_DELAY_MS + ADVICE_OPEN_CARD_FADE_DURATION_MS)
        timers.set(timerKey, { fadeTimer, ackTimer })
      }
    }
  }, [
    ackScopeKey,
    ackedCards,
    acknowledgeCards,
    advicePaneVisible,
    timerSignature,
    updating,
  ])

  useEffect(() => () => {
    for (const handles of openUpdateTimersRef.current.values()) {
      clearTimeout(handles.fadeTimer)
      clearTimeout(handles.ackTimer)
    }
    openUpdateTimersRef.current.clear()
  }, [])

  const toggleOpen = (key: AdviceOpenKey) => {
    dismissUpdatedCards([key])
    setManualOpen(prev => ({ ...prev, [key]: !isOpen(key) }))
  }

  const scrollRef = useRef<HTMLDivElement>(null)
  const lastSectionRef = useRef(activeSection)
  useEffect(() => {
    if (lastSectionRef.current === activeSection) return
    lastSectionRef.current = activeSection
    const container = scrollRef.current
    const row = activeSection && SECTION_ROW[activeSection]
    const target = row && container?.querySelector(`[data-testid="advice-row-${row}"]`)
    if (container && target) container.scrollTop += target.getBoundingClientRect().top - container.getBoundingClientRect().top
  }, [activeSection])

  // Sync live pending count & updating state to the Right Rail header & collapsed floating pill
  const setAdvicePendingCount = rail?.setAdvicePendingCount
  const setAdviceUpdating = rail?.setAdviceUpdating
  const pendingDraftCount = drafts.pendingDrafts
  const unlinkedCandidates = [...differentialItems, ...investigationItems]
    .filter(item => {
      if (item.draftId) return false
      const { ordered, manuallyAdded } = isInvestigationOptionAdded(item, detail, controller?.changeset)
      return !ordered && !manuallyAdded
    })
  // 缺项与候选指向同一项目时只计一次。
  const candidateCatalogIds = new Set(unlinkedCandidates.flatMap(item => item.options ?? []).map(option =>
    option.kind === 'laboratory' ? option.catalogItemId : option.serviceId))
  const headerPendingCount = pendingDraftCount + unlinkedCandidates.length
    + overview.workup.gaps.filter(gap => !gap.catalogItemId || !candidateCatalogIds.has(gap.catalogItemId)).length
  useEffect(() => {
    setAdvicePendingCount?.(headerPendingCount)
  }, [headerPendingCount, setAdvicePendingCount])
  useEffect(() => () => setAdvicePendingCount?.(0), [setAdvicePendingCount])
  useEffect(() => {
    setAdviceUpdating?.(updating)
  }, [updating, setAdviceUpdating])
  useEffect(() => () => setAdviceUpdating?.(false), [setAdviceUpdating])

  const handleAskQuestion = (question: string) => {
    const store = useFloatingConsultationStore.getState()
    store.setDraft(caseId, question)
    store.setExpanded(true)
  }

  const handleNextAction = (action: AdviceStageNextAction) => {
    if (action.target === 'consultation') {
      useFloatingConsultationStore.getState().setExpanded(true)
      return
    }
    if (action.target === 'completion') {
      if (onOpenCompletion) {
        onOpenCompletion()
        return
      }
      onNavigateSection?.({ section: 'record' })
      return
    }
    onNavigateSection?.({ section: action.target })
  }

  const stageDraftRequest = detail?.encounter.status === 'in-progress'
    ? buildStageDraftRequest(overview.stage, caseId, Boolean(active), zh)
    : null

  const candidateDisabled = updating || refreshError || toggle.isPending
  const draftActionBusy = Boolean(
    controller?.adoptMutation.isPending
    || controller?.dismissMutation.isPending
    || controller?.restoreMutation.isPending
    || controller?.editMutation.isPending,
  )

  const packTitle = active ? (zh ? active.titleZh : active.titleEn) : undefined
  const packBinding = active?.bindingSource === 'specialist-visit' ? (zh ? '按号别启用' : 'By registration') : (zh ? '手动启用' : 'Manual')
  const packTools = active ? (
    <div className="flex shrink-0 items-center">
      <Button
        aria-label={zh ? '指南原文' : 'Guidelines'}
        className="text-muted-foreground"
        data-testid="specialty-dock-guideline-btn"
        onClick={() => setGuidelineOpen(true)}
        size="icon-sm"
        title={zh ? '指南原文' : 'Guidelines'}
        type="button"
        variant="ghost"
      >
        <BookOpenIcon aria-hidden="true" />
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={(
            <Button
              aria-label={zh ? '更多专病操作' : 'More specialty actions'}
              className="text-muted-foreground"
              data-testid="specialty-dock-menu"
              size="icon-sm"
              variant="ghost"
            />
          )}
        >
          <MoreHorizontalIcon aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem data-testid="specialty-dock-scores-toggle" onClick={() => setScoresExpanded(prev => !prev)}>
            {scoresExpanded ? (zh ? '收起临床评分' : 'Hide scores') : (zh ? '临床评分' : 'Clinical scores')}
          </DropdownMenuItem>
          {eligible.length > 0 ? (
            <DropdownMenuItem onClick={() => setChange(prev => !prev)}>
              {change ? (zh ? '取消更换' : 'Cancel change') : (zh ? '更换专病包' : 'Change pack')}
            </DropdownMenuItem>
          ) : null}
          {active.outpatientSelection?.actions.includes('disable') ? (
            <DropdownMenuItem
              data-agent-confirm={zh ? '停用' : 'Disable'}
              disabled={toggle.isPending}
              onClick={() => { void togglePack(active, false).catch(() => {}) }}
            >
              {zh ? '停用专病包' : 'Disable pack'}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  ) : null
  const scoresNode = scoresExpanded && active ? (
    <div className="px-3.5 pb-2">
      <OutpatientSpecialtyScoresBody
        caseId={caseId}
        locale={locale}
        onNavigateRecord={onNavigateSection ? () => onNavigateSection({ section: 'record' }) : undefined}
        scope={scope}
      />
    </div>
  ) : null
  const packChoices = choices.map(entry => (
    <div className="mx-3.5 mb-2 flex items-center gap-2 rounded-md border border-dashed border-info/40 px-2.5 py-1.5 text-xs" key={entry.packId}>
      <span
        className="min-w-0 flex-1 truncate"
        title={recommendation?.packId === entry.packId
          ? [entry.packId + '@' + entry.version, 'v' + recommendation.factVersion, recommendation.quote].filter(Boolean).join(' · ')
          : entry.version}
      >
        {zh ? '可启用：' + entry.titleZh : 'Available: ' + entry.titleEn}
      </span>
      <Button
        className={ADVICE_ADD_BUTTON_CLASS}
        size="xs"
        variant="outline"
        disabled={toggle.isPending}
        data-agent-confirm={zh ? '启用' : 'Enable'}
        onClick={() => { void togglePack(entry, true).catch(() => {}) }}
      >
        {active && entry.outpatientSelection?.actions.includes('replace')
          ? (zh ? '更换为此包' : 'Switch')
          : (zh ? '启用' : 'Enable')}
      </Button>
      {!change && entry.outpatientSelection?.actions.includes('ignore') ? (
        <Button
          className="px-1 text-muted-foreground"
          size="xs"
          variant="ghost"
          data-agent-confirm={zh ? '本次忽略' : 'Ignore this time'}
          disabled={toggle.isPending}
          aria-label={zh ? '本次忽略' : 'Ignore this time'}
          title={zh ? '本次忽略' : 'Ignore this time'}
          onClick={() => { void togglePack(entry, false).catch(() => {}) }}
        >
          <XIcon aria-hidden="true" className="size-3.5" />
        </Button>
      ) : null}
    </div>
  ))
  const packError = toggle.isError || packs.isError ? (
    <div role="alert" className="mx-3.5 mb-2 flex items-center gap-2 text-xs text-destructive">
      <span className="min-w-0 flex-1">
        {toggle.error?.message || packs.error?.message || (zh ? '专病包更新失败' : 'Pack update failed')}
      </span>
      <Button
        size="xs"
        variant="outline"
        disabled={packs.isFetching}
        onClick={() => {
          toggle.reset()
          void packs.refetch()
        }}
      >
        {zh ? '刷新专病包' : 'Refresh packs'}
      </Button>
    </div>
  ) : null

  const [addAllSlot, setAddAllSlot] = useState<HTMLElement | null>(null)
  const dxEvidence = useMemo(
    () => new Map(overview.diagnosis.draftEntries.map(entry => [entry.id.replace(/^draft:/u, ''), entry])),
    [overview.diagnosis.draftEntries],
  )
  // 新版建议不再包含的候选，服务端会撤回草稿；撤回同步到本页之前先不显示，避免误加入。
  const withdrawnDraftIds = useMemo(() => {
    const live = new Set(current?.candidates?.map(item => item.draftId))
    return new Set(revisions.slice(1).flatMap(entry => entry.candidates ?? []).flatMap(item =>
      item.draftId && !live.has(item.draftId) ? [item.draftId] : []))
  }, [current?.candidates, revisions])
  const draftsView = (view: AdviceDraftsView, suggestions?: AdviceDomainSuggestions) => {
    const hasSuggestions = Boolean(suggestions && (suggestions.items.length > 0 || suggestions.addAllSlot !== undefined))
    // 专病包或建议未读到时先不列草稿，避免候选先以普通草稿出现又被替换。
    if (loading || !packsSettled || (!hasSuggestions && !drafts.hasContent)) return null
    return (
      <OutpatientAdviceDraftsPanel
        adviceCitations={context?.adviceCitations}
        catalog={catalog}
        changeset={controller?.changeset}
        controller={controller}
        detail={detail}
        disabled={draftActionBusy || updating || refreshError}
        evidence={view === 'diagnosis' ? dxEvidence : undefined}
        laboratoryCatalog={laboratoryCatalog}
        locale={locale}
        onLocate={onNavigateSection}
        resolvedLaboratoryItems={resolvedLaboratoryItems}
        serviceLookupPending={investigationServiceLookupPending}
        serviceNames={investigationServiceNames}
        suggestions={hasSuggestions ? suggestions : undefined}
        view={view}
        withdrawnDraftIds={withdrawnDraftIds}
        workingDocument={workingDocument}
      />
    )
  }
  const suggest = (items: readonly OutpatientAdviceCandidate[]): AdviceDomainSuggestions | undefined => active
    ? { caseId, detail, disabled: candidateDisabled, items, pack: active }
    : undefined

  const { keyInfo, diagnosis, workup, treatment } = overview
  const diagnosisSuggestions = suggest(differentialItems)
  const workupSuggestions = suggest(investigationItems)
  const finished = overview.stage === 'complete-encounter'
  const staged = (...kinds: string[]) => (controller?.changeset?.groups ?? []).some(group => group.status === 'draft'
    && kinds.includes(group.groupKind)
    && (group.agentDrafts.length > 0 || group.payload.decision === 'no-medication' || (Array.isArray(group.payload.items) && group.payload.items.length > 0)))
  const hasDxDrafts = staged('diagnosis-set')
  const hasWorkupDrafts = staged('investigation-batch')
  const hasRxDrafts = staged('prescription-sheet', 'medication-conclusion')
  // 普通号不给建议，但医生已录的事实照常成行。
  const showDiagnosis = Boolean(active) || diagnosis.confirmedEntries.length > 0 || hasDxDrafts
  const showWorkup = Boolean(active) || workup.orderedPending.length > 0 || hasWorkupDrafts
  const showTreatment = Boolean(active) || treatment.issuedMedications.length > 0 || treatment.hasNoMedication || hasRxDrafts || treatment.allergyLabels.length > 0
  const ruleOutText = managementItems[0]
    ? (zh ? `需排除：${ruleOutHeadline(managementItems[0].label)}` : `Rule out: ${managementItems[0].label}`)
    : (zh ? '急危线索，需评估转诊或收治' : 'High-risk alert: review disposition')
  const showRuleOut = !finished && ((Boolean(active) && managementItems.length > 0) || Boolean(treatment.admissionAssessmentHint))
  const summaryText = keyInfo.judgment ?? keyInfo.deterministicSummary
  const row = (key: AdviceRowKey) => ({
    onInteract: () => dismissUpdatedCards([key]),
    onToggle: () => toggleOpen(key),
    open: isOpen(key),
    rowKey: key,
    updated: updatedMark(key),
  })
  const evidenceItems = workup.evidenceHighlights.length > 0 ? (
    <div className="pt-1" data-testid="advice-evidence-highlights">
      {workup.evidenceHighlights.map(item => (
        <AdviceItem
          aside={item.abnormal === undefined ? undefined : (
            <span className={item.abnormal ? 'text-destructive' : 'text-success'}>
              {item.abnormal ? (zh ? '异常' : 'Abnormal') : (zh ? '正常' : 'Normal')}
            </span>
          )}
          key={item.id}
          title={<>{item.label} <span className="text-xs text-muted-foreground tabular-nums">{item.value}{item.unit ? ` ${item.unit}` : ''}</span></>}
        >
          {[item.comparisonSummary, item.sourceLabel].filter(Boolean).join(' · ') || null}
        </AdviceItem>
      ))}
    </div>
  ) : null
  const allergyLead = treatment.allergyLabels.length > 0
    ? <strong className="font-medium text-destructive">{zh ? `过敏：${treatment.allergyLabels.join('、')}` : `Allergies: ${treatment.allergyLabels.join(', ')}`}</strong>
    : (zh ? '未记录过敏' : 'No allergies recorded')

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden text-sm wrap-anywhere"
      data-advice-rail-scope={caseId}
      data-advice-revision={current?.revision}
      data-advice-updating={updating ? 'true' : undefined}
    >
      {/* 切到助手对话时，专病包名称与工具挂到两个页签共用的位置。 */}
      {active && rail?.mode === 'chat' ? (
        <SpecialtyDockPortal>
          <section aria-label={zh ? '当前专病包' : 'Active specialty pack'} className="border-b border-border" data-testid="advice-specialty-dock">
            <div className="flex min-h-9 items-center gap-2 pr-2 pl-3.5">
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={`${packTitle} · ${packBinding}`}>{packTitle}</span>
              {packTools}
            </div>
            {scoresNode}
            {change ? packChoices : null}
            {packError}
          </section>
        </SpecialtyDockPortal>
      ) : null}

      {guidelineOpen ? (
        <OutpatientGuidelineSheet
          activePackTitle={packTitle}
          caseId={caseId}
          locale={locale}
          onOpenChange={setGuidelineOpen}
          open={guidelineOpen}
          scope={scope}
        />
      ) : null}

      <div className="cm-assistant-scroll min-h-0 flex-1 overflow-y-auto pb-2" ref={scrollRef}>
        <header className="pb-2" data-testid={rail?.mode === 'chat' ? undefined : 'advice-specialty-dock'}>
          <div className="flex min-h-10 items-center gap-2 pr-2 pl-3.5">
            <h2 className="m-0 min-w-0 flex-1 text-base leading-snug font-semibold text-foreground" data-testid="advice-stage">{overview.stageMeta}</h2>
            {packTools}
            {!active && !primary && eligible.length > 0 ? (
              <Button aria-expanded={change} className={ADVICE_LINK_BUTTON_CLASS} onClick={() => setChange(!change)} size="xs" variant="link">
                {zh ? '选择专病包' : 'Choose pack'}
              </Button>
            ) : null}
          </div>
          <div className="flex min-w-0 items-center gap-1 px-3.5 text-xs text-muted-foreground">
            <span className="min-w-0 truncate" title={active ? `${packTitle} · ${packBinding}` : undefined}>
              {packTitle ?? (packsSettled ? (zh ? '普通号' : 'General visit') : '')}
            </span>
            <span className="shrink-0" role="status" aria-label={zh ? '建议生成' : 'Advice generation'}>
              {updating ? (
                <>· <span className="text-info">{zh ? '正在更新' : 'Updating'}</span></>
              ) : current && !refreshError ? (
                <>· <time className="tabular-nums" dateTime={current.recordedAt} title={zh ? `第 ${current.revision} 版` : `v${current.revision}`}>{time}</time> {zh ? '更新' : 'updated'}</>
              ) : null}
            </span>
          </div>
        </header>

        {refreshError && !updating ? (
          <div className="mx-3.5 mb-2 flex items-center gap-1.5 text-xs text-destructive" role="alert">
            <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">
              {zh
                ? (time ? `更新未完成，以下是 ${time} 的建议` : '更新未完成')
                : (time ? `Update failed. Showing advice from ${time}` : 'Update failed')}
            </span>
            <Button className={ADVICE_LINK_BUTTON_CLASS} onClick={onRetry} size="xs" variant="link">{zh ? '重试' : 'Retry'}</Button>
          </div>
        ) : null}
        {scoresNode}

        <div className="px-3.5 pb-3" data-testid="advice-summary" data-updated={updatedMark('summary') ? '' : undefined}>
          <Button
            aria-expanded={isOpen('summary')}
            className="h-auto w-full justify-start rounded-sm px-0 text-left text-sm leading-[1.6] font-normal whitespace-normal hover:bg-transparent aria-expanded:bg-transparent dark:hover:bg-transparent"
            data-testid="advice-summary-toggle"
            onClick={() => toggleOpen('summary')}
            title={isOpen('summary') ? (zh ? '收起病情摘要' : 'Collapse summary') : (zh ? '展开病情摘要' : 'Expand summary')}
            type="button"
            variant="ghost"
          >
            <span className={isOpen('summary') ? undefined : 'line-clamp-2'}>{summaryText}</span>
          </Button>
          <UpdatedBadge mark={updatedMark('summary')} />
        </div>

        {packChoices}
        {packError}

        {newDocument ? (
          <div className="mx-3.5 mb-2 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs leading-relaxed text-warning">
            <FileTextIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">
              <strong className="block">{zh ? '有新资料' : 'New document'}</strong>
              {newDocument.title} {zh ? `第 ${newDocument.version} 版待核验` : `v${newDocument.version} pending`}
            </span>
            <Button className="h-6 px-1.5 text-xs text-warning" onClick={newDocument.verify} size="xs" variant="ghost">
              {zh ? '去核验' : 'Verify'}
            </Button>
          </div>
        ) : null}
        {draftsView('notices')}
        {recognitionPacks.map(pack => (
          <p className="mx-3.5 mt-0 mb-2 text-xs text-muted-foreground" key={pack.packId}>
            {zh ? `${pack.titleZh} · 只提示` : `${pack.titleEn} · Notice`}
          </p>
        ))}

        {showRuleOut ? (
          <section
            className="mx-3.5 mb-3 rounded-md bg-warning/10 px-2.5 text-warning"
            data-testid="advice-rule-out"
            data-updated={updatedMark('ruleOut') ? '' : undefined}
          >
            <Button
              aria-expanded={isOpen('ruleOut')}
              className="h-auto min-h-8 w-full justify-start gap-1.5 rounded-sm px-0 text-left text-sm font-medium whitespace-normal text-warning hover:bg-transparent hover:text-warning aria-expanded:bg-transparent aria-expanded:text-warning dark:hover:bg-transparent"
              data-testid="advice-rule-out-toggle"
              onClick={() => toggleOpen('ruleOut')}
              type="button"
              variant="ghost"
            >
              <span className="line-clamp-2 min-w-0 flex-1">{ruleOutText}</span>
              <UpdatedBadge mark={updatedMark('ruleOut')} />
              <ChevronRightIcon aria-hidden="true" className={cn('size-3.5 transition-transform motion-reduce:transition-none', isOpen('ruleOut') && 'rotate-90')} />
            </Button>
            {isOpen('ruleOut') ? (
              <div className="flex flex-col gap-1 pb-2 text-xs leading-relaxed text-foreground/90">
                {active && managementItems.length > 0 ? (
                  <AdviceCandidatesList
                    caseId={caseId}
                    detail={detail}
                    disabled={candidateDisabled}
                    items={managementItems}
                    pack={active}
                    zh={zh}
                  />
                ) : null}
                {treatment.admissionAssessmentHint ? <p className="m-0">{treatment.admissionAssessmentHint}</p> : null}
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>{zh ? '仅供核实，不会写入病历' : 'For verification only; not written to the EMR'}</span>
                  {onNavigateSection ? (
                    <Button className={ADVICE_LINK_BUTTON_CLASS} onClick={() => onNavigateSection({ section: 'record' })} size="xs" type="button" variant="link">
                      {zh ? '去处置/收治评估' : 'Review disposition'}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {workup.reportCount > 0 && detail ? (
          <AdviceRow
            {...row('report')}
            status={workup.unreadReportCount > 0 ? workup.reportHint : ''}
            summary={workup.reportHint}
            title={zh ? '报告' : 'Reports'}
          >
            <AdviceReports abnormalValues={workup.abnormalValues} detail={detail} embedded locale={locale} onRead={onReadReport} onReview={onReviewAssessment} />
            {evidenceItems}
          </AdviceRow>
        ) : null}

        {!finished && keyInfo.questions.length + keyInfo.missing.length > 0 ? (
          <AdviceRow
            {...row('ask')}
            action={(
              <Button
                className={ADVICE_LINK_BUTTON_CLASS}
                onClick={() => useFloatingConsultationStore.getState().setExpanded(true)}
                size="xs"
                type="button"
                variant="link"
              >
                {zh ? '问别的' : 'Ask other'}
              </Button>
            )}
            status={keyInfo.questions.length > 0 ? (zh ? `${keyInfo.questions.length} 条` : `${keyInfo.questions.length}`) : ''}
            summary={(keyInfo.missing.length > 0 ? keyInfo.missing : keyInfo.questions).join(zh ? '、' : ', ')}
            title={zh ? '还需问' : 'To ask'}
          >
            {keyInfo.questions.length > 0 ? (
              <div data-testid="advice-followup-questions">
                {keyInfo.questions.map(question => (
                  <AdviceItem
                    aside={(
                      <Button
                        aria-label={zh ? `追问：${question}` : `Ask: ${question}`}
                        className={ADVICE_LINK_BUTTON_CLASS}
                        onClick={() => handleAskQuestion(question)}
                        size="xs"
                        type="button"
                        variant="link"
                      >
                        {zh ? '追问' : 'Ask'}
                      </Button>
                    )}
                    key={question}
                    title={<span className="block text-sm leading-[1.55]">{question}</span>}
                  />
                ))}
              </div>
            ) : null}
            {keyInfo.missing.length > 0 ? (
              <p className="m-0 pt-1 text-xs text-muted-foreground" data-testid="advice-missing-info">
                {zh ? '还缺：' : 'Missing: '}{keyInfo.missing.join('；')}
              </p>
            ) : null}
          </AdviceRow>
        ) : null}

        {showDiagnosis ? (
          <AdviceRow {...row('diagnosis')} status={diagnosis.status} summary={diagnosis.hint} title={zh ? '诊断' : 'Diagnosis'}>
            {diagnosis.supersededNote ? <p className="m-0 pb-1 text-xs text-info">{diagnosis.supersededNote}</p> : null}
            {diagnosis.confirmedEntries.map(entry => (
              <AdviceItem
                aside={<>{entry.roleLabel} · {entry.statusLabel} <AdviceDone>{zh ? '已签' : 'Signed'}</AdviceDone></>}
                key={entry.id}
                title={<>{entry.display}<AdviceCode code={entry.code} /></>}
              >
                {entry.note ? <p className="m-0 break-words">{entry.note}</p> : null}
                <AdviceEvidence missingEvidence={entry.missingEvidence} rationale={entry.rationale} testIdPrefix="diagnosis-entry" zh={zh} />
              </AdviceItem>
            ))}
            {draftsView('diagnosis', diagnosisSuggestions && { ...diagnosisSuggestions, annotations: diagnosis.candidateAnnotations })}
            {active && diagnosis.assessmentItems.length > 0 ? (
              <div className="pt-1" data-testid="diagnosis-assessment-items">
                {diagnosis.assessmentItems.map(item => (
                  <AdviceItem
                    aside={zh ? '待排鉴别' : 'Differential'}
                    key={item.id}
                    title={<>{item.label}<AdviceCode code={item.code} /></>}
                  >
                    <AdviceEvidence missingEvidence={item.missingEvidence} rationale={item.rationale} zh={zh} />
                  </AdviceItem>
                ))}
              </div>
            ) : null}
            {diagnosis.keyEvidence.length > 0 ? (
              <p className="m-0 pt-1 text-xs text-muted-foreground" data-testid="diagnosis-key-evidence">
                {zh ? '关键异常：' : 'Key abnormal findings: '}
                <span className="text-destructive tabular-nums">
                  {diagnosis.keyEvidence.map(item => `${item.label} ${item.value}${item.unit ? ` ${item.unit}` : ''}`).join('；')}
                </span>
              </p>
            ) : null}
            {diagnosis.rationale || diagnosis.missingEvidence ? (
              <div className="pt-1 text-xs text-muted-foreground">
                <AdviceEvidence missingEvidence={diagnosis.missingEvidence} rationale={diagnosis.rationale} zh={zh} />
              </div>
            ) : null}
            {diagnosis.confirmedEntries.length === 0 && diagnosis.assessmentItems.length === 0 && differentialItems.length === 0 && !hasDxDrafts ? (
              <p className="m-0 text-xs text-muted-foreground">{zh ? '暂无诊断建议，请在诊断页录入。' : 'No suggestions yet. Record a diagnosis in the Diagnosis tab.'}</p>
            ) : null}
          </AdviceRow>
        ) : null}

        {showWorkup ? (
          <AdviceRow
            {...row('workup')}
            action={<span className="flex shrink-0 items-center gap-1" ref={setAddAllSlot} />}
            status={workup.status}
            summary={workup.hint}
            title={zh ? '检查' : 'Investigations'}
          >
            {draftsView('investigation', workupSuggestions && { ...workupSuggestions, addAllSlot, gaps: workup.gaps })}
            {workup.orderedPending.map(entry => (
              <AdviceItem aside={<span className="text-warning">{zh ? '等报告' : 'Pending'}</span>} key={entry.id} title={entry.name}>
                {[entry.category, entry.purpose && indicationLabel(entry.purpose, getWorkspaceMessages(locale))].filter(Boolean).join(' · ')}
              </AdviceItem>
            ))}
            {workup.goal ? <p className="m-0 pt-1 text-xs text-muted-foreground">{zh ? '目的：' : 'Purpose: '}{workup.goal}</p> : null}
            {workup.reportCount === 0 ? evidenceItems : null}
            {workup.orderedPending.length === 0 && workup.gaps.length === 0 && !hasWorkupDrafts && !workup.goal
              && workup.suggestionCount === 0 ? (
                <p className="m-0 text-xs text-muted-foreground">
                  {workup.reportCount > 0
                    ? (zh ? '已开的检查都已回报，见“报告”。' : 'All ordered investigations have resulted. See Reports.')
                    : (zh ? '暂无检查建议，可在检验页开具。' : 'No suggestions yet. Order in the Investigations tab.')}
                </p>
              ) : null}
          </AdviceRow>
        ) : null}

        {showTreatment ? (
          <AdviceRow
            {...row('treatment')}
            lead={allergyLead}
            status={treatment.status}
            summary={treatment.status}
            title={zh ? '用药' : 'Medication'}
          >
            {draftsView('prescription')}
            {treatment.issuedMedications.map(item => (
              <AdviceItem
                aside={<>{item.prescriptionBadge ? <span className="tabular-nums">{item.prescriptionBadge}</span> : null}<AdviceDone>{zh ? '已签发' : 'Issued'}</AdviceDone></>}
                key={item.id}
                title={item.display}
              >
                {item.detail || null}
              </AdviceItem>
            ))}
            {treatment.hasNoMedication ? <p className="m-0 text-xs">{zh ? '已确认本次就诊无需用药。' : 'No medication confirmed for this encounter.'}</p> : null}
            {treatment.strategy ? <p className="m-0 pt-1 text-xs text-muted-foreground">{treatment.strategy}</p> : null}
            {active && treatment.medicationNotes.length > 0 ? (
              <ul className="m-0 list-disc space-y-0.5 pt-1 pl-4 text-xs break-words text-muted-foreground" data-testid="treatment-medication-notes">
                {treatment.medicationNotes.map(note => <li key={note}>{note}</li>)}
              </ul>
            ) : null}
            {treatment.attentionNote ? <p className="m-0 pt-1 text-xs text-muted-foreground">{zh ? '随访提醒：' : 'Follow-up: '}{treatment.attentionNote}</p> : null}
            {treatment.issuedMedications.length === 0 && !treatment.hasNoMedication && !hasRxDrafts && !treatment.strategy && treatment.medicationNotes.length === 0 ? (
              <p className="m-0 text-xs text-muted-foreground">
                {active ? (zh ? '暂无用药建议。开方前核对过敏和现用药。' : 'No suggestions yet. Check allergies and current medication first.') : (zh ? '开方前核对过敏和现用药。' : 'Check allergies and current medication first.')}
              </p>
            ) : null}
          </AdviceRow>
        ) : null}

        {!active && packsSettled ? (
          <p className="m-0 border-t border-border px-3.5 py-2.5 text-xs text-muted-foreground">
            {zh ? '普通号不提供诊断、检查和用药建议。' : 'General visits do not include diagnosis, investigation or medication suggestions.'}
          </p>
        ) : null}
        {draftsView('summary')}
      </div>

      <OutpatientAdviceActionDock
        askFailed={askFailed}
        assistantRunning={rail?.assistantRunning}
        canAskWhy={Boolean(current)}
        liveActivityLabel={rail?.assistantActivityLabel}
        nextAction={overview.nextAction?.target === activeSection ? undefined : overview.nextAction}
        onAskWhy={() => {
          rail?.openRail('chat')
          if (current) setAskFailed(!askAdvice(caseId, current))
        }}
        onGenerateStageDrafts={stageDraftRequest ? () => {
          rail?.openRail('chat')
          setAskFailed(!requestStageDrafts(caseId, stageDraftRequest.prompt))
        } : undefined}
        onNextAction={onNavigateSection ? handleNextAction : undefined}
        onRetry={onRetry}
        stageDraftLabel={stageDraftRequest?.label}
        updating={updating}
        zh={zh}
      />
    </div>
  )
}
