import type { ClinicalChangesetInvestigationKind, ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import type {
  OutpatientAdviceCandidate,
  OutpatientAdviceRevision,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type {
  CaseLaboratoryCatalogSearch,
  ClinicalCatalog,
  ClinicalDocumentContent,
  DoctorCaseDetail,
  EncounterCompletionPreview,
} from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ActivityIcon,
  BookOpenIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  FileTextIcon,
  MessagesSquareIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  StethoscopeIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { create } from 'zustand'
import { SpecialtyDockPortal, useAssistantRailControls } from '../../shell/advice-slot.tsx'
import { formatClinicalTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { registerSignOutCleanup } from '../../shell/sign-out-cleanup.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { askAdvice, requestStageDrafts } from '../assistant/index.ts'
import { useDiseasePacks, useToggleDiseasePack } from '../cds/index.ts'
import { AdviceReports, type NewAdviceDocument } from './advice-reports.tsx'
import { useFloatingConsultationStore } from './floating-consultation-store.ts'
import { OutpatientAdviceActionDock } from './outpatient-advice-action-dock.tsx'
import type { AdviceDraftLocateTarget } from './outpatient-advice-drafts-section.tsx'
import {
  deriveOutpatientAdviceOverview,
  isInvestigationOptionAdded,
  type AdviceOverviewCardKey,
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

const ALL_OVERVIEW_CARDS: readonly AdviceOverviewCardKey[] = ['keyInfo', 'diagnosis', 'workup', 'treatment']
const MAX_ACK_SCOPES = 64

/** 已展开卡片收到新版建议后，保持高亮展示再平滑淡出消退的时序（共 6 秒）。 */
export const ADVICE_OPEN_CARD_FADE_DELAY_MS = 5_600
export const ADVICE_OPEN_CARD_FADE_DURATION_MS = 400

interface AdviceUpdateAckState {
  readonly byScope: Readonly<Record<string, readonly AdviceOverviewCardKey[]>>
  readonly scopeOrder: readonly string[]
  readonly acknowledge: (scopeKey: string, cards: readonly AdviceOverviewCardKey[]) => void
  readonly reset: () => void
}

const EMPTY_ACKED_CARDS: readonly AdviceOverviewCardKey[] = []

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
      const nextByScope: Record<string, readonly AdviceOverviewCardKey[]> = {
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

function summarizeChangesetDraftCounts(changeset: ClinicalChangesetView | null | undefined): {
  readonly totalItems: number
  readonly pendingDrafts: number
  readonly prescriptionItems: number
  readonly dismissedCount: number
} {
  if (!changeset) return { totalItems: 0, pendingDrafts: 0, prescriptionItems: 0, dismissedCount: 0 }
  let totalItems = 0
  let pendingDrafts = 0
  let prescriptionItems = 0
  let dismissedCount = 0
  for (const group of changeset.groups) {
    if (group.status === 'draft' || group.status === 'discarded') {
      dismissedCount += group.dismissedAgentDrafts?.length ?? 0
    }
    if (group.status !== 'draft') continue
    if (
      group.groupKind !== 'diagnosis-set'
      && group.groupKind !== 'investigation-batch'
      && group.groupKind !== 'prescription-sheet'
      && group.groupKind !== 'medication-conclusion'
      && group.groupKind !== 'clinical-note'
    ) continue
    const draftCount = group.agentDrafts.length
    pendingDrafts += draftCount
    totalItems += draftCount
    const isRx = group.groupKind === 'prescription-sheet' || group.groupKind === 'medication-conclusion'
    if (isRx) prescriptionItems += draftCount
    if (group.groupKind === 'clinical-note') {
      const origins = group.fieldOrigins ?? {}
      for (const [originPath, origin] of Object.entries(origins)) {
        const payloadKey = originPath.replace(/^clinicalNote\./u, '')
        const rawVal = group.payload[payloadKey]
        if ((origin.adoptionMode === 'ai-adopted' || origin.adoptionMode === 'ai-edited')
          && typeof rawVal === 'string' && rawVal.trim().length > 0) {
          totalItems += 1
        }
      }
      continue
    }
    const adoptedCount = group.groupKind === 'medication-conclusion'
      ? (group.payload.decision === 'no-medication' ? 1 : 0)
      : (Array.isArray(group.payload.items) ? group.payload.items.length : 0)
    totalItems += adoptedCount
    if (isRx) prescriptionItems += adoptedCount
  }
  return { totalItems, pendingDrafts, prescriptionItems, dismissedCount }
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
        label: zh ? '按首诊阶段起草病历建议' : 'Draft initial EMR suggestions',
        prompt: `请基于当前门诊病例 ${caseId} 的可见分诊体征、既往史与问诊记录，通过 clinical_changeset_propose 提出首诊结构化病历草稿（不得覆盖医生已手改字段，不得执行签署）。`,
      }
    case 'preliminary-diagnosis':
      if (!hasActivePack) return null
      return {
        label: zh ? '按初诊阶段生成诊断草稿' : 'Draft preliminary diagnosis',
        prompt: `请基于当前门诊病例 ${caseId} 已签首版病历与启用的专病路径，通过 clinical_changeset_propose 提出初步诊断与待排鉴别草稿（仅起草不标记 confirmed，不得执行签批）。`,
      }
    case 'order-investigations':
      if (!hasActivePack) return null
      return {
        label: zh ? '按排查阶段生成检查草稿' : 'Draft workup order suggestions',
        prompt: `请基于当前门诊病例 ${caseId} 的初步诊断与本院可开立目录，通过 clinical_changeset_propose 提出建议检验检查草稿（不得执行签发）。`,
      }
    case 'confirm-diagnosis':
    case 'revise-emr':
      return {
        label: zh ? '按报告回报生成修订草稿' : 'Draft post-report revision',
        prompt: `请结合当前门诊病例 ${caseId} 已回报的本院检查检验报告，通过 clinical_changeset_propose 提出病历辅助检查与评估修订草稿（保留医生手改内容，不得直接签署）。`,
      }
    case 'treatment-plan':
      if (!hasActivePack) return null
      return {
        label: zh ? '按治疗阶段生成处方草稿' : 'Draft treatment suggestions',
        prompt: `请结合当前门诊病例 ${caseId} 已确证诊断、过敏红线与本院药房目录，通过 clinical_changeset_propose 提出治疗与处方草稿供医生核对（不得直接签发）。`,
      }
    default:
      return null
  }
}

export { AdviceReports, type NewAdviceDocument } from './advice-reports.tsx'

function DiagnosisEvidenceDetails({
  rationale,
  missingEvidence,
  zh,
  testIdPrefix,
}: {
  readonly rationale?: string | undefined
  readonly missingEvidence?: string | undefined
  readonly zh: boolean
  readonly testIdPrefix?: string | undefined
}): React.JSX.Element | null {
  if (!rationale && !missingEvidence) return null
  return (
    <>
      {rationale ? (
        <p
          className="m-0 text-xs break-words text-muted-foreground"
          data-testid={testIdPrefix ? `${testIdPrefix}-rationale` : undefined}
        >
          <strong className="text-foreground">{zh ? '支持依据：' : 'Rationale: '}</strong>
          {rationale}
        </p>
      ) : null}
      {missingEvidence ? (
        <p
          className="m-0 text-xs break-words text-warning"
          data-testid={testIdPrefix ? `${testIdPrefix}-missing` : undefined}
        >
          <strong>{zh ? '缺乏证据：' : 'Missing evidence: '}</strong>
          {missingEvidence}
        </p>
      ) : null}
    </>
  )
}

function OverviewCollapsibleCard({
  cardKey,
  title,
  collapsedHint,
  open,
  updatedLabel,
  updatedFading = false,
  zh,
  onInteract,
  onToggle,
  children,
}: {
  readonly cardKey: AdviceOverviewCardKey
  readonly title: string
  readonly collapsedHint: string
  readonly open: boolean
  readonly updatedLabel?: string | undefined
  readonly updatedFading?: boolean | undefined
  readonly zh: boolean
  readonly onInteract?: (() => void) | undefined
  readonly onToggle: () => void
  readonly children: ReactNode
}): React.JSX.Element {
  return (
    <section
      className="cm-advice-card relative overflow-hidden rounded-lg border border-border bg-card"
      data-testid={`overview-card-${cardKey}`}
      data-updated={updatedLabel ? '' : undefined}
    >
      <div className="relative flex items-center justify-between gap-2 px-3 py-2 transition-colors hover:bg-muted/40">
        <h3 className="pointer-events-none m-0 inline-flex shrink-0 items-center gap-1.5 text-[13.5px] font-semibold text-foreground">
          <span>{title}</span>
          {updatedLabel ? (
            <span
              className={cn(
                'inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-info transition-opacity duration-300 motion-reduce:transition-none',
                updatedFading ? 'opacity-0' : 'opacity-100',
              )}
              data-updated-badge=""
              data-updated-fading={updatedFading ? '' : undefined}
            >
              <span aria-hidden="true" className="size-1.5 rounded-full bg-info" />
              {updatedLabel}
            </span>
          ) : null}
        </h3>
        {!open ? (
          <span className="pointer-events-none min-w-0 flex-1 truncate text-xs font-normal text-muted-foreground">
            {collapsedHint}
          </span>
        ) : null}
        <Button
          aria-expanded={open}
          aria-label={open ? (zh ? `收起${title}` : `Collapse ${title}`) : (zh ? `展开${title}` : `Expand ${title}`)}
          className="static size-6 shrink-0 cursor-pointer p-0 text-muted-foreground hover:bg-transparent hover:text-foreground aria-expanded:bg-transparent active:not-aria-[haspopup]:translate-none before:absolute before:inset-0 before:cursor-pointer before:content-['']"
          data-testid={`overview-toggle-${cardKey}`}
          onClick={onToggle}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          {open
            ? <ChevronUpIcon aria-hidden="true" className="size-3.5" />
            : <ChevronDownIcon aria-hidden="true" className="size-3.5" />}
        </Button>
      </div>
      {open ? (
        <div
          className="flex flex-col gap-2 border-t border-border/60 px-3 pt-2 pb-2.5 text-[13px] leading-relaxed text-foreground/90"
          onClickCapture={updatedLabel ? onInteract : undefined}
        >
          {children}
        </div>
      ) : null}
    </section>
  )
}

export function AdviceCards({
  detail,
  newDocument,
  caseId,
  scope,
  revision,
  locale,
  revisions,
  updating,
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
}: {
  detail: DoctorCaseDetail | undefined
  newDocument?: NewAdviceDocument | undefined
  caseId: string
  scope: string
  revision: string
  locale: WorkspaceLocale
  revisions: OutpatientAdviceRevision[]
  updating: boolean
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

  const draftCounts = useMemo(
    () => summarizeChangesetDraftCounts(controller?.changeset),
    [controller?.changeset],
  )
  const prescriptionDraftCount = draftCounts.prescriptionItems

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
      prescriptionDraftCount,
      revision: current,
      workingDocument,
    }),
    [active, catalog, completion, controller?.changeset, current, detail, differentialItems, investigationItems, locale, managementItems, prescriptionDraftCount, workingDocument],
  )

  const overviewScopeKey = `${caseId}:${overview.stage}:${Boolean(active)}:${differentialItems.length}:${investigationItems.length}:${managementItems.length}`
  const [manualOverviewOpen, setManualOverviewOpen] = useState<
    Record<string, Partial<Record<AdviceOverviewCardKey, boolean>>>
  >({})
  const overviewOpen = useMemo<Readonly<Record<AdviceOverviewCardKey, boolean>>>(() => {
    const overrides = manualOverviewOpen[overviewScopeKey] ?? {}
    return {
      keyInfo: overrides.keyInfo ?? overview.defaultOpen.keyInfo,
      diagnosis: overrides.diagnosis ?? overview.defaultOpen.diagnosis,
      workup: overrides.workup ?? overview.defaultOpen.workup,
      treatment: overrides.treatment ?? overview.defaultOpen.treatment,
    }
  }, [manualOverviewOpen, overview.defaultOpen, overviewScopeKey])

  const allOverviewOpen = overviewOpen.keyInfo
    && overviewOpen.diagnosis
    && overviewOpen.workup
    && overviewOpen.treatment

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

  const rawUpdatedLabels: Readonly<Record<AdviceOverviewCardKey, string | undefined>> = {
    keyInfo: overview.keyInfo.updated ? changed : undefined,
    diagnosis: sectionUpdateLabel('differential'),
    workup: sectionUpdateLabel('investigation'),
    treatment: sectionUpdateLabel('management'),
  }

  const ackScopeKey = current ? `${scope}|${caseId}|${current.encounterId}|${current.revision}` : null
  const ackedCardsList = useAdviceUpdateAckStore(state => (ackScopeKey ? (state.byScope[ackScopeKey] ?? EMPTY_ACKED_CARDS) : EMPTY_ACKED_CARDS))
  const acknowledgeCards = useAdviceUpdateAckStore(state => state.acknowledge)
  const ackedCards = useMemo(() => new Set<AdviceOverviewCardKey>(ackedCardsList), [ackedCardsList])

  const [fadingState, setFadingState] = useState<{
    readonly scopeKey: string | null
    readonly cards: Partial<Record<AdviceOverviewCardKey, boolean>>
  }>({ scopeKey: null, cards: {} })
  const activeFadingCards = fadingState.scopeKey === ackScopeKey ? fadingState.cards : {}

  const dismissUpdatedCards = useCallback((cards: readonly AdviceOverviewCardKey[]) => {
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

  const visibleUpdatedLabel = (key: AdviceOverviewCardKey): string | undefined => (
    rawUpdatedLabels[key] && !ackedCards.has(key) ? rawUpdatedLabels[key] : undefined
  )

  const openUpdateTimersRef = useRef<Map<string, { fadeTimer: ReturnType<typeof setTimeout>; ackTimer: ReturnType<typeof setTimeout> }>>(new Map())
  useEffect(() => {
    const timers = openUpdateTimersRef.current
    const eligible = new Set<string>()
    if (ackScopeKey !== null && advicePaneVisible && !updating) {
      for (const card of ALL_OVERVIEW_CARDS) {
        if (overviewOpen[card] && rawUpdatedLabels[card] && !ackedCards.has(card)) {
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
        const cardKey = timerKey.slice(sep + 1) as AdviceOverviewCardKey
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
        const cardKey = timerKey.slice(timerKey.lastIndexOf(':') + 1) as AdviceOverviewCardKey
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
    overviewOpen.diagnosis,
    overviewOpen.keyInfo,
    overviewOpen.treatment,
    overviewOpen.workup,
    rawUpdatedLabels.diagnosis,
    rawUpdatedLabels.keyInfo,
    rawUpdatedLabels.treatment,
    rawUpdatedLabels.workup,
    updating,
  ])

  useEffect(() => () => {
    for (const handles of openUpdateTimersRef.current.values()) {
      clearTimeout(handles.fadeTimer)
      clearTimeout(handles.ackTimer)
    }
    openUpdateTimersRef.current.clear()
  }, [])

  const toggleOverviewCard = (key: AdviceOverviewCardKey) => {
    if (visibleUpdatedLabel(key) !== undefined) {
      dismissUpdatedCards([key])
    }
    setManualOverviewOpen(prev => {
      const currentOpen = prev[overviewScopeKey]?.[key] ?? overview.defaultOpen[key]
      return {
        ...prev,
        [overviewScopeKey]: {
          ...prev[overviewScopeKey],
          [key]: !currentOpen,
        },
      }
    })
  }

  const toggleAllOverviewCards = () => {
    const next = !allOverviewOpen
    const cardsToDismiss = ALL_OVERVIEW_CARDS.filter(key =>
      visibleUpdatedLabel(key) !== undefined && (next || overviewOpen[key]),
    )
    if (cardsToDismiss.length > 0) {
      dismissUpdatedCards(cardsToDismiss)
    }
    setManualOverviewOpen(prev => ({
      ...prev,
      [overviewScopeKey]: {
        keyInfo: next,
        diagnosis: next,
        workup: next,
        treatment: next,
      },
    }))
  }

  // Sync live pending count & updating state to the Right Rail header & collapsed floating pill
  const setAdvicePendingCount = rail?.setAdvicePendingCount
  const setAdviceUpdating = rail?.setAdviceUpdating
  const pendingDraftCount = draftCounts.pendingDrafts
  const unlinkedCandidateCount = [...differentialItems, ...investigationItems]
    .filter(item => {
      if (item.draftId) return false
      const { ordered, manuallyAdded } = isInvestigationOptionAdded(item, detail, controller?.changeset)
      return !ordered && !manuallyAdded
    }).length
  const headerPendingCount = pendingDraftCount + unlinkedCandidateCount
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

  const pendingRuleOutCount = active
    ? investigationItems.filter(item => {
        const { ordered, manuallyAdded } = isInvestigationOptionAdded(item, detail, controller?.changeset)
        return !ordered && !manuallyAdded
      }).length + managementItems.length
    : 0

  const stageDraftRequest = detail?.encounter.status === 'in-progress'
    ? buildStageDraftRequest(overview.stage, caseId, Boolean(active), zh)
    : null

  const showSpecialtyDock = Boolean(active) || recognitionPacks.length > 0 || choices.length > 0 || eligible.length > 0 || toggle.isError || packs.isError
  const headings = zh
    ? { differential: '鉴别', investigation: '检查', management: '排危提醒（请核实适用条件）' }
    : { differential: 'Differential', investigation: 'Investigations', management: 'Rule-out reminders (verify conditions)' }
  const candidateDisabled = updating || refreshError || toggle.isPending
  const draftActionBusy = Boolean(
    controller?.adoptMutation.isPending
    || controller?.dismissMutation.isPending
    || controller?.restoreMutation.isPending
    || controller?.editMutation.isPending,
  )

  const specialtyDockNode = showSpecialtyDock ? (
    <section
      aria-label={zh ? '专病伴随条' : 'Specialty companion bar'}
      className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-muted/30 px-3 py-2"
      data-testid="advice-specialty-dock"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <StethoscopeIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          {active ? (
            <Badge
              className="min-w-0 max-w-full justify-start text-[11px]"
              title={`${zh ? active.titleZh : active.titleEn} · ${active.bindingSource === 'specialist-visit' ? (zh ? '按号别启用' : 'By registration') : (zh ? '手动启用' : 'Manual')}`}
              variant="info"
            >
              <span className="truncate">
                {zh ? active.titleZh : active.titleEn}
                {' · '}
                {active.bindingSource === 'specialist-visit'
                  ? (zh ? '按号别启用' : 'By registration')
                  : (zh ? '手动启用' : 'Manual')}
              </span>
            </Badge>
          ) : (
            <Badge className="shrink-0 text-[11px]" variant="outline">
              {zh ? '未启用专病管理包' : 'No active specialty pack'}
            </Badge>
          )}
        </div>
        {!active && !primary && eligible.length > 0 ? (
          <Button variant="outline" size="xs" aria-expanded={change} onClick={() => setChange(!change)}>
            {zh ? '选择专病包' : 'Choose pack'}
          </Button>
        ) : null}
      </div>

      {(active || pendingRuleOutCount > 0 || recognitionPacks.length > 0) ? (
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {pendingRuleOutCount > 0 ? (
              <Badge className="shrink-0 text-[11px] tabular-nums" data-testid="specialty-dock-ruleout-badge" variant="warning">
                {zh ? `待排 ${pendingRuleOutCount} 项` : `${pendingRuleOutCount} rule-out`}
              </Badge>
            ) : null}
            {recognitionPacks.map(pack => (
              <Badge
                className="min-w-0 max-w-full justify-start text-[11px]"
                key={pack.packId}
                title={zh ? `${pack.titleZh} · 只提示` : `${pack.titleEn} · Notice`}
                variant="warning"
              >
                <span className="truncate">{zh ? `${pack.titleZh} · 只提示` : `${pack.titleEn} · Notice`}</span>
              </Badge>
            ))}
          </div>
          {active ? (
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              <Button
                aria-expanded={scoresExpanded}
                className="h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                data-testid="specialty-dock-scores-toggle"
                onClick={() => setScoresExpanded(prev => !prev)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <ActivityIcon aria-hidden="true" className="size-3 shrink-0 text-info" />
                <span>{scoresExpanded ? (zh ? '收起专病' : 'Hide scores') : (zh ? '展开专病' : 'Scores')}</span>
              </Button>
              <Button
                className="h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                data-testid="specialty-dock-guideline-btn"
                onClick={() => setGuidelineOpen(true)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <BookOpenIcon aria-hidden="true" className="size-3 shrink-0 text-info" />
                <span>{zh ? '指南原文' : 'Guidelines'}</span>
              </Button>
              <Button className="h-6 px-1.5 text-xs" variant="ghost" size="xs" aria-expanded={change} onClick={() => setChange(!change)}>
                {zh ? '更换' : 'Change'}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {scoresExpanded && active ? (
        <OutpatientSpecialtyScoresBody
          caseId={caseId}
          locale={locale}
          onNavigateRecord={onNavigateSection ? () => onNavigateSection({ section: 'record' }) : undefined}
          scope={scope}
        />
      ) : null}

      {active?.outpatientSelection?.actions.includes('disable') && change ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {zh ? '切换或停用当前专病包' : 'Switch or disable active pack'}
          </span>
          <Button
            variant="outline"
            size="xs"
            disabled={toggle.isPending}
            data-agent-confirm={zh ? '停用' : 'Disable'}
            onClick={() => { void togglePack(active, false).catch(() => {}) }}
          >
            {zh ? '停用' : 'Disable'}
          </Button>
        </div>
      ) : null}

      {choices.map(entry => (
        <div
          key={entry.packId}
          className="group flex shrink-0 items-center gap-2 rounded-lg border border-dashed border-info/35 bg-card px-2.5 py-1.5 text-[12.5px] text-muted-foreground"
        >
          <BookOpenIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
          <span
            className="min-w-0 flex-1 truncate text-foreground"
            title={recommendation?.packId === entry.packId
              ? [entry.packId + '@' + entry.version, 'v' + recommendation.factVersion, recommendation.quote].filter(Boolean).join(' · ')
              : entry.version}
          >
            {zh ? '可启用：' + entry.titleZh : 'Available: ' + entry.titleEn}
          </span>
          <Button
            className="shrink-0"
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
              className="px-1 opacity-70 hover:opacity-100 focus:opacity-100"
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
      ))}

      {(toggle.isError || packs.isError) ? (
        <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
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
      ) : null}
    </section>
  ) : null

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden text-sm wrap-anywhere"
      data-advice-rail-scope={caseId}
      data-advice-revision={current?.revision}
      data-advice-updating={updating ? 'true' : undefined}
    >
      {/* Shared Cross-Tab Specialty Companion Dock (portaled above Advice/Chat tabs when in WorkspaceShell) */}
      <SpecialtyDockPortal fallback>{specialtyDockNode}</SpecialtyDockPortal>

      {/* Lazy-Loaded Read-Only Guideline Passages Drawer (0 B cold start) */}
      {guidelineOpen ? (
        <OutpatientGuidelineSheet
          activePackTitle={active ? (zh ? active.titleZh : active.titleEn) : undefined}
          caseId={caseId}
          locale={locale}
          onOpenChange={setGuidelineOpen}
          open={guidelineOpen}
          scope={scope}
        />
      ) : null}

      {/* Scrollable Main Stream: Status → External Doc Alert → ① 4-Card Live Overview → ② Collapsed Drafts */}
      <div className="cm-assistant-scroll flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 pt-2.5 pb-3.5">
        <div role="status" aria-label={zh ? '建议生成' : 'Advice generation'} className="flex shrink-0 items-center gap-1.5 px-0.5 text-xs text-muted-foreground">
          {updating ? (
            <>
              <span className="font-medium text-info">{zh ? '正在更新' : 'Updating'}</span>
              <span className="cm-advice-progress relative ml-1 h-0.5 flex-1 overflow-hidden rounded bg-info/15" />
            </>
          ) : refreshError ? (
            <>
              <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
              <span className="text-destructive">
                {zh
                  ? (time ? `更新未完成，以下为 ${time} 的建议` : '更新未完成')
                  : (time ? `Update failed. Showing advice from ${time}` : 'Update failed')}
              </span>
              <Button className="ml-auto shrink-0" size="xs" variant="ghost" onClick={onRetry}>
                <RefreshCwIcon aria-hidden="true" className="size-3" />
                {zh ? '重试' : 'Retry'}
              </Button>
            </>
          ) : current ? (
            <time
              className="inline-flex items-center gap-1 tabular-nums"
              dateTime={current.recordedAt}
              title={zh ? `第 ${current.revision} 版` : `v${current.revision}`}
            >
              <ClockIcon aria-hidden="true" className="size-3.5" />
              {zh ? '建议更新' : 'Advice updated'} {time}
            </time>
          ) : null}
        </div>

        {newDocument ? (
          <div className="flex shrink-0 items-center gap-2 rounded-lg border border-warning/25 bg-warning/10 px-2.5 py-2 text-[12.5px] text-warning">
            <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">
              <b>{zh ? '有新资料' : 'New document'}</b> · {newDocument.title} {zh ? `第 ${newDocument.version} 版待核验` : `v${newDocument.version} pending`}
            </span>
            <Button className="ml-auto shrink-0 text-warning" size="xs" variant="link" onClick={newDocument.verify}>
              {zh ? '去核验' : 'Verify'}
            </Button>
          </div>
        ) : null}

        {/* ① 4-Card Live Clinical Overview */}
        <section
          aria-label={zh ? '患者总体情况实时总览' : 'Live patient clinical overview'}
          className="flex shrink-0 flex-col gap-2 rounded-xl border border-border/80 bg-muted/35 p-2.5"
          data-testid="clinical-overview-section"
        >
          <div className="flex items-center justify-between gap-2 px-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="shrink-0 text-[13.5px] font-semibold text-foreground">
                {zh ? '患者总体情况' : 'Patient Overview'}
              </span>
              <span className="truncate text-xs text-muted-foreground">
                {overview.stageMeta}
              </span>
            </div>
            <Button
              className="h-6 shrink-0 px-1.5 text-xs text-info hover:text-info"
              data-testid="overview-toggle-all"
              onClick={toggleAllOverviewCards}
              size="xs"
              type="button"
              variant="ghost"
            >
              {allOverviewOpen ? (zh ? '全部收起' : 'Collapse all') : (zh ? '全部展开' : 'Expand all')}
            </Button>
          </div>

          {/* 1. 关键信息分析 */}
          <OverviewCollapsibleCard
            cardKey="keyInfo"
            collapsedHint={overview.keyInfo.collapsedHint}
            onInteract={() => dismissUpdatedCards(['keyInfo'])}
            onToggle={() => toggleOverviewCard('keyInfo')}
            open={overviewOpen.keyInfo}
            title={zh ? '关键信息分析' : 'Key Clinical Info'}
            updatedFading={Boolean(activeFadingCards.keyInfo)}
            updatedLabel={visibleUpdatedLabel('keyInfo')}
            zh={zh}
          >
            <p className="m-0 leading-[1.65]">
              {overview.keyInfo.judgment ?? overview.keyInfo.deterministicSummary}
            </p>

            {overview.keyInfo.questions.length > 0 ? (
              <div className="flex flex-col gap-1.5" data-testid="advice-followup-questions">
                <span className="text-xs font-medium text-muted-foreground">
                  {zh ? '建议补问（点击带入诊室问诊）' : 'Follow-up questions (click to fill consultation)'}
                </span>
                <div className="flex flex-col gap-1.5">
                  {overview.keyInfo.questions.map(question => (
                    <Button
                      className="h-auto w-full justify-between gap-2 rounded-md border-info/35 bg-info/5 px-2.5 py-1.5 text-left text-[12.5px] font-normal whitespace-normal text-foreground hover:bg-info/15"
                      key={question}
                      onClick={() => handleAskQuestion(question)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <span className="min-w-0 flex-1 leading-snug">{question}</span>
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-info">
                        <MessagesSquareIcon aria-hidden="true" className="size-3" />
                        {zh ? '追问' : 'Ask'}
                      </span>
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}

            {overview.keyInfo.missing.length > 0 ? (
              <div
                className="flex flex-col gap-1 rounded-md border border-dashed border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground"
                data-testid="advice-missing-info"
              >
                <span className="font-semibold text-warning">{zh ? '缺失信息' : 'Missing information'}</span>
                <ul className="m-0 list-disc space-y-0.5 pl-4">
                  {overview.keyInfo.missing.map(item => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </OverviewCollapsibleCard>

          {/* 2. 临床诊断与评估 */}
          <OverviewCollapsibleCard
            cardKey="diagnosis"
            collapsedHint={overview.diagnosis.collapsedHint}
            onInteract={() => dismissUpdatedCards(['diagnosis'])}
            onToggle={() => toggleOverviewCard('diagnosis')}
            open={overviewOpen.diagnosis}
            title={zh ? '临床诊断与评估' : 'Diagnosis & Assessment'}
            updatedFading={Boolean(activeFadingCards.diagnosis)}
            updatedLabel={visibleUpdatedLabel('diagnosis')}
            zh={zh}
          >
            {overview.diagnosis.intro ? (
              <p className="m-0 text-xs text-muted-foreground">{overview.diagnosis.intro}</p>
            ) : null}

            {overview.diagnosis.supersededNote ? (
              <div className="rounded-md border border-info/35 bg-info/10 px-2.5 py-1.5 text-xs text-info">
                {overview.diagnosis.supersededNote}
              </div>
            ) : null}

            {overview.diagnosis.confirmedEntries.length === 0
              && overview.diagnosis.draftEntries.length === 0
              && overview.diagnosis.assessmentItems.length === 0
              && differentialItems.length === 0 ? (
                <p className="m-0 text-xs text-muted-foreground">
                  {active
                    ? (zh ? '当前暂无已确认诊断或鉴别候选，可在中栏诊断页录入初步诊断。' : 'No recorded diagnoses or differentials yet.')
                    : (zh ? '当前未启用专病包且无已录诊断，通用层不输出疾病诊断或鉴别建议。' : 'No active specialty pack; general advice does not suggest diagnoses.')}
                </p>
              ) : null}

            {overview.diagnosis.confirmedEntries.map(entry => (
              <div className="flex flex-col gap-1 border-b border-border/60 pb-2 last:border-b-0 last:pb-0" key={entry.id}>
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="min-w-0 font-semibold break-words text-foreground">
                    {entry.display}
                    {entry.code ? (
                      <span className="ml-1 font-mono text-xs font-normal text-muted-foreground">({entry.code})</span>
                    ) : null}
                  </span>
                  <Badge className="px-2 py-0.5 text-xs" variant={entry.tone}>
                    {entry.roleLabel} · {entry.statusLabel}
                  </Badge>
                </div>
                {entry.note ? <p className="m-0 text-xs break-words text-muted-foreground">{entry.note}</p> : null}
                <DiagnosisEvidenceDetails
                  missingEvidence={entry.missingEvidence}
                  rationale={entry.rationale}
                  testIdPrefix="diagnosis-entry"
                  zh={zh}
                />
              </div>
            ))}

            {overview.diagnosis.draftEntries.map(entry => (
              <div
                className="flex flex-col gap-1 rounded-md border border-dashed border-info/40 bg-info/5 px-2 py-1.5"
                key={entry.id}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="min-w-0 font-medium break-words text-foreground">
                    {entry.display}
                    {entry.code ? (
                      <span className="ml-1 font-mono text-xs font-normal text-muted-foreground">({entry.code})</span>
                    ) : null}
                  </span>
                  <Badge className="px-2 py-0.5 text-xs" variant={entry.tone}>
                    {entry.roleLabel} · {entry.statusLabel}
                  </Badge>
                </div>
                {entry.note ? <p className="m-0 text-xs break-words text-muted-foreground">{entry.note}</p> : null}
                <DiagnosisEvidenceDetails
                  missingEvidence={entry.missingEvidence}
                  rationale={entry.rationale}
                  testIdPrefix="diagnosis-entry"
                  zh={zh}
                />
              </div>
            ))}

            {active && overview.diagnosis.assessmentItems.length > 0 ? (
              <div className="flex flex-col gap-1.5" data-testid="diagnosis-assessment-items">
                {overview.diagnosis.assessmentItems.map(item => (
                  <div
                    className="flex flex-col gap-1 rounded-md border border-border/70 bg-muted/25 px-2.5 py-1.5 text-xs"
                    key={item.id}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="min-w-0 font-medium break-words text-foreground">
                        {item.label}
                        {item.code ? (
                          <span className="ml-1 font-mono text-[11px] font-normal text-muted-foreground">({item.code})</span>
                        ) : null}
                      </span>
                      <Badge className="shrink-0 px-1.5 py-0 text-[10px]" variant="outline">
                        {zh ? '待排鉴别' : 'Differential'}
                      </Badge>
                    </div>
                    <DiagnosisEvidenceDetails
                      missingEvidence={item.missingEvidence}
                      rationale={item.rationale}
                      zh={zh}
                    />
                  </div>
                ))}
              </div>
            ) : null}

            {overview.diagnosis.keyEvidence.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5" data-testid="diagnosis-key-evidence">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {zh ? '关键异常依据：' : 'Key abnormal findings:'}
                </span>
                {overview.diagnosis.keyEvidence.map(ev => (
                  <Badge className="px-1.5 py-0 text-[11px] tabular-nums" key={ev.id} variant="destructive">
                    {ev.label} {ev.value}{ev.unit ? ` ${ev.unit}` : ''}
                  </Badge>
                ))}
              </div>
            ) : null}

            {overview.diagnosis.rationale ? (
              <p className="m-0 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
                <strong className="text-foreground">{zh ? '依据分析：' : 'Rationale: '}</strong>
                {overview.diagnosis.rationale}
              </p>
            ) : null}

            {overview.diagnosis.missingEvidence ? (
              <div className="rounded-md border border-dashed border-warning/45 bg-warning/10 px-2.5 py-1.5 text-xs text-warning">
                <strong>{zh ? '缺失证据：' : 'Missing evidence: '}</strong>
                {overview.diagnosis.missingEvidence}
              </div>
            ) : null}

            {differentialItems.length > 0 && active ? (
              <div className="space-y-1">
                <h4 className="m-0 text-xs font-semibold text-muted-foreground">{headings.differential}</h4>
                <AdviceCandidatesList
                  annotations={overview.diagnosis.candidateAnnotations}
                  caseId={caseId}
                  detail={detail}
                  disabled={candidateDisabled}
                  items={differentialItems}
                  key={`${caseId}:differential`}
                  pack={active}
                  zh={zh}
                />
              </div>
            ) : null}
          </OverviewCollapsibleCard>

          {/* 3. 检查建议 */}
          <OverviewCollapsibleCard
            cardKey="workup"
            collapsedHint={overview.workup.collapsedHint}
            onInteract={() => dismissUpdatedCards(['workup'])}
            onToggle={() => toggleOverviewCard('workup')}
            open={overviewOpen.workup}
            title={zh ? '检查建议' : 'Workup Recommendations'}
            updatedFading={Boolean(activeFadingCards.workup)}
            updatedLabel={visibleUpdatedLabel('workup')}
            zh={zh}
          >
            {(overview.workup.goal || overview.workup.strategy) ? (
              <div className="flex flex-col gap-0.5 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
                {overview.workup.goal ? <p className="m-0 font-medium text-foreground">{overview.workup.goal}</p> : null}
                {overview.workup.strategy ? <p className="m-0">{overview.workup.strategy}</p> : null}
              </div>
            ) : null}

            {overview.workup.evidenceHighlights.length > 0 ? (
              <div className="flex flex-col gap-1" data-testid="workup-evidence-highlights">
                <span className="text-xs font-semibold text-muted-foreground">
                  {zh ? '关键检查指标' : 'Key Findings'}
                </span>
                {overview.workup.evidenceHighlights.map(item => (
                  <div className="flex flex-col gap-0.5 rounded-md border border-border/70 bg-muted/25 px-2 py-1 text-xs" key={item.id}>
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="font-medium text-foreground">{item.label}</span>
                      <div className="flex items-center gap-1.5">
                        <span className="text-foreground tabular-nums">
                          {item.value}{item.unit ? ` ${item.unit}` : ''}
                        </span>
                        {item.abnormal !== undefined ? (
                          <Badge className="px-1.5 py-0 text-[10px]" variant={item.abnormal ? 'destructive' : 'success'}>
                            {item.abnormal ? (zh ? '异常' : 'Abnormal') : (zh ? '正常' : 'Normal')}
                          </Badge>
                        ) : null}
                      </div>
                    </div>
                    {(item.comparisonSummary || item.sourceLabel) ? (
                      <span className="text-[11px] text-muted-foreground">
                        {[item.comparisonSummary, item.sourceLabel].filter(Boolean).join(' · ')}
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}

            {detail?.caseId === caseId && detail.patient.id ? (
              <AdviceReports
                detail={detail}
                embedded
                locale={locale}
                onRead={onReadReport}
                onReview={onReviewAssessment}
              />
            ) : null}

            {overview.workup.orderedPending.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {overview.workup.orderedPending.map(entry => (
                  <div className="flex flex-col gap-0.5 text-xs" key={entry.id}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-foreground">{entry.name}</span>
                      <Badge className="shrink-0 px-1.5 py-0 text-[11px]" variant="warning">
                        {zh ? `${entry.category} · 待回报` : `${entry.category} · Pending`}
                      </Badge>
                    </div>
                    {entry.purpose ? (
                      <span className="truncate text-[11px] text-muted-foreground">
                        {zh ? `目的：${entry.purpose}` : `Purpose: ${entry.purpose}`}
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}

            {investigationItems.length > 0 && active ? (
              <div className="space-y-1">
                <h4 className="m-0 text-xs font-semibold text-muted-foreground">{headings.investigation}</h4>
                <AdviceCandidatesList
                  caseId={caseId}
                  detail={detail}
                  disabled={candidateDisabled}
                  items={investigationItems}
                  key={`${caseId}:investigation`}
                  pack={active}
                  zh={zh}
                />
              </div>
            ) : null}

            {overview.workup.reportCount === 0
              && overview.workup.orderedPending.length === 0
              && overview.workup.evidenceHighlights.length === 0
              && investigationItems.length === 0 ? (
                <p className="m-0 text-xs text-muted-foreground">
                  {active
                    ? (zh ? '暂无本院报告或待开检查候选。' : 'No local reports or suggested investigations yet.')
                    : (zh ? '暂无已开检验检查或本院报告；启用专病包后将呈现对应排查建议。' : 'No orders or reports yet.')}
                </p>
              ) : null}
          </OverviewCollapsibleCard>

          {/* 4. 治疗与处方建议 */}
          <OverviewCollapsibleCard
            cardKey="treatment"
            collapsedHint={overview.treatment.collapsedHint}
            onInteract={() => dismissUpdatedCards(['treatment'])}
            onToggle={() => toggleOverviewCard('treatment')}
            open={overviewOpen.treatment}
            title={zh ? '治疗与处方建议' : 'Treatment & Prescription'}
            updatedFading={Boolean(activeFadingCards.treatment)}
            updatedLabel={visibleUpdatedLabel('treatment')}
            zh={zh}
          >
            {overview.treatment.allergyLabels.length > 0 ? (
              <div className="flex items-start gap-1.5 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-xs text-warning">
                <ShieldAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  {zh
                    ? `过敏红线：${overview.treatment.allergyLabels.join('、')}，开方前请核验禁忌。`
                    : `Allergies: ${overview.treatment.allergyLabels.join(', ')}.`}
                </span>
              </div>
            ) : null}

            {(overview.treatment.goal || overview.treatment.strategy) ? (
              <div className="flex flex-col gap-0.5 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
                {overview.treatment.goal ? <p className="m-0 font-medium text-foreground">{overview.treatment.goal}</p> : null}
                {overview.treatment.strategy ? <p className="m-0">{overview.treatment.strategy}</p> : null}
              </div>
            ) : null}

            {active && overview.treatment.medicationNotes.length > 0 ? (
              <div
                className="flex flex-col gap-1 rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground"
                data-testid="treatment-medication-notes"
              >
                <span className="font-semibold text-foreground">{zh ? '用药要点' : 'Medication notes'}</span>
                <ul className="m-0 list-disc space-y-0.5 pl-4 break-words">
                  {overview.treatment.medicationNotes.map(note => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {overview.treatment.attentionNote ? (
              <p className="m-0 rounded-md border border-info/30 bg-info/5 px-2.5 py-1.5 text-xs text-foreground/90">
                <strong className="text-info">{zh ? '随访与警示：' : 'Caution: '}</strong>
                {overview.treatment.attentionNote}
              </p>
            ) : null}

            {overview.treatment.admissionAssessmentHint ? (
              <div className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning">
                <div className="flex min-w-0 flex-1 items-start gap-1.5">
                  <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                  <span>{overview.treatment.admissionAssessmentHint}</span>
                </div>
                {onNavigateSection ? (
                  <Button
                    className="h-6 shrink-0 px-2 text-xs text-warning"
                    onClick={() => onNavigateSection({ section: 'record' })}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {zh ? '去处置/收治评估' : 'Review disposition'}
                  </Button>
                ) : null}
              </div>
            ) : null}

            {overview.treatment.issuedMedications.map(item => (
              <div className="flex flex-col gap-0.5 border-b border-border/60 pb-1.5 last:border-b-0 last:pb-0" key={item.id}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{item.display}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    {item.prescriptionBadge ? (
                      <Badge className="px-1.5 py-0 font-mono text-[10px] tabular-nums" variant="outline">
                        {item.prescriptionBadge}
                      </Badge>
                    ) : null}
                    <Badge className="px-1.5 py-0 text-[11px]" variant="success">{zh ? '已签发' : 'Issued'}</Badge>
                  </div>
                </div>
                {item.detail ? <span className="text-xs text-muted-foreground tabular-nums">{item.detail}</span> : null}
              </div>
            ))}

            {overview.treatment.draftMedications.map(item => (
              <div
                className="flex flex-col gap-0.5 rounded-md border border-dashed border-info/40 bg-info/5 px-2 py-1.5"
                key={item.id}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{item.display}</span>
                  <Badge className="px-1.5 py-0 text-[11px]" variant="info">{zh ? '待签处方' : 'Rx draft'}</Badge>
                </div>
                {item.detail ? <span className="text-xs text-muted-foreground tabular-nums">{item.detail}</span> : null}
              </div>
            ))}

            {overview.treatment.hasNoMedication ? (
              <p className="m-0 text-xs text-muted-foreground">
                {zh ? '已确认本次就诊无需用药。' : 'No medication confirmed for this encounter.'}
              </p>
            ) : null}

            {managementItems.length > 0 && active ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="m-0 text-xs font-semibold text-muted-foreground">{headings.management}</h4>
                  <Badge className="px-1.5 py-0 text-[11px]" variant="warning">{zh ? '仅核实 · 不入草稿' : 'Verify only'}</Badge>
                </div>
                <AdviceCandidatesList
                  caseId={caseId}
                  detail={detail}
                  disabled={candidateDisabled}
                  items={managementItems}
                  key={`${caseId}:management`}
                  pack={active}
                  zh={zh}
                />
              </div>
            ) : null}

            {overview.treatment.issuedMedications.length === 0
              && overview.treatment.draftMedications.length === 0
              && !overview.treatment.hasNoMedication
              && managementItems.length === 0
              && overview.treatment.medicationNotes.length === 0
              && !overview.treatment.admissionAssessmentHint
              && overview.treatment.allergyLabels.length === 0 ? (
                <p className="m-0 text-xs text-muted-foreground">
                  {zh ? '待确证主诊断并核实安全红线后于中栏处方页拟定治疗方案。' : 'Formulate treatment plan in the Prescription tab once primary diagnosis is confirmed.'}
                </p>
              ) : null}
          </OverviewCollapsibleCard>
        </section>

        {/* ② Bottom Collapsible Single-Track Drafts & Dismissed History Section (lazy chunk when drafts/dismissed exist) */}
        {(draftCounts.totalItems > 0 || draftCounts.dismissedCount > 0) ? (
          <OutpatientAdviceDraftsPanel
            adviceCitations={context?.adviceCitations}
            catalog={catalog}
            changeset={controller?.changeset}
            controller={controller}
            detail={detail}
            disabled={draftActionBusy || updating || refreshError}
            laboratoryCatalog={laboratoryCatalog}
            locale={locale}
            onLocate={onNavigateSection}
            resolvedLaboratoryItems={resolvedLaboratoryItems}
            serviceLookupPending={investigationServiceLookupPending}
            serviceNames={investigationServiceNames}
            workingDocument={workingDocument}
          />
        ) : null}
      </div>

      {/* ③ Sticky Collapsible Bottom Action Dock */}
      <OutpatientAdviceActionDock
        askFailed={askFailed}
        assistantRunning={rail?.assistantRunning}
        canAskWhy={Boolean(current)}
        liveActivityLabel={rail?.assistantActivityLabel}
        nextActions={overview.nextActions}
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
        refreshError={refreshError}
        stageDraftLabel={stageDraftRequest?.label}
        updating={updating}
        workingPhrases={overview.workingPhrases}
        zh={zh}
      />
    </div>
  )
}
