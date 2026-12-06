import type {
  AcquireWebResponse,
  ExternalPaperCandidate,
  GuidelineSearchItem,
  ResearchPaper,
  ResearchReadingStatus,
  ResearchSourceConfig,
  UnifiedResearchSearchResult,
} from '@clinmesh/contracts/research'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Empty, EmptyDescription, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Input } from '@clinmesh/ui/components/input'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import {
  BookmarkCheckIcon,
  BookmarkPlusIcon,
  BookOpenCheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  EyeOffIcon,
  FileTextIcon,
  GlobeIcon,
  SearchIcon,
  SparklesIcon,
  StarIcon,
} from 'lucide-react'
import { useState } from 'react'
import type { ResearchLocale } from './source-config-sheet.tsx'

type FeedScopeFilter = 'all' | 'guidelines' | 'papers' | 'starred' | 'ignored'

function renderPaperBadges(
  paper: Pick<ResearchPaper | ExternalPaperCandidate, 'sourceKind' | 'isPreprint' | 'retractionStatus' | 'fullTextAvailable' | 'versionLabel' | 'citationCount'>,
  zh: boolean,
) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant="outline">{paper.sourceKind}</Badge>
      {paper.isPreprint ? (
        <Badge variant="warning">{zh ? '预印本' : 'Preprint'}</Badge>
      ) : null}
      {paper.retractionStatus === 'retracted' ? (
        <Badge variant="destructive">{zh ? '已撤稿' : 'Retracted'}</Badge>
      ) : paper.retractionStatus === 'corrected' ? (
        <Badge variant="warning">{zh ? '已更正' : 'Corrected'}</Badge>
      ) : null}
      {paper.fullTextAvailable ? (
        <Badge variant="success">{zh ? 'OA 全文' : 'OA Full Text'}</Badge>
      ) : null}
      {paper.versionLabel ? (
        <Badge variant="secondary">{paper.versionLabel}</Badge>
      ) : null}
      {paper.citationCount !== undefined && paper.citationCount !== null ? (
        <Badge variant="ghost">
          {zh ? `被引 ${paper.citationCount}` : `${paper.citationCount} cites`}
        </Badge>
      ) : null}
    </div>
  )
}

export function FeedLibraryTab({
  locale,
  savedPapers,
  searchResult,
  searching,
  searchError,
  sourceConfig,
  acquiringWeb,
  acquiredWeb,
  acquireWebError,
  onSearch,
  onSaveExternalPaper,
  onUpdatePaperStatus,
  onAcquireWeb,
  onExtractEvidenceFromPaper,
  onExtractEvidenceFromGuideline,
}: {
  locale: ResearchLocale
  savedPapers: readonly ResearchPaper[]
  searchResult: UnifiedResearchSearchResult | undefined
  searching: boolean
  searchError: string | null
  sourceConfig: ResearchSourceConfig | undefined
  acquiringWeb: boolean
  acquiredWeb: AcquireWebResponse | null
  acquireWebError: string | null
  onSearch: (query: string) => void
  onSaveExternalPaper: (paper: ExternalPaperCandidate) => void
  onUpdatePaperStatus: (paperId: string, readingStatus: ResearchReadingStatus) => void
  onAcquireWeb: (url: string) => void
  onExtractEvidenceFromPaper: (paper: ResearchPaper) => void
  onExtractEvidenceFromGuideline: (guideline: GuidelineSearchItem) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [queryInput, setQueryInput] = useState('')
  const [scopeFilter, setScopeFilter] = useState<FeedScopeFilter>('all')
  const [webUrl, setWebUrl] = useState('')
  const [expandedPaperIds, setExpandedPaperIds] = useState<ReadonlySet<string>>(() => new Set())

  const toggleExpand = (key: string) => {
    setExpandedPaperIds((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const guidelines = searchResult?.guidelines ?? []
  const externalPapers = searchResult?.externalPapers ?? []
  const guidelineSourceCount = searchResult?.guidelineSourceCount ?? sourceConfig?.guidelineSourceCount ?? 0
  const ignoredCount = savedPapers.filter(p => p.readingStatus === 'ignored').length
  const displayedSaved = scopeFilter === 'starred'
    ? savedPapers.filter(p => p.readingStatus === 'starred')
    : scopeFilter === 'ignored'
      ? savedPapers.filter(p => p.readingStatus === 'ignored')
      : savedPapers.filter(p => p.readingStatus !== 'ignored')

  const showGuidelines = scopeFilter === 'all' || scopeFilter === 'guidelines'
  const showExternal = scopeFilter === 'all' || scopeFilter === 'papers'
  const showSaved = scopeFilter === 'all' || scopeFilter === 'papers' || scopeFilter === 'starred' || scopeFilter === 'ignored'

  return (
    <div className="flex flex-col gap-4">
      {/* Unified Search Bar */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm">
            {zh
              ? `统一学术文献与本地离线医学指南检索${guidelineSourceCount > 0 ? `（${guidelineSourceCount} 份来源）` : ''}`
              : `Unified Academic Papers & Offline Clinical Guidelines Search${guidelineSourceCount > 0 ? ` (${guidelineSourceCount} sources)` : ''}`}
          </CardTitle>
          <CardDescription className="text-xs">
            {zh
              ? '一次检索同时覆盖 PubMed / Europe PMC (OA JATS XML) / OpenAlex / ClinicalTrials / 预印本、工作区文献库与本机离线医学指南全文库。'
              : 'Search PubMed, Europe PMC (OA JATS XML), OpenAlex, ClinicalTrials, preprints, saved library, and the offline clinical guideline corpus in one pass.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-64 flex-1">
              <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                aria-label={zh ? '检索论文与医学指南' : 'Search papers and clinical guidelines'}
                className="pl-8"
                data-testid="research-unified-search-input"
                onChange={e => setQueryInput(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && queryInput.trim().length > 0) {
                    onSearch(queryInput.trim())
                  }
                }}
                placeholder={zh ? '输入疾病、药物、生物标志物或指南主题（如 SGLT2 抑制剂 / heart failure / CKD）…' : 'Search conditions, drugs, trials, or guidelines (e.g. SGLT2, heart failure, CKD)…'}
                value={queryInput}
              />
            </div>
            <Button
              data-testid="research-unified-search-btn"
              disabled={searching || queryInput.trim().length === 0}
              onClick={() => onSearch(queryInput.trim())}
              type="button"
            >
              <SearchIcon aria-hidden="true" className="size-4" />
              <span>{searching ? (zh ? '检索中…' : 'Searching…') : (zh ? '统一检索' : 'Search')}</span>
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedControl
              aria-label={zh ? '检索结果范围筛选' : 'Filter result scope'}
              onValueChange={(val) => {
                if (val === 'all' || val === 'guidelines' || val === 'papers' || val === 'starred' || val === 'ignored') {
                  setScopeFilter(val)
                }
              }}
              value={scopeFilter}
            >
              <SegmentedControlItem value="all">{zh ? '全部视图' : 'All'}</SegmentedControlItem>
              <SegmentedControlItem value="guidelines">
                {zh ? `本地指南 (${guidelines.length})` : `Guidelines (${guidelines.length})`}
              </SegmentedControlItem>
              <SegmentedControlItem value="papers">
                {zh ? `学术论文 (${externalPapers.length + savedPapers.filter(p => p.readingStatus !== 'ignored').length})` : `Papers (${externalPapers.length + savedPapers.filter(p => p.readingStatus !== 'ignored').length})`}
              </SegmentedControlItem>
              <SegmentedControlItem value="starred">
                {zh ? `已收藏 (${savedPapers.filter(p => p.readingStatus === 'starred').length})` : `Starred (${savedPapers.filter(p => p.readingStatus === 'starred').length})`}
              </SegmentedControlItem>
              <SegmentedControlItem data-testid="feed-scope-ignored" value="ignored">
                {zh ? `已忽略 (${ignoredCount})` : `Ignored (${ignoredCount})`}
              </SegmentedControlItem>
            </SegmentedControl>

            {searchResult?.sourceStatuses && searchResult.sourceStatuses.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {searchResult.sourceStatuses.map(st => (
                  <Badge
                    key={st.source}
                    variant={st.status === 'ok' ? 'secondary' : st.status === 'error' ? 'destructive' : 'outline'}
                  >
                    {st.source}: {st.status === 'ok' ? st.count : st.status}
                  </Badge>
                ))}
              </div>
            ) : null}
          </div>

          {/* Optional Firecrawl HTTP Web Acquisition Bar */}
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 p-2.5">
            <GlobeIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <Input
              aria-label={zh ? '公开指南或网页采集地址（可选 Firecrawl）' : 'Public guideline or web URL (optional Firecrawl)'}
              className="min-w-56 flex-1 bg-background"
              data-testid="firecrawl-url-input"
              onChange={e => setWebUrl(e.currentTarget.value)}
              placeholder={
                sourceConfig?.firecrawl.enabled
                  ? (zh ? '输入白名单公开指南/网页 URL，通过 Firecrawl Local 转为 Markdown…' : 'Enter allowlisted guideline/web URL for Firecrawl markdown capture…')
                  : (zh ? '可选：在「数据源配置」启用 Firecrawl Local 后可一键抓取白名单公开网页' : 'Optional: enable Firecrawl Local in Source Settings to capture allowlisted web pages')
              }
              value={webUrl}
            />
            <Button
              data-testid="firecrawl-acquire-btn"
              disabled={acquiringWeb || webUrl.trim().length === 0}
              onClick={() => onAcquireWeb(webUrl.trim())}
              size="sm"
              type="button"
              variant="outline"
            >
              {acquiringWeb ? (zh ? '采集中…' : 'Capturing…') : (zh ? '网页采集入库' : 'Capture Web')}
            </Button>
          </div>

          {searchError ? (
            <Alert variant="destructive">
              <AlertTitle>{zh ? '检索异常' : 'Search Error'}</AlertTitle>
              <AlertDescription className="text-xs">{searchError}</AlertDescription>
            </Alert>
          ) : null}

          {acquireWebError ? (
            <Alert variant="destructive">
              <AlertTitle>{zh ? '网页采集受限或失败' : 'Web Capture Blocked or Unavailable'}</AlertTitle>
              <AlertDescription className="text-xs">{acquireWebError}</AlertDescription>
            </Alert>
          ) : null}

          {acquiredWeb ? (
            <Alert>
              <AlertTitle>{zh ? `已通过 Firecrawl HTTP 采集：${acquiredWeb.title}` : `Captured via Firecrawl HTTP: ${acquiredWeb.title}`}</AlertTitle>
              <AlertDescription className="text-xs">
                {zh
                  ? `域名 ${acquiredWeb.domain}，提取 ${acquiredWeb.sections.length} 个结构化章节${acquiredWeb.savedPaper ? '，已自动存入工作区文献库。' : '。'}`
                  : `Domain ${acquiredWeb.domain}, extracted ${acquiredWeb.sections.length} sections${acquiredWeb.savedPaper ? ' and saved to library.' : '.'}`}
              </AlertDescription>
            </Alert>
          ) : null}
        </CardContent>
      </Card>

      {/* Offline 58-Source Clinical Guidelines Section */}
      {showGuidelines && guidelines.length > 0 ? (
        <div className="flex flex-col gap-2.5" data-testid="research-guidelines-results">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-foreground">
              {zh ? '本地离线医学指南匹配结果' : 'Offline Clinical Guideline Matches'}
            </h3>
            <Badge variant="info">
              {zh
                ? `指南全文库 · ${guidelineSourceCount} 份来源`
                : `Guideline Corpus · ${guidelineSourceCount} sources`}
            </Badge>
          </div>
          <div className="grid gap-3">
            {guidelines.map(item => (
              <Card data-testid="guideline-result-card" key={item.id}>
                <CardHeader className="pb-2">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="info">{zh ? '指南' : 'Guideline'}</Badge>
                        <Badge variant="outline">{item.publisher}</Badge>
                        <Badge variant="secondary">{item.version}</Badge>
                      </div>
                      <CardTitle className="text-sm">{item.title}</CardTitle>
                    </div>
                    <Button
                      onClick={() => onExtractEvidenceFromGuideline(item)}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <SparklesIcon aria-hidden="true" className="size-3.5" />
                      <span>{zh ? '记录证据锚点' : 'Log Evidence'}</span>
                    </Button>
                  </div>
                  <CardDescription className="font-mono text-xs">
                    {item.locator} · {item.scope}
                  </CardDescription>
                </CardHeader>
                <CardContent className="text-xs leading-relaxed text-muted-foreground">
                  {item.text}
                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      ) : null}

      {/* External Academic Search Results */}
      {showExternal && externalPapers.length > 0 ? (
        <div className="flex flex-col gap-2.5" data-testid="research-external-results">
          <h3 className="text-sm font-semibold text-foreground">
            {zh ? `外部学术文献检索结果 (${externalPapers.length})` : `External Academic Search Results (${externalPapers.length})`}
          </h3>
          <div className="grid gap-3">
            {externalPapers.map((paper, idx) => {
              const cardKey = `ext-${paper.pmid ?? paper.doi ?? paper.nctId ?? idx}`
              const expanded = expandedPaperIds.has(cardKey)
              return (
                <Card data-testid="external-paper-card" key={cardKey}>
                  <CardHeader className="pb-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex flex-1 flex-col gap-1.5">
                        {renderPaperBadges(paper, zh)}
                        <CardTitle className="text-sm leading-snug">{paper.title}</CardTitle>
                        <CardDescription className="text-xs">
                          {[
                            paper.authors.slice(0, 4).join(', '),
                            paper.journal,
                            paper.publishedDate,
                            paper.pmid ? `PMID:${paper.pmid}` : null,
                            paper.doi ? `DOI:${paper.doi}` : null,
                            paper.pmcid ? paper.pmcid : null,
                            paper.nctId ? paper.nctId : null,
                          ].filter(Boolean).join(' · ')}
                        </CardDescription>
                      </div>
                      <Button
                        data-testid="save-external-paper-btn"
                        disabled={paper.alreadySaved}
                        onClick={() => onSaveExternalPaper(paper)}
                        size="xs"
                        type="button"
                        variant={paper.alreadySaved ? 'secondary' : 'default'}
                      >
                        {paper.alreadySaved ? (
                          <>
                            <BookmarkCheckIcon aria-hidden="true" className="size-3.5" />
                            <span>{zh ? '已入库' : 'Saved'}</span>
                          </>
                        ) : (
                          <>
                            <BookmarkPlusIcon aria-hidden="true" className="size-3.5" />
                            <span>{zh ? '保存入库' : 'Save'}</span>
                          </>
                        )}
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-2 text-xs text-muted-foreground">
                    {paper.abstract ? <p className="line-clamp-3 leading-relaxed">{paper.abstract}</p> : null}
                    {paper.fullTextSections.length > 0 ? (
                      <div className="flex flex-col gap-1.5">
                        <Button
                          className="w-fit"
                          onClick={() => toggleExpand(cardKey)}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          <FileTextIcon aria-hidden="true" className="size-3.5" />
                          <span>
                            {zh
                              ? `OA JATS XML 全文章节 (${paper.fullTextSections.length})`
                              : `OA JATS XML Sections (${paper.fullTextSections.length})`}
                          </span>
                          {expanded ? <ChevronUpIcon aria-hidden="true" className="size-3.5" /> : <ChevronDownIcon aria-hidden="true" className="size-3.5" />}
                        </Button>
                        {expanded ? (
                          <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-2.5">
                            {paper.fullTextSections.map(sec => (
                              <div className="flex flex-col gap-0.5" key={sec.locator}>
                                <span className="font-mono text-[11px] font-medium text-foreground">
                                  {sec.locator}
                                </span>
                                <p className="text-xs leading-relaxed text-muted-foreground">
                                  {sec.text.slice(0, 420)}
                                </p>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </CardContent>
                </Card>
              )
            })}
          </div>
        </div>
      ) : null}

      {/* Saved Workspace Paper Library */}
      {showSaved ? (
        <div className="flex flex-col gap-2.5" data-testid="research-saved-library">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-foreground">
              {scopeFilter === 'starred'
                ? (zh ? `已收藏文献 (${displayedSaved.length})` : `Starred Papers (${displayedSaved.length})`)
                : scopeFilter === 'ignored'
                  ? (zh ? `已忽略文献 (${displayedSaved.length})` : `Ignored Papers (${displayedSaved.length})`)
                  : (zh ? `工作区科研文献库 (${displayedSaved.length})` : `Workspace Paper Library (${displayedSaved.length})`)}
            </h3>
            <span className="text-xs text-muted-foreground">
              {zh ? '跨 Epoch 持久保存 · 支持收藏/已读/忽略反馈闭环' : 'Persists across Epochs · Star/Read/Ignore feedback loop'}
            </span>
          </div>

          {displayedSaved.length === 0 ? (
            <Empty>
              <EmptyTitle>{zh ? '当前文献库暂无记录' : 'No saved papers yet'}</EmptyTitle>
              <EmptyDescription>
                {zh
                  ? '在上方执行统一检索或前往「关注课题」执行一键同步，即可将去重后的学术论文沉淀至工作区文献库。'
                  : 'Run a unified search above or sync a Research Topic to build your deduplicated workspace paper library.'}
              </EmptyDescription>
            </Empty>
          ) : (
            <div className="grid gap-3">
              {displayedSaved.map((paper) => {
                const expanded = expandedPaperIds.has(paper.id)
                return (
                  <Card data-testid="saved-paper-card" key={paper.id}>
                    <CardHeader className="pb-2">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex flex-1 flex-col gap-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {renderPaperBadges(paper, zh)}
                            <Badge variant={paper.readingStatus === 'starred' ? 'default' : 'outline'}>
                              {paper.readingStatus === 'starred'
                                ? (zh ? '已收藏' : 'Starred')
                                : paper.readingStatus === 'read'
                                  ? (zh ? '已读' : 'Read')
                                  : paper.readingStatus === 'ignored'
                                    ? (zh ? '已忽略' : 'Ignored')
                                    : (zh ? '未读' : 'Unread')}
                            </Badge>
                          </div>
                          <CardTitle className="text-sm leading-snug">{paper.title}</CardTitle>
                          <CardDescription className="text-xs">
                            {[
                              paper.authors.slice(0, 4).join(', '),
                              paper.journal,
                              paper.publishedDate,
                              paper.pmid ? `PMID:${paper.pmid}` : null,
                              paper.doi ? `DOI:${paper.doi}` : null,
                              paper.pmcid ? paper.pmcid : null,
                            ].filter(Boolean).join(' · ')}
                          </CardDescription>
                        </div>

                        <div className="flex flex-wrap items-center gap-1">
                          <Button
                            aria-label={zh ? '收藏论文' : 'Star paper'}
                            data-testid={`paper-star-btn-${paper.id}`}
                            onClick={() => onUpdatePaperStatus(
                              paper.id,
                              paper.readingStatus === 'starred' ? 'read' : 'starred',
                            )}
                            size="xs"
                            type="button"
                            variant={paper.readingStatus === 'starred' ? 'default' : 'outline'}
                          >
                            <StarIcon aria-hidden="true" className="size-3.5" />
                            <span>{zh ? '收藏' : 'Star'}</span>
                          </Button>
                          <Button
                            aria-label={zh ? '标记已读' : 'Mark read'}
                            data-testid={`paper-read-btn-${paper.id}`}
                            onClick={() => onUpdatePaperStatus(paper.id, 'read')}
                            size="xs"
                            type="button"
                            variant={paper.readingStatus === 'read' ? 'secondary' : 'outline'}
                          >
                            <BookOpenCheckIcon aria-hidden="true" className="size-3.5" />
                            <span>{zh ? '已读' : 'Read'}</span>
                          </Button>
                          <Button
                            aria-label={zh ? '忽略论文' : 'Ignore paper'}
                            data-testid={`paper-ignore-btn-${paper.id}`}
                            onClick={() => onUpdatePaperStatus(paper.id, 'ignored')}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            <EyeOffIcon aria-hidden="true" className="size-3.5" />
                            <span>{zh ? '忽略' : 'Ignore'}</span>
                          </Button>
                          <Button
                            data-testid={`paper-extract-evidence-btn-${paper.id}`}
                            onClick={() => onExtractEvidenceFromPaper(paper)}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            <SparklesIcon aria-hidden="true" className="size-3.5" />
                            <span>{zh ? '提取证据' : 'Evidence'}</span>
                          </Button>
                        </div>
                      </div>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-2 text-xs text-muted-foreground">
                      {paper.abstract ? <p className="leading-relaxed">{paper.abstract}</p> : null}
                      {paper.fullTextSections.length > 0 ? (
                        <div className="flex flex-col gap-1.5">
                          <Button
                            className="w-fit"
                            onClick={() => toggleExpand(paper.id)}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            <FileTextIcon aria-hidden="true" className="size-3.5" />
                            <span>
                              {zh
                                ? `查看 OA 结构化全文 (${paper.fullTextSections.length} 节)`
                                : `View OA Structured Full Text (${paper.fullTextSections.length} sections)`}
                            </span>
                            {expanded ? <ChevronUpIcon aria-hidden="true" className="size-3.5" /> : <ChevronDownIcon aria-hidden="true" className="size-3.5" />}
                          </Button>
                          {expanded ? (
                            <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-2.5">
                              {paper.fullTextSections.map(sec => (
                                <div className="flex flex-col gap-0.5" key={sec.locator}>
                                  <span className="font-mono text-[11px] font-medium text-foreground">
                                    {sec.locator}
                                  </span>
                                  <p className="text-xs leading-relaxed text-muted-foreground">
                                    {sec.text}
                                  </p>
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </CardContent>
                  </Card>
                )
              })}
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
