import { useRef, useState } from 'react'
import type { OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, HistoryIcon, Loader2Icon, MessageSquareIcon, RefreshCwIcon, ShieldAlertIcon } from 'lucide-react'
import { useAssistantRailControls } from '../../shell/advice-slot.tsx'
import { askAdvice } from '../assistant/index.ts'
import { useEncounterReviewStore } from './encounter-review-store.ts'
import { captureEditableFocusSnapshot, SourceWindow, type FocusRestoreSnapshot } from './source-window.tsx'

type EvidenceItem = OutpatientAdviceRevision['evidence'][number]

interface GroupedEvidence {
  readonly key: string
  readonly sourceLabel: string
  readonly title: string
  readonly summary: string
  readonly hasAbnormal: boolean
  readonly incomparable: boolean
  readonly comparisonSummary?: string | undefined
  readonly count: number
  readonly items: readonly EvidenceItem[]
  readonly external: boolean
  readonly priority: number
}

function isLikelyAbnormalText(item: EvidenceItem): boolean {
  if (item.abnormal === true) return true
  if (item.comparability === 'incomparable') return true
  return /异常|升高|降低|重度|中度|狭窄|低平|抬高|压低|阳性/.test(item.value)
}

function groupEvidenceForSummary(
  evidence: readonly EvidenceItem[],
  keyEvidenceRefs?: ReadonlyArray<{ readonly factId: string; readonly version: string }> | undefined,
): GroupedEvidence[] {
  const keyRefSet = new Set((keyEvidenceRefs ?? []).map(ref => `${ref.factId}@${ref.version}`))
  const buckets = new Map<string, EvidenceItem[]>()
  for (const fact of evidence) {
    const source = fact.sourceLabel ?? (fact.external ? '外院已采信资料' : '本院资料')
    // Only group when recordId + version + sourceLabel explicitly identify the same report artifact.
    const groupKey = fact.external
      ? `ext::${fact.factId}@${fact.version}`
      : `local::${source}::${fact.recordId}@${fact.version}`
    const existing = buckets.get(groupKey)
    if (existing) existing.push(fact)
    else buckets.set(groupKey, [fact])
  }

  const groups: GroupedEvidence[] = []
  for (const [key, items] of buckets.entries()) {
    const first = items[0]!
    const sourceLabel = first.sourceLabel ?? (first.external ? '外院已采信资料' : '本院资料')
    const abnormalItems = items.filter(isLikelyAbnormalText)
    const incomparableItem = items.find(item => item.comparability === 'incomparable')
    const comparableItem = items.find(item => item.comparisonSummary)
    const matchesKeyRef = items.some(item => keyRefSet.has(`${item.factId}@${item.version}`))

    let title = first.label
    let summary = first.value
    if (items.length > 1) {
      title = sourceLabel.includes('检查') ? '本院功能检查' : sourceLabel
      if (abnormalItems.length > 0) {
        const preview = abnormalItems
          .slice(0, 2)
          .map(item => `${item.label}：${item.value}`)
          .join('；')
        summary = `${preview}${items.length > abnormalItems.length ? `（共 ${items.length} 项）` : ''}`
      } else {
        const preview = items
          .slice(0, 2)
          .map(item => `${item.label} ${item.value}`)
          .join('；')
        summary = `${preview}${items.length > 2 ? ` 等 ${items.length} 项` : ''}`
      }
    } else if (first.method) {
      summary = `${first.value}（${first.method}）`
    }

    const priority = (abnormalItems.length > 0 ? 40 : 0)
      + (incomparableItem ? 30 : 0)
      + (matchesKeyRef ? 20 : 0)
      + (first.external ? 10 : 0)

    groups.push({
      key,
      sourceLabel,
      title,
      summary,
      hasAbnormal: abnormalItems.length > 0,
      incomparable: incomparableItem !== undefined,
      comparisonSummary: incomparableItem?.comparisonSummary ?? comparableItem?.comparisonSummary,
      count: items.length,
      items,
      external: first.external,
      priority,
    })
  }

  return groups.sort((a, b) => b.priority - a.priority)
}

function firstCompleteSentence(text: string, maxChars: number): { lead: string; truncated: boolean } {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return { lead: trimmed, truncated: false }
  const sentences = trimmed.split(/(?<=[。！？])/).filter(Boolean)
  let acc = ''
  for (const sentence of sentences) {
    if (acc.length === 0) {
      acc = sentence
      if (acc.length >= maxChars) break
      continue
    }
    if (acc.length + sentence.length <= maxChars) {
      acc += sentence
    } else {
      break
    }
  }
  return { lead: acc || trimmed, truncated: acc.length < trimmed.length }
}

function EvidenceLine({ fact }: { fact: EvidenceItem }) {
  const source = fact.sourceLabel ?? (fact.external ? '外院已采信资料' : '本院资料')
  return <li className="space-y-0.5 text-xs">
    <p className="text-foreground">
      <span className="font-medium text-muted-foreground">{source}</span> · {fact.label} · {fact.value}
      {fact.method ? `（${fact.method}）` : ''}
      <span className="ml-1 text-muted-foreground tabular-nums">v{fact.version}</span>
    </p>
    {fact.comparisonSummary && <p className={fact.comparability === 'incomparable' ? 'text-warning' : 'text-info'}>
      {fact.comparisonSummary}
    </p>}
  </li>
}

function LocalGuidelineList({ entry }: { entry: OutpatientAdviceRevision }) {
  const refs = entry.guidance.guidelineRefs ?? []
  if (refs.length === 0) {
    return <p className="text-xs text-muted-foreground">本地指南条款 · {entry.guidance.clause}</p>
  }
  return <div className="space-y-1.5">
    <h4 className="text-xs font-medium text-muted-foreground">本地指南溯源</h4>
    <ul className="space-y-1.5">
      {refs.map(ref => <li key={`${ref.sourceId}:${ref.clause}`} className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5 text-xs">
        <p className="font-medium text-foreground">
          {ref.title}（{ref.version}）· {ref.section} · {ref.clause}
        </p>
        {ref.quote && <p className="mt-0.5 text-muted-foreground">{ref.quote}</p>}
      </li>)}
    </ul>
  </div>
}

export function AdviceReview({
  revisions,
  caseId,
  updating = false,
  refreshError = false,
  onRetry,
}: {
  revisions: OutpatientAdviceRevision[]
  caseId: string
  updating?: boolean | undefined
  refreshError?: boolean | undefined
  onRetry?: (() => void) | undefined
}) {
  const [selectedStandalone, setSelectedStandalone] = useState<number>()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const railControls = useAssistantRailControls()
  const openReview = useEncounterReviewStore(state => state.openReview)
  const mountedCaseId = useEncounterReviewStore(state => state.mountedCaseId)
  const restoreSnapshotRef = useRef<FocusRestoreSnapshot | undefined>(undefined)

  const current = revisions[0]
  if (!current) return null
  const isDegraded = current.guidance.generationMode === 'degraded'
  const standaloneItem = revisions.find(entry => entry.revision === selectedStandalone)
  const groupedEvidence = groupEvidenceForSummary(current.evidence, current.guidance.keyEvidenceRefs)
  const keyGroups = groupedEvidence.slice(0, 3)
  const hiddenEvidenceCount = Math.max(0, current.evidence.length - keyGroups.reduce((sum, item) => sum + item.count, 0))
  const refs = current.guidance.guidelineRefs ?? []
  const primaryGuide = refs[0]

  const rationaleText = current.guidance.rationale?.trim()
  const explanationPreview = rationaleText
    ? { lead: rationaleText, truncated: current.guidance.explanation.trim() !== rationaleText }
    : firstCompleteSentence(current.guidance.explanation, 110)

  const attentionText = current.guidance.attention?.trim()
  const limitationPreview = attentionText
    ? { lead: attentionText, truncated: current.guidance.limitation.trim() !== attentionText }
    : firstCompleteSentence(current.guidance.limitation, 80)

  const deltaText = current.guidance.changeSummary?.trim() || current.guidance.changeReason?.trim()
  const hasMeaningfulDelta = Boolean(deltaText) && (current.guidance.previousVersion !== null && current.guidance.previousVersion !== undefined || revisions.length > 1)
  const hasHiddenDetails = explanationPreview.truncated
    || limitationPreview.truncated
    || hiddenEvidenceCount > 0
    || groupedEvidence.some(group => group.count > 1)
    || refs.length > 1
    || Boolean(primaryGuide?.quote)

  const captureFocus = () => {
    restoreSnapshotRef.current = captureEditableFocusSnapshot()
  }

  function openAdviceRevision(revision: number) {
    const restoreTarget = restoreSnapshotRef.current
    restoreSnapshotRef.current = undefined
    if (mountedCaseId === caseId) {
      openReview({
        caseId,
        tab: 'advice',
        focusAdviceRevision: revision,
        restoreTarget,
      })
      return
    }
    setSelectedStandalone(revision)
  }

  function askCurrent() {
    if (!current) return
    railControls?.openRail('chat')
    if (!askAdvice(caseId, current, false)) {
      setFailed(true)
      return
    }
    setFailed(false)
    setSelectedStandalone(undefined)
  }

  return <section
    aria-label="当前临床判断"
    className="space-y-3"
    data-advice-revision={current.revision}
    data-advice-updating={updating ? 'true' : undefined}
  >
    {/* Header strip: persistent clinical judgment anchor + non-destructive refresh cue */}
    <div className="flex items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="text-xs font-semibold tracking-wide text-muted-foreground">当前判断</span>
        <Badge className="px-1.5 py-0 text-[11px] font-medium tabular-nums" variant="secondary">
          第 {current.revision} 版
        </Badge>
        {isDegraded && (
          <Badge className="px-1.5 py-0 text-[11px]" variant="warning">降级模式</Badge>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {updating ? (
          <span
            className="inline-flex items-center gap-1 rounded-md bg-info/10 px-1.5 py-0.5 text-[11px] font-medium text-info"
            role="status"
          >
            <Loader2Icon aria-hidden="true" className="size-3 motion-safe:animate-spin" />
            <span>正在核对…</span>
          </span>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          className="h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
          onMouseDown={captureFocus}
          onPointerDown={captureFocus}
          onClick={() => openAdviceRevision(current.revision)}
        >
          <span>诊疗回顾</span>
          <ChevronRightIcon aria-hidden="true" className="size-3" />
        </Button>
      </div>
    </div>

    {/* L0: refresh failure or honest degraded status */}
    {refreshError ? (
      <div
        className="flex items-center justify-between gap-2 rounded-lg border border-warning/30 bg-warning/5 px-2.5 py-1.5 text-xs text-warning"
        role="status"
      >
        <span>新资料核对失败，当前仍显示上一版可追溯判断。</span>
        {onRetry ? (
          <Button size="xs" variant="ghost" className="h-6 gap-1 px-1.5 text-xs text-warning" onClick={onRetry}>
            <RefreshCwIcon aria-hidden="true" className="size-3" />
            <span>重试</span>
          </Button>
        ) : null}
      </div>
    ) : null}

    {isDegraded && current.guidance.degradedReason ? (
      <p role="status" className="rounded-lg border border-warning/30 bg-warning/5 px-2.5 py-1.5 text-xs leading-relaxed text-warning">
        {current.guidance.degradedReason}
      </p>
    ) : null}

    {/* L1 + L2: Scannable judgment headline & concise rationale */}
    <div key={current.revision} className="cm-advice-surface space-y-2">
      <h3 className="text-[0.9375rem] leading-snug font-semibold text-foreground">
        {current.guidance.title}
      </h3>
      <p className="text-[0.8125rem] leading-relaxed text-foreground/85">
        {explanationPreview.lead}
      </p>
    </div>

    {/* L2: What changed since previous revision */}
    {hasMeaningfulDelta && deltaText ? (
      <div
        key={`delta-${current.revision}`}
        className="cm-evidence-arrival rounded-lg border border-info/20 bg-info/5 px-2.5 py-2 text-xs leading-relaxed"
      >
        <p className="font-medium text-info">
          {current.guidance.previousVersion
            ? `较第 ${current.guidance.previousVersion} 版变化`
            : '本次变化'}
        </p>
        <p className="mt-0.5 text-foreground/85">{deltaText}</p>
      </div>
    ) : null}

    {/* L3: Key evidence chips (max 3 grouped items, abnormal always prioritized) */}
    {keyGroups.length > 0 ? (
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-medium text-muted-foreground">
            关键依据{current.evidence.length > 0 ? `（共 ${current.evidence.length} 项）` : ''}
          </h4>
        </div>
        <ul className="space-y-1">
          {keyGroups.map(group => (
            <li
              key={group.key}
              className="rounded-lg border border-border/70 bg-muted/25 px-2.5 py-1.5 text-xs"
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-medium text-foreground">{group.title}</span>
                <span className="shrink-0 text-[11px] text-muted-foreground">{group.sourceLabel}</span>
              </div>
              <p className={group.hasAbnormal ? 'mt-0.5 text-warning' : 'mt-0.5 text-muted-foreground'}>
                {group.summary}
              </p>
              {group.comparisonSummary ? (
                <p className={group.incomparable ? 'mt-0.5 text-[11px] text-warning' : 'mt-0.5 text-[11px] text-info'}>
                  {group.comparisonSummary}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
    ) : null}

    {/* L3: Concise clinical boundary / attention */}
    {limitationPreview.lead ? (
      <div className="flex items-start gap-1.5 border-l-2 border-warning/70 pl-2.5 text-xs leading-relaxed text-muted-foreground">
        <ShieldAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <p>{limitationPreview.lead}</p>
      </div>
    ) : null}

    {/* L3: Compact primary guideline anchor */}
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span className="min-w-0 truncate">
        {primaryGuide
          ? `${primaryGuide.title}（${primaryGuide.version}）· ${primaryGuide.clause}`
          : current.guidance.clause}
      </span>
      {hasHiddenDetails ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-expanded={detailsOpen}
          className="h-6 shrink-0 gap-0.5 px-1.5 text-xs text-info hover:text-info"
          onClick={() => setDetailsOpen(open => !open)}
        >
          <span>{detailsOpen ? '收起依据与全文' : '展开依据与全文'}</span>
          {detailsOpen
            ? <ChevronUpIcon aria-hidden="true" className="size-3" />
            : <ChevronDownIcon aria-hidden="true" className="size-3" />}
        </Button>
      ) : null}
    </div>

    {/* Progressive disclosure: full clinical explanation, complete limitation, all evidence, all guideline quotes */}
    {detailsOpen ? (
      <div className="cm-disclosure-panel space-y-3 rounded-lg border border-border/70 bg-muted/20 p-2.5 text-xs leading-relaxed">
        {explanationPreview.truncated ? (
          <div className="space-y-1">
            <h4 className="font-medium text-muted-foreground">完整临床分析</h4>
            <p className="text-foreground/90">{current.guidance.explanation}</p>
          </div>
        ) : null}
        {limitationPreview.truncated ? (
          <div className="space-y-1">
            <h4 className="font-medium text-muted-foreground">完整局限说明</h4>
            <p className="text-warning">{current.guidance.limitation}</p>
          </div>
        ) : null}
        {current.evidence.length > 0 ? (
          <div className="space-y-1">
            <h4 className="font-medium text-muted-foreground">全部核实证据（{current.evidence.length} 项）</h4>
            <ul className="space-y-1">
              {current.evidence.map(fact => <EvidenceLine key={`${fact.factId}@${fact.version}`} fact={fact} />)}
            </ul>
          </div>
        ) : null}
        <LocalGuidelineList entry={current} />
      </div>
    ) : null}

    {/* L4: Single calm action row (0 expanded historical cards in the rail!) */}
    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
      <Button variant="outline" size="xs" className="gap-1" onClick={askCurrent}>
        <MessageSquareIcon aria-hidden="true" className="size-3" />
        <span>为什么这样建议？</span>
      </Button>
      <Button
        variant="ghost"
        size="xs"
        className="gap-1 text-muted-foreground hover:text-foreground"
        onMouseDown={captureFocus}
        onPointerDown={captureFocus}
        onClick={() => openAdviceRevision(current.revision)}
      >
        <HistoryIcon aria-hidden="true" className="size-3" />
        <span className="tabular-nums">
          {revisions.length > 1 ? `查看演变（共 ${revisions.length} 版）` : '查证完整快照'}
        </span>
      </Button>
    </div>
    {failed && <p role="status" className="text-xs text-warning">当前助手会话不可用，请核对患者及连接。</p>}

    {/* Standalone fallback dialog when EncounterReviewWindow is not mounted (e.g., isolated unit tests) */}
    {standaloneItem && <SourceWindow title="诊疗回顾" close={() => setSelectedStandalone(undefined)} wide maximizable>
      <div className="grid gap-4 p-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
        <div className="flex flex-col gap-1" aria-label="建议版本">
          {revisions.map(entry => <Button key={entry.revision} variant={entry === standaloneItem ? 'secondary' : 'ghost'}
            aria-pressed={entry === standaloneItem} onClick={() => setSelectedStandalone(entry.revision)}>
            {entry === current ? `第 ${entry.revision} 版 · 当前` : `第 ${entry.revision} 版`}
          </Button>)}
        </div>
        <div className="space-y-3" key={standaloneItem.revision}>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="tabular-nums">{standaloneItem.recordedAt}</span>
            <span>·</span>
            <span>{standaloneItem.packId} {standaloneItem.packVersion}</span>
          </div>
          <h3 className="font-semibold">{standaloneItem.guidance.title}</h3>
          <p className="leading-relaxed">{standaloneItem.guidance.explanation}</p>
          <p className="text-xs text-warning">{standaloneItem.guidance.limitation}</p>
          {standaloneItem.guidance.changeReason && (
            <p className="rounded-md bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
              {standaloneItem.guidance.previousVersion
                ? `较第 ${standaloneItem.guidance.previousVersion} 版变化原因：${standaloneItem.guidance.changeReason}`
                : `版本说明：${standaloneItem.guidance.changeReason}`}
            </p>
          )}
          <div className="space-y-1.5">
            <h4 className="font-medium">当时的依据</h4>
            {(standaloneItem.complaint.facts?.length ? standaloneItem.complaint.facts : [standaloneItem.complaint]).map((fact, index) =>
              <p key={index} className="text-xs">诊前第 {fact.turn} 轮 · v{fact.version}　{fact.quote}</p>)}
            {standaloneItem.evidence.length > 0 ? (
              <ul className="space-y-1">
                {standaloneItem.evidence.map(fact => <EvidenceLine key={`${fact.factId}@${fact.version}`} fact={fact} />)}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">当时尚无已采信的外院报告或本院已回报客观结果。</p>
            )}
          </div>
          <LocalGuidelineList entry={standaloneItem} />
          {standaloneItem.revision === current.revision && (
            <div className="pt-1">
              <Button size="sm" variant="outline" onClick={askCurrent}>为什么这样建议？</Button>
            </div>
          )}
        </div>
      </div>
    </SourceWindow>}
  </section>
}
