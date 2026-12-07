import type {
  ResearchActorFeedItem,
  RetrievalSearchHit,
} from '@clinmesh/contracts/retrieval'
import type { GuidelineSearchItem, UnifiedResearchSearchResult } from '@clinmesh/contracts/research'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent } from '@clinmesh/ui/components/card'
import { Separator } from '@clinmesh/ui/components/separator'
import {
  AlertTriangleIcon,
  BookOpenIcon,
  BookmarkCheckIcon,
  BookmarkPlusIcon,
  FileTextIcon,
  NewspaperIcon,
  PlusIcon,
  RefreshCwIcon,
  RssIcon,
  SparklesIcon,
} from 'lucide-react'
import type { ReaderArticle } from './article-reader-sheet.tsx'
import type { ResearchLocale } from './source-config-sheet.tsx'

export interface RadarTodayTabProps {
  readonly locale: ResearchLocale
  readonly feedItems: readonly ResearchActorFeedItem[]
  readonly searchHits: readonly RetrievalSearchHit[] | null
  readonly legacySearchResult: UnifiedResearchSearchResult | null
  readonly detectedInput: { readonly kind: string; readonly value: string } | null
  readonly searchQueryText: string
  readonly isSearching: boolean
  readonly isSyncing: boolean
  readonly isGeneratingDigest: boolean
  readonly syncSummary: string | null
  readonly onSyncNow: () => void
  readonly onGenerateDigest: () => void
  readonly onOpenReader: (article: ReaderArticle) => void
  readonly onQuickSubscribeJournal: (name: string, issn: string) => void
  readonly onQuickSubscribeRss: (url: string) => void
  readonly onClearSearch: () => void
  readonly onRetainHit: (hit: RetrievalSearchHit) => void
}

const PRESET_JOURNALS: readonly { readonly name: string; readonly issn: string; readonly tagZh: string }[] = [
  { name: 'NEJM', issn: '0028-4793', tagZh: '综合临床' },
  { name: 'The Lancet', issn: '0140-6736', tagZh: '综合临床' },
  { name: 'Nature Medicine', issn: '1078-8956', tagZh: '转化医学' },
  { name: 'JAMA', issn: '0098-7484', tagZh: '综合临床' },
]

function feedItemToReader(entry: ResearchActorFeedItem): ReaderArticle {
  const item = entry.item
  return {
    id: item?.id ?? entry.itemId,
    title: item?.title ?? entry.itemId,
    englishTitle: item?.englishTitle,
    takeaway: item?.takeaway,
    keyMetrics: item?.keyMetrics,
    abstract: item?.abstract ?? entry.matchReason,
    authors: item?.authors ?? [],
    journal: item?.journal,
    publishedAt: item?.publishedAt ?? entry.createdAt,
    url: item?.url,
    jurisdiction: item?.jurisdiction,
    retractionStatus: item?.retractionStatus,
    isPreprint: item?.isPreprint,
    isRetained: item?.retention === 'retained',
    identifiers: item?.identifiers,
    fullTextSections: item?.fullTextSections,
    licenseLabel: item?.rights.license,
    isRetrievalItem: true,
  }
}

function searchHitToReader(hit: RetrievalSearchHit): ReaderArticle {
  return {
    id: hit.itemId,
    title: hit.title,
    takeaway: hit.takeaway,
    keyMetrics: hit.keyMetrics,
    abstract: hit.snippet,
    authors: [],
    journal: hit.journal ?? hit.sourceName,
    publishedAt: hit.publishedAt,
    url: hit.url,
    jurisdiction: hit.jurisdiction,
    retractionStatus: hit.retractionStatus,
    isPreprint: hit.isPreprint,
    isRetained: hit.retention === 'retained',
    identifiers: hit.identifiers,
    licenseLabel: hit.rights.license,
    isRetrievalItem: true,
  }
}

function guidelineToReader(g: GuidelineSearchItem): ReaderArticle {
  return {
    id: g.id,
    title: g.title,
    abstract: g.text,
    authors: [g.publisher],
    journal: `${g.publisher} (${g.version})`,
    url: g.url,
    jurisdiction: 'CN / 官方离线指南',
    isRetained: true,
    fullTextSections: [{ heading: g.title, locator: g.locator, text: g.text }],
    isRetrievalItem: false,
  }
}

export function RadarTodayTab({
  locale,
  feedItems,
  searchHits,
  legacySearchResult,
  detectedInput,
  searchQueryText,
  isSearching,
  isSyncing,
  isGeneratingDigest,
  syncSummary,
  onSyncNow,
  onGenerateDigest,
  onOpenReader,
  onQuickSubscribeJournal,
  onQuickSubscribeRss,
  onClearSearch,
  onRetainHit,
}: RadarTodayTabProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const hasActiveSearch = searchHits !== null || legacySearchResult !== null

  const leadFeed = !hasActiveSearch && feedItems.length > 0 ? feedItems[0] : undefined
  const restFeed = !hasActiveSearch && feedItems.length > 1 ? feedItems.slice(1) : []

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 pb-8" data-testid="radar-today-tab">
      {/* Smart RSS URL quick-subscribe banner */}
      {detectedInput?.kind === 'rss-url' ? (
        <Alert>
          <RssIcon className="size-4" />
          <AlertTitle>{zh ? '识别到医学期刊 / 学会 RSS 链接' : 'RSS / Atom Feed Detected'}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="truncate font-mono text-xs">{detectedInput.value}</span>
            <Button onClick={() => onQuickSubscribeRss(detectedInput.value)} size="xs" type="button">
              <PlusIcon aria-hidden="true" className="mr-1 size-3" />
              {zh ? '一键订阅此源' : 'Subscribe Now'}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {syncSummary ? (
        <Alert data-testid="radar-sync-summary">
          <SparklesIcon className="size-4" />
          <AlertTitle>{zh ? '更新完成' : 'Synced'}</AlertTitle>
          <AlertDescription>{syncSummary}</AlertDescription>
        </Alert>
      ) : null}

      {/* Active Search Results View (Nature editorial scannable list) */}
      {hasActiveSearch ? (
        <div className="space-y-5" data-testid="research-search-results">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
            <div>
              <h3 className="font-serif text-lg font-semibold text-foreground">
                {zh ? `检索结果：「${searchQueryText}」` : `Search results: "${searchQueryText}"`}
              </h3>
              <p className="text-xs text-muted-foreground">
                {zh
                  ? `已综合本地指南库、个人文献库与已启用的公开医学数据库，点击标题即可阅读要点。`
                  : 'Combined results across local guidelines, your library, and enabled medical databases.'}
              </p>
            </div>
            <Button onClick={onClearSearch} size="xs" type="button" variant="ghost">
              {zh ? '返回今日前沿' : 'Back to Today'}
            </Button>
          </div>

          {isSearching ? (
            <p className="py-8 text-center text-sm text-muted-foreground">{zh ? '正在并行检索医学文献与指南…' : 'Searching medical databases...'}</p>
          ) : (
            <div className="space-y-6">
              {/* Legacy offline guidelines highlight if returned by unified search */}
              {legacySearchResult && legacySearchResult.guidelines.length > 0 ? (
                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                    <BookOpenIcon aria-hidden="true" className="size-3.5 text-primary" />
                    <span>{zh ? `权威临床指南（${legacySearchResult.guidelines.length}）` : `Clinical Guidelines (${legacySearchResult.guidelines.length})`}</span>
                  </div>
                  <div className="grid gap-4 md:grid-cols-2">
                    {legacySearchResult.guidelines.map(g => (
                      <Card className="transition-colors hover:border-primary/40" key={`${g.id}-${g.locator}`}>
                        <CardContent className="space-y-2 p-4">
                          <div className="flex items-center gap-2 text-xs text-muted-foreground">
                            <Badge variant="default">{zh ? '指南' : 'Guideline'}</Badge>
                            <span>{g.publisher}</span>
                            <span>· {g.version}</span>
                          </div>
                          <Button
                            className="h-auto justify-start p-0 text-left font-serif text-base font-semibold text-foreground whitespace-normal hover:text-primary"
                            onClick={() => onOpenReader(guidelineToReader(g))}
                            type="button"
                            variant="link"
                          >
                            {g.title}
                          </Button>
                          <p className="line-clamp-3 text-xs leading-relaxed text-muted-foreground">{g.text}</p>
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* New Retrieval Engine Fused Hits */}
              {searchHits && searchHits.length > 0 ? (
                <div className="grid gap-5 md:grid-cols-2">
                  {searchHits.map(hit => (
                    <article className="flex flex-col justify-between gap-3 border-b pb-4" key={hit.itemId}>
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="font-semibold text-primary">{hit.journal || hit.sourceName}</span>
                          {hit.publishedAt ? <span>· {hit.publishedAt.slice(0, 10)}</span> : null}
                          {hit.kind === 'guideline' ? <Badge variant="default">{zh ? '指南' : 'Guideline'}</Badge> : null}
                          {hit.kind === 'drug-label' ? <Badge variant="outline">{hit.jurisdiction}</Badge> : null}
                          {hit.isPreprint ? <Badge variant="secondary">{zh ? '预印本' : 'Preprint'}</Badge> : null}
                          {hit.retractionStatus === 'retracted' ? (
                            <Badge variant="destructive">{zh ? '已撤稿' : 'Retracted'}</Badge>
                          ) : null}
                        </div>

                        <Button
                          className="h-auto justify-start p-0 text-left font-serif text-base leading-snug font-semibold text-foreground whitespace-normal hover:text-primary"
                          onClick={() => onOpenReader(searchHitToReader(hit))}
                          type="button"
                          variant="link"
                        >
                          {hit.title}
                        </Button>

                        <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {hit.takeaway || hit.snippet}
                        </p>
                      </div>

                      <div className="flex items-center justify-between pt-1">
                        <Button
                          onClick={() => onOpenReader(searchHitToReader(hit))}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          {zh ? '阅读要点' : 'Read'}
                        </Button>
                        <Button
                          disabled={hit.retention === 'retained'}
                          onClick={() => onRetainHit(hit)}
                          size="xs"
                          type="button"
                          variant={hit.retention === 'retained' ? 'secondary' : 'outline'}
                        >
                          {hit.retention === 'retained' ? (
                            <BookmarkCheckIcon aria-hidden="true" className="mr-1 size-3" />
                          ) : (
                            <BookmarkPlusIcon aria-hidden="true" className="mr-1 size-3" />
                          )}
                          {hit.retention === 'retained' ? (zh ? '已收藏' : 'Saved') : (zh ? '收藏' : 'Save')}
                        </Button>
                      </div>
                    </article>
                  ))}
                </div>
              ) : null}

              {/* Legacy external paper results when retrieval search wasn't mocked in legacy tests */}
              {legacySearchResult && legacySearchResult.externalPapers.length > 0 && (!searchHits || searchHits.length === 0) ? (
                <div className="grid gap-5 md:grid-cols-2">
                  {legacySearchResult.externalPapers.map((p, idx) => (
                    <article className="space-y-1.5 border-b pb-4" key={p.doi ?? p.pmid ?? `${p.title}-${idx}`}>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <span className="font-semibold text-primary">{p.journal ?? p.sourceKind}</span>
                        {p.publishedDate ? <span>· {p.publishedDate}</span> : null}
                        {p.isPreprint ? <Badge variant="secondary">{zh ? '预印本' : 'Preprint'}</Badge> : null}
                        {p.retractionStatus === 'retracted' ? (
                          <Badge variant="destructive">{zh ? '已撤稿' : 'Retracted'}</Badge>
                        ) : null}
                      </div>
                      <Button
                        className="h-auto justify-start p-0 text-left font-serif text-base leading-snug font-semibold text-foreground whitespace-normal hover:text-primary"
                        onClick={() => onOpenReader({
                          id: p.savedPaperId ?? p.doi ?? p.title,
                          title: p.title,
                          abstract: p.abstract,
                          authors: p.authors,
                          journal: p.journal ?? undefined,
                          publishedAt: p.publishedDate ?? undefined,
                          url: p.url ?? undefined,
                          retractionStatus: p.retractionStatus,
                          isPreprint: p.isPreprint,
                          identifiers: {
                            doi: p.doi ?? undefined,
                            pmid: p.pmid ?? undefined,
                            pmcid: p.pmcid ?? undefined,
                            nctId: p.nctId ?? undefined,
                          },
                          isRetrievalItem: false,
                        })}
                        type="button"
                        variant="link"
                      >
                        {p.title}
                      </Button>
                      <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{p.abstract}</p>
                    </article>
                  ))}
                </div>
              ) : null}
            </div>
          )}
        </div>
      ) : (
        /* Nature Medicine Front-Page Briefing View */
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
            <div className="flex items-center gap-2 text-xs font-semibold tracking-wider text-muted-foreground uppercase">
              <NewspaperIcon aria-hidden="true" className="size-3.5 text-primary" />
              <span>{zh ? '今日医学前沿精选' : 'Today’s Clinical Front Page'}</span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                data-testid="radar-sync-now-btn"
                disabled={isSyncing}
                onClick={onSyncNow}
                size="xs"
                type="button"
                variant="outline"
              >
                <RefreshCwIcon aria-hidden="true" className={`mr-1 size-3 ${isSyncing ? 'animate-spin' : ''}`} />
                {zh ? '更新前沿' : 'Sync'}
              </Button>
              <Button
                data-testid="radar-generate-digest-btn"
                disabled={isGeneratingDigest}
                onClick={onGenerateDigest}
                size="xs"
                type="button"
                variant="secondary"
              >
                <FileTextIcon aria-hidden="true" className="mr-1 size-3" />
                {zh ? '生成今日简报' : 'Daily Briefing'}
              </Button>
            </div>
          </div>

          {leadFeed ? (
            <>
              {/* Lead Spotlight Story (Nature Variant B Signature) */}
              <section className="space-y-4 border-b pb-6" data-testid="nature-lead-spotlight">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="default">{zh ? '头版精选' : 'Lead Story'}</Badge>
                  {leadFeed.item?.journal ? (
                    <span className="font-semibold text-primary">{leadFeed.item.journal}</span>
                  ) : null}
                  {leadFeed.item?.publishedAt ? <span>· {leadFeed.item.publishedAt.slice(0, 10)}</span> : null}
                  {leadFeed.item?.retractionStatus === 'retracted' ? (
                    <Badge variant="destructive">
                      <AlertTriangleIcon aria-hidden="true" className="mr-1 size-3" />
                      {zh ? '已撤稿' : 'Retracted'}
                    </Badge>
                  ) : null}
                  {leadFeed.item?.isPreprint ? <Badge variant="secondary">{zh ? '预印本' : 'Preprint'}</Badge> : null}
                </div>

                <div className="grid gap-5 lg:grid-cols-12">
                  <div className="space-y-3 lg:col-span-8">
                    <Button
                      className="h-auto justify-start p-0 text-left font-serif text-2xl leading-tight font-semibold tracking-tight text-foreground whitespace-normal hover:text-primary"
                      onClick={() => onOpenReader(feedItemToReader(leadFeed))}
                      type="button"
                      variant="link"
                    >
                      {leadFeed.item?.title ?? leadFeed.itemId}
                    </Button>
                    <p className="text-sm leading-relaxed text-foreground/85">
                      {leadFeed.item?.takeaway || leadFeed.item?.abstract.slice(0, 260) || leadFeed.matchReason}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button onClick={() => onOpenReader(feedItemToReader(leadFeed))} size="sm" type="button">
                        {zh ? '阅读临床要点' : 'Read Brief'}
                      </Button>
                      <span className="text-xs text-muted-foreground">{leadFeed.matchReason}</span>
                    </div>
                  </div>

                  {leadFeed.item?.keyMetrics && leadFeed.item.keyMetrics.length > 0 ? (
                    <div className="flex flex-col justify-center gap-2.5 lg:col-span-4 lg:border-l lg:pl-5">
                      {leadFeed.item.keyMetrics.slice(0, 3).map((metric, idx) => (
                        <div className="rounded-md border bg-muted/30 px-3.5 py-2.5" key={`${metric.label}-${idx}`}>
                          <p className="font-serif text-xl font-semibold text-foreground">{metric.value}</p>
                          <p className="text-xs text-muted-foreground">{metric.label}</p>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              </section>

              {/* 2-Column Editorial Hairline Briefing Grid */}
              {restFeed.length > 0 ? (
                <section className="grid gap-x-8 gap-y-5 md:grid-cols-2" data-testid="nature-briefing-grid">
                  {restFeed.map(entry => (
                    <article className="flex flex-col justify-between gap-2.5 border-b pb-4" key={entry.id}>
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="font-semibold text-primary">{entry.item?.journal ?? (zh ? '医学前沿' : 'Briefing')}</span>
                          {entry.item?.publishedAt ? <span>· {entry.item.publishedAt.slice(0, 10)}</span> : null}
                          {entry.item?.isPreprint ? <Badge variant="secondary">{zh ? '预印本' : 'Preprint'}</Badge> : null}
                          {entry.item?.retractionStatus === 'retracted' ? (
                            <Badge variant="destructive">{zh ? '已撤稿' : 'Retracted'}</Badge>
                          ) : null}
                        </div>
                        <Button
                          className="h-auto justify-start p-0 text-left font-serif text-base leading-snug font-semibold text-foreground whitespace-normal hover:text-primary"
                          onClick={() => onOpenReader(feedItemToReader(entry))}
                          type="button"
                          variant="link"
                        >
                          {entry.item?.title ?? entry.itemId}
                        </Button>
                        <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {entry.item?.takeaway || entry.item?.abstract || entry.matchReason}
                        </p>
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                        <span className="truncate">{entry.matchReason}</span>
                        <Button
                          onClick={() => onOpenReader(feedItemToReader(entry))}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          {zh ? '阅读' : 'Open'}
                        </Button>
                      </div>
                    </article>
                  ))}
                </section>
              ) : null}
            </>
          ) : (
            /* Clean First-Run Nature Onboarding */
            <div className="flex flex-col items-center gap-5 rounded-xl border border-dashed bg-muted/20 px-6 py-10 text-center">
              <div className="space-y-1.5">
                <h3 className="font-serif text-xl font-semibold text-foreground">
                  {zh ? '打造您的专属临床前沿早报' : 'Build Your Personal Clinical Briefing'}
                </h3>
                <p className="mx-auto max-w-lg text-sm text-muted-foreground">
                  {zh
                    ? '点选常读的顶级医学期刊，或在上方搜索框直接输入疾病关键词、DOI、PMID 或粘贴 RSS 链接，系统将按您的节奏自动推送最新循证进展。'
                    : 'Follow top medical journals below or search by disease, DOI, PMID, or RSS URL above.'}
                </p>
              </div>
              <Separator className="max-w-md" />
              <div className="flex flex-wrap justify-center gap-2.5">
                {PRESET_JOURNALS.map(j => (
                  <Button
                    key={j.issn}
                    onClick={() => onQuickSubscribeJournal(j.name, j.issn)}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <PlusIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                    <span>{j.name}</span>
                    <span className="ml-1.5 text-xs text-muted-foreground">{j.tagZh}</span>
                  </Button>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
