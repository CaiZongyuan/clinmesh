import type { CreateEvidenceRecordRequest } from '@clinmesh/contracts/research'
import type { RetrievalItem } from '@clinmesh/contracts/retrieval'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@clinmesh/ui/components/collapsible'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@clinmesh/ui/components/dropdown-menu'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { Separator } from '@clinmesh/ui/components/separator'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  BookmarkCheckIcon,
  BookmarkPlusIcon,
  CheckIcon,
  ChevronDownIcon,
  ClipboardCopyIcon,
  ExternalLinkIcon,
  FilePlus2Icon,
  FlaskConicalIcon,
  SparklesIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  getRetrievalCitation,
  getRetrievalItemDetail,
  listRelatedRetrievalItems,
  retainRetrievalItem,
} from '../../shell/retrieval-automation-api.ts'
import { formatJurisdictionLabel, type ResearchLocale } from './types.ts'

export interface ReaderArticle {
  readonly id: string
  readonly title: string
  readonly englishTitle?: string | undefined
  readonly takeaway?: string | undefined
  readonly keyMetrics?: readonly { readonly value: string; readonly label: string }[] | undefined
  readonly abstract: string
  readonly authors: readonly string[]
  readonly journal?: string | undefined
  readonly publishedAt?: string | undefined
  readonly url?: string | undefined
  readonly jurisdiction?: string | undefined
  readonly retractionStatus?: 'active' | 'corrected' | 'retracted' | undefined
  readonly isPreprint?: boolean | undefined
  readonly isRetained?: boolean | undefined
  readonly identifiers?: {
    readonly doi?: string | undefined
    readonly pmid?: string | undefined
    readonly pmcid?: string | undefined
    readonly nctId?: string | undefined
  } | undefined
  readonly fullTextSections?: readonly { readonly heading: string; readonly locator: string; readonly text: string }[] | undefined
  readonly licenseLabel?: string | undefined
  readonly isRetrievalItem?: boolean | undefined
  readonly paperId?: string | undefined
  readonly guidelineId?: string | undefined
}

export interface ArticleReaderSheetProps {
  readonly locale: ResearchLocale
  readonly article: ReaderArticle | null
  readonly open: boolean
  readonly advancedMode?: boolean | undefined
  readonly onOpenChange: (open: boolean) => void
  readonly onRetained?: (item: RetrievalItem) => void
  readonly onCreateEvidence?: (article: ReaderArticle) => void
  readonly onSaveInlineEvidence?: (input: CreateEvidenceRecordRequest) => Promise<void> | void
  readonly onStartProject?: (article: ReaderArticle) => void
  readonly onSelectRelated?: (item: RetrievalItem) => void
}

export function ArticleReaderSheet({
  locale,
  article,
  open,
  advancedMode = false,
  onOpenChange,
  onRetained,
  onCreateEvidence,
  onSaveInlineEvidence,
  onStartProject,
  onSelectRelated,
}: ArticleReaderSheetProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [relatedOpen, setRelatedOpen] = useState(false)
  const [expandAllSections, setExpandAllSections] = useState(false)
  const [copiedFormat, setCopiedFormat] = useState<string | null>(null)
  const [retainFeedback, setRetainFeedback] = useState<{ ok: boolean; text: string } | null>(null)

  // Inline side-by-side PICO capture (keeps article visible so clinician never loses context)
  const [picoOpen, setPicoOpen] = useState(false)
  const [picoClaim, setPicoClaim] = useState('')
  const [picoPopulation, setPicoPopulation] = useState('')
  const [picoIntervention, setPicoIntervention] = useState('')
  const [picoComparator, setPicoComparator] = useState('')
  const [picoOutcome, setPicoOutcome] = useState('')
  const [picoSaved, setPicoSaved] = useState(false)

  // Reset transient feedback whenever switching articles inside the sheet
  useEffect(() => {
    setRelatedOpen(false)
    setExpandAllSections(false)
    setRetainFeedback(null)
    setPicoOpen(false)
    setPicoSaved(false)
    if (article) {
      setPicoClaim(article.takeaway || article.abstract.slice(0, 220))
      setPicoPopulation('')
      setPicoIntervention('')
      setPicoComparator('')
      setPicoOutcome(article.keyMetrics?.[0] ? `${article.keyMetrics[0].value} · ${article.keyMetrics[0].label}` : '')
    }
  }, [article?.id])

  const detailQuery = useQuery({
    queryKey: ['retrieval-item-detail', article?.id ?? ''],
    enabled: open && Boolean(article?.isRetrievalItem && article.id) && (article?.fullTextSections?.length ?? 0) === 0,
    queryFn: ({ signal }) => getRetrievalItemDetail(article!.id, signal),
    retry: false,
  })

  const relatedQuery = useQuery({
    queryKey: ['retrieval-related', article?.id ?? ''],
    enabled: open && relatedOpen && Boolean(article?.isRetrievalItem && article.id),
    queryFn: ({ signal }) => listRelatedRetrievalItems(article!.id, signal),
    retry: false,
  })

  const retainMutation = useMutation({
    mutationFn: () => {
      if (!article) throw new Error('No article selected')
      const ids: Record<string, string> = {}
      if (article.identifiers?.doi) ids.doi = article.identifiers.doi
      if (article.identifiers?.pmid) ids.pmid = article.identifiers.pmid
      if (article.identifiers?.pmcid) ids.pmcid = article.identifiers.pmcid
      if (article.identifiers?.nctId) ids.nctId = article.identifiers.nctId
      return retainRetrievalItem({
        ...(article.isRetrievalItem ? { itemId: article.id } : {}),
        ...(Object.keys(ids).length > 0 ? { identifiers: ids } : {}),
        ...(article.url ? { url: article.url } : {}),
      })
    },
    onSuccess: (res) => {
      if (res.retained) {
        setRetainFeedback({
          ok: true,
          text: zh ? '已收藏到统一文献库，今后可随时离线检索全文并在证据与课题中引用。' : 'Saved to your searchable library.',
        })
        onRetained?.(res.item)
      } else {
        setRetainFeedback({
          ok: false,
          text: res.rightsDecision.message,
        })
      }
    },
    onError: (err) => {
      setRetainFeedback({
        ok: false,
        text: err instanceof Error ? err.message : (zh ? '收藏失败，请稍后重试。' : 'Failed to save item.'),
      })
    },
  })

  async function handleCopyCitation(format: 'gbt7714' | 'vancouver' | 'bibtex') {
    if (!article) return
    let text = ''
    if (article.isRetrievalItem) {
      try {
        const res = await getRetrievalCitation(article.id, format)
        text = res.citation
      } catch {
        // Fallback local deterministic formatter
      }
    }
    if (!text) {
      const year = article.publishedAt?.slice(0, 4) || 'n.d.'
      const authors = article.authors.length > 0 ? article.authors.slice(0, 3).join(', ') : 'Unknown'
      const journal = article.journal ?? 'Online'
      const doi = article.identifiers?.doi
      if (format === 'gbt7714') {
        text = `${authors}. ${article.title}[J]. ${journal}, ${year}${doi ? `. DOI: ${doi}.` : '.'}`
      } else if (format === 'vancouver') {
        text = `${authors}. ${article.title}. ${journal}. ${year}.${doi ? ` doi:${doi}.` : ''}`
      } else {
        text = `@article{ref${year},\n  title = {${article.title}},\n  author = {${authors}},\n  journal = {${journal}},\n  year = {${year}}${doi ? `,\n  doi = {${doi}}` : ''}\n}`
      }
    }
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      // Clipboard may be unavailable in non-secure contexts
    }
    setCopiedFormat(format)
    setTimeout(() => setCopiedFormat(null), 2000)
  }

  const hydratedSections = (article?.fullTextSections && article.fullTextSections.length > 0)
    ? article.fullTextSections
    : (detailQuery.data?.item.fullTextSections ?? [])
  const visibleSections = expandAllSections ? hydratedSections : hydratedSections.slice(0, 4)

  const handleSaveInlinePico = async () => {
    if (!article || !picoClaim.trim()) return
    const locator = hydratedSections[0]?.locator
      ?? (article.identifiers?.doi ? `DOI:${article.identifiers.doi}` : article.identifiers?.pmid ? `PMID:${article.identifiers.pmid}` : article.title.slice(0, 64))
    if (onSaveInlineEvidence) {
      await onSaveInlineEvidence({
        paperId: article.paperId ?? null,
        guidelineId: article.guidelineId ?? null,
        claim: picoClaim.trim(),
        population: picoPopulation.trim() || undefined,
        intervention: picoIntervention.trim() || undefined,
        comparator: picoComparator.trim() || undefined,
        outcome: picoOutcome.trim() || undefined,
        studyDesign: 'cohort',
        limitations: '',
        sourceLocator: locator,
        sourceQuote: (article.takeaway || article.abstract).slice(0, 280) || undefined,
      })
      setPicoSaved(true)
      setPicoOpen(false)
    } else if (onCreateEvidence) {
      onCreateEvidence(article)
      onOpenChange(false)
    }
  }

  return (
    <Sheet
      onOpenChange={(next) => {
        if (!next) {
          setRelatedOpen(false)
          setRetainFeedback(null)
          setPicoOpen(false)
        }
        onOpenChange(next)
      }}
      open={open}
    >
      <SheetContent className="flex w-full flex-col p-0 sm:max-w-2xl" data-testid="article-reader-sheet" side="right">
        {article ? (
          <>
            <SheetHeader className="border-b px-6 py-4 text-left">
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {article.journal ? <span className="font-semibold text-info">{article.journal}</span> : null}
                {article.publishedAt ? <span className="tabular-nums">· {article.publishedAt.slice(0, 10)}</span> : null}
                {article.jurisdiction ? (
                  <Badge variant="outline">{formatJurisdictionLabel(article.jurisdiction, zh)}</Badge>
                ) : null}
                {article.isPreprint ? <Badge variant="secondary">{zh ? '预印本（未同行评审）' : 'Preprint'}</Badge> : null}
                {article.retractionStatus === 'retracted' ? (
                  <Badge variant="destructive">{zh ? '已撤稿' : 'Retracted'}</Badge>
                ) : null}
              </div>
              <SheetTitle className="font-serif text-xl leading-snug font-semibold tracking-tight text-foreground">
                {article.title}
              </SheetTitle>
              {article.englishTitle && article.englishTitle !== article.title ? (
                <p className="text-xs italic text-muted-foreground">{article.englishTitle}</p>
              ) : null}
              <SheetDescription className="text-xs text-muted-foreground">
                {article.authors.length > 0
                  ? `${article.authors.slice(0, 6).join(', ')}${article.authors.length > 6 ? (zh ? ' 等' : ' et al.') : ''}`
                  : (zh ? '临床与医学文献沉浸精读视图' : 'Clinical & medical article reader')}
              </SheetDescription>
            </SheetHeader>

            <ScrollArea className="min-h-0 flex-1">
              <div className="space-y-5 px-6 py-5">
                {article.retractionStatus === 'retracted' ? (
                  <Alert variant="destructive">
                    <AlertTriangleIcon className="size-4" />
                    <AlertTitle>{zh ? '撤稿警示' : 'Retraction Notice'}</AlertTitle>
                    <AlertDescription>
                      {zh
                        ? '该文献已被官方源标记为撤稿，请勿作为临床决策或科研立项的直接依据。'
                        : 'This article has been flagged as retracted by its publisher.'}
                    </AlertDescription>
                  </Alert>
                ) : null}

                {retainFeedback ? (
                  <Alert variant={retainFeedback.ok ? 'default' : 'destructive'}>
                    <AlertDescription>{retainFeedback.text}</AlertDescription>
                  </Alert>
                ) : null}

                {picoSaved ? (
                  <Alert>
                    <CheckIcon className="size-4 text-success" />
                    <AlertDescription>
                      {zh ? '已保存结构化 PICO 证据卡并自动保留原文溯源，可在「证据与笔记」页继续复核。' : 'Saved structured PICO evidence card with source reference.'}
                    </AlertDescription>
                  </Alert>
                ) : null}

                {/* 1-Sentence Clinical Takeaway + Quantified Metrics (Magpie editorial cadence) */}
                {article.takeaway || (article.keyMetrics && article.keyMetrics.length > 0) ? (
                  <section className="space-y-3 rounded-lg border border-info/25 bg-accent/35 p-4">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-info">
                      <SparklesIcon aria-hidden="true" className="size-3.5" />
                      <span>{zh ? '一句话临床结论' : 'Clinical Takeaway'}</span>
                    </div>
                    {article.takeaway ? (
                      <p className="text-sm leading-relaxed font-medium text-foreground">{article.takeaway}</p>
                    ) : null}
                    {article.keyMetrics && article.keyMetrics.length > 0 ? (
                      <div className="grid gap-2 pt-1 sm:grid-cols-3">
                        {article.keyMetrics.slice(0, 3).map((metric, idx) => (
                          <div className="rounded-md border border-border/80 bg-card px-3 py-2" key={`${metric.label}-${idx}`}>
                            <div className="text-base font-semibold text-foreground tabular-nums">{metric.value}</div>
                            <div className="text-[11px] text-muted-foreground">{metric.label}</div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </section>
                ) : null}

                {/* Inline Side-by-Side PICO Capture Panel (keeps context right above!) */}
                {picoOpen ? (
                  <section className="space-y-3 rounded-lg border border-info/40 bg-card p-4" data-testid="reader-inline-pico">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-foreground">
                        {zh ? '对照原文提炼 PICO 证据卡' : 'Extract PICO Evidence'}
                      </h3>
                      <Button onClick={() => setPicoOpen(false)} size="xs" type="button" variant="ghost">
                        {zh ? '收起' : 'Hide'}
                      </Button>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="reader-pico-claim">{zh ? '核心临床结论' : 'Core Clinical Claim'}</Label>
                      <Textarea
                        id="reader-pico-claim"
                        onChange={e => setPicoClaim(e.target.value)}
                        rows={2}
                        value={picoClaim}
                      />
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor="reader-pico-p">{zh ? 'P · 研究人群' : 'Population'}</Label>
                        <Input
                          id="reader-pico-p"
                          onChange={e => setPicoPopulation(e.target.value)}
                          placeholder={zh ? '如：合并 T2DM 或 eGFR 30–60 成人' : 'Target population'}
                          value={picoPopulation}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="reader-pico-i">{zh ? 'I · 干预 / 暴露' : 'Intervention'}</Label>
                        <Input
                          id="reader-pico-i"
                          onChange={e => setPicoIntervention(e.target.value)}
                          placeholder={zh ? '如：早期启用 SGLT2 抑制剂' : 'Intervention / exposure'}
                          value={picoIntervention}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="reader-pico-c">{zh ? 'C · 对照方案' : 'Comparator'}</Label>
                        <Input
                          id="reader-pico-c"
                          onChange={e => setPicoComparator(e.target.value)}
                          placeholder={zh ? '如：安慰剂或常规治疗' : 'Comparator'}
                          value={picoComparator}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="reader-pico-o">{zh ? 'O · 主要临床结局' : 'Outcome'}</Label>
                        <Input
                          id="reader-pico-o"
                          onChange={e => setPicoOutcome(e.target.value)}
                          placeholder={zh ? '如：主要终点效应量与 95% CI' : 'Primary outcome'}
                          value={picoOutcome}
                        />
                      </div>
                    </div>
                    <div className="flex items-center justify-end gap-2">
                      <Button onClick={() => setPicoOpen(false)} size="xs" type="button" variant="ghost">
                        {zh ? '取消' : 'Cancel'}
                      </Button>
                      <Button
                        disabled={!picoClaim.trim()}
                        onClick={() => void handleSaveInlinePico()}
                        size="xs"
                        type="button"
                      >
                        {zh ? '保存证据卡（保留原文溯源）' : 'Save Evidence Card'}
                      </Button>
                    </div>
                  </section>
                ) : null}

                {/* Structured Abstract */}
                {article.abstract ? (
                  <section className="space-y-2">
                    <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                      {zh ? '结构化摘要' : 'Abstract'}
                    </h3>
                    <p className="text-sm leading-7 text-foreground/90 whitespace-pre-line">
                      {article.abstract}
                    </p>
                  </section>
                ) : null}

                {/* Full-text Sections (no hard truncation when expanded) */}
                {visibleSections.length > 0 ? (
                  <section className="space-y-3">
                    <Separator />
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                        {zh ? `开放全文节选（${hydratedSections.length} 节）` : `Full-Text Sections (${hydratedSections.length})`}
                      </h3>
                      {hydratedSections.length > 4 ? (
                        <Button
                          onClick={() => setExpandAllSections(prev => !prev)}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          {expandAllSections
                            ? (zh ? '收起其余章节' : 'Show fewer')
                            : (zh ? `展开全部 ${hydratedSections.length} 节` : `Show all ${hydratedSections.length}`)}
                        </Button>
                      ) : null}
                    </div>
                    <div className="space-y-3">
                      {visibleSections.map((sec, idx) => (
                        <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/20 p-3.5" key={`${sec.locator}-${idx}`}>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-foreground">{sec.heading}</span>
                            {advancedMode ? (
                              <span className="font-mono text-[11px] text-muted-foreground">{sec.locator}</span>
                            ) : null}
                          </div>
                          <p className="text-sm leading-relaxed text-foreground/85 whitespace-pre-line">
                            {expandAllSections ? sec.text : sec.text.slice(0, 1200)}
                          </p>
                        </div>
                      ))}
                    </div>
                  </section>
                ) : null}

                {/* Identifiers & License (kept concise) */}
                {(article.identifiers?.doi || article.identifiers?.pmid || article.identifiers?.nctId || (advancedMode && article.licenseLabel)) ? (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {article.identifiers?.doi ? <Badge className="font-mono text-[11px]" variant="outline">DOI: {article.identifiers.doi}</Badge> : null}
                    {article.identifiers?.pmid ? <Badge className="font-mono text-[11px]" variant="outline">PMID: {article.identifiers.pmid}</Badge> : null}
                    {article.identifiers?.nctId ? <Badge className="font-mono text-[11px]" variant="outline">{article.identifiers.nctId}</Badge> : null}
                    {advancedMode && article.licenseLabel ? <Badge variant="secondary">{article.licenseLabel}</Badge> : null}
                  </div>
                ) : null}

                {/* On-demand Related Literature */}
                {article.isRetrievalItem ? (
                  <Collapsible onOpenChange={setRelatedOpen} open={relatedOpen}>
                    <CollapsibleTrigger
                      className="flex w-full items-center justify-between rounded-md border px-3.5 py-2.5 text-left text-xs font-medium text-foreground hover:bg-muted/40"
                      render={<Button className="h-auto w-full justify-between" type="button" variant="outline" />}
                    >
                      <span>{zh ? '查看相关与被引用文献' : 'Related & Cited Literature'}</span>
                      <ChevronDownIcon
                        aria-hidden="true"
                        className={`size-4 transition-transform ${relatedOpen ? 'rotate-180' : ''}`}
                      />
                    </CollapsibleTrigger>
                    <CollapsiblePanel className="mt-2 space-y-2">
                      {relatedQuery.isLoading ? (
                        <p className="px-1 text-xs text-muted-foreground">
                          {zh ? '正在检索相关临床文献…' : 'Loading related articles...'}
                        </p>
                      ) : relatedQuery.data && relatedQuery.data.items.length > 0 ? (
                        relatedQuery.data.items.map(rel => (
                          <div className="flex items-start justify-between gap-3 rounded-md border p-3" key={rel.id}>
                            <div className="min-w-0 space-y-0.5">
                              <div className="text-xs font-medium text-foreground">{rel.title}</div>
                              <div className="text-[11px] text-muted-foreground">
                                {rel.journal ?? ''} {rel.publishedAt ? `· ${rel.publishedAt.slice(0, 4)}` : ''}
                              </div>
                            </div>
                            {onSelectRelated ? (
                              <Button onClick={() => onSelectRelated(rel)} size="xs" type="button" variant="ghost">
                                {zh ? '阅读' : 'Read'}
                              </Button>
                            ) : null}
                          </div>
                        ))
                      ) : (
                        <p className="px-1 text-xs text-muted-foreground">
                          {zh ? '暂未发现更多可关联的公开文献。' : 'No related open literature found.'}
                        </p>
                      )}
                    </CollapsiblePanel>
                  </Collapsible>
                ) : null}
              </div>
            </ScrollArea>

            {/* Bottom Quiet Clinical Action Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-card px-6 py-3">
              <div className="flex flex-wrap items-center gap-2">
                {article.isRetrievalItem ? (
                  <Button
                    data-testid="reader-retain-btn"
                    disabled={retainMutation.isPending || article.isRetained}
                    onClick={() => retainMutation.mutate()}
                    size="sm"
                    type="button"
                    variant={article.isRetained ? 'secondary' : 'default'}
                  >
                    {article.isRetained ? (
                      <>
                        <BookmarkCheckIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                        {zh ? '已在文献库' : 'Saved'}
                      </>
                    ) : (
                      <>
                        <BookmarkPlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                        {retainMutation.isPending ? (zh ? '收藏中…' : 'Saving...') : (zh ? '收藏到文献库' : 'Save to Library')}
                      </>
                    )}
                  </Button>
                ) : null}

                {onSaveInlineEvidence || onCreateEvidence ? (
                  <Button
                    data-testid="reader-extract-evidence-button"
                    onClick={() => {
                      if (onSaveInlineEvidence) {
                        setPicoOpen(prev => !prev)
                      } else if (onCreateEvidence) {
                        onCreateEvidence(article)
                        onOpenChange(false)
                      }
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <FilePlus2Icon aria-hidden="true" className="mr-1.5 size-3.5" />
                    {zh ? '提炼 PICO 证据' : 'Extract PICO'}
                  </Button>
                ) : null}

                {onStartProject ? (
                  <Button
                    data-testid="reader-start-project-button"
                    onClick={() => {
                      onStartProject(article)
                      onOpenChange(false)
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <FlaskConicalIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                    {zh ? '以此发起课题' : 'Start Study'}
                  </Button>
                ) : null}
              </div>

              <div className="flex items-center gap-1.5">
                <DropdownMenu>
                  <DropdownMenuTrigger render={<Button data-testid="reader-copy-citation-btn" size="sm" type="button" variant="ghost" />}>
                    {copiedFormat ? (
                      <>
                        <CheckIcon aria-hidden="true" className="mr-1 size-3.5 text-success" />
                        {zh ? '已复制引文' : 'Copied'}
                      </>
                    ) : (
                      <>
                        <ClipboardCopyIcon aria-hidden="true" className="mr-1 size-3.5" />
                        {zh ? '复制引文' : 'Cite'}
                      </>
                    )}
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => void handleCopyCitation('gbt7714')}>
                      {zh ? 'GB/T 7714（中文期刊标准）' : 'GB/T 7714'}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void handleCopyCitation('vancouver')}>
                      {zh ? 'Vancouver（医学国际通用）' : 'Vancouver'}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void handleCopyCitation('bibtex')}>
                      BibTeX
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>

                {article.url ? (
                  <Button
                    render={<a href={article.url} rel="noreferrer" target="_blank" />}
                    size="sm"
                    variant="ghost"
                  >
                    <ExternalLinkIcon aria-hidden="true" className="mr-1 size-3.5" />
                    {zh ? '原文' : 'Source'}
                  </Button>
                ) : null}
              </div>
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}
