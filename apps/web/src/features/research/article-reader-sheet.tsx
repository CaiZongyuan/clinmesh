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
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { Separator } from '@clinmesh/ui/components/separator'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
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
import { useState } from 'react'
import {
  getRetrievalCitation,
  listRelatedRetrievalItems,
  retainRetrievalItem,
} from '../../shell/retrieval-automation-api.ts'
import type { ResearchLocale } from './source-config-sheet.tsx'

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
}

export interface ArticleReaderSheetProps {
  readonly locale: ResearchLocale
  readonly article: ReaderArticle | null
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onRetained?: (item: RetrievalItem) => void
  readonly onCreateEvidence?: (article: ReaderArticle) => void
  readonly onStartProject?: (article: ReaderArticle) => void
  readonly onSelectRelated?: (item: RetrievalItem) => void
}

export function ArticleReaderSheet({
  locale,
  article,
  open,
  onOpenChange,
  onRetained,
  onCreateEvidence,
  onStartProject,
  onSelectRelated,
}: ArticleReaderSheetProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [relatedOpen, setRelatedOpen] = useState(false)
  const [copiedFormat, setCopiedFormat] = useState<string | null>(null)
  const [retainFeedback, setRetainFeedback] = useState<{ ok: boolean; text: string } | null>(null)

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
          text: zh ? '已收藏到我的文献库，今后可随时离线秒搜全文。' : 'Saved to your searchable library.',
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

  return (
    <Sheet
      onOpenChange={(next) => {
        if (!next) {
          setRelatedOpen(false)
          setRetainFeedback(null)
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
                {article.journal ? <span className="font-semibold text-primary">{article.journal}</span> : null}
                {article.publishedAt ? <span>· {article.publishedAt.slice(0, 10)}</span> : null}
                {article.jurisdiction ? <Badge variant="outline">{article.jurisdiction}</Badge> : null}
                {article.isPreprint ? <Badge variant="secondary">{zh ? '预印本（未同行评审）' : 'Preprint'}</Badge> : null}
                {article.retractionStatus === 'retracted' ? (
                  <Badge variant="destructive">{zh ? '已撤稿' : 'Retracted'}</Badge>
                ) : null}
              </div>
              <SheetTitle className="font-serif text-xl leading-snug font-semibold tracking-tight text-foreground">
                {article.title}
              </SheetTitle>
              <SheetDescription className="text-xs text-muted-foreground">
                {article.authors.length > 0
                  ? `${article.authors.slice(0, 6).join(', ')}${article.authors.length > 6 ? (zh ? ' 等' : ' et al.') : ''}`
                  : (zh ? '临床与医学文献阅读视图' : 'Clinical & medical article reader')}
              </SheetDescription>
            </SheetHeader>

            <ScrollArea className="min-h-0 flex-1 px-6 py-5">
              <div className="space-y-5 pb-6">
                {article.retractionStatus === 'retracted' ? (
                  <Alert variant="destructive">
                    <AlertTriangleIcon className="size-4" />
                    <AlertTitle>{zh ? '撤稿警示' : 'Retraction Notice'}</AlertTitle>
                    <AlertDescription>
                      {zh
                        ? '出版源已标记该文献为撤稿状态，请勿作为临床决策或新建证据卡的依据。'
                        : 'This article has been flagged as retracted by its publisher.'}
                    </AlertDescription>
                  </Alert>
                ) : null}

                {retainFeedback ? (
                  <Alert variant={retainFeedback.ok ? 'default' : 'destructive'}>
                    <AlertTitle>{retainFeedback.ok ? (zh ? '已加入文献库' : 'Saved') : (zh ? '权限与许可提示' : 'Notice')}</AlertTitle>
                    <AlertDescription>{retainFeedback.text}</AlertDescription>
                  </Alert>
                ) : null}

                {/* One-sentence takeaway + 3 quantitative metrics (Nature 3-second scan) */}
                {article.takeaway || (article.keyMetrics && article.keyMetrics.length > 0) ? (
                  <div className="space-y-3 rounded-lg border bg-muted/35 p-4">
                    {article.takeaway ? (
                      <div className="space-y-1">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-primary">
                          <SparklesIcon aria-hidden="true" className="size-3.5" />
                          <span>{zh ? '一句话临床要点' : 'Clinical Takeaway'}</span>
                        </div>
                        <p className="text-sm leading-relaxed text-foreground">{article.takeaway}</p>
                      </div>
                    ) : null}
                    {article.keyMetrics && article.keyMetrics.length > 0 ? (
                      <div className="grid grid-cols-3 gap-2 pt-1">
                        {article.keyMetrics.slice(0, 3).map((m, idx) => (
                          <div className="rounded-md border bg-card px-3 py-2" key={`${m.label}-${idx}`}>
                            <p className="font-serif text-lg font-semibold text-foreground">{m.value}</p>
                            <p className="text-[11px] text-muted-foreground">{m.label}</p>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* Abstract */}
                {article.abstract ? (
                  <section className="space-y-2">
                    <h4 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                      {zh ? '研究摘要' : 'Abstract'}
                    </h4>
                    <p className="text-sm leading-7 text-foreground/90 whitespace-pre-wrap">{article.abstract}</p>
                  </section>
                ) : null}

                {/* Structured Full Text Sections */}
                {article.fullTextSections && article.fullTextSections.length > 0 ? (
                  <section className="space-y-3">
                    <Separator />
                    <h4 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                      {zh ? '原文关键章节' : 'Key Full-Text Sections'}
                    </h4>
                    {article.fullTextSections.slice(0, 6).map((sec, idx) => (
                      <div className="space-y-1 rounded-md border bg-card p-3.5" key={`${sec.locator}-${idx}`}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-medium text-foreground">{sec.heading}</span>
                          <span className="font-mono text-[11px] text-muted-foreground">{sec.locator}</span>
                        </div>
                        <p className="text-xs leading-6 text-muted-foreground">{sec.text.slice(0, 1200)}</p>
                      </div>
                    ))}
                  </section>
                ) : null}

                {/* Identifiers & Rights footer */}
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {article.identifiers?.doi ? <Badge variant="outline">DOI: {article.identifiers.doi}</Badge> : null}
                  {article.identifiers?.pmid ? <Badge variant="outline">PMID: {article.identifiers.pmid}</Badge> : null}
                  {article.identifiers?.pmcid ? <Badge variant="outline">PMCID: {article.identifiers.pmcid}</Badge> : null}
                  {article.identifiers?.nctId ? <Badge variant="outline">{article.identifiers.nctId}</Badge> : null}
                  {article.licenseLabel ? <Badge variant="outline">{article.licenseLabel}</Badge> : null}
                </div>

                {/* Collapsible Related Papers */}
                {article.isRetrievalItem ? (
                  <Collapsible onOpenChange={setRelatedOpen} open={relatedOpen}>
                    <div className="rounded-md border">
                      <CollapsibleTrigger className="flex w-full items-center justify-between px-3.5 py-2.5 text-xs font-medium text-muted-foreground hover:text-foreground">
                        <span>{zh ? '查看相关与被引用文献（按需加载）' : 'Related & Citing Papers'}</span>
                        <ChevronDownIcon aria-hidden="true" className="size-3.5" />
                      </CollapsibleTrigger>
                      <CollapsiblePanel>
                        <Separator />
                        <div className="divide-y divide-border p-3">
                          {relatedQuery.isLoading ? (
                            <p className="py-2 text-xs text-muted-foreground">{zh ? '正在从 OpenAlex 加载相关文献…' : 'Loading related papers...'}</p>
                          ) : (relatedQuery.data?.items.length ?? 0) === 0 ? (
                            <p className="py-2 text-xs text-muted-foreground">{zh ? '暂无关联文献记录。' : 'No related papers found.'}</p>
                          ) : (
                            relatedQuery.data!.items.map(rel => (
                              <div className="flex items-start justify-between gap-2 py-2 first:pt-0 last:pb-0" key={rel.id}>
                                <div className="min-w-0">
                                  <Button
                                    className="h-auto justify-start p-0 text-left text-xs font-medium whitespace-normal"
                                    onClick={() => onSelectRelated?.(rel)}
                                    type="button"
                                    variant="link"
                                  >
                                    {rel.title}
                                  </Button>
                                  <p className="text-[11px] text-muted-foreground">
                                    {[rel.journal, rel.publishedAt?.slice(0, 4)].filter(Boolean).join(' · ')}
                                  </p>
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </CollapsiblePanel>
                    </div>
                  </Collapsible>
                ) : null}
              </div>
            </ScrollArea>

            {/* Quiet Clinical Action Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/20 px-6 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  data-testid="reader-retain-btn"
                  disabled={retainMutation.isPending || article.isRetained}
                  onClick={() => retainMutation.mutate()}
                  size="sm"
                  type="button"
                  variant={article.isRetained ? 'secondary' : 'default'}
                >
                  {article.isRetained ? (
                    <BookmarkCheckIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                  ) : (
                    <BookmarkPlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                  )}
                  {article.isRetained
                    ? (zh ? '已入库' : 'In Library')
                    : (zh ? '收藏到文献库' : 'Save to Library')}
                </Button>

                {onCreateEvidence ? (
                  <Button
                    onClick={() => {
                      onCreateEvidence(article)
                      onOpenChange(false)
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <FilePlus2Icon aria-hidden="true" className="mr-1.5 size-3.5" />
                    {zh ? '存为 PICO 证据卡' : 'PICO Card'}
                  </Button>
                ) : null}

                {onStartProject ? (
                  <Button
                    onClick={() => {
                      onStartProject(article)
                      onOpenChange(false)
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <FlaskConicalIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                    {zh ? '发起课题' : 'Start Study'}
                  </Button>
                ) : null}
              </div>

              <div className="flex items-center gap-1.5">
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button data-testid="reader-copy-citation-btn" size="sm" type="button" variant="ghost" />
                    }
                  >
                    {copiedFormat ? (
                      <CheckIcon aria-hidden="true" className="mr-1 size-3.5 text-success" />
                    ) : (
                      <ClipboardCopyIcon aria-hidden="true" className="mr-1 size-3.5" />
                    )}
                    {copiedFormat ? (zh ? '已复制' : 'Copied') : (zh ? '复制引文' : 'Cite')}
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => void handleCopyCitation('gbt7714')}>
                      GB/T 7714（中文标准）
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void handleCopyCitation('vancouver')}>
                      Vancouver（医学期刊）
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void handleCopyCitation('bibtex')}>
                      BibTeX（LaTeX / Zotero）
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>

                {article.url ? (
                  <a
                    className="inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                    href={article.url}
                    rel="noreferrer"
                    target="_blank"
                  >
                    <span>{zh ? '原文' : 'Source'}</span>
                    <ExternalLinkIcon aria-hidden="true" className="size-3" />
                  </a>
                ) : null}
              </div>
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}
