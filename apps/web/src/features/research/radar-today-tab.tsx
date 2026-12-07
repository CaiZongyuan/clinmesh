import type {
  ResearchActorFeedItem,
  ResearchDigest,
  ResearchSubscription,
  RetrievalSearchHit,
} from '@clinmesh/contracts/retrieval'
import type { GuidelineSearchItem, UnifiedResearchSearchResult } from '@clinmesh/contracts/research'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent } from '@clinmesh/ui/components/card'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { Separator } from '@clinmesh/ui/components/separator'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
import {
  AlertTriangleIcon,
  BookOpenIcon,
  BookmarkCheckIcon,
  BookmarkPlusIcon,
  CheckIcon,
  FileTextIcon,
  FlaskConicalIcon,
  NewspaperIcon,
  PlusIcon,
  RefreshCwIcon,
  RssIcon,
  SparklesIcon,
  StarIcon,
} from 'lucide-react'
import { useState } from 'react'
import type { ReaderArticle } from './article-reader-sheet.tsx'
import {
  formatJurisdictionLabel,
  formatSourceKindLabel,
  SPECIALTY_JOURNAL_PRESETS,
  type ResearchLocale,
} from './types.ts'

export interface RadarTodayTabProps {
  readonly locale: ResearchLocale
  readonly advancedMode?: boolean | undefined
  readonly feedItems: readonly ResearchActorFeedItem[]
  readonly starterGuidelines?: readonly GuidelineSearchItem[] | undefined
  readonly subscriptions?: readonly ResearchSubscription[] | undefined
  readonly digests?: readonly ResearchDigest[] | undefined
  readonly searchHits: readonly RetrievalSearchHit[] | null
  readonly legacySearchResult: UnifiedResearchSearchResult | null
  readonly detectedInput: { readonly kind: string; readonly value: string } | null
  readonly searchQueryText: string
  readonly isSearching: boolean
  readonly isSyncing: boolean
  readonly isGeneratingDigest: boolean
  readonly isBootstrapping?: boolean | undefined
  readonly syncSummary: string | null
  readonly syncError?: string | null | undefined
  readonly onSyncNow: () => void
  readonly onGenerateDigest: () => void
  readonly onBootstrapDefaults?: (() => void) | undefined
  readonly onOpenReader: (article: ReaderArticle) => void
  readonly onUpdateFeedItem?: ((feedItemId: string, patch: { status?: 'read' | 'unread' | 'dismissed'; starred?: boolean }) => void) | undefined
  readonly onQuickSubscribeJournal: (name: string, issn: string) => void
  readonly onQuickSubscribeRss: (url: string) => void
  readonly onStartProjectFromArticle?: ((article: ReaderArticle) => void) | undefined
  readonly onManageSubscriptions?: (() => void) | undefined
  readonly onClearSearch: () => void
  readonly onRetainHit: (hit: RetrievalSearchHit) => void
}

type SpecialtyFilter = 'all' | 'cardio' | 'endo-renal' | 'neuro' | 'ai-med'

const SPECIALTY_CHIPS: readonly { readonly id: SpecialtyFilter; readonly labelZh: string; readonly labelEn: string; readonly matchPattern?: RegExp }[] = [
  { id: 'all', labelZh: '全部专科', labelEn: 'All Specialties' },
  { id: 'cardio', labelZh: '心血管', labelEn: 'Cardiology', matchPattern: /心|冠|pci|heart|cardio|hypertension|高血压|循环/i },
  { id: 'endo-renal', labelZh: '内分泌 · 肾病', labelEn: 'Endo & Renal', matchPattern: /糖|肾|ckd|sglt2|egfr|hba1c|diabetes|kidney|nephro|代谢/i },
  { id: 'neuro', labelZh: '脑卒中 · 神内', labelEn: 'Neurology', matchPattern: /卒中|脑|stroke|neuro|取栓/i },
  { id: 'ai-med', labelZh: '医学 AI', labelEn: 'Medical AI', matchPattern: /ai|智能|agent|模型|llm|multimodal/i },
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
    guidelineId: g.id,
    title: g.title,
    abstract: g.text,
    authors: [g.publisher],
    journal: `${g.publisher} (${g.version})`,
    url: g.url,
    jurisdiction: 'CN',
    isRetained: true,
    fullTextSections: [{ heading: g.title, locator: g.locator, text: g.text }],
    isRetrievalItem: false,
  }
}

export function RadarTodayTab({
  locale,
  advancedMode = false,
  feedItems,
  starterGuidelines = [],
  subscriptions = [],
  digests = [],
  searchHits,
  legacySearchResult,
  detectedInput,
  searchQueryText,
  isSearching,
  isSyncing,
  isGeneratingDigest,
  isBootstrapping = false,
  syncSummary,
  syncError = null,
  onSyncNow,
  onGenerateDigest,
  onBootstrapDefaults,
  onOpenReader,
  onUpdateFeedItem,
  onQuickSubscribeJournal,
  onQuickSubscribeRss,
  onStartProjectFromArticle,
  onManageSubscriptions,
  onClearSearch,
  onRetainHit,
}: RadarTodayTabProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [specialty, setSpecialty] = useState<SpecialtyFilter>('all')
  const [activeDigest, setActiveDigest] = useState<ResearchDigest | null>(null)
  const hasActiveSearch = searchHits !== null || legacySearchResult !== null

  const activeChip = SPECIALTY_CHIPS.find(c => c.id === specialty)
  const filteredFeed = activeChip?.matchPattern
    ? feedItems.filter((entry) => {
        const hay = `${entry.item?.title ?? ''} ${entry.item?.takeaway ?? ''} ${entry.item?.abstract ?? ''} ${entry.item?.journal ?? ''} ${entry.matchReason}`
        return activeChip.matchPattern!.test(hay)
      })
    : feedItems

  const leadFeed = !hasActiveSearch && filteredFeed.length > 0 ? filteredFeed[0] : undefined
  const restFeed = !hasActiveSearch && filteredFeed.length > 1 ? filteredFeed.slice(1) : []

  return (
    <div className="flex w-full flex-col gap-5 pb-8" data-testid="radar-today-tab">
      {/* Smart RSS URL quick-subscribe banner */}
      {detectedInput?.kind === 'rss-url' ? (
        <Alert>
          <RssIcon className="size-4" />
          <AlertTitle>{zh ? '识别到医学期刊 / 学会订阅链接' : 'RSS / Atom Feed Detected'}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="truncate font-mono text-xs">{detectedInput.value}</span>
            <Button onClick={() => onQuickSubscribeRss(detectedInput.value)} size="xs" type="button">
              <PlusIcon aria-hidden="true" className="mr-1 size-3" />
              {zh ? '一键订阅此源' : 'Subscribe Now'}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {syncError ? (
        <Alert data-testid="radar-sync-error" variant="destructive">
          <AlertTriangleIcon className="size-4" />
          <AlertTitle>{zh ? '前沿雷达操作未完成' : 'Action failed'}</AlertTitle>
          <AlertDescription>{syncError}</AlertDescription>
        </Alert>
      ) : null}

      {syncSummary ? (
        <Alert data-testid="radar-sync-summary">
          <SparklesIcon className="size-4" />
          <AlertTitle>{zh ? '前沿同步已更新' : 'Updated'}</AlertTitle>
          <AlertDescription>{syncSummary}</AlertDescription>
        </Alert>
      ) : null}

      {/* Active Search Results View */}
      {hasActiveSearch ? (
        <div className="space-y-5" data-testid="research-search-results">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
            <div>
              <h2 className="font-serif text-lg font-semibold text-foreground">
                {zh ? `检索结果：「${searchQueryText}」` : `Search results: "${searchQueryText}"`}
              </h2>
              <p className="text-xs text-muted-foreground">
                {zh
                  ? '已融合本院离线指南库、个人文献库与免费官方医学数据库，点击标题进入沉浸精读。'
                  : 'Combined results across local guidelines, your library, and enabled medical databases.'}
              </p>
            </div>
            <Button onClick={onClearSearch} size="xs" type="button" variant="ghost">
              {zh ? '返回今日前沿' : 'Back to Today'}
            </Button>
          </div>

          {isSearching ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {zh ? '正在检索权威指南与医学数据库…' : 'Searching medical databases and local guidelines…'}
            </p>
          ) : (
            <>
              {legacySearchResult && legacySearchResult.guidelines.length > 0 ? (
                <section className="space-y-2.5">
                  <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                    <BookOpenIcon aria-hidden="true" className="size-3.5 text-info" />
                    <span>{zh ? `本院离线权威指南（${legacySearchResult.guidelines.length} 条）` : `Offline Clinical Guidelines (${legacySearchResult.guidelines.length})`}</span>
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    {legacySearchResult.guidelines.slice(0, 6).map(g => (
                      <Card className="transition-colors hover:border-info/40" key={g.id}>
                        <CardContent className="space-y-2 p-4">
                          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                            <span className="truncate font-medium text-foreground">{g.publisher}</span>
                            <div className="flex items-center gap-1.5">
                              <Badge variant="secondary">{zh ? '指南' : 'Guideline'}</Badge>
                              <Badge variant="outline">{g.version}</Badge>
                            </div>
                          </div>
                          <Button
                            className="h-auto justify-start p-0 text-left font-serif text-sm font-semibold text-foreground whitespace-normal hover:text-info"
                            onClick={() => onOpenReader(guidelineToReader(g))}
                            type="button"
                            variant="link"
                          >
                            {g.title}
                          </Button>
                          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{g.text}</p>
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                </section>
              ) : null}

              {searchHits && searchHits.length > 0 ? (
                <section className="space-y-2.5">
                  <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                    <NewspaperIcon aria-hidden="true" className="size-3.5 text-info" />
                    <span>{zh ? `医学文献与临床证据（${searchHits.length} 篇）` : `Medical Literature & Evidence (${searchHits.length})`}</span>
                  </div>
                  <div className="divide-y divide-border rounded-lg border border-border bg-card">
                    {searchHits.map(hit => (
                      <article className="space-y-2 p-4 transition-colors hover:bg-muted/25" key={hit.itemId}>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span className="font-semibold text-info">{hit.journal ?? hit.sourceName}</span>
                          {hit.publishedAt ? <span className="tabular-nums">· {hit.publishedAt.slice(0, 10)}</span> : null}
                          <Badge variant="outline">{formatJurisdictionLabel(hit.jurisdiction, zh)}</Badge>
                          {hit.retractionStatus === 'retracted' ? (
                            <Badge variant="destructive">
                              <AlertTriangleIcon aria-hidden="true" className="mr-1 size-3" />
                              {zh ? '已撤稿' : 'Retracted'}
                            </Badge>
                          ) : null}
                          {hit.isPreprint ? <Badge variant="secondary">{zh ? '预印本' : 'Preprint'}</Badge> : null}
                        </div>

                        <Button
                          className="h-auto justify-start p-0 text-left font-serif text-base leading-snug font-semibold text-foreground whitespace-normal hover:text-info"
                          onClick={() => onOpenReader(searchHitToReader(hit))}
                          type="button"
                          variant="link"
                        >
                          {hit.title}
                        </Button>

                        <p className="line-clamp-2 text-sm leading-relaxed text-muted-foreground">
                          {hit.takeaway || hit.snippet}
                        </p>

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {hit.keyMetrics.slice(0, 3).map((m, i) => (
                              <Badge className="tabular-nums" key={`${m.label}-${i}`} variant="secondary">
                                {m.value} · {m.label}
                              </Badge>
                            ))}
                            {advancedMode && hit.identifiers.doi ? (
                              <span className="font-mono text-[11px] text-muted-foreground">DOI: {hit.identifiers.doi}</span>
                            ) : null}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button onClick={() => onOpenReader(searchHitToReader(hit))} size="xs" type="button" variant="ghost">
                              {zh ? '精读' : 'Read'}
                            </Button>
                            <Button
                              disabled={hit.retention === 'retained'}
                              onClick={() => onRetainHit(hit)}
                              size="xs"
                              type="button"
                              variant={hit.retention === 'retained' ? 'secondary' : 'outline'}
                            >
                              {hit.retention === 'retained' ? (
                                <>
                                  <BookmarkCheckIcon aria-hidden="true" className="mr-1 size-3" />
                                  {zh ? '已收藏' : 'Saved'}
                                </>
                              ) : (
                                <>
                                  <BookmarkPlusIcon aria-hidden="true" className="mr-1 size-3" />
                                  {zh ? '收藏' : 'Save'}
                                </>
                              )}
                            </Button>
                          </div>
                        </div>
                      </article>
                    ))}
                  </div>
                </section>
              ) : legacySearchResult && legacySearchResult.externalPapers.length > 0 ? (
                <section className="divide-y divide-border rounded-lg border border-border bg-card">
                  {legacySearchResult.externalPapers.map((p, idx) => (
                    <article className="space-y-1.5 p-4" key={`${p.doi ?? p.pmid ?? idx}`}>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span className="font-semibold text-info">{p.journal || formatSourceKindLabel(p.sourceKind, zh)}</span>
                        {p.publishedDate ? <span className="tabular-nums">· {p.publishedDate}</span> : null}
                        {p.isPreprint ? <Badge variant="secondary">{zh ? '预印本' : 'Preprint'}</Badge> : null}
                        {p.retractionStatus === 'retracted' ? (
                          <Badge variant="destructive">{zh ? '已撤稿' : 'Retracted'}</Badge>
                        ) : null}
                      </div>
                      <Button
                        className="h-auto justify-start p-0 text-left font-serif text-base font-semibold text-foreground whitespace-normal hover:text-info"
                        onClick={() => onOpenReader({
                          id: p.doi ?? p.pmid ?? `ext-${idx}`,
                          title: p.title,
                          abstract: p.abstract,
                          authors: p.authors,
                          journal: p.journal ?? undefined,
                          publishedAt: p.publishedDate ?? undefined,
                          url: p.url ?? undefined,
                          identifiers: { doi: p.doi ?? undefined, pmid: p.pmid ?? undefined, pmcid: p.pmcid ?? undefined },
                          isRetrievalItem: false,
                        })}
                        type="button"
                        variant="link"
                      >
                        {p.title}
                      </Button>
                      <p className="line-clamp-2 text-sm text-muted-foreground">{p.abstract}</p>
                    </article>
                  ))}
                </section>
              ) : (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  {zh ? '未命中相关文献或指南，可尝试换用中文疾病名或英文简称重新检索。' : 'No matching medical articles or guidelines found.'}
                </p>
              )}
            </>
          )}
        </div>
      ) : (
        /* Magpie × Nature Medicine Editorial Front Page */
        <div className="space-y-5">
          {/* Specialty Chips + Quiet Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={zh ? '按专科筛选前沿' : 'Filter by specialty'}>
              {SPECIALTY_CHIPS.map(chip => (
                <Button
                  className="h-7 rounded-full px-3 text-xs"
                  key={chip.id}
                  onClick={() => setSpecialty(chip.id)}
                  size="xs"
                  type="button"
                  variant={specialty === chip.id ? 'default' : 'outline'}
                >
                  {zh ? chip.labelZh : chip.labelEn}
                </Button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <Button
                data-testid="radar-sync-now-button"
                disabled={isSyncing}
                onClick={onSyncNow}
                size="xs"
                type="button"
                variant="outline"
              >
                <RefreshCwIcon aria-hidden="true" className={`mr-1.5 size-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                {isSyncing ? (zh ? '同步中…' : 'Syncing...') : (zh ? '同步前沿' : 'Sync Feed')}
              </Button>
              <Button
                data-testid="radar-generate-digest-button"
                disabled={isGeneratingDigest}
                onClick={onGenerateDigest}
                size="xs"
                type="button"
                variant="outline"
              >
                <FileTextIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                {isGeneratingDigest ? (zh ? '生成中…' : 'Generating...') : (zh ? '生成今日早报' : 'Daily Briefing')}
              </Button>
            </div>
          </div>

          {/* Main 2-Column Editorial Layout: Left Frontpage + Right Briefings & Following */}
          <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_292px] lg:items-start">
            <div className="min-w-0 space-y-5">
              {leadFeed ? (
                <>
                  {/* Spotlight Feature Story (Magpie 1px divided quantitative panel) */}
                  <article
                    className="grid overflow-hidden rounded-lg border border-border bg-card md:grid-cols-[minmax(0,1fr)_224px]"
                    data-testid="nature-lead-spotlight"
                  >
                    <div className="flex min-w-0 flex-col justify-between gap-4 p-5">
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <Badge variant="secondary">{zh ? '今日焦点' : 'Featured'}</Badge>
                          <span className="font-semibold text-info">
                            {leadFeed.item?.journal ?? formatSourceKindLabel(leadFeed.item?.providerId, zh)}
                          </span>
                          {leadFeed.item?.publishedAt ? (
                            <span className="tabular-nums">· {leadFeed.item.publishedAt.slice(0, 10)}</span>
                          ) : null}
                        </div>

                        <Button
                          className="h-auto justify-start p-0 text-left font-serif text-xl leading-snug font-semibold tracking-tight text-foreground whitespace-normal hover:text-info"
                          onClick={() => onOpenReader(feedItemToReader(leadFeed))}
                          type="button"
                          variant="link"
                        >
                          {leadFeed.item?.title ?? leadFeed.itemId}
                        </Button>

                        {leadFeed.item?.englishTitle && leadFeed.item.englishTitle !== leadFeed.item.title ? (
                          <p className="text-xs italic text-muted-foreground">{leadFeed.item.englishTitle}</p>
                        ) : null}

                        <p className="text-sm leading-relaxed text-foreground/85">
                          {leadFeed.item?.takeaway || leadFeed.item?.abstract || leadFeed.matchReason}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <Button onClick={() => onOpenReader(feedItemToReader(leadFeed))} size="sm" type="button">
                          {zh ? '阅读临床要点' : 'Read Clinical Takeaway'}
                        </Button>
                        {onUpdateFeedItem ? (
                          <Button
                            onClick={() => onUpdateFeedItem(leadFeed.id, { status: leadFeed.status === 'read' ? 'unread' : 'read' })}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            <CheckIcon aria-hidden="true" className="mr-1 size-3.5" />
                            {leadFeed.status === 'read' ? (zh ? '已读' : 'Read') : (zh ? '标为已读' : 'Mark Read')}
                          </Button>
                        ) : null}
                        {onStartProjectFromArticle ? (
                          <Button
                            onClick={() => onStartProjectFromArticle(feedItemToReader(leadFeed))}
                            size="sm"
                            type="button"
                            variant="ghost"
                          >
                            <FlaskConicalIcon aria-hidden="true" className="mr-1 size-3.5" />
                            {zh ? '以此发起课题' : 'Start Study'}
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex flex-col divide-y divide-border border-t border-border bg-muted/20 md:border-t-0 md:border-l">
                      <div className="px-4 py-2 text-[11px] font-medium text-muted-foreground">
                        {zh ? '定量核心指标' : 'Key Metrics'}
                      </div>
                      {leadFeed.item?.keyMetrics && leadFeed.item.keyMetrics.length > 0 ? (
                        leadFeed.item.keyMetrics.slice(0, 3).map((m, i) => (
                          <div className="flex flex-1 flex-col justify-center px-4 py-3" key={`${m.label}-${i}`}>
                            <div className="text-lg font-semibold text-foreground tabular-nums">{m.value}</div>
                            <div className="text-xs text-muted-foreground">{m.label}</div>
                          </div>
                        ))
                      ) : (
                        <div className="flex flex-1 flex-col justify-center gap-1 px-4 py-4">
                          <div className="text-xs font-medium text-foreground">{leadFeed.matchReason}</div>
                          <div className="text-[11px] text-muted-foreground">
                            {zh ? '点击左侧标题进入精读，可一键收藏与提炼 PICO。' : 'Open reader to inspect full abstract and cite.'}
                          </div>
                        </div>
                      )}
                    </div>
                  </article>

                  {/* Clean Editorial Feed List with Inline Actions */}
                  {restFeed.length > 0 ? (
                    <section className="divide-y divide-border rounded-lg border border-border bg-card">
                      {restFeed.map(entry => (
                        <article
                          className={`space-y-2 p-4 transition-colors hover:bg-muted/25 ${entry.status === 'read' ? 'opacity-75' : ''}`}
                          key={entry.id}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-info">
                                {entry.item?.journal ?? formatSourceKindLabel(entry.item?.providerId, zh)}
                              </span>
                              {entry.item?.publishedAt ? (
                                <span className="tabular-nums">· {entry.item.publishedAt.slice(0, 10)}</span>
                              ) : null}
                              {entry.status === 'unread' ? (
                                <Badge variant="secondary">{zh ? '未读' : 'Unread'}</Badge>
                              ) : null}
                            </div>
                            <span className="truncate text-[11px]">{entry.matchReason}</span>
                          </div>

                          <Button
                            className="h-auto justify-start p-0 text-left font-serif text-base leading-snug font-semibold text-foreground whitespace-normal hover:text-info"
                            onClick={() => onOpenReader(feedItemToReader(entry))}
                            type="button"
                            variant="link"
                          >
                            {entry.item?.title ?? entry.itemId}
                          </Button>

                          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                            {entry.item?.takeaway || entry.item?.abstract || entry.matchReason}
                          </p>

                          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {entry.item?.keyMetrics.slice(0, 2).map((m, idx) => (
                                <Badge className="tabular-nums" key={`${m.label}-${idx}`} variant="outline">
                                  {m.value} · {m.label}
                                </Badge>
                              ))}
                            </div>
                            <div className="flex items-center gap-1">
                              {onUpdateFeedItem ? (
                                <>
                                  <Button
                                    onClick={() => onUpdateFeedItem(entry.id, { status: entry.status === 'read' ? 'unread' : 'read' })}
                                    size="xs"
                                    type="button"
                                    variant="ghost"
                                  >
                                    {entry.status === 'read' ? (zh ? '标未读' : 'Unread') : (zh ? '标已读' : 'Mark Read')}
                                  </Button>
                                  <Button
                                    aria-label={zh ? '标星收藏' : 'Star item'}
                                    onClick={() => onUpdateFeedItem(entry.id, { starred: !entry.starred })}
                                    size="xs"
                                    type="button"
                                    variant="ghost"
                                  >
                                    <StarIcon aria-hidden="true" className={`size-3.5 ${entry.starred ? 'fill-warning text-warning' : ''}`} />
                                  </Button>
                                </>
                              ) : null}
                              <Button onClick={() => onOpenReader(feedItemToReader(entry))} size="xs" type="button" variant="outline">
                                {zh ? '精读' : 'Read'}
                              </Button>
                            </div>
                          </div>
                        </article>
                      ))}
                    </section>
                  ) : null}
                </>
              ) : (
                /* Zero-Empty-Desert Starter Experience: Offline Guidelines + Curated Specialty Journals */
                <div className="space-y-5" data-testid="radar-starter-frontpage">
                  <Card className="border-info/25 bg-accent/25">
                    <CardContent className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="secondary">{zh ? '开箱即用' : 'Ready to Use'}</Badge>
                          <h2 className="font-serif text-lg font-semibold leading-snug text-foreground">
                            {zh ? '您的个性化医学前沿雷达尚未拉取外部顶刊' : 'Your Personalized Medical Radar'}
                          </h2>
                        </div>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {subscriptions.length > 0
                            ? (zh
                                ? `已为您预置 ${subscriptions.length} 项免费权威医学订阅与每日早报定时任务；点击「同步前沿」可拉取最新顶刊，下方本院离线权威指南可立即精读。`
                                : `${subscriptions.length} free starter subscriptions are ready. Click Sync Feed to pull the latest articles, or read local guidelines below.`)
                            : (zh
                                ? '可一键启用推荐默认配置（NEJM、Nature Medicine、糖尿病合并 CKD 专题 + 每日早报定时任务），或直接精读下方本院离线权威指南。'
                                : 'Activate recommended free medical journals and daily briefing defaults in one click, or browse local clinical guidelines below.')}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {onBootstrapDefaults ? (
                          <Button
                            data-testid="radar-bootstrap-defaults-btn"
                            disabled={isBootstrapping}
                            onClick={onBootstrapDefaults}
                            size="sm"
                            type="button"
                          >
                            <SparklesIcon aria-hidden="true" className="mr-1.5 size-3.5" />
                            {isBootstrapping
                              ? (zh ? '载入中…' : 'Loading...')
                              : subscriptions.length > 0
                                ? (zh ? '一键载入精选前沿与早报' : 'Load Curated Frontier')
                                : (zh ? '一键启用推荐默认配置' : 'Enable Recommended Defaults')}
                          </Button>
                        ) : null}
                        {subscriptions.length > 0 ? (
                          <Button disabled={isSyncing} onClick={onSyncNow} size="sm" type="button" variant="outline">
                            <RefreshCwIcon aria-hidden="true" className={`mr-1.5 size-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                            {zh ? '立即同步外部顶刊' : 'Sync Journals Now'}
                          </Button>
                        ) : null}
                      </div>
                    </CardContent>
                  </Card>

                  {/* Out-of-the-box readable local offline guidelines */}
                  {starterGuidelines.length > 0 ? (
                    <section className="space-y-2.5" data-testid="radar-starter-guidelines">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                          <BookOpenIcon aria-hidden="true" className="size-3.5 text-info" />
                          <span>{zh ? '本院离线权威临床指南 · 开箱精选阅读' : 'Offline Clinical Guidelines · Ready to Read'}</span>
                        </div>
                        <span className="text-[11px] text-muted-foreground">
                          {zh ? '零网络依赖 · 点击直接精读与提炼 PICO' : 'Offline ready · click to read & extract PICO'}
                        </span>
                      </div>
                      <div className="divide-y divide-border rounded-lg border border-border bg-card">
                        {starterGuidelines.slice(0, 5).map(g => (
                          <article className="flex flex-wrap items-start justify-between gap-3 p-4 transition-colors hover:bg-muted/25" key={g.id}>
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                <span className="font-semibold text-info">{g.publisher}</span>
                                <Badge variant="outline">{g.version}</Badge>
                                <Badge variant="secondary">{zh ? '离线全文库' : 'Offline Corpus'}</Badge>
                              </div>
                              <Button
                                className="h-auto justify-start p-0 text-left font-serif text-base font-semibold text-foreground whitespace-normal hover:text-info"
                                onClick={() => onOpenReader(guidelineToReader(g))}
                                type="button"
                                variant="link"
                              >
                                {g.title}
                              </Button>
                              <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{g.text}</p>
                            </div>
                            <Button onClick={() => onOpenReader(guidelineToReader(g))} size="xs" type="button" variant="outline">
                              {zh ? '精读与提证据' : 'Read'}
                            </Button>
                          </article>
                        ))}
                      </div>
                    </section>
                  ) : null}

                  {/* Specialty Journal Presets (8 top journals across specialties) */}
                  <section className="space-y-2.5">
                    <div className="text-xs font-semibold text-foreground">
                      {zh ? '按专科一键关注国际权威医学期刊' : 'Follow Top Medical Journals by Specialty'}
                    </div>
                    <div className="grid gap-2.5 sm:grid-cols-2 md:grid-cols-4">
                      {SPECIALTY_JOURNAL_PRESETS.map(j => (
                        <Button
                          className="h-auto flex-col items-start gap-0.5 rounded-lg px-3.5 py-2.5 text-left"
                          key={j.issn}
                          onClick={() => onQuickSubscribeJournal(j.name, j.issn)}
                          type="button"
                          variant="outline"
                        >
                          <span className="text-xs font-semibold text-foreground">+ {j.name}</span>
                          <span className="text-[11px] text-muted-foreground">{zh ? j.tagZh : j.tagEn}</span>
                        </Button>
                      ))}
                    </div>
                  </section>
                </div>
              )}
            </div>

            {/* Right Quiet Editorial Rail: Briefings (expandable full drawer!) + Active Subscriptions */}
            <aside className="space-y-4">
              <div className="rounded-lg border border-border bg-card p-3.5">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">{zh ? '医学前沿简报' : 'Briefings'}</h3>
                    <p className="text-[11px] text-muted-foreground">{zh ? '点击任意简报展开全文' : 'Click any briefing to read in full'}</p>
                  </div>
                  <Button
                    data-testid="radar-generate-digest-btn"
                    disabled={isGeneratingDigest}
                    onClick={onGenerateDigest}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {zh ? '生成' : 'New'}
                  </Button>
                </div>
                {digests.length === 0 ? (
                  <p className="rounded-md bg-muted/35 p-3 text-xs text-muted-foreground">
                    {zh ? '每日早报将于定时点自动汇总未读前沿并投递顶栏信箱，也可随时点右上角立即生成。' : 'Daily briefings summarize unread items automatically.'}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {digests.slice(0, 4).map(d => (
                      <Button
                        className="h-auto w-full flex-col items-start gap-1 rounded-md border border-border/80 bg-muted/20 p-2.5 text-left whitespace-normal hover:bg-muted/50"
                        data-testid={`open-digest-${d.id}`}
                        key={d.id}
                        onClick={() => setActiveDigest(d)}
                        type="button"
                        variant="ghost"
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="truncate text-xs font-semibold text-foreground">{d.title}</span>
                          <Badge className="shrink-0 tabular-nums" variant="secondary">{d.itemIds.length}</Badge>
                        </div>
                        <p className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                          {d.summary.replaceAll('**', '')}
                        </p>
                      </Button>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-border bg-card p-3.5">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">{zh ? '正在追踪' : 'Following'}</h3>
                    <p className="text-[11px] text-muted-foreground tabular-nums">
                      {zh ? `${subscriptions.length} 项期刊与临床专题` : `${subscriptions.length} active sources`}
                    </p>
                  </div>
                  {onManageSubscriptions ? (
                    <Button onClick={onManageSubscriptions} size="xs" type="button" variant="ghost">
                      {zh ? '管理' : 'Manage'}
                    </Button>
                  ) : null}
                </div>
                {subscriptions.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {zh ? '暂未配置追踪源，点击「一键启用推荐默认配置」即可开始。' : 'No subscriptions yet.'}
                  </p>
                ) : (
                  <div className="divide-y divide-border/70">
                    {subscriptions.slice(0, 6).map(sub => (
                      <div className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0" key={sub.id}>
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-foreground">{sub.sourceName ?? sub.sourceId}</div>
                          <div className="text-[11px] text-muted-foreground">
                            {formatSourceKindLabel(sub.sourceKind, zh)} · {sub.enabled ? (zh ? '自动追踪中' : 'Active') : (zh ? '已暂停' : 'Paused')}
                          </div>
                        </div>
                        <Badge variant={sub.enabled ? 'outline' : 'secondary'}>
                          {sub.pushMode === 'daily-digest' ? (zh ? '每日' : 'Daily')
                            : sub.pushMode === 'weekly-digest' ? (zh ? '每周' : 'Weekly')
                              : sub.pushMode === 'instant' ? (zh ? '即时' : 'Instant')
                                : (zh ? '静默' : 'Feed')}
                        </Badge>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {leadFeed ? (
                <div className="rounded-lg border border-border bg-card p-3.5">
                  <div className="mb-2">
                    <h3 className="text-sm font-semibold text-foreground">{zh ? '快捷关注顶刊' : 'Quick Follow Journals'}</h3>
                    <p className="text-[11px] text-muted-foreground">
                      {zh ? '点击一键加入每日早报追踪列表' : 'One click to add to your daily briefing'}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {SPECIALTY_JOURNAL_PRESETS.slice(0, 5).map(j => (
                      <Button
                        className="h-7 rounded-full px-2.5 text-[11px]"
                        key={j.issn}
                        onClick={() => onQuickSubscribeJournal(j.name, j.issn)}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        + {j.name}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : null}
            </aside>
          </div>
        </div>
      )}

      {/* Full Briefing Reader Sheet (replaces truncated 3-line unclickable digest preview!) */}
      <Sheet onOpenChange={open => { if (!open) setActiveDigest(null) }} open={activeDigest !== null}>
        <SheetContent className="flex w-full flex-col p-0 sm:max-w-xl" data-testid="digest-reader-sheet" side="right">
          {activeDigest ? (
            <>
              <SheetHeader className="border-b px-6 py-4 text-left">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="secondary">{activeDigest.period === 'weekly' ? (zh ? '每周前沿简报' : 'Weekly Briefing') : (zh ? '每日医学早报' : 'Daily Briefing')}</Badge>
                  <span className="tabular-nums">{activeDigest.createdAt.slice(0, 16).replace('T', ' ')}</span>
                </div>
                <SheetTitle className="font-serif text-lg font-semibold text-foreground">
                  {activeDigest.title}
                </SheetTitle>
                <SheetDescription className="text-xs text-muted-foreground">
                  {zh ? `本期共汇总 ${activeDigest.itemIds.length} 篇医学进展，已同步投递至顶栏消息信箱。` : `Summarizes ${activeDigest.itemIds.length} items.`}
                </SheetDescription>
              </SheetHeader>
              <ScrollArea className="min-h-0 flex-1">
                <div className="space-y-4 px-6 py-5">
                  <div className="rounded-lg border border-border bg-muted/20 p-4 text-sm leading-7 text-foreground whitespace-pre-wrap">
                    {activeDigest.summary.replaceAll('**', '')}
                  </div>
                </div>
              </ScrollArea>
              <Separator />
              <div className="flex items-center justify-end px-6 py-3">
                <Button onClick={() => setActiveDigest(null)} size="sm" type="button">
                  {zh ? '已阅关闭' : 'Close'}
                </Button>
              </div>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  )
}
