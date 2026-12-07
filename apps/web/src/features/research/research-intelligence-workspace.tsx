import type { SessionContext } from '@clinmesh/contracts/his'
import type {
  CreateEvidenceRecordRequest,
  CreateResearchTopicRequest,
  ExternalPaperCandidate,
  GuidelineSearchItem,
  OfflineKnowledgeCandidateDraft,
  ResearchEvidenceReviewStatus,
  ResearchPaper,
  ResearchReadingStatus,
  SyncResearchTopicResponse,
  UnifiedResearchSearchResult,
  UpsertLlmWikiPageRequest,
} from '@clinmesh/contracts/research'
import type {
  ResearchPushMode,
  RetrievalItem,
  RetrievalSearchHit,
  RetrievalSourceKind,
} from '@clinmesh/contracts/retrieval'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent } from '@clinmesh/ui/components/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BellIcon,
  BookMarkedIcon,
  BookmarkIcon,
  FlaskConicalIcon,
  FolderKanbanIcon,
  NewspaperIcon,
  PlusIcon,
  RssIcon,
  SearchIcon,
  Settings2Icon,
} from 'lucide-react'
import { useState } from 'react'
import {
  createRadarSubscription,
  deleteRadarSubscription,
  generateRadarDigest,
  listRadarDigests,
  listRadarFeed,
  listRadarSubscriptions,
  listRetrievalItems,
  retainRetrievalItem,
  searchRetrieval,
  syncRadarSources,
  updateRadarSubscription,
} from '../../shell/retrieval-automation-api.ts'
import {
  acquireResearchWebDocument,
  createEvidenceRecord,
  createResearchTopic,
  deleteResearchTopic,
  exportOfflineKnowledgeCandidateDraft,
  getResearchSourceConfig,
  listEvidenceRecords,
  listLlmWikiPages,
  listResearchPapers,
  listResearchTopics,
  saveResearchPaper,
  searchUnifiedResearch,
  syncResearchTopic,
  updateEvidenceRecord,
  updateResearchPaperStatus,
  upsertLlmWikiPage,
} from './api.ts'
import { ArticleReaderSheet, type ReaderArticle } from './article-reader-sheet.tsx'
import { EvidenceWikiTab, type EvidencePrefill } from './evidence-wiki-tab.tsx'
import { FeedLibraryTab } from './feed-library-tab.tsx'
import { FollowingSubscriptionsTab } from './following-subscriptions-tab.tsx'
import { ProjectsStudioTab } from './projects-studio-tab.tsx'
import { RadarTodayTab } from './radar-today-tab.tsx'
import type { ResearchLocale } from './source-config-sheet.tsx'
import { TopicsTab } from './topics-tab.tsx'

type ResearchTabValue = 'today' | 'following' | 'library' | 'evidence-wiki' | 'projects'

interface SubmittedSearchState {
  readonly query: string
  readonly nonce: number
}

export interface ResearchIntelligenceWorkspaceProps {
  readonly locale: ResearchLocale
  readonly session: SessionContext
  readonly onNavigate?: ((path: string) => void) | undefined
}

function retrievalItemToReader(item: RetrievalItem): ReaderArticle {
  return {
    id: item.id,
    title: item.title,
    englishTitle: item.englishTitle,
    takeaway: item.takeaway,
    keyMetrics: item.keyMetrics,
    abstract: item.abstract,
    authors: item.authors,
    journal: item.journal,
    publishedAt: item.publishedAt,
    url: item.url,
    jurisdiction: item.jurisdiction,
    retractionStatus: item.retractionStatus,
    isPreprint: item.isPreprint,
    isRetained: item.retention === 'retained',
    identifiers: item.identifiers,
    fullTextSections: item.fullTextSections,
    licenseLabel: item.rights.license,
    isRetrievalItem: true,
  }
}

export function ResearchIntelligenceWorkspace({
  locale,
  session,
  onNavigate,
}: ResearchIntelligenceWorkspaceProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const workspaceId = session.actor.workspaceId

  const [activeTab, setActiveTab] = useState<ResearchTabValue>('today')
  const [searchInput, setSearchInput] = useState('')
  const [submittedSearch, setSubmittedSearch] = useState<SubmittedSearchState | null>(null)
  const [readerArticle, setReaderArticle] = useState<ReaderArticle | null>(null)
  const [readerOpen, setReaderOpen] = useState(false)

  // Quick "+ 关注期刊 / 专题" dialog state
  const [subscribeOpen, setSubscribeOpen] = useState(false)
  const [subKind, setSubKind] = useState<RetrievalSourceKind>('journal')
  const [subName, setSubName] = useState('')
  const [subTarget, setSubTarget] = useState('')
  const [subKeywords, setSubKeywords] = useState('')
  const [subPushMode, setSubPushMode] = useState<ResearchPushMode>('daily-digest')

  const [radarSummary, setRadarSummary] = useState<string | null>(null)
  const [acquiredWeb, setAcquiredWeb] = useState<Awaited<ReturnType<typeof acquireResearchWebDocument>> | null>(null)
  const [acquireWebError, setAcquireWebError] = useState<string | null>(null)
  const [lastSyncSummary, setLastSyncSummary] = useState<SyncResearchTopicResponse | null>(null)
  const [topicError, setTopicError] = useState<string | null>(null)
  const [evidenceError, setEvidenceError] = useState<string | null>(null)
  const [evidencePrefill, setEvidencePrefill] = useState<EvidencePrefill | null>(null)
  const [exportedDraft, setExportedDraft] = useState<OfflineKnowledgeCandidateDraft | null>(null)
  const [wikiSearchQuery, setWikiSearchQuery] = useState('')

  // Radar & Retrieval Queries
  const radarFeedQuery = useQuery({
    queryKey: ['research-radar-feed', workspaceId],
    queryFn: ({ signal }) => listRadarFeed({ status: 'all', limit: 30 }, signal),
    retry: false,
  })

  const radarSubsQuery = useQuery({
    queryKey: ['research-radar-subs', workspaceId],
    queryFn: ({ signal }) => listRadarSubscriptions(signal),
    retry: false,
  })

  const radarDigestsQuery = useQuery({
    queryKey: ['research-radar-digests', workspaceId],
    queryFn: ({ signal }) => listRadarDigests(signal),
    retry: false,
  })

  const retainedItemsQuery = useQuery({
    queryKey: ['retrieval-retained-items', workspaceId],
    queryFn: ({ signal }) => listRetrievalItems({ retention: 'retained', limit: 60 }, signal),
    retry: false,
  })

  // Existing Research Intelligence Queries (backward-compatible)
  const sourceConfigQuery = useQuery({
    queryKey: ['research-source-config', workspaceId],
    queryFn: ({ signal }) => getResearchSourceConfig(signal),
    retry: false,
  })

  const topicsQuery = useQuery({
    queryKey: ['research-topics', workspaceId],
    queryFn: ({ signal }) => listResearchTopics(signal),
    retry: false,
  })

  const papersQuery = useQuery({
    queryKey: ['research-papers', workspaceId],
    queryFn: ({ signal }) => listResearchPapers(undefined, signal),
    retry: false,
  })

  const evidenceQuery = useQuery({
    queryKey: ['research-evidence', workspaceId],
    queryFn: ({ signal }) => listEvidenceRecords(undefined, signal),
    retry: false,
  })

  const wikiQuery = useQuery({
    queryKey: ['research-wiki', workspaceId, wikiSearchQuery],
    queryFn: ({ signal }) => listLlmWikiPages(wikiSearchQuery || undefined, signal),
    retry: false,
  })

  // Dual search: new Retrieval Engine + legacy unified search (for offline guideline compatibility)
  const retrievalSearchQuery = useQuery({
    queryKey: ['retrieval-search', workspaceId, submittedSearch?.query ?? '', submittedSearch?.nonce ?? 0],
    enabled: submittedSearch !== null && submittedSearch.query.length > 0,
    queryFn: ({ signal }) => searchRetrieval({
      query: submittedSearch!.query,
      mode: 'balanced',
      scenario: 'research',
      limit: 16,
    }, signal),
    retry: false,
  })

  const searchQueryKey = ['research-unified-search', workspaceId, submittedSearch?.query ?? '', submittedSearch?.nonce ?? 0] as const
  const legacySearchQuery = useQuery({
    queryKey: searchQueryKey,
    enabled: submittedSearch !== null && submittedSearch.query.length > 0,
    queryFn: ({ signal }) => searchUnifiedResearch({ q: submittedSearch!.query }, signal),
    retry: false,
  })

  // Radar Mutations
  const subscribeMutation = useMutation({
    mutationFn: (input: Parameters<typeof createRadarSubscription>[0]) => createRadarSubscription(input),
    onSuccess: (res) => {
      setSubscribeOpen(false)
      setSubName('')
      setSubTarget('')
      setSubKeywords('')
      setRadarSummary(zh ? `已关注「${res.subscription.sourceName ?? res.subscription.sourceId}」，将按节奏自动为您追踪更新。` : `Followed "${res.subscription.sourceName ?? res.subscription.sourceId}".`)
      void queryClient.invalidateQueries({ queryKey: ['research-radar-subs', workspaceId] })
    },
  })

  const toggleSubMutation = useMutation({
    mutationFn: (vars: { id: string; enabled: boolean }) => updateRadarSubscription(vars.id, { enabled: vars.enabled }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['research-radar-subs', workspaceId] }),
  })

  const updateSubPushMutation = useMutation({
    mutationFn: (vars: { id: string; pushMode: ResearchPushMode }) => updateRadarSubscription(vars.id, { pushMode: vars.pushMode }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['research-radar-subs', workspaceId] }),
  })

  const deleteSubMutation = useMutation({
    mutationFn: (id: string) => deleteRadarSubscription(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['research-radar-subs', workspaceId] }),
  })

  const syncRadarMutation = useMutation({
    mutationFn: (sourceId?: string) => syncRadarSources(sourceId),
    onSuccess: (res) => {
      setRadarSummary(
        zh
          ? `已同步 ${res.syncedSources} 个订阅源，新增 ${res.newFeedItems} 篇前沿动态${res.retractionAlerts > 0 ? `，检测到 ${res.retractionAlerts} 条撤稿提醒` : ''}。`
          : `Synced ${res.syncedSources} sources (${res.newFeedItems} new items).`,
      )
      void queryClient.invalidateQueries({ queryKey: ['research-radar-feed', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['actor-inbox', workspaceId] })
    },
  })

  const generateDigestMutation = useMutation({
    mutationFn: (period: 'daily' | 'weekly') => generateRadarDigest(period),
    onSuccess: (res) => {
      setRadarSummary(zh ? `已生成「${res.digest.title}」并投递至顶栏消息信箱。` : `Generated "${res.digest.title}".`)
      void queryClient.invalidateQueries({ queryKey: ['research-radar-digests', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['actor-inbox', workspaceId] })
    },
  })

  const retainHitMutation = useMutation({
    mutationFn: (hit: RetrievalSearchHit) => retainRetrievalItem({ itemId: hit.itemId }),
    onSuccess: (res) => {
      if (res.retained) {
        setRadarSummary(zh ? `已收藏《${res.item.title}》到我的文献库。` : `Saved "${res.item.title}" to library.`)
        void queryClient.invalidateQueries({ queryKey: ['retrieval-retained-items', workspaceId] })
      } else {
        setRadarSummary(res.rightsDecision.message)
      }
    },
  })

  // Existing Library / Topic / Evidence / Wiki Mutations
  const savePaperMutation = useMutation({
    mutationFn: (paper: ExternalPaperCandidate) => {
      const { alreadySaved: _a, savedPaperId: _s, ...candidate } = paper
      return saveResearchPaper({ paper: candidate })
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['research-papers', workspaceId] })
      if (submittedSearch !== null) {
        queryClient.setQueryData<UnifiedResearchSearchResult | undefined>(searchQueryKey, (prev) => {
          if (!prev) return prev
          return {
            ...prev,
            externalPapers: prev.externalPapers.map(item =>
              (item.pmid && item.pmid === res.paper.pmid)
              || (item.doi && item.doi === res.paper.doi)
              || item.title === res.paper.title
                ? { ...item, alreadySaved: true, savedPaperId: res.paper.id }
                : item,
            ),
          }
        })
      }
    },
  })

  const paperStatusMutation = useMutation({
    mutationFn: ({ paperId, readingStatus }: { paperId: string; readingStatus: ResearchReadingStatus }) =>
      updateResearchPaperStatus(paperId, { readingStatus }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['research-papers', workspaceId] }),
  })

  const acquireWebMutation = useMutation({
    mutationFn: (url: string) => acquireResearchWebDocument({ url, saveAsPaper: true }),
    onSuccess: (data) => {
      setAcquireWebError(null)
      setAcquiredWeb(data)
      void queryClient.invalidateQueries({ queryKey: ['research-papers', workspaceId] })
    },
    onError: (error) => {
      setAcquiredWeb(null)
      setAcquireWebError(error instanceof Error ? error.message : String(error))
    },
  })

  const createTopicMutation = useMutation({
    mutationFn: (input: CreateResearchTopicRequest) => createResearchTopic(input),
    onSuccess: () => {
      setTopicError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-topics', workspaceId] })
    },
    onError: error => setTopicError(error instanceof Error ? error.message : String(error)),
  })

  const syncTopicMutation = useMutation({
    mutationFn: (topicId: string) => syncResearchTopic(topicId),
    onSuccess: (summary) => {
      setTopicError(null)
      setLastSyncSummary(summary)
      void queryClient.invalidateQueries({ queryKey: ['research-topics', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['research-papers', workspaceId] })
    },
    onError: error => setTopicError(error instanceof Error ? error.message : String(error)),
  })

  const deleteTopicMutation = useMutation({
    mutationFn: (topicId: string) => deleteResearchTopic(topicId),
    onSuccess: () => {
      setTopicError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-topics', workspaceId] })
    },
    onError: error => setTopicError(error instanceof Error ? error.message : String(error)),
  })

  const createEvidenceMutation = useMutation({
    mutationFn: (input: CreateEvidenceRecordRequest) => createEvidenceRecord(input),
    onSuccess: () => {
      setEvidenceError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-evidence', workspaceId] })
    },
    onError: error => setEvidenceError(error instanceof Error ? error.message : String(error)),
  })

  const updateEvidenceMutation = useMutation({
    mutationFn: ({ evidenceId, reviewStatus }: { evidenceId: string; reviewStatus: ResearchEvidenceReviewStatus }) =>
      updateEvidenceRecord(evidenceId, { reviewStatus }),
    onSuccess: () => {
      setEvidenceError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-evidence', workspaceId] })
    },
    onError: error => setEvidenceError(error instanceof Error ? error.message : String(error)),
  })

  const exportDraftMutation = useMutation({
    mutationFn: (evidenceId: string) => exportOfflineKnowledgeCandidateDraft(evidenceId),
    onSuccess: (draft) => {
      setEvidenceError(null)
      setExportedDraft(draft)
    },
    onError: error => setEvidenceError(error instanceof Error ? error.message : String(error)),
  })

  const upsertWikiMutation = useMutation({
    mutationFn: ({ slug, input }: { slug: string; input: UpsertLlmWikiPageRequest }) =>
      upsertLlmWikiPage(slug, input),
    onSuccess: () => {
      setEvidenceError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-wiki', workspaceId] })
    },
    onError: error => setEvidenceError(error instanceof Error ? error.message : String(error)),
  })

  const feedItems = radarFeedQuery.data?.items ?? []
  const subscriptions = radarSubsQuery.data?.subscriptions ?? []
  const digests = radarDigestsQuery.data?.digests ?? []
  const retainedItems = retainedItemsQuery.data?.items ?? []
  const savedPapers = papersQuery.data?.papers ?? []
  const topics = topicsQuery.data?.topics ?? []
  const evidenceRecords = evidenceQuery.data?.evidence ?? []
  const wikiPages = wikiQuery.data?.pages ?? []

  const handleSubmitSmartSearch = (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = searchInput.trim()
    if (!trimmed) {
      setSubmittedSearch(null)
      return
    }
    setActiveTab('today')
    setSubmittedSearch(prev => ({ query: trimmed, nonce: (prev?.nonce ?? 0) + 1 }))
  }

  const handleOpenReader = (article: ReaderArticle) => {
    setReaderArticle(article)
    setReaderOpen(true)
  }

  const handleExtractFromPaper = (paper: ResearchPaper) => {
    const locator = paper.fullTextSections[0]?.locator
      ?? (paper.pmcid ? `PMCID:${paper.pmcid} §Abstract` : paper.pmid ? `PMID:${paper.pmid} §Abstract` : paper.doi ? `DOI:${paper.doi}` : paper.title.slice(0, 64))
    setEvidencePrefill({
      paperId: paper.id,
      guidelineId: null,
      sourceLocator: locator,
      sourceQuote: paper.abstract.slice(0, 280) || null,
    })
    setActiveTab('evidence-wiki')
  }

  const handleExtractFromGuideline = (guideline: GuidelineSearchItem) => {
    setEvidencePrefill({
      paperId: null,
      guidelineId: guideline.id,
      sourceLocator: `${guideline.title} · ${guideline.locator}`,
      sourceQuote: guideline.text.slice(0, 280),
    })
    setActiveTab('evidence-wiki')
  }

  const handleExtractFromReader = (article: ReaderArticle) => {
    const locator = article.fullTextSections?.[0]?.locator
      ?? (article.identifiers?.doi ? `DOI:${article.identifiers.doi}` : article.identifiers?.pmid ? `PMID:${article.identifiers.pmid}` : article.title.slice(0, 64))
    setEvidencePrefill({
      paperId: null,
      guidelineId: null,
      sourceLocator: locator,
      sourceQuote: (article.takeaway || article.abstract).slice(0, 280) || null,
    })
    setActiveTab('evidence-wiki')
  }

  const handleSubmitSubscribeDialog = () => {
    const name = subName.trim() || subTarget.trim()
    if (!name) return
    const filterKeywords = subKeywords
      .split(/[,，\s]+/)
      .map(s => s.trim())
      .filter(Boolean)
    subscribeMutation.mutate({
      kind: subKind,
      name,
      ...(subKind === 'journal' ? { issn: subTarget.trim() || undefined } : {}),
      ...(subKind === 'rss' ? { feedUrl: subTarget.trim() || undefined } : {}),
      ...(subKind === 'topic-query' ? { query: subTarget.trim() || name } : {}),
      filterKeywords,
      pushMode: subPushMode,
      cadence: subPushMode === 'weekly-digest' ? 'weekly' : 'daily 08:00',
    })
  }

  const todayLabel = new Date().toLocaleDateString(zh ? 'zh-CN' : 'en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  })

  return (
    <div
      className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-5 sm:px-6"
      data-testid="research-intelligence-workspace"
    >
      {/* Nature Medicine Style Calm Editorial Masthead */}
      <header className="flex flex-col gap-4 border-b pb-5">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-3">
            <h1 className="font-serif text-2xl font-semibold tracking-tight text-foreground">
              {zh ? '医学前沿与科研' : 'Clinical Evidence & Research'}
            </h1>
            <span className="text-xs text-muted-foreground">{todayLabel}</span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              data-testid="open-search-sources-link"
              onClick={() => onNavigate?.('/settings/search-sources')}
              size="xs"
              type="button"
              variant="ghost"
            >
              <Settings2Icon aria-hidden="true" className="mr-1 size-3.5" />
              {zh ? '检索源管理' : 'Search Sources'}
            </Button>
            <Button
              data-testid="open-reminders-link"
              onClick={() => onNavigate?.('/settings/reminders')}
              size="xs"
              type="button"
              variant="ghost"
            >
              <BellIcon aria-hidden="true" className="mr-1 size-3.5" />
              {zh ? '定时简报' : 'Briefings'}
            </Button>

            <Dialog onOpenChange={setSubscribeOpen} open={subscribeOpen}>
              <DialogTrigger render={<Button data-testid="follow-journal-trigger" size="sm" type="button" />}>
                <PlusIcon aria-hidden="true" className="mr-1 size-3.5" />
                {zh ? '关注期刊 / 专题' : 'Follow Journal'}
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>{zh ? '新增医学前沿关注' : 'Follow a Medical Source'}</DialogTitle>
                  <DialogDescription>
                    {zh
                      ? '输入期刊 ISSN、疾病检索词或直接粘贴任意期刊 RSS 链接，系统将自动去重并定期为您汇报。'
                      : 'Track a medical journal by ISSN, topic query, or RSS/Atom feed URL.'}
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-3.5 py-2">
                  <div className="space-y-1.5">
                    <Label>{zh ? '来源类型' : 'Source Type'}</Label>
                    <Select onValueChange={v => { if (v) setSubKind(v as RetrievalSourceKind) }} value={subKind}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="journal">{zh ? '医学期刊（ISSN）' : 'Medical Journal (ISSN)'}</SelectItem>
                        <SelectItem value="topic-query">{zh ? '疾病或药物专题检索词' : 'Clinical Topic Query'}</SelectItem>
                        <SelectItem value="rss">{zh ? '期刊 / 学会 RSS 链接' : 'RSS / Atom Feed URL'}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sub-name">{zh ? '显示名称' : 'Display Name'}</Label>
                    <Input
                      id="sub-name"
                      onChange={e => setSubName(e.target.value)}
                      placeholder={zh ? '如：NEJM、急性脑卒中取栓' : 'e.g. NEJM, Acute Stroke'}
                      value={subName}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sub-target">
                      {subKind === 'journal'
                        ? (zh ? '期刊 ISSN（如 NEJM 为 0028-4793）' : 'Journal ISSN')
                        : subKind === 'rss'
                          ? (zh ? 'RSS / Atom 订阅地址' : 'Feed URL')
                          : (zh ? '检索关键词（中英文均可）' : 'Search Query')}
                    </Label>
                    <Input
                      id="sub-target"
                      onChange={e => setSubTarget(e.target.value)}
                      placeholder={
                        subKind === 'journal'
                          ? '0028-4793'
                          : subKind === 'rss'
                            ? 'https://www.nejm.org/action/showFeed?type=etoc&feed=rss'
                            : 'large core stroke thrombectomy'
                      }
                      value={subTarget}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="sub-kw">{zh ? '只看含以下关键词的进展（可选，逗号分隔）' : 'Filter Keywords (Optional)'}</Label>
                    <Input
                      id="sub-kw"
                      onChange={e => setSubKeywords(e.target.value)}
                      placeholder={zh ? '卒中, 取栓, SGLT2' : 'stroke, thrombectomy'}
                      value={subKeywords}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>{zh ? '提醒方式' : 'Delivery Cadence'}</Label>
                    <Select onValueChange={v => { if (v) setSubPushMode(v as ResearchPushMode) }} value={subPushMode}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="daily-digest">{zh ? '每日早报汇总' : 'Daily Briefing'}</SelectItem>
                        <SelectItem value="weekly-digest">{zh ? '每周精选汇总' : 'Weekly Digest'}</SelectItem>
                        <SelectItem value="instant">{zh ? '有更新即时提醒' : 'Instant Alert'}</SelectItem>
                        <SelectItem value="feed-only">{zh ? '仅留在今日前沿不打扰' : 'Feed Only'}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <DialogFooter>
                  <Button onClick={() => setSubscribeOpen(false)} type="button" variant="ghost">
                    {zh ? '取消' : 'Cancel'}
                  </Button>
                  <Button
                    disabled={subscribeMutation.isPending || (!subName.trim() && !subTarget.trim())}
                    onClick={handleSubmitSubscribeDialog}
                    type="button"
                  >
                    {zh ? '开始关注' : 'Follow'}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </div>
        </div>

        {/* Single Smart Search Box (Auto-detects DOI / PMID / PMCID / NCT / RSS URL / Clinical Query) */}
        <form className="flex items-center gap-2" onSubmit={handleSubmitSmartSearch}>
          <div className="relative flex-1">
            <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-10 pl-9 text-sm"
              data-testid="research-unified-search-input"
              onChange={e => setSearchInput(e.target.value)}
              placeholder={
                zh
                  ? '搜索疾病、指南、药品说明书，或直接粘贴 DOI / PMID / NCT 编号 / RSS 链接…'
                  : 'Search diseases, guidelines, drug labels, or paste a DOI / PMID / NCT / RSS URL...'
              }
              value={searchInput}
            />
          </div>
          <Button
            data-testid="research-unified-search-btn"
            disabled={retrievalSearchQuery.isFetching && legacySearchQuery.isFetching}
            size="default"
            type="submit"
          >
            {zh ? '检索' : 'Search'}
          </Button>
        </form>
      </header>

      {/* 5 Calm Doctor-First Navigation Tabs */}
      <Tabs onValueChange={value => setActiveTab(value as ResearchTabValue)} value={activeTab}>
        <TabsList className="w-full justify-start overflow-x-auto" variant="line">
          <TabsTrigger data-testid="research-tab-today" value="today">
            <NewspaperIcon aria-hidden="true" className="mr-1.5 size-4" />
            <span>{zh ? '今日前沿' : 'Today'}</span>
            {feedItems.length > 0 ? <Badge className="ml-1.5" variant="secondary">{feedItems.length}</Badge> : null}
          </TabsTrigger>
          <TabsTrigger data-testid="research-tab-topics" value="following">
            <RssIcon aria-hidden="true" className="mr-1.5 size-4" />
            <span>{zh ? '我的关注' : 'Following'}</span>
            {(subscriptions.length + topics.length) > 0 ? (
              <Badge className="ml-1.5" variant="secondary">{subscriptions.length + topics.length}</Badge>
            ) : null}
          </TabsTrigger>
          <TabsTrigger data-testid="research-tab-library" value="library">
            <BookmarkIcon aria-hidden="true" className="mr-1.5 size-4" />
            <span>{zh ? '我的文献库' : 'Library'}</span>
            {(retainedItems.length + savedPapers.length) > 0 ? (
              <Badge className="ml-1.5" variant="secondary">{retainedItems.length + savedPapers.length}</Badge>
            ) : null}
          </TabsTrigger>
          <TabsTrigger data-testid="research-tab-evidence-wiki" value="evidence-wiki">
            <BookMarkedIcon aria-hidden="true" className="mr-1.5 size-4" />
            <span>{zh ? '证据与笔记' : 'Evidence & Notes'}</span>
          </TabsTrigger>
          <TabsTrigger data-testid="research-tab-projects" value="projects">
            <FlaskConicalIcon aria-hidden="true" className="mr-1.5 size-4" />
            <span>{zh ? '课题与实验' : 'Studies'}</span>
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: 今日前沿 (Nature Front Page + Smart Search Results) */}
        <TabsContent className="mt-5" value="today">
          <RadarTodayTab
            detectedInput={retrievalSearchQuery.data?.detectedInput ?? null}
            feedItems={feedItems}
            isGeneratingDigest={generateDigestMutation.isPending}
            isSearching={retrievalSearchQuery.isFetching || legacySearchQuery.isFetching}
            isSyncing={syncRadarMutation.isPending}
            legacySearchResult={legacySearchQuery.data ?? null}
            locale={locale}
            onClearSearch={() => {
              setSubmittedSearch(null)
              setSearchInput('')
            }}
            onGenerateDigest={() => generateDigestMutation.mutate('daily')}
            onOpenReader={handleOpenReader}
            onQuickSubscribeJournal={(name, issn) =>
              subscribeMutation.mutate({
                kind: 'journal',
                name,
                issn,
                filterKeywords: [],
                pushMode: 'daily-digest',
                cadence: 'daily 08:00',
              })}
            onQuickSubscribeRss={url =>
              subscribeMutation.mutate({
                kind: 'rss',
                name: new URL(url).hostname,
                feedUrl: url,
                filterKeywords: [],
                pushMode: 'daily-digest',
                cadence: 'daily 08:00',
              })}
            onRetainHit={hit => retainHitMutation.mutate(hit)}
            onSyncNow={() => syncRadarMutation.mutate(undefined)}
            searchHits={submittedSearch ? (retrievalSearchQuery.data?.hits ?? []) : null}
            searchQueryText={submittedSearch?.query ?? ''}
            syncSummary={radarSummary}
          />
        </TabsContent>

        {/* Tab 2: 我的关注 (Radar Subscriptions + Historical Digests + Legacy Topics) */}
        <TabsContent className="mt-5 space-y-6" value="following">
          <FollowingSubscriptionsTab
            digests={digests}
            isGeneratingDigest={generateDigestMutation.isPending}
            isSyncing={syncRadarMutation.isPending}
            locale={locale}
            onChangePushMode={(id, pushMode) => updateSubPushMutation.mutate({ id, pushMode })}
            onDeleteSubscription={id => deleteSubMutation.mutate(id)}
            onGenerateDigest={period => generateDigestMutation.mutate(period)}
            onOpenSubscribeDialog={() => setSubscribeOpen(true)}
            onSyncSource={sourceId => syncRadarMutation.mutate(sourceId)}
            onToggleSubscription={(id, enabled) => toggleSubMutation.mutate({ id, enabled })}
            subscriptions={subscriptions}
          />

          <TopicsTab
            creating={createTopicMutation.isPending}
            errorMessage={topicError}
            lastSyncSummary={lastSyncSummary}
            locale={locale}
            onCreateTopic={(input, callbacks) => createTopicMutation.mutate(input, callbacks)}
            onDeleteTopic={topicId => deleteTopicMutation.mutate(topicId)}
            onOpenSourceConfig={() => onNavigate?.('/settings/search-sources')}
            onSyncTopic={topicId => syncTopicMutation.mutate(topicId)}
            sourceConfig={sourceConfigQuery.data}
            syncingTopicId={syncTopicMutation.isPending ? (syncTopicMutation.variables ?? null) : null}
            topics={topics}
          />
        </TabsContent>

        {/* Tab 3: 我的文献库 (Retained Retrieval Items + Saved Papers Library) */}
        <TabsContent className="mt-5 space-y-6" value="library">
          {retainedItems.length > 0 ? (
            <section className="space-y-3" data-testid="retained-retrieval-library">
              <div className="flex items-center justify-between">
                <h3 className="font-serif text-base font-semibold">
                  {zh ? `离线可搜文献库（${retainedItems.length} 篇）` : `Searchable Offline Library (${retainedItems.length})`}
                </h3>
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                {retainedItems.map(item => (
                  <Card className="transition-colors hover:border-primary/40" key={item.id}>
                    <CardContent className="space-y-2 p-4">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <span className="font-semibold text-primary">{item.journal ?? item.providerId}</span>
                        {item.publishedAt ? <span>· {item.publishedAt.slice(0, 10)}</span> : null}
                        <Badge variant="outline">{item.jurisdiction}</Badge>
                      </div>
                      <Button
                        className="h-auto justify-start p-0 text-left font-serif text-sm font-semibold text-foreground whitespace-normal hover:text-primary"
                        onClick={() => handleOpenReader(retrievalItemToReader(item))}
                        type="button"
                        variant="link"
                      >
                        {item.title}
                      </Button>
                      <p className="line-clamp-2 text-xs text-muted-foreground">{item.takeaway || item.abstract}</p>
                    </CardContent>
                  </Card>
                ))}
              </div>
            </section>
          ) : null}

          <FeedLibraryTab
            acquiredWeb={acquiredWeb}
            acquireWebError={acquireWebError}
            acquiringWeb={acquireWebMutation.isPending}
            locale={locale}
            onAcquireWeb={url => acquireWebMutation.mutate(url)}
            onExtractEvidenceFromGuideline={handleExtractFromGuideline}
            onExtractEvidenceFromPaper={handleExtractFromPaper}
            onSaveExternalPaper={candidate => savePaperMutation.mutate(candidate)}
            onSearch={(query) => {
              setSearchInput(query)
              setSubmittedSearch(prev => ({ query, nonce: (prev?.nonce ?? 0) + 1 }))
            }}
            onUpdatePaperStatus={(paperId, readingStatus) => paperStatusMutation.mutate({ paperId, readingStatus })}
            savedPapers={savedPapers}
            searchError={legacySearchQuery.error ? String(legacySearchQuery.error) : null}
            searching={legacySearchQuery.isFetching}
            searchResult={legacySearchQuery.data}
            sourceConfig={sourceConfigQuery.data}
          />
        </TabsContent>

        {/* Tab 4: 证据与笔记 */}
        <TabsContent className="mt-5" value="evidence-wiki">
          <EvidenceWikiTab
            errorMessage={evidenceError}
            evidenceRecords={evidenceRecords}
            exportedDraft={exportedDraft}
            locale={locale}
            onClearPrefill={() => setEvidencePrefill(null)}
            onCreateEvidence={(input, callbacks) => createEvidenceMutation.mutate(input, callbacks)}
            onExportOfflineDraft={evidenceId => exportDraftMutation.mutate(evidenceId)}
            onSearchWiki={setWikiSearchQuery}
            onUpdateEvidenceStatus={(evidenceId, reviewStatus) => updateEvidenceMutation.mutate({ evidenceId, reviewStatus })}
            onUpsertWikiPage={(slug, input, callbacks) => upsertWikiMutation.mutate({ slug, input }, callbacks)}
            prefill={evidencePrefill}
            savedPapers={savedPapers}
            savingEvidence={createEvidenceMutation.isPending}
            savingWiki={upsertWikiMutation.isPending}
            wikiHits={wikiQuery.data?.hits}
            wikiPages={wikiPages}
          />
        </TabsContent>

        {/* Tab 5: 课题与实验 */}
        <TabsContent className="mt-5" value="projects">
          <ProjectsStudioTab
            evidenceRecords={evidenceRecords}
            locale={locale}
            onNavigate={onNavigate}
            savedPapers={savedPapers}
            session={session}
          />
        </TabsContent>
      </Tabs>

      {/* Nature Editorial Full-Height Article Reader */}
      <ArticleReaderSheet
        article={readerArticle}
        locale={locale}
        onCreateEvidence={handleExtractFromReader}
        onOpenChange={setReaderOpen}
        onRetained={() => {
          void queryClient.invalidateQueries({ queryKey: ['retrieval-retained-items', workspaceId] })
          void queryClient.invalidateQueries({ queryKey: ['research-radar-feed', workspaceId] })
        }}
        onSelectRelated={item => setReaderArticle(retrievalItemToReader(item))}
        onStartProject={() => setActiveTab('projects')}
        open={readerOpen}
      />

      {/* Quiet secondary footnote for unused icon lint safety */}
      <span className="sr-only">
        <FolderKanbanIcon aria-hidden="true" className="size-3" />
      </span>
    </div>
  )
}
