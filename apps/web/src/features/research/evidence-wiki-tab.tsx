import type { RetrievalItem } from '@clinmesh/contracts/retrieval'
import {
  researchStudyDesignSchema,
  type CreateEvidenceRecordRequest,
  type EvidenceRecord,
  type LlmWikiPage,
  type LlmWikiSearchHit,
  type OfflineKnowledgeCandidateDraft,
  type ResearchEvidenceReviewStatus,
  type ResearchPaper,
  type ResearchStudyDesign,
  type UpsertLlmWikiPageRequest,
} from '@clinmesh/contracts/research'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@clinmesh/ui/components/collapsible'
import { Empty, EmptyDescription, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import { Separator } from '@clinmesh/ui/components/separator'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
import { Textarea } from '@clinmesh/ui/components/textarea'
import {
  AlertTriangleIcon,
  BookOpenIcon,
  BookmarkIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ClipboardCopyIcon,
  DownloadIcon,
  EyeIcon,
  FileTextIcon,
  Link2Icon,
  PencilIcon,
  PlusIcon,
  QuoteIcon,
  SearchIcon,
  ShieldAlertIcon,
  XCircleIcon,
} from 'lucide-react'
import { Fragment, useEffect, useMemo, useState } from 'react'
import { formatStudyDesignLabel, slugifyNoteTitle, type ResearchLocale } from './types.ts'

export interface EvidencePrefill {
  readonly paperId?: string | null | undefined
  readonly guidelineId?: string | null | undefined
  readonly sourceLocator: string
  readonly sourceQuote?: string | null | undefined
  readonly claim?: string | undefined
}

type SubView = 'evidence' | 'notes'
type EvidenceStatusFilter = 'all' | 'reviewed' | 'draft' | 'rejected'

/**
 * Lightweight, XSS-safe inline Markdown renderer for **bold** and `code` spans.
 */
function renderInlineMarkdown(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong className="font-semibold text-foreground" key={idx}>{part.slice(2, -2)}</strong>
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground" key={idx}>
          {part.slice(1, -1)}
        </code>
      )
    }
    return <Fragment key={idx}>{part}</Fragment>
  })
}

/**
 * Clean, readable block renderer for clinician synthesis notes (headings, lists, paragraphs).
 */
function ClinicalNoteMarkdownBody({ body }: { readonly body: string }): React.JSX.Element {
  const blocks = useMemo(() => {
    const lines = body.split(/\r?\n/)
    const result: Array<
      | { readonly kind: 'h2'; readonly text: string }
      | { readonly kind: 'h3'; readonly text: string }
      | { readonly kind: 'ul'; readonly items: readonly string[] }
      | { readonly kind: 'p'; readonly text: string }
    > = []
    let listBuf: string[] = []
    const flushList = () => {
      if (listBuf.length > 0) {
        result.push({ kind: 'ul', items: [...listBuf] })
        listBuf = []
      }
    }

    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) {
        flushList()
        continue
      }
      if (line.startsWith('### ')) {
        flushList()
        result.push({ kind: 'h3', text: line.slice(4).trim() })
      } else if (line.startsWith('## ')) {
        flushList()
        result.push({ kind: 'h2', text: line.slice(3).trim() })
      } else if (line.startsWith('# ')) {
        flushList()
        result.push({ kind: 'h2', text: line.slice(2).trim() })
      } else if (line.startsWith('- ') || line.startsWith('* ')) {
        listBuf.push(line.slice(2).trim())
      } else {
        flushList()
        result.push({ kind: 'p', text: line })
      }
    }
    flushList()
    return result
  }, [body])

  if (blocks.length === 0) {
    return <p className="text-sm text-muted-foreground">—</p>
  }

  return (
    <div className="space-y-3.5 text-sm leading-7 text-foreground/90">
      {blocks.map((block, idx) => {
        if (block.kind === 'h2') {
          return (
            <h3 className="pt-2 font-serif text-base font-semibold text-foreground first:pt-0" key={idx}>
              {block.text}
            </h3>
          )
        }
        if (block.kind === 'h3') {
          return (
            <h4 className="pt-1 text-sm font-semibold text-foreground" key={idx}>
              {block.text}
            </h4>
          )
        }
        if (block.kind === 'ul') {
          return (
            <ul className="list-disc space-y-1.5 pl-5" key={idx}>
              {block.items.map((item, i) => (
                <li className="leading-relaxed" key={i}>
                  {renderInlineMarkdown(item)}
                </li>
              ))}
            </ul>
          )
        }
        return (
          <p className="leading-relaxed" key={idx}>
            {renderInlineMarkdown(block.text)}
          </p>
        )
      })}
    </div>
  )
}

export function EvidenceWikiTab({
  locale,
  advancedMode = false,
  evidenceRecords,
  wikiPages,
  wikiHits,
  savedPapers,
  retainedItems = [],
  prefill,
  savingEvidence,
  savingWiki,
  exportedDraft,
  errorMessage,
  onClearPrefill,
  onCreateEvidence,
  onUpdateEvidenceStatus,
  onExportOfflineDraft,
  onSearchWiki,
  onUpsertWikiPage,
}: {
  locale: ResearchLocale
  advancedMode?: boolean | undefined
  evidenceRecords: readonly EvidenceRecord[]
  wikiPages: readonly LlmWikiPage[]
  wikiHits: readonly LlmWikiSearchHit[] | undefined
  savedPapers: readonly ResearchPaper[]
  retainedItems?: readonly RetrievalItem[] | undefined
  prefill: EvidencePrefill | null
  savingEvidence: boolean
  savingWiki: boolean
  exportedDraft: OfflineKnowledgeCandidateDraft | null
  errorMessage: string | null
  onClearPrefill: () => void
  onCreateEvidence: (input: CreateEvidenceRecordRequest, callbacks?: { readonly onSuccess?: () => void }) => void
  onUpdateEvidenceStatus: (evidenceId: string, reviewStatus: ResearchEvidenceReviewStatus) => void
  onExportOfflineDraft: (evidenceId: string) => void
  onSearchWiki: (query: string) => void
  onUpsertWikiPage: (
    slug: string,
    input: UpsertLlmWikiPageRequest,
    callbacks?: { readonly onSuccess?: () => void },
  ) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'

  const [subView, setSubView] = useState<SubView>('evidence')

  // Evidence filters & Slide-Over Composer Sheet
  const [evidenceSearch, setEvidenceSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<EvidenceStatusFilter>('all')
  const [composerOpen, setComposerOpen] = useState(false)

  // Evidence composer state
  const [claim, setClaim] = useState('')
  const [population, setPopulation] = useState('')
  const [intervention, setIntervention] = useState('')
  const [comparator, setComparator] = useState('')
  const [outcome, setOutcome] = useState('')
  const [studyDesign, setStudyDesign] = useState<ResearchStudyDesign>('rct')
  const [effectEstimate, setEffectEstimate] = useState('')
  const [confidenceInterval, setConfidenceInterval] = useState('')
  const [limitations, setLimitations] = useState('')
  const [sourceLocator, setSourceLocator] = useState('')
  const [sourceQuote, setSourceQuote] = useState('')
  const [linkedPaperId, setLinkedPaperId] = useState<string | null>(null)
  const [linkedGuidelineId, setLinkedGuidelineId] = useState<string | null>(null)

  // Notes (Wiki) state: clean Read / Edit modes
  const [wikiQuery, setWikiQuery] = useState('')
  const [selectedSlug, setSelectedSlug] = useState<string>('')
  const [noteEditMode, setNoteEditMode] = useState(false)
  const [linksPanelOpen, setLinksPanelOpen] = useState(false)
  const [wikiSlugInput, setWikiSlugInput] = useState('')
  const [wikiTitle, setWikiTitle] = useState('')
  const [wikiSummary, setWikiSummary] = useState('')
  const [wikiTags, setWikiTags] = useState('')
  const [wikiBody, setWikiBody] = useState('')
  const [wikiSourcePaperIds, setWikiSourcePaperIds] = useState<string[]>([])
  const [wikiEvidenceRecordIds, setWikiEvidenceRecordIds] = useState<string[]>([])

  // Auto-open PICO Sheet when user clicks "提炼 PICO 证据" from Article Reader
  useEffect(() => {
    if (!prefill) return
    setSubView('evidence')
    setLinkedPaperId(prefill.paperId ?? null)
    setLinkedGuidelineId(prefill.guidelineId ?? null)
    setSourceLocator(prefill.sourceLocator)
    setSourceQuote(prefill.sourceQuote ?? '')
    if (prefill.claim) setClaim(prefill.claim)
    setComposerOpen(true)
  }, [prefill])

  // Auto-select the first clinical note so Notes view is never a blank canvas
  const activeNote = useMemo(() => {
    if (wikiPages.length === 0) return null
    if (selectedSlug) {
      const found = wikiPages.find(p => p.slug === selectedSlug)
      if (found) return found
    }
    return wikiPages[0] ?? null
  }, [wikiPages, selectedSlug])

  const filteredEvidence = useMemo(() => {
    const q = evidenceSearch.trim().toLowerCase()
    return evidenceRecords.filter((ev) => {
      if (statusFilter !== 'all' && ev.reviewStatus !== statusFilter) return false
      if (!q) return true
      const hay = [
        ev.claim,
        ev.population ?? '',
        ev.intervention ?? '',
        ev.comparator ?? '',
        ev.outcome ?? '',
        ev.effectEstimate ?? '',
        ev.sourceLocator,
      ].join(' ').toLowerCase()
      return hay.includes(q)
    })
  }, [evidenceRecords, evidenceSearch, statusFilter])

  const evidenceCounts = useMemo(() => ({
    all: evidenceRecords.length,
    reviewed: evidenceRecords.filter(e => e.reviewStatus === 'reviewed').length,
    draft: evidenceRecords.filter(e => e.reviewStatus === 'draft').length,
    rejected: evidenceRecords.filter(e => e.reviewStatus === 'rejected').length,
  }), [evidenceRecords])

  const linkableDocs = useMemo<readonly { readonly id: string; readonly label: string }[]>(() => [
    ...savedPapers.map(paper => ({
      id: paper.id,
      label: paper.pmid ? `PMID:${paper.pmid} · ${paper.title}` : paper.title,
    })),
    ...retainedItems
      .filter(item => !savedPapers.some(p => p.id === item.id))
      .map(item => ({
        id: item.id,
        label: item.journal ? `${item.journal} · ${item.title}` : item.title,
      })),
  ], [savedPapers, retainedItems])

  const loadNoteIntoEditor = (page: LlmWikiPage) => {
    setSelectedSlug(page.slug)
    setWikiSlugInput(page.slug)
    setWikiTitle(page.title)
    setWikiSummary(page.summary)
    setWikiTags(page.tags.join(', '))
    setWikiBody(page.markdownBody)
    setWikiSourcePaperIds([...page.sourcePaperIds])
    setWikiEvidenceRecordIds([...page.evidenceRecordIds])
    setNoteEditMode(true)
  }

  const startNewNote = () => {
    setSubView('notes')
    setSelectedSlug('')
    setWikiSlugInput('')
    setWikiTitle('')
    setWikiSummary('')
    setWikiTags('')
    setWikiBody('')
    setWikiSourcePaperIds([])
    setWikiEvidenceRecordIds([])
    setNoteEditMode(true)
  }

  const toggleWikiPaperLink = (paperId: string, checked: boolean) => {
    setWikiSourcePaperIds((prev) => {
      if (checked) return prev.includes(paperId) ? prev : [...prev, paperId]
      return prev.filter(id => id !== paperId)
    })
  }

  const toggleWikiEvidenceLink = (evidenceId: string, checked: boolean) => {
    setWikiEvidenceRecordIds((prev) => {
      if (checked) return prev.includes(evidenceId) ? prev : [...prev, evidenceId]
      return prev.filter(id => id !== evidenceId)
    })
  }

  const resetEvidenceForm = () => {
    setClaim('')
    setPopulation('')
    setIntervention('')
    setComparator('')
    setOutcome('')
    setEffectEstimate('')
    setConfidenceInterval('')
    setLimitations('')
    setSourceLocator('')
    setSourceQuote('')
    setLinkedPaperId(null)
    setLinkedGuidelineId(null)
    onClearPrefill()
    setComposerOpen(false)
  }

  const handleCreateEvidence = () => {
    if (!claim.trim() || !sourceLocator.trim()) return
    onCreateEvidence(
      {
        paperId: linkedPaperId,
        guidelineId: linkedGuidelineId,
        claim: claim.trim(),
        population: population.trim() || null,
        intervention: intervention.trim() || null,
        comparator: comparator.trim() || null,
        outcome: outcome.trim() || null,
        studyDesign,
        effectEstimate: effectEstimate.trim() || null,
        confidenceInterval: confidenceInterval.trim() || null,
        limitations: limitations.trim(),
        sourceLocator: sourceLocator.trim(),
        sourceQuote: sourceQuote.trim() || null,
      },
      { onSuccess: resetEvidenceForm },
    )
  }

  const handleSaveWiki = () => {
    const rawSlug = wikiSlugInput.trim().toLowerCase() || selectedSlug.trim().toLowerCase() || slugifyNoteTitle(wikiTitle.trim())
    const slug = rawSlug
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    if (!slug || !wikiTitle.trim()) return

    const tags = wikiTags.split(/[,;，]/).map(s => s.trim()).filter(Boolean)
    onUpsertWikiPage(
      slug,
      {
        slug,
        title: wikiTitle.trim(),
        summary: wikiSummary.trim(),
        markdownBody: wikiBody,
        tags,
        sourcePaperIds: [...wikiSourcePaperIds],
        evidenceRecordIds: [...wikiEvidenceRecordIds],
      },
      {
        onSuccess: () => {
          setSelectedSlug(slug)
          setNoteEditMode(false)
        },
      },
    )
  }

  return (
    <div className="flex flex-col gap-4 pb-8" data-testid="evidence-wiki-workspace">
      {/* Quiet Single-Line Firewall Notice */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/35 px-3.5 py-2 text-xs text-muted-foreground"
        data-testid="clinical-firewall-banner"
      >
        <div className="flex items-center gap-2">
          <ShieldAlertIcon aria-hidden="true" className="size-4 shrink-0 text-info" />
          <span>
            <strong className="font-medium text-foreground">
              {zh ? '科研循证隔离层：' : 'Clinical Firewall: '}
            </strong>
            {zh
              ? '此处沉淀的 PICO 证据卡与专题临床综述仅用于科研探索与科室讨论，不会自动改写临床诊疗决策规则。'
              : 'Evidence cards and clinical notes stay strictly in the research layer and never auto-modify live clinical guidance.'}
          </span>
        </div>
      </div>

      {errorMessage ? (
        <Alert variant="destructive">
          <AlertTitle>{zh ? '操作异常' : 'Action Error'}</AlertTitle>
          <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      {/* Clean 2-View Header: PICO Evidence Cards vs Clinical Synthesis Notes */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          aria-label={zh ? '切换证据卡库或专题临床笔记' : 'Switch between Evidence Cards and Clinical Notes'}
          onValueChange={(v) => {
            if (v === 'evidence' || v === 'notes') setSubView(v)
          }}
          value={subView}
        >
          <SegmentedControlItem data-testid="subview-evidence-btn" value="evidence">
            <FileTextIcon aria-hidden="true" className="mr-1.5 size-3.5" />
            {zh ? `PICO 证据卡库 (${evidenceRecords.length})` : `PICO Evidence (${evidenceRecords.length})`}
          </SegmentedControlItem>
          <SegmentedControlItem data-testid="subview-notes-btn" value="notes">
            <BookOpenIcon aria-hidden="true" className="mr-1.5 size-3.5" />
            {zh ? `专题临床笔记 (${wikiPages.length})` : `Clinical Notes (${wikiPages.length})`}
          </SegmentedControlItem>
        </SegmentedControl>

        <div className="flex items-center gap-2">
          {subView === 'evidence' ? (
            <Button
              data-testid="open-new-evidence-sheet-btn"
              onClick={() => setComposerOpen(true)}
              size="sm"
              type="button"
            >
              <PlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
              {zh ? '新建 PICO 证据卡' : 'New PICO Card'}
            </Button>
          ) : (
            <Button
              data-testid="open-new-note-btn"
              onClick={startNewNote}
              size="sm"
              type="button"
            >
              <PlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
              {zh ? '新建临床笔记' : 'New Clinical Note'}
            </Button>
          )}
        </div>
      </div>

      {/* VIEW 1: PICO Evidence Card Library */}
      {subView === 'evidence' ? (
        <div className="space-y-4">
          {/* Calm Search + Status Filter Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative min-w-[220px] flex-1 sm:max-w-sm">
              <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label={zh ? '筛选 PICO 证据卡' : 'Filter PICO evidence cards'}
                className="h-8 pl-8 text-xs"
                onChange={e => setEvidenceSearch(e.currentTarget.value)}
                placeholder={zh ? '搜索临床结论、研究人群、干预药物或文献出处…' : 'Search claim, PICO, or citation…'}
                value={evidenceSearch}
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'all', labelZh: `全部 (${evidenceCounts.all})`, labelEn: `All (${evidenceCounts.all})` },
                  { id: 'reviewed', labelZh: `已复核 (${evidenceCounts.reviewed})`, labelEn: `Reviewed (${evidenceCounts.reviewed})` },
                  { id: 'draft', labelZh: `待复核 (${evidenceCounts.draft})`, labelEn: `Draft (${evidenceCounts.draft})` },
                  { id: 'rejected', labelZh: `已驳回 (${evidenceCounts.rejected})`, labelEn: `Rejected (${evidenceCounts.rejected})` },
                ] as const
              ).map(chip => (
                <Button
                  className="h-7 rounded-full px-3 text-xs"
                  key={chip.id}
                  onClick={() => setStatusFilter(chip.id)}
                  size="xs"
                  type="button"
                  variant={statusFilter === chip.id ? 'default' : 'outline'}
                >
                  {zh ? chip.labelZh : chip.labelEn}
                </Button>
              ))}
            </div>
          </div>

          {/* Evidence Cards List */}
          <div className="flex flex-col gap-3.5" data-testid="evidence-records-list">
            {filteredEvidence.length === 0 ? (
              <Card>
                <CardContent className="py-10">
                  <Empty>
                    <EmptyTitle>
                      {evidenceRecords.length === 0
                        ? (zh ? '暂无结构化 PICO 证据卡' : 'No PICO evidence cards yet')
                        : (zh ? '当前筛选条件下暂无匹配的证据卡' : 'No evidence cards match your filter')}
                    </EmptyTitle>
                    <EmptyDescription>
                      {zh
                        ? '点击右上角「新建 PICO 证据卡」录入结构化临床证据，或在「今日前沿」精读抽屉中点击「提炼 PICO 证据」自动带入出处。'
                        : 'Click "New PICO Card" to record structured evidence or extract PICO directly from the Article Reader.'}
                    </EmptyDescription>
                  </Empty>
                </CardContent>
              </Card>
            ) : (
              filteredEvidence.map(ev => (
                <Card className="overflow-hidden transition-colors hover:border-info/35" data-testid={`evidence-card-${ev.id}`} key={ev.id}>
                  <CardContent className="space-y-3.5 p-5">
                    {/* Top Meta + Quantitative Effect Pill + Quiet Actions */}
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline">{formatStudyDesignLabel(ev.studyDesign, zh)}</Badge>
                        <Badge
                          variant={
                            ev.reviewStatus === 'reviewed'
                              ? 'success'
                              : ev.reviewStatus === 'rejected'
                                ? 'destructive'
                                : 'secondary'
                          }
                        >
                          {ev.reviewStatus === 'reviewed'
                            ? (zh ? '已复核' : 'Reviewed')
                            : ev.reviewStatus === 'rejected'
                              ? (zh ? '已驳回' : 'Rejected')
                              : (zh ? '待复核' : 'Draft')}
                        </Badge>
                        {ev.effectEstimate || ev.confidenceInterval ? (
                          <span className="inline-flex items-center rounded-md border border-info/25 bg-accent/40 px-2 py-0.5 text-xs font-semibold text-foreground tabular-nums">
                            {[ev.effectEstimate, ev.confidenceInterval].filter(Boolean).join(' · ')}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {ev.reviewStatus !== 'reviewed' ? (
                          <Button
                            aria-label={zh ? '标记为已复核' : 'Mark reviewed'}
                            onClick={() => onUpdateEvidenceStatus(ev.id, 'reviewed')}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            <CheckCircle2Icon aria-hidden="true" className="mr-1 size-3.5 text-success" />
                            <span>{zh ? '复核通过' : 'Approve'}</span>
                          </Button>
                        ) : null}
                        {ev.reviewStatus !== 'rejected' ? (
                          <Button
                            aria-label={zh ? '驳回证据' : 'Reject evidence'}
                            onClick={() => onUpdateEvidenceStatus(ev.id, 'rejected')}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            <XCircleIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                          </Button>
                        ) : null}
                        <Button
                          data-testid={`export-offline-draft-btn-${ev.id}`}
                          onClick={() => onExportOfflineDraft(ev.id)}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          <DownloadIcon aria-hidden="true" className="mr-1 size-3.5" />
                          <span>{zh ? '导出合规草稿' : 'Export Draft'}</span>
                        </Button>
                      </div>
                    </div>

                    {/* Claim Headline */}
                    <h3 className="font-serif text-base leading-snug font-semibold text-foreground">
                      {ev.claim}
                    </h3>

                    {/* Crisp 4-Column P-I-C-O Structured Grid */}
                    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                      <div className="rounded-md border border-border/80 bg-muted/25 px-3 py-2">
                        <div className="text-[11px] font-semibold tracking-wide text-muted-foreground">
                          {zh ? 'P · 研究人群' : 'P · Population'}
                        </div>
                        <div className="mt-0.5 text-xs leading-relaxed text-foreground">
                          {ev.population || '—'}
                        </div>
                      </div>
                      <div className="rounded-md border border-border/80 bg-muted/25 px-3 py-2">
                        <div className="text-[11px] font-semibold tracking-wide text-muted-foreground">
                          {zh ? 'I · 干预措施' : 'I · Intervention'}
                        </div>
                        <div className="mt-0.5 text-xs leading-relaxed text-foreground">
                          {ev.intervention || '—'}
                        </div>
                      </div>
                      <div className="rounded-md border border-border/80 bg-muted/25 px-3 py-2">
                        <div className="text-[11px] font-semibold tracking-wide text-muted-foreground">
                          {zh ? 'C · 对照方案' : 'C · Comparator'}
                        </div>
                        <div className="mt-0.5 text-xs leading-relaxed text-foreground">
                          {ev.comparator || '—'}
                        </div>
                      </div>
                      <div className="rounded-md border border-border/80 bg-muted/25 px-3 py-2">
                        <div className="text-[11px] font-semibold tracking-wide text-muted-foreground">
                          {zh ? 'O · 结局指标' : 'O · Outcome'}
                        </div>
                        <div className="mt-0.5 text-xs leading-relaxed text-foreground">
                          {ev.outcome || '—'}
                        </div>
                      </div>
                    </div>

                    {/* Source Provenance & Limitations Footer */}
                    <div className="flex flex-col gap-1.5 border-t border-border/70 pt-2.5 text-xs text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-2">
                        <QuoteIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                        <span className="font-medium text-foreground">{zh ? '原文出处：' : 'Source: '}</span>
                        <span className="font-mono text-[11px] text-foreground/85">{ev.sourceLocator}</span>
                      </div>
                      {ev.limitations ? (
                        <p className="leading-relaxed">
                          <span className="font-medium text-foreground">{zh ? '临床局限与注意事项：' : 'Limitations: '}</span>
                          {ev.limitations}
                        </p>
                      ) : null}
                      {ev.contradictionFlags.length > 0 ? (
                        <div className="mt-1 flex flex-col gap-1 rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-destructive">
                          {ev.contradictionFlags.map(flag => (
                            <div className="flex items-center gap-1.5" key={flag}>
                              <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
                              <span>{flag}</span>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </CardContent>
                </Card>
              ))
            )}

            {/* Exported Offline Knowledge Candidate Preview */}
            {exportedDraft ? (
              <Card data-testid="offline-candidate-draft-preview">
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2">
                  <div>
                    <CardTitle className="text-sm">
                      {zh ? '离线临床知识候选草稿（只读，供科会复核签署）' : 'Offline Clinical Knowledge Candidate Draft'}
                    </CardTitle>
                    <CardDescription className="text-xs">
                      {zh
                        ? '已打包结构化 PICO 证据与原文溯源锚点，可直接下载提交离线规则审核流程。'
                        : 'Packaged PICO record and source locator ready for offline review.'}
                    </CardDescription>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      onClick={() => {
                        void navigator.clipboard?.writeText(JSON.stringify(exportedDraft, null, 2))
                      }}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <ClipboardCopyIcon aria-hidden="true" className="mr-1 size-3" />
                      {zh ? '复制 JSON' : 'Copy JSON'}
                    </Button>
                    <Button
                      onClick={() => {
                        const blob = new Blob([JSON.stringify(exportedDraft, null, 2)], { type: 'application/json' })
                        const url = URL.createObjectURL(blob)
                        const a = document.createElement('a')
                        a.href = url
                        a.download = `clinmesh-evidence-candidate-${exportedDraft.evidence.id}.json`
                        a.click()
                        URL.revokeObjectURL(url)
                      }}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <DownloadIcon aria-hidden="true" className="mr-1 size-3" />
                      {zh ? '下载文件' : 'Download'}
                    </Button>
                  </div>
                </CardHeader>
                {advancedMode ? (
                  <CardContent>
                    <pre className="max-h-48 overflow-auto rounded-md border border-border bg-muted p-2.5 font-mono text-[11px] text-foreground">
                      {JSON.stringify(exportedDraft, null, 2)}
                    </pre>
                  </CardContent>
                ) : null}
              </Card>
            ) : null}
          </div>
        </div>
      ) : (
        /* VIEW 2: Notion-style 2-Pane Clinical Notes & Synthesis Studio */
        <div className="grid gap-5 lg:grid-cols-[296px_minmax(0,1fr)] lg:items-start">
          {/* Left Note Directory */}
          <aside className="flex flex-col gap-3">
            <div className="flex items-center gap-1.5">
              <Input
                aria-label={zh ? '全文检索临床笔记' : 'Search clinical notes'}
                className="h-8 text-xs"
                data-testid="wiki-search-input"
                onChange={e => setWikiQuery(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onSearchWiki(wikiQuery)
                }}
                placeholder={zh ? '搜索临床笔记标题与正文…' : 'Search notes…'}
                value={wikiQuery}
              />
              <Button
                aria-label={zh ? '检索笔记' : 'Search notes'}
                data-testid="wiki-search-btn"
                onClick={() => onSearchWiki(wikiQuery)}
                size="xs"
                type="button"
                variant="outline"
              >
                <SearchIcon aria-hidden="true" className="size-3.5" />
              </Button>
            </div>

            {wikiPages.length === 0 ? (
              <Card>
                <CardContent className="py-8">
                  <Empty>
                    <EmptyTitle>{zh ? '暂无临床笔记' : 'No notes yet'}</EmptyTitle>
                    <EmptyDescription>
                      {zh ? '点击右上角「新建临床笔记」开始整理科室循证综述。' : 'Click "New Clinical Note" to start.'}
                    </EmptyDescription>
                  </Empty>
                </CardContent>
              </Card>
            ) : (
              <div className="flex flex-col gap-2" data-testid="wiki-page-list">
                {wikiPages.map((page) => {
                  const hit = wikiHits?.find(h => h.page.id === page.id)
                  const isActive = !noteEditMode && activeNote?.slug === page.slug
                  return (
                    <Card
                      className={`transition-colors ${isActive ? 'border-info bg-accent/20' : 'hover:border-info/40'}`}
                      data-testid={`wiki-card-${page.slug}`}
                      key={page.id}
                    >
                      <CardContent className="space-y-2 p-3.5">
                        <div className="flex items-start justify-between gap-2">
                          <Button
                            className="h-auto flex-1 justify-start p-0 text-left font-serif text-sm leading-snug font-semibold text-foreground whitespace-normal hover:text-info"
                            onClick={() => {
                              setSelectedSlug(page.slug)
                              setNoteEditMode(false)
                            }}
                            type="button"
                            variant="link"
                          >
                            {page.title}
                          </Button>
                          <Badge className="shrink-0 tabular-nums" variant="outline">v{page.version}</Badge>
                        </div>
                        <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {hit?.snippet ?? (page.summary || page.markdownBody)}
                        </p>
                        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                          <div className="flex flex-wrap gap-1">
                            {page.tags.slice(0, 3).map(t => (
                              <Badge key={t} variant="secondary">{t}</Badge>
                            ))}
                          </div>
                          <Button
                            data-testid={`wiki-edit-btn-${page.slug}`}
                            onClick={() => loadNoteIntoEditor(page)}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            <PencilIcon aria-hidden="true" className="mr-1 size-3" />
                            {zh ? '编辑' : 'Edit'}
                          </Button>
                        </div>
                      </CardContent>
                    </Card>
                  )
                })}
              </div>
            )}
          </aside>

          {/* Right Spacious Document Canvas (Reading Mode vs Editing Mode) */}
          <section className="min-w-0">
            {noteEditMode || !activeNote ? (
              <Card>
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b pb-3.5">
                  <div>
                    <CardTitle className="text-base">
                      {selectedSlug
                        ? (zh ? `编辑临床笔记` : 'Edit Clinical Note')
                        : (zh ? '撰写专题临床笔记与科会综述' : 'New Clinical Synthesis Note')}
                    </CardTitle>
                    <CardDescription className="text-xs">
                      {zh
                        ? '支持 Markdown 标题与要点列表，可关联文献库与 PICO 证据卡，保存自动递增版本号。'
                        : 'Markdown headings & bullets linked to saved literature and PICO evidence.'}
                    </CardDescription>
                  </div>
                  {activeNote ? (
                    <Button onClick={() => setNoteEditMode(false)} size="xs" type="button" variant="ghost">
                      <EyeIcon aria-hidden="true" className="mr-1 size-3.5" />
                      {zh ? '返回阅读视图' : 'Back to Reader'}
                    </Button>
                  ) : null}
                </CardHeader>
                <CardContent className="space-y-4 pt-4">
                  <div className={advancedMode ? 'grid gap-3 sm:grid-cols-2' : 'space-y-1.5'}>
                    <div className="space-y-1.5">
                      <Label htmlFor="wiki-title">{zh ? '笔记标题' : 'Title'}</Label>
                      <Input
                        data-testid="wiki-title-input"
                        id="wiki-title"
                        onChange={e => setWikiTitle(e.currentTarget.value)}
                        placeholder={zh ? '如：2 型糖尿病合并 CKD 心肾保护四支柱循证综述' : 'e.g. T2DM + CKD Cardiorenal Synthesis'}
                        value={wikiTitle}
                      />
                    </div>
                    {advancedMode ? (
                      <div className="space-y-1.5">
                        <Label htmlFor="wiki-slug">{zh ? '路径标识 Slug（留空自动生成）' : 'Slug (auto if blank)'}</Label>
                        <Input
                          data-testid="wiki-slug-input"
                          id="wiki-slug"
                          onChange={e => setWikiSlugInput(e.currentTarget.value)}
                          placeholder="t2dm-ckd-cardiorenal-synthesis"
                          value={wikiSlugInput}
                        />
                      </div>
                    ) : null}
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="wiki-summary">{zh ? '核心摘要' : 'Summary'}</Label>
                      <Input
                        id="wiki-summary"
                        onChange={e => setWikiSummary(e.currentTarget.value)}
                        placeholder={zh ? '一句话概括该综述的临床问题与核心结论' : 'One-line clinical summary'}
                        value={wikiSummary}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="wiki-tags">{zh ? '专科标签（逗号分隔）' : 'Tags (comma-separated)'}</Label>
                      <Input
                        id="wiki-tags"
                        onChange={e => setWikiTags(e.currentTarget.value)}
                        placeholder={zh ? 'CKD, SGLT2i, 科室讨论' : 'CKD, SGLT2i'}
                        value={wikiTags}
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="wiki-markdown">{zh ? '笔记正文（Markdown）' : 'Note Body (Markdown)'}</Label>
                    <Textarea
                      className="min-h-[240px] font-mono text-xs leading-relaxed"
                      data-testid="wiki-body-input"
                      id="wiki-markdown"
                      onChange={e => setWikiBody(e.currentTarget.value)}
                      placeholder={zh ? '## 一、核心临床结论\n- **关键发现**：...\n\n## 二、门诊随访注意事项\n- ...' : '## Key Clinical Takeaways\n- ...'}
                      rows={11}
                      value={wikiBody}
                    />
                  </div>

                  {/* Collapsible Provenance Links Panel — clean and unobtrusive */}
                  <Collapsible onOpenChange={setLinksPanelOpen} open={linksPanelOpen}>
                    <CollapsibleTrigger
                      render={
                        <Button className="h-auto w-full justify-between px-3 py-2 text-xs" type="button" variant="outline" />
                      }
                    >
                      <span className="flex items-center gap-1.5 font-medium">
                        <Link2Icon aria-hidden="true" className="size-3.5 text-info" />
                        {zh
                          ? `关联文献与 PICO 证据溯源（已关联 ${wikiSourcePaperIds.length} 篇文献、${wikiEvidenceRecordIds.length} 条证据）`
                          : `Provenance Links (${wikiSourcePaperIds.length} papers, ${wikiEvidenceRecordIds.length} evidence)`}
                      </span>
                      <ChevronDownIcon aria-hidden="true" className={`size-3.5 transition-transform ${linksPanelOpen ? 'rotate-180' : ''}`} />
                    </CollapsibleTrigger>
                    <CollapsiblePanel className="mt-2.5 grid gap-3 rounded-lg border border-border bg-muted/20 p-3.5 sm:grid-cols-2">
                      <div className="flex flex-col gap-2" data-testid="wiki-source-papers-selector">
                        <div className="flex items-center justify-between text-xs font-medium text-foreground">
                          <span>{zh ? '溯源文献关联' : 'Linked Literature'}</span>
                          <Badge variant="outline">{wikiSourcePaperIds.length}</Badge>
                        </div>
                        {linkableDocs.length === 0 ? (
                          <p className="text-[11px] text-muted-foreground">
                            {zh ? '暂无已收藏文献，可在阅读器中点击收藏。' : 'No saved literature yet.'}
                          </p>
                        ) : (
                          <div className="flex max-h-32 flex-col gap-1.5 overflow-y-auto pr-1">
                            {linkableDocs.map((doc) => {
                              const checked = wikiSourcePaperIds.includes(doc.id)
                              const checkboxId = `wiki-link-paper-${doc.id}`
                              return (
                                <div className="flex items-start gap-2 text-xs" key={doc.id}>
                                  <Checkbox
                                    aria-label={zh ? `关联文献 ${doc.label}` : `Link literature ${doc.label}`}
                                    checked={checked}
                                    data-testid={`wiki-paper-checkbox-${doc.id}`}
                                    id={checkboxId}
                                    onCheckedChange={next => toggleWikiPaperLink(doc.id, next)}
                                  />
                                  <Label className="line-clamp-1 cursor-pointer text-xs font-normal" htmlFor={checkboxId}>
                                    {doc.label}
                                  </Label>
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-col gap-2" data-testid="wiki-evidence-records-selector">
                        <div className="flex items-center justify-between text-xs font-medium text-foreground">
                          <span>{zh ? '关联 PICO 证据卡' : 'Linked PICO Evidence'}</span>
                          <Badge variant="outline">{wikiEvidenceRecordIds.length}</Badge>
                        </div>
                        {evidenceRecords.length === 0 ? (
                          <p className="text-[11px] text-muted-foreground">
                            {zh ? '暂无可关联的 PICO 证据记录。' : 'No PICO evidence records yet.'}
                          </p>
                        ) : (
                          <div className="flex max-h-32 flex-col gap-1.5 overflow-y-auto pr-1">
                            {evidenceRecords.map((ev) => {
                              const checked = wikiEvidenceRecordIds.includes(ev.id)
                              const checkboxId = `wiki-link-evidence-${ev.id}`
                              return (
                                <div className="flex items-start gap-2 text-xs" key={ev.id}>
                                  <Checkbox
                                    aria-label={zh ? `关联证据 ${ev.claim}` : `Link evidence ${ev.claim}`}
                                    checked={checked}
                                    data-testid={`wiki-evidence-checkbox-${ev.id}`}
                                    id={checkboxId}
                                    onCheckedChange={next => toggleWikiEvidenceLink(ev.id, next)}
                                  />
                                  <Label className="line-clamp-1 cursor-pointer text-xs font-normal" htmlFor={checkboxId}>
                                    {ev.claim}
                                  </Label>
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    </CollapsiblePanel>
                  </Collapsible>

                  <div className="flex items-center justify-end gap-2 pt-1">
                    {activeNote ? (
                      <Button onClick={() => setNoteEditMode(false)} size="sm" type="button" variant="ghost">
                        {zh ? '取消' : 'Cancel'}
                      </Button>
                    ) : null}
                    <Button
                      data-testid="save-wiki-btn"
                      disabled={savingWiki || !wikiTitle.trim()}
                      onClick={handleSaveWiki}
                      size="sm"
                      type="button"
                    >
                      {savingWiki ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存临床笔记' : 'Save Clinical Note')}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ) : (
              /* Clean Editorial Reading View for Selected Clinical Note */
              <Card data-testid="clinical-note-reader">
                <CardHeader className="space-y-3 border-b pb-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <Badge variant="outline">v{activeNote.version}</Badge>
                      <span className="tabular-nums">{activeNote.updatedAt.slice(0, 10)}</span>
                      {advancedMode ? <span className="font-mono">/{activeNote.slug}</span> : null}
                    </div>
                    <Button
                      onClick={() => loadNoteIntoEditor(activeNote)}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <PencilIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                      {zh ? '编辑此笔记' : 'Edit Note'}
                    </Button>
                  </div>

                  <CardTitle className="font-serif text-xl leading-snug font-semibold text-foreground">
                    {activeNote.title}
                  </CardTitle>

                  {activeNote.summary ? (
                    <CardDescription className="text-sm leading-relaxed text-muted-foreground">
                      {activeNote.summary}
                    </CardDescription>
                  ) : null}

                  {activeNote.tags.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {activeNote.tags.map(tag => (
                        <Badge key={tag} variant="secondary">{tag}</Badge>
                      ))}
                    </div>
                  ) : null}
                </CardHeader>

                <CardContent className="space-y-6 pt-5">
                  <ClinicalNoteMarkdownBody body={activeNote.markdownBody} />

                  {/* Linked Provenance Footer */}
                  {(activeNote.evidenceRecordIds.length > 0 || activeNote.sourcePaperIds.length > 0) ? (
                    <>
                      <Separator />
                      <div className="space-y-3">
                        <div className="text-xs font-semibold text-foreground">
                          {zh ? '本笔记关联的循证溯源' : 'Evidence & Literature Provenance'}
                        </div>
                        <div className="grid gap-3 sm:grid-cols-2">
                          {activeNote.evidenceRecordIds.length > 0 ? (
                            <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3">
                              <div className="text-[11px] font-medium text-muted-foreground">
                                {zh ? `关联 PICO 证据卡（${activeNote.evidenceRecordIds.length}）` : `Linked PICO (${activeNote.evidenceRecordIds.length})`}
                              </div>
                              <div className="space-y-1.5">
                                {activeNote.evidenceRecordIds.map((evId) => {
                                  const ev = evidenceRecords.find(r => r.id === evId)
                                  return (
                                    <Button
                                      className="h-auto w-full justify-start p-0 text-left text-xs font-normal text-foreground whitespace-normal hover:text-info"
                                      key={evId}
                                      onClick={() => setSubView('evidence')}
                                      type="button"
                                      variant="link"
                                    >
                                      <CheckCircle2Icon aria-hidden="true" className="mr-1.5 size-3.5 shrink-0 text-info" />
                                      <span className="line-clamp-2">{ev ? ev.claim : evId}</span>
                                    </Button>
                                  )
                                })}
                              </div>
                            </div>
                          ) : null}

                          {activeNote.sourcePaperIds.length > 0 ? (
                            <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3">
                              <div className="text-[11px] font-medium text-muted-foreground">
                                {zh ? `关联参考文献（${activeNote.sourcePaperIds.length}）` : `Linked Papers (${activeNote.sourcePaperIds.length})`}
                              </div>
                              <div className="space-y-1.5">
                                {activeNote.sourcePaperIds.map((paperId) => {
                                  const paper = savedPapers.find(p => p.id === paperId)
                                  return (
                                    <div className="flex items-start gap-1.5 text-xs text-foreground/90" key={paperId}>
                                      <BookmarkIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                                      <span className="line-clamp-2">{paper ? paper.title : paperId}</span>
                                    </div>
                                  )
                                })}
                              </div>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </>
                  ) : null}
                </CardContent>
              </Card>
            )}
          </section>
        </div>
      )}

      {/* Right Slide-Over Sheet: Guided PICO Evidence Card Composer */}
      <Sheet
        onOpenChange={(open) => {
          setComposerOpen(open)
          if (!open && prefill) onClearPrefill()
        }}
        open={composerOpen}
      >
        <SheetContent className="flex w-full flex-col p-0 sm:max-w-xl" side="right">
          <SheetHeader className="border-b px-6 py-4 text-left">
            <SheetTitle className="font-serif text-lg font-semibold">
              {zh ? '新建结构化 PICO 证据卡' : 'New PICO Evidence Card'}
            </SheetTitle>
            <SheetDescription className="text-xs">
              {zh
                ? '强制绑定原文出处锚点，保存时自动执行证据矛盾核查与撤稿检测。'
                : 'Source locator is required; automatic contradiction & retraction checks run on save.'}
            </SheetDescription>
          </SheetHeader>

          <ScrollArea className="min-h-0 flex-1">
            <div className="space-y-5 px-6 py-5">
              {/* Block 1: Core Claim & Quantitative Effect */}
              <div className="space-y-3">
                <div className="text-xs font-semibold text-foreground">
                  {zh ? '1. 核心临床结论与效应量' : '1. Core Claim & Effect Size'}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="evidence-claim-input">{zh ? '核心结论（必填）' : 'Claim (Required)'}</Label>
                  <Textarea
                    data-testid="evidence-claim-input"
                    id="evidence-claim-input"
                    onChange={e => setClaim(e.currentTarget.value)}
                    placeholder={zh ? '例：恩格列净 10 mg qd 显著降低 CKD 患者心肾复合终点风险 28%' : 'e.g. Empagliflozin reduced kidney progression or CV death by 28%'}
                    rows={3}
                    value={claim}
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label>{zh ? '研究设计' : 'Study Design'}</Label>
                    <Select
                      items={[
                        { value: 'rct', label: 'RCT' },
                        { value: 'systematic-review', label: zh ? '系统综述' : 'Systematic Review' },
                        { value: 'meta-analysis', label: 'Meta-Analysis' },
                        { value: 'cohort', label: zh ? '队列研究' : 'Cohort' },
                        { value: 'guideline', label: zh ? '临床指南' : 'Guideline' },
                        { value: 'preprint', label: zh ? '预印本' : 'Preprint' },
                        { value: 'other', label: zh ? '其他' : 'Other' },
                      ]}
                      onValueChange={(val) => {
                        const parsed = researchStudyDesignSchema.safeParse(val)
                        if (parsed.success) setStudyDesign(parsed.data)
                      }}
                      value={studyDesign}
                    >
                      <SelectTrigger aria-label={zh ? '研究设计' : 'Study design'} className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="rct">RCT</SelectItem>
                        <SelectItem value="systematic-review">{zh ? '系统综述' : 'Systematic Review'}</SelectItem>
                        <SelectItem value="meta-analysis">Meta-Analysis</SelectItem>
                        <SelectItem value="cohort">{zh ? '队列研究' : 'Cohort'}</SelectItem>
                        <SelectItem value="guideline">{zh ? '临床指南' : 'Guideline'}</SelectItem>
                        <SelectItem value="preprint">{zh ? '预印本' : 'Preprint'}</SelectItem>
                        <SelectItem value="other">{zh ? '其他' : 'Other'}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ev-effect">{zh ? '效应量' : 'Effect Size'}</Label>
                    <Input
                      id="ev-effect"
                      onChange={e => setEffectEstimate(e.currentTarget.value)}
                      placeholder="HR 0.72"
                      value={effectEstimate}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ev-ci">{zh ? '95% 置信区间' : '95% CI'}</Label>
                    <Input
                      id="ev-ci"
                      onChange={e => setConfidenceInterval(e.currentTarget.value)}
                      placeholder="95% CI 0.64-0.82"
                      value={confidenceInterval}
                    />
                  </div>
                </div>
              </div>

              <Separator />

              {/* Block 2: PICO Elements */}
              <div className="space-y-3">
                <div className="text-xs font-semibold text-foreground">
                  {zh ? '2. PICO 结构化要素' : '2. PICO Structure'}
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="ev-pop">{zh ? 'P · 研究人群' : 'P · Population'}</Label>
                    <Input
                      id="ev-pop"
                      onChange={e => setPopulation(e.currentTarget.value)}
                      placeholder={zh ? '如：成人 CKD（eGFR 20-45）' : 'Adult CKD patients'}
                      value={population}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ev-int">{zh ? 'I · 干预措施' : 'I · Intervention'}</Label>
                    <Input
                      id="ev-int"
                      onChange={e => setIntervention(e.currentTarget.value)}
                      placeholder={zh ? '如：恩格列净 10 mg qd' : 'Empagliflozin 10 mg qd'}
                      value={intervention}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ev-comp">{zh ? 'C · 对照方案' : 'C · Comparator'}</Label>
                    <Input
                      id="ev-comp"
                      onChange={e => setComparator(e.currentTarget.value)}
                      placeholder={zh ? '如：安慰剂 + 标准 RASi' : 'Placebo'}
                      value={comparator}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ev-out">{zh ? 'O · 结局指标' : 'O · Outcome'}</Label>
                    <Input
                      id="ev-out"
                      onChange={e => setOutcome(e.currentTarget.value)}
                      placeholder={zh ? '如：肾病进展或心血管死亡' : 'Kidney progression or CV death'}
                      value={outcome}
                    />
                  </div>
                </div>
              </div>

              <Separator />

              {/* Block 3: Provenance & Limitations */}
              <div className="space-y-3">
                <div className="text-xs font-semibold text-foreground">
                  {zh ? '3. 原文定位与临床局限' : '3. Source Locator & Limitations'}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="evidence-locator-input">{zh ? '原文定位锚点（必填）' : 'Source Locator (Required)'}</Label>
                  <Input
                    data-testid="evidence-locator-input"
                    id="evidence-locator-input"
                    onChange={e => setSourceLocator(e.currentTarget.value)}
                    placeholder={zh ? '如：NEJM 2023;388:117-127 §Results (PMID:36331190)' : 'e.g. PMID:36331190 §Results'}
                    value={sourceLocator}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ev-limit">{zh ? '局限性与临床适用提醒' : 'Limitations'}</Label>
                  <Textarea
                    id="ev-limit"
                    onChange={e => setLimitations(e.currentTarget.value)}
                    placeholder={zh ? '如：中位随访 2 年，部分亚组事件数有限' : 'Key study limitations'}
                    rows={2}
                    value={limitations}
                  />
                </div>
              </div>
            </div>
          </ScrollArea>

          <Separator />
          <div className="flex items-center justify-end gap-2 px-6 py-3.5">
            <Button onClick={resetEvidenceForm} size="sm" type="button" variant="ghost">
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button
              data-testid="create-evidence-btn"
              disabled={savingEvidence || !claim.trim() || !sourceLocator.trim()}
              onClick={handleCreateEvidence}
              size="sm"
              type="button"
            >
              <PlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
              <span>{savingEvidence ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存 PICO 证据卡' : 'Save Evidence Card')}</span>
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}
