import type { SessionContext } from '@clinmesh/contracts/his'
import type {
  CreateEvidenceRecordRequest,
  CreateResearchTopicRequest,
  GuidelineSearchItem,
  OfflineKnowledgeCandidateDraft,
  ResearchEvidenceReviewStatus,
  ResearchPaper,
  ResearchReadingStatus,
  SyncResearchTopicResponse,
  UpsertLlmWikiPageRequest,
} from '@clinmesh/contracts/research'
import type {
  ActorFeedStatus,
  ResearchPushMode,
  RetrievalItem,
  RetrievalSearchHit,
  RetrievalSourceKind,
} from '@clinmesh/contracts/retrieval'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent } from '@clinmesh/ui/components/card'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@clinmesh/ui/components/collapsible'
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
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BellIcon,
  BookMarkedIcon,
  BookmarkCheckIcon,
  BookmarkIcon,
  ChevronDownIcon,
  Code2Icon,
  FlaskConicalIcon,
  GlobeIcon,
  NewspaperIcon,
  PlusIcon,
  RssIcon,
  SearchIcon,
  Settings2Icon,
  SparklesIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  bootstrapDefaultRadarSubscriptions,
  createRadarSubscription,
  deleteRadarSubscription,
  discoverRetrievalSources,
  generateRadarDigest,
  listRadarDigests,
  listRadarFeed,
  listRadarSubscriptions,
  listRetrievalItems,
  retainRetrievalItem,
  searchRetrieval,
  syncRadarSources,
  updateRadarFeedItem,
  updateRadarSubscription,
} from '../../shell/retrieval-automation-api.ts'
import { useSpaceNavigationStore, type ResearchStudySeed } from '../../shell/space-navigation-store.ts'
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
  searchUnifiedResearch,
  syncResearchTopic,
  updateEvidenceRecord,
  updateResearchPaperStatus,
  upsertLlmWikiPage,
} from './api.ts'
import { ArticleReaderSheet, type ReaderArticle } from './article-reader-sheet.tsx'
import { EvidenceWikiTab, type EvidencePrefill } from './evidence-wiki-tab.tsx'
import { FollowingSubscriptionsTab } from './following-subscriptions-tab.tsx'
import { ProjectsStudioTab } from './projects-studio-tab.tsx'
import { RadarTodayTab } from './radar-today-tab.tsx'
import { TopicsTab } from './topics-tab.tsx'
import {
  formatJurisdictionLabel,
  formatSourceKindLabel,
  SPECIALTY_JOURNAL_PRESETS,
  type ResearchLocale,
} from './types.ts'

type ResearchTabValue = 'today' | 'following' | 'library' | 'evidence-wiki' | 'projects'
type LibraryFilterValue = 'all' | 'offline' | 'unread' | 'saved'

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

function savedPaperToReader(paper: ResearchPaper): ReaderArticle {
  return {
    id: paper.id,
    paperId: paper.id,
    title: paper.title,
    abstract: paper.abstract,
    authors: paper.authors,
    journal: paper.journal ?? undefined,
    publishedAt: paper.publishedDate ?? undefined,
    url: paper.url ?? undefined,
    jurisdiction: 'Global',
    retractionStatus: paper.retractionStatus,
    isPreprint: paper.isPreprint,
    isRetained: true,
    identifiers: {
      doi: paper.doi ?? undefined,
      pmid: paper.pmid ?? undefined,
      pmcid: paper.pmcid ?? undefined,
      nctId: paper.nctId ?? undefined,
    },
    fullTextSections: paper.fullTextSections,
    licenseLabel: paper.fullTextLicense ?? undefined,
    isRetrievalItem: false,
  }
}

interface UnifiedLibraryEntry {
  readonly key: string
  readonly title: string
  readonly summary: string
  readonly journal: string
  readonly date: string
  readonly jurisdiction: string
  readonly isOfflineRetained: boolean
  readonly readingStatus: ResearchReadingStatus
  readonly paperId?: string | undefined
  readonly readerArticle: ReaderArticle
  readonly rawPaper?: ResearchPaper | undefined
}

export function ResearchIntelligenceWorkspace({
  locale,
  session,
  onNavigate,
}: ResearchIntelligenceWorkspaceProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const workspaceId = session.actor.workspaceId

  const experienceMode = useSpaceNavigationStore(s => s.experienceMode)
  const setExperienceMode = useSpaceNavigationStore(s => s.setExperienceMode)
  const pendingResearchStudySeed = useSpaceNavigationStore(s => s.pendingResearchStudySeed)
  const consumePendingResearchStudySeed = useSpaceNavigationStore(s => s.consumePendingResearchStudySeed)
  const pendingResearchTarget = useSpaceNavigationStore(s => s.pendingResearchTarget)
  const consumePendingResearchTarget = useSpaceNavigationStore(s => s.consumePendingResearchTarget)
  const reportSpaceView = useSpaceNavigationStore(s => s.reportSpaceView)
  const advancedMode = experienceMode === 'advanced'

  const [activeTab, setActiveTab] = useState<ResearchTabValue>('today')
  const [searchInput, setSearchInput] = useState('')
  const [submittedSearch, setSubmittedSearch] = useState<SubmittedSearchState | null>(null)
  const [readerArticle, setReaderArticle] = useState<ReaderArticle | null>(null)
  const [readerOpen, setReaderOpen] = useState(false)
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilterValue>('all')
  const [advancedTopicsOpen, setAdvancedTopicsOpen] = useState(false)
  const [webAcquireUrl, setWebAcquireUrl] = useState('')
  const [studySeed, setStudySeed] = useState<ResearchStudySeed | null>(null)
  const [targetProjectId, setTargetProjectId] = useState<string | null>(null)

  // Smart "+ 关注期刊 / 专题" dialog with auto-discovery (no hand-typed ISSN required!)
  const [subscribeOpen, setSubscribeOpen] = useState(false)
  const [discoverInput, setDiscoverInput] = useState('')
  const [subKind, setSubKind] = useState<RetrievalSourceKind>('journal')
  const [subName, setSubName] = useState('')
  const [subTarget, setSubTarget] = useState('')
  const [subKeywords, setSubKeywords] = useState('')
  const [subPushMode, setSubPushMode] = useState<ResearchPushMode>('daily-digest')
  const [manualSubOpen, setManualSubOpen] = useState(false)

  const [radarSummary, setRadarSummary] = useState<string | null>(null)
  const [radarError, setRadarError] = useState<string | null>(null)
  const [acquireWebError, setAcquireWebError] = useState<string | null>(null)
  const [lastSyncSummary, setLastSyncSummary] = useState<SyncResearchTopicResponse | null>(null)
  const [topicError, setTopicError] = useState<string | null>(null)
  const [evidenceError, setEvidenceError] = useState<string | null>(null)
  const [evidencePrefill, setEvidencePrefill] = useState<EvidencePrefill | null>(null)
  const [exportedDraft, setExportedDraft] = useState<OfflineKnowledgeCandidateDraft | null>(null)
  const [wikiSearchQuery, setWikiSearchQuery] = useState('')

  // Pick up cross-space handoff seed from /data (e.g. "Start Research Study from Dataset")
  useEffect(() => {
    if (!pendingResearchStudySeed) return
    const seed = consumePendingResearchStudySeed()
    if (seed) {
      setStudySeed(seed)
      setActiveTab('projects')
    }
  }, [pendingResearchStudySeed, consumePendingResearchStudySeed])

  // Pick up Agent / deep-link cross-space handoff target
  useEffect(() => {
    if (!pendingResearchTarget) return
    const target = consumePendingResearchTarget()
    if (!target) return
    if (target.studySeed) {
      setStudySeed(target.studySeed)
      setActiveTab('projects')
    }
    if (target.projectId) {
      setTargetProjectId(target.projectId)
      setActiveTab('projects')
    }
    if (target.tab) {
      setActiveTab(target.tab)
    }
    if (target.searchQuery && target.searchQuery.trim().length > 0) {
      const q = target.searchQuery.trim()
      setSearchInput(q)
      setSubmittedSearch({ query: q, nonce: Date.now() })
      if (!target.tab) setActiveTab('today')
    }
  }, [pendingResearchTarget, consumePendingResearchTarget])

  useEffect(() => {
    reportSpaceView('research', {
      activeTab,
      availableTabs: [
        { value: 'today', label: zh ? '今日前沿' : 'Today', active: activeTab === 'today' },
        { value: 'following', label: zh ? '我的关注' : 'Following', active: activeTab === 'following' },
        { value: 'library', label: zh ? '我的文献库' : 'Library', active: activeTab === 'library' },
        { value: 'evidence-wiki', label: zh ? '证据与笔记' : 'Evidence & Notes', active: activeTab === 'evidence-wiki' },
        { value: 'projects', label: zh ? '临床研究' : 'Studies', active: activeTab === 'projects' },
      ],
      entities: {
        researchSection: 'intelligence',
        articleId: readerOpen ? (readerArticle?.id ?? null) : null,
        articleTitle: readerOpen ? (readerArticle?.title ?? null) : null,
      },
    })
  }, [activeTab, readerArticle?.id, readerArticle?.title, readerOpen, reportSpaceView, zh])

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

  // Starter offline guidelines when feed is empty so clinicians never see a blank desert
  const starterGuidelinesQuery = useQuery({
    queryKey: ['research-starter-guidelines', workspaceId],
    enabled: radarFeedQuery.isSuccess && (radarFeedQuery.data?.items.length ?? 0) === 0,
    queryFn: ({ signal }) => searchUnifiedResearch({ q: '治疗', includeExternal: false, includeGuidelines: true, limit: 6 }, signal),
    staleTime: 5 * 60 * 1000,
    retry: false,
  })

  // Existing Research Intelligence Queries (lazy-friendly while keeping tests green)
  const sourceConfigQuery = useQuery({
    queryKey: ['research-source-config', workspaceId],
    enabled: activeTab === 'following' || activeTab === 'library',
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
    enabled: activeTab === 'evidence-wiki',
    queryFn: ({ signal }) => listLlmWikiPages(wikiSearchQuery || undefined, signal),
    retry: false,
  })

  // Smart journal discovery inside Subscribe dialog
  const discoverMutation = useMutation({
    mutationFn: (q: string) => discoverRetrievalSources(q),
  })

  // Dual search: new Retrieval Engine + offline guideline corpus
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
  const bootstrapDefaultsMutation = useMutation({
    mutationFn: () => bootstrapDefaultRadarSubscriptions(),
    onSuccess: (res) => {
      setRadarError(null)
      const parts: string[] = []
      if (res.created > 0) parts.push(zh ? `${res.created} 项医学顶刊/专题追踪` : `${res.created} starter subscriptions`)
      if ((res.seededFeedItems ?? 0) > 0) parts.push(zh ? `${res.seededFeedItems} 篇精选临床前沿` : `${res.seededFeedItems} curated articles`)
      if (res.digestCreated) parts.push(zh ? '今日医学早报' : 'today\'s daily briefing')
      setRadarSummary(
        parts.length > 0
          ? (zh ? `已启用推荐默认配置：${parts.join('、')}。` : `Configured defaults: ${parts.join(', ')}.`)
          : (zh ? '推荐默认订阅与精选前沿均已就绪。' : 'Default subscriptions and frontier feed are ready.'),
      )
      void queryClient.invalidateQueries({ queryKey: ['research-radar-subs', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['research-radar-feed', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['research-radar-digests', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['actor-inbox', workspaceId] })
    },
    onError: (error) => {
      setRadarError(error instanceof Error ? error.message : String(error))
    },
  })

  const subscribeMutation = useMutation({
    mutationFn: (input: Parameters<typeof createRadarSubscription>[0]) => createRadarSubscription(input),
    onSuccess: (res) => {
      setRadarError(null)
      setSubscribeOpen(false)
      setSubName('')
      setSubTarget('')
      setSubKeywords('')
      setDiscoverInput('')
      setRadarSummary(zh ? `已关注「${res.subscription.sourceName ?? res.subscription.sourceId}」，将按设定节奏自动追踪更新。` : `Followed "${res.subscription.sourceName ?? res.subscription.sourceId}".`)
      void queryClient.invalidateQueries({ queryKey: ['research-radar-subs', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['research-radar-feed', workspaceId] })
    },
    onError: (error) => {
      setRadarError(error instanceof Error ? error.message : String(error))
    },
  })

  const toggleSubMutation = useMutation({
    mutationFn: (vars: { id: string; enabled: boolean }) => updateRadarSubscription(vars.id, { enabled: vars.enabled }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['research-radar-subs', workspaceId] }),
    onError: error => setRadarError(error instanceof Error ? error.message : String(error)),
  })

  const updateSubPushMutation = useMutation({
    mutationFn: (vars: { id: string; pushMode: ResearchPushMode }) => updateRadarSubscription(vars.id, { pushMode: vars.pushMode }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['research-radar-subs', workspaceId] }),
    onError: error => setRadarError(error instanceof Error ? error.message : String(error)),
  })

  const deleteSubMutation = useMutation({
    mutationFn: (id: string) => deleteRadarSubscription(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['research-radar-subs', workspaceId] }),
    onError: error => setRadarError(error instanceof Error ? error.message : String(error)),
  })

  const updateFeedItemMutation = useMutation({
    mutationFn: (vars: { feedItemId: string; patch: { status?: ActorFeedStatus; starred?: boolean } }) =>
      updateRadarFeedItem(vars.feedItemId, vars.patch),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['research-radar-feed', workspaceId] }),
    onError: error => setRadarError(error instanceof Error ? error.message : String(error)),
  })

  const syncRadarMutation = useMutation({
    mutationFn: (sourceId?: string) => syncRadarSources(sourceId),
    onSuccess: (res) => {
      setRadarError(null)
      setRadarSummary(
        zh
          ? `已同步 ${res.syncedSources} 个订阅源，新增 ${res.newFeedItems} 篇前沿动态${res.retractionAlerts > 0 ? `，检测到 ${res.retractionAlerts} 条撤稿提醒` : ''}${res.failedSources > 0 ? `（${res.failedSources} 个外部源当前离线）` : ''}。`
          : `Synced ${res.syncedSources} sources (${res.newFeedItems} new items).`,
      )
      void queryClient.invalidateQueries({ queryKey: ['research-radar-feed', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['actor-inbox', workspaceId] })
    },
    onError: (error) => {
      setRadarError(error instanceof Error ? error.message : String(error))
    },
  })

  const generateDigestMutation = useMutation({
    mutationFn: (period: 'daily' | 'weekly') => generateRadarDigest(period),
    onSuccess: (res) => {
      setRadarError(null)
      setRadarSummary(zh ? `已生成「${res.digest.title}」并投递至顶栏消息信箱。` : `Generated "${res.digest.title}".`)
      void queryClient.invalidateQueries({ queryKey: ['research-radar-digests', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['actor-inbox', workspaceId] })
    },
    onError: (error) => {
      setRadarError(error instanceof Error ? error.message : String(error))
    },
  })

  const retainHitMutation = useMutation({
    mutationFn: (hit: RetrievalSearchHit) => retainRetrievalItem({ itemId: hit.itemId }),
    onSuccess: (res) => {
      setRadarError(null)
      if (res.retained) {
        setRadarSummary(zh ? `已收藏《${res.item.title}》到统一文献库。` : `Saved "${res.item.title}" to library.`)
        void queryClient.invalidateQueries({ queryKey: ['retrieval-retained-items', workspaceId] })
      } else {
        setRadarSummary(res.rightsDecision.message)
      }
    },
    onError: error => setRadarError(error instanceof Error ? error.message : String(error)),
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
      setWebAcquireUrl('')
      setRadarSummary(zh ? `已采集公开网页《${data.title}》入文献库。` : `Acquired "${data.title}" into library.`)
      void queryClient.invalidateQueries({ queryKey: ['research-papers', workspaceId] })
    },
    onError: (error) => {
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
  const starterGuidelines: readonly GuidelineSearchItem[] = starterGuidelinesQuery.data?.guidelines ?? []

  // Merge retainedItems + savedPapers into a single deduplicated unified library (eliminates split-brain!)
  const unifiedLibrary = useMemo<readonly UnifiedLibraryEntry[]>(() => {
    const entries: UnifiedLibraryEntry[] = []
    const seenKeys = new Set<string>()
    for (const item of retainedItems) {
      const dedupeKey = item.identifiers.doi?.toLowerCase() ?? item.identifiers.pmid ?? item.title.trim().toLowerCase()
      seenKeys.add(dedupeKey)
      entries.push({
        key: `ret-${item.id}`,
        title: item.title,
        summary: item.takeaway || item.abstract,
        journal: item.journal ?? formatSourceKindLabel(item.providerId, zh),
        date: item.publishedAt?.slice(0, 10) ?? item.createdAt.slice(0, 10),
        jurisdiction: formatJurisdictionLabel(item.jurisdiction, zh),
        isOfflineRetained: true,
        readingStatus: 'starred',
        readerArticle: retrievalItemToReader(item),
      })
    }
    for (const paper of savedPapers) {
      const dedupeKey = paper.doi?.toLowerCase() ?? paper.pmid ?? paper.title.trim().toLowerCase()
      if (seenKeys.has(dedupeKey)) continue
      seenKeys.add(dedupeKey)
      entries.push({
        key: `pap-${paper.id}`,
        title: paper.title,
        summary: paper.abstract,
        journal: paper.journal || formatSourceKindLabel(paper.sourceKind, zh),
        date: paper.publishedDate ?? paper.createdAt.slice(0, 10),
        jurisdiction: formatJurisdictionLabel('Global', zh),
        isOfflineRetained: paper.fullTextAvailable,
        readingStatus: paper.readingStatus,
        paperId: paper.id,
        readerArticle: savedPaperToReader(paper),
        rawPaper: paper,
      })
    }
    return entries
  }, [retainedItems, savedPapers, zh])

  const filteredLibrary = useMemo(() => {
    if (libraryFilter === 'offline') return unifiedLibrary.filter(e => e.isOfflineRetained)
    if (libraryFilter === 'unread') return unifiedLibrary.filter(e => e.readingStatus === 'unread')
    if (libraryFilter === 'saved') return unifiedLibrary.filter(e => e.readingStatus === 'starred')
    return unifiedLibrary
  }, [libraryFilter, unifiedLibrary])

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

  const handleExtractFromReader = (article: ReaderArticle) => {
    const locator = article.fullTextSections?.[0]?.locator
      ?? (article.identifiers?.doi ? `DOI:${article.identifiers.doi}` : article.identifiers?.pmid ? `PMID:${article.identifiers.pmid}` : article.title.slice(0, 64))
    setEvidencePrefill({
      paperId: article.paperId ?? null,
      guidelineId: article.guidelineId ?? null,
      sourceLocator: locator,
      sourceQuote: (article.takeaway || article.abstract).slice(0, 280) || null,
      claim: article.takeaway || undefined,
    })
    setActiveTab('evidence-wiki')
  }

  const handleStartProjectFromArticle = (article: ReaderArticle) => {
    setStudySeed({
      articleTitle: article.title,
      articleSummary: article.takeaway || article.abstract.slice(0, 220),
      articleDoi: article.identifiers?.doi,
    })
    setActiveTab('projects')
  }

  const handleSubmitSubscribeDialog = () => {
    const name = subName.trim() || subTarget.trim() || discoverInput.trim()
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

  return (
    <div
      className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-4 sm:px-6"
      data-testid="research-intelligence-workspace"
    >
      {/* Magpie-inspired Calm Single-Row Editorial Search & Controls (no duplicate H1!) */}
      <div className="flex flex-col gap-3 border-b border-border pb-4">
        <div className="flex flex-wrap items-center gap-2">
          <form className="flex min-w-[260px] flex-1 items-center gap-2" onSubmit={handleSubmitSmartSearch}>
            <div className="relative flex-1">
              <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-9 pl-9 text-sm"
                data-testid="research-unified-search-input"
                onChange={e => setSearchInput(e.target.value)}
                placeholder={
                  zh
                    ? '搜索疾病、指南、药品说明书，或直接粘贴 DOI / PMID / NCT 编号…'
                    : 'Search diseases, guidelines, drug labels, or paste a DOI / PMID / NCT…'
                }
                value={searchInput}
              />
            </div>
            <Button
              data-testid="research-unified-search-btn"
              disabled={retrievalSearchQuery.isFetching && legacySearchQuery.isFetching}
              size="sm"
              type="submit"
            >
              {zh ? '检索' : 'Search'}
            </Button>
          </form>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              data-testid="open-search-sources-link"
              onClick={() => onNavigate?.('/settings/search-sources')}
              size="xs"
              type="button"
              variant="ghost"
            >
              <Settings2Icon aria-hidden="true" className="mr-1 size-3.5" />
              {zh ? '检索源' : 'Sources'}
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
              <DialogContent className="sm:max-w-xl">
                <DialogHeader>
                  <DialogTitle>{zh ? '发现并关注医学期刊 / 临床专题' : 'Discover & Follow Medical Sources'}</DialogTitle>
                  <DialogDescription>
                    {zh
                      ? '输入期刊名称或疾病关键词自动匹配（无需手查 ISSN），或直接从专科精选列表一键开启每日早报。'
                      : 'Search by journal title or clinical topic to follow without manually looking up ISSNs.'}
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-4 py-1">
                  {/* Auto-discovery search bar wired to discoverRetrievalSources */}
                  <div className="flex items-center gap-2">
                    <Input
                      onChange={e => setDiscoverInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && discoverInput.trim()) {
                          e.preventDefault()
                          discoverMutation.mutate(discoverInput.trim())
                        }
                      }}
                      placeholder={zh ? '搜期刊（如 Circulation、Stroke）或临床专题（如 急性肾损伤）…' : 'Search journal or topic…'}
                      value={discoverInput}
                    />
                    <Button
                      disabled={!discoverInput.trim() || discoverMutation.isPending}
                      onClick={() => discoverMutation.mutate(discoverInput.trim())}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {discoverMutation.isPending ? (zh ? '匹配中…' : 'Finding…') : (zh ? '自动匹配' : 'Find')}
                    </Button>
                    <Button
                      disabled={!discoverInput.trim() || subscribeMutation.isPending}
                      onClick={() => subscribeMutation.mutate({
                        kind: 'topic-query',
                        name: discoverInput.trim(),
                        query: discoverInput.trim(),
                        filterKeywords: [],
                        pushMode: subPushMode,
                        cadence: 'daily 08:00',
                      })}
                      size="sm"
                      type="button"
                    >
                      {zh ? '按专题关注' : 'Follow Topic'}
                    </Button>
                  </div>

                  {/* Discovered candidates */}
                  {discoverMutation.data && discoverMutation.data.candidates.length > 0 ? (
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-muted-foreground">{zh ? '匹配到的医学源' : 'Matched Sources'}</div>
                      <div className="max-h-40 space-y-1.5 overflow-y-auto">
                        {discoverMutation.data.candidates.slice(0, 6).map((c, idx) => (
                          <div className="flex items-center justify-between gap-2 rounded-md border p-2.5 text-xs" key={`${c.name}-${idx}`}>
                            <div className="min-w-0">
                              <div className="truncate font-medium text-foreground">{c.name}</div>
                              <div className="truncate text-[11px] text-muted-foreground">
                                {formatSourceKindLabel(c.kind, zh)} {c.issn ? `· ISSN ${c.issn}` : ''} {c.description ? `· ${c.description}` : ''}
                              </div>
                            </div>
                            <Button
                              disabled={subscribeMutation.isPending}
                              onClick={() => subscribeMutation.mutate({
                                kind: c.kind,
                                name: c.name,
                                ...(c.issn ? { issn: c.issn } : {}),
                                ...(c.feedUrl ? { feedUrl: c.feedUrl } : {}),
                                ...(c.kind === 'topic-query' ? { query: c.name } : {}),
                                filterKeywords: [],
                                pushMode: subPushMode,
                                cadence: 'daily 08:00',
                              })}
                              size="xs"
                              type="button"
                              variant="outline"
                            >
                              + {zh ? '关注' : 'Follow'}
                            </Button>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {/* Curated Specialty Journal Presets */}
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">{zh ? '专科精选期刊（一键开始追踪）' : 'Curated Medical Journals'}</div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {SPECIALTY_JOURNAL_PRESETS.map(j => (
                        <div className="flex items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/20 px-3 py-2" key={j.issn}>
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-foreground">{j.name}</div>
                            <div className="text-[11px] text-muted-foreground">{zh ? j.tagZh : j.tagEn}</div>
                          </div>
                          <Button
                            disabled={subscribeMutation.isPending}
                            onClick={() => subscribeMutation.mutate({
                              kind: 'journal',
                              name: j.name,
                              issn: j.issn,
                              filterKeywords: [],
                              pushMode: subPushMode,
                              cadence: 'daily 08:00',
                            })}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            + {zh ? '关注' : 'Follow'}
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Manual ISSN / RSS / Keywords collapsible escape hatch */}
                  <Collapsible onOpenChange={setManualSubOpen} open={manualSubOpen}>
                    <CollapsibleTrigger
                      render={<Button className="h-auto w-full justify-between px-2 py-1.5 text-xs" type="button" variant="ghost" />}
                    >
                      <span>{zh ? '高级：手动输入 ISSN / RSS 链接或关键词过滤' : 'Advanced: Manual ISSN / RSS / Keywords'}</span>
                      <ChevronDownIcon aria-hidden="true" className={`size-3.5 transition-transform ${manualSubOpen ? 'rotate-180' : ''}`} />
                    </CollapsibleTrigger>
                    <CollapsiblePanel className="space-y-3 pt-2">
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <div className="space-y-1">
                          <Label>{zh ? '来源类型' : 'Source Type'}</Label>
                          <Select onValueChange={v => { if (v) setSubKind(v as RetrievalSourceKind) }} value={subKind}>
                            <SelectTrigger><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="journal">{zh ? '医学期刊（ISSN）' : 'Journal (ISSN)'}</SelectItem>
                              <SelectItem value="topic-query">{zh ? '疾病或药物专题检索词' : 'Clinical Topic Query'}</SelectItem>
                              <SelectItem value="rss">{zh ? '学会 / 期刊 RSS 链接' : 'RSS / Atom URL'}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-1">
                          <Label>{zh ? '提醒方式' : 'Cadence'}</Label>
                          <Select onValueChange={v => { if (v) setSubPushMode(v as ResearchPushMode) }} value={subPushMode}>
                            <SelectTrigger><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="daily-digest">{zh ? '每日早报汇总' : 'Daily Briefing'}</SelectItem>
                              <SelectItem value="weekly-digest">{zh ? '每周精选汇总' : 'Weekly Digest'}</SelectItem>
                              <SelectItem value="instant">{zh ? '有更新即时提醒' : 'Instant Alert'}</SelectItem>
                              <SelectItem value="feed-only">{zh ? '仅留在今日前沿不打扰' : 'Feed Only'}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <div className="space-y-1">
                          <Label htmlFor="sub-name">{zh ? '显示名称' : 'Display Name'}</Label>
                          <Input id="sub-name" onChange={e => setSubName(e.target.value)} placeholder={zh ? '如：NEJM、急性脑卒中' : 'e.g. NEJM'} value={subName} />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor="sub-target">
                            {subKind === 'journal' ? (zh ? 'ISSN 编号' : 'ISSN') : subKind === 'rss' ? (zh ? 'RSS 地址' : 'Feed URL') : (zh ? '检索词' : 'Query')}
                          </Label>
                          <Input id="sub-target" onChange={e => setSubTarget(e.target.value)} value={subTarget} />
                        </div>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="sub-kw">{zh ? '关键词过滤（可选，逗号分隔）' : 'Filter Keywords (Optional)'}</Label>
                        <Input id="sub-kw" onChange={e => setSubKeywords(e.target.value)} placeholder={zh ? '卒中, 取栓, SGLT2' : 'stroke, SGLT2'} value={subKeywords} />
                      </div>
                    </CollapsiblePanel>
                  </Collapsible>
                </div>
                <DialogFooter>
                  <Button onClick={() => setSubscribeOpen(false)} type="button" variant="ghost">
                    {zh ? '关闭' : 'Close'}
                  </Button>
                  {manualSubOpen ? (
                    <Button
                      disabled={subscribeMutation.isPending || (!subName.trim() && !subTarget.trim())}
                      onClick={handleSubmitSubscribeDialog}
                      type="button"
                    >
                      {zh ? '开始关注' : 'Follow'}
                    </Button>
                  ) : null}
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </div>
        </div>

        {/* Magpie-style subtle Advanced Mode Unlock Ribbon */}
        {advancedMode ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-info/30 bg-accent/35 px-3 py-1.5 text-xs"
            data-testid="research-advanced-mode-ribbon"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary">
                <Code2Icon aria-hidden="true" className="mr-1 size-3" />
                {zh ? '科研高级模式已启用' : 'Research Advanced Mode'}
              </Badge>
              <span className="text-muted-foreground">
                {zh
                  ? '已原地解锁：analysis.py 统计脚本、Study Protocol 参数、8 项防泄漏技术门禁码、Research Bundle 复现包与高级网页/多源专题配置。'
                  : 'Unlocked in-place: analysis.py editor, Study Protocol params, Layer-1 gate codes, Research Bundle & multi-source topic studio.'}
              </span>
            </div>
            <Button onClick={() => setExperienceMode('clinical')} size="xs" type="button" variant="ghost">
              {zh ? '切回临床模式' : 'Clinical Mode'}
            </Button>
          </div>
        ) : null}
      </div>

      {/* 5 Calm Doctor-First Navigation Tabs (preserving existing testids) */}
      <Tabs onValueChange={value => setActiveTab(value as ResearchTabValue)} value={activeTab}>
        <TabsList className="w-full justify-start overflow-x-auto" variant="line">
          <TabsTrigger data-testid="research-tab-today" value="today">
            <NewspaperIcon aria-hidden="true" className="mr-1.5 size-4" />
            <span>{zh ? '今日前沿' : 'Today'}</span>
            {feedItems.length > 0 ? <Badge className="ml-1.5 tabular-nums" variant="secondary">{feedItems.length}</Badge> : null}
          </TabsTrigger>
          <TabsTrigger data-testid="research-tab-topics" value="following">
            <RssIcon aria-hidden="true" className="mr-1.5 size-4" />
            <span>{zh ? '我的关注' : 'Following'}</span>
            {(subscriptions.length + topics.length) > 0 ? (
              <Badge className="ml-1.5 tabular-nums" variant="secondary">{subscriptions.length + topics.length}</Badge>
            ) : null}
          </TabsTrigger>
          <TabsTrigger data-testid="research-tab-library" value="library">
            <BookmarkIcon aria-hidden="true" className="mr-1.5 size-4" />
            <span>{zh ? '我的文献库' : 'Library'}</span>
            {unifiedLibrary.length > 0 ? (
              <Badge className="ml-1.5 tabular-nums" variant="secondary">{unifiedLibrary.length}</Badge>
            ) : null}
          </TabsTrigger>
          <TabsTrigger data-testid="research-tab-evidence-wiki" value="evidence-wiki">
            <BookMarkedIcon aria-hidden="true" className="mr-1.5 size-4" />
            <span>{zh ? '证据与笔记' : 'Evidence & Notes'}</span>
            {evidenceRecords.length > 0 ? (
              <Badge className="ml-1.5 tabular-nums" variant="secondary">{evidenceRecords.length}</Badge>
            ) : null}
          </TabsTrigger>
          <TabsTrigger data-testid="research-tab-projects" value="projects">
            <FlaskConicalIcon aria-hidden="true" className="mr-1.5 size-4" />
            <span>{zh ? '临床研究' : 'Studies'}</span>
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: 今日前沿 (Magpie × Nature Front Page + Zero-Empty-Desert Starter) */}
        <TabsContent className="mt-4" value="today">
          <RadarTodayTab
            advancedMode={advancedMode}
            detectedInput={retrievalSearchQuery.data?.detectedInput ?? null}
            digests={digests}
            feedItems={feedItems}
            isBootstrapping={bootstrapDefaultsMutation.isPending}
            isGeneratingDigest={generateDigestMutation.isPending}
            isSearching={retrievalSearchQuery.isFetching || legacySearchQuery.isFetching}
            isSyncing={syncRadarMutation.isPending}
            legacySearchResult={legacySearchQuery.data ?? null}
            locale={locale}
            onBootstrapDefaults={() => bootstrapDefaultsMutation.mutate()}
            onClearSearch={() => {
              setSubmittedSearch(null)
              setSearchInput('')
            }}
            onGenerateDigest={() => generateDigestMutation.mutate('daily')}
            onManageSubscriptions={() => setActiveTab('following')}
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
            onStartProjectFromArticle={handleStartProjectFromArticle}
            onSyncNow={() => syncRadarMutation.mutate(undefined)}
            onUpdateFeedItem={(feedItemId, patch) => updateFeedItemMutation.mutate({ feedItemId, patch })}
            searchHits={submittedSearch ? (retrievalSearchQuery.data?.hits ?? []) : null}
            searchQueryText={submittedSearch?.query ?? ''}
            starterGuidelines={starterGuidelines}
            subscriptions={subscriptions}
            syncError={radarError}
            syncSummary={radarSummary}
          />
        </TabsContent>

        {/* Tab 2: 我的关注 (Clean unified Following + optional collapsible legacy topics) */}
        <TabsContent className="mt-4 space-y-5" value="following">
          <FollowingSubscriptionsTab
            digests={digests}
            isBootstrapping={bootstrapDefaultsMutation.isPending}
            isGeneratingDigest={generateDigestMutation.isPending}
            isSyncing={syncRadarMutation.isPending}
            locale={locale}
            onBootstrapDefaults={() => bootstrapDefaultsMutation.mutate()}
            onChangePushMode={(id, pushMode) => updateSubPushMutation.mutate({ id, pushMode })}
            onDeleteSubscription={id => deleteSubMutation.mutate(id)}
            onGenerateDigest={period => generateDigestMutation.mutate(period)}
            onOpenSubscribeDialog={() => setSubscribeOpen(true)}
            onSyncSource={sourceId => syncRadarMutation.mutate(sourceId)}
            onToggleSubscription={(id, enabled) => toggleSubMutation.mutate({ id, enabled })}
            subscriptions={subscriptions}
          />

          {/* Existing multi-source topics remain accessible without overwhelming default first paint */}
          {topics.length > 0 || advancedMode ? (
            <Collapsible
              onOpenChange={setAdvancedTopicsOpen}
              open={advancedTopicsOpen || topics.length > 0 || advancedMode}
            >
              <CollapsibleTrigger
                render={<Button className="h-auto w-full justify-between px-3 py-2 text-xs" type="button" variant="outline" />}
              >
                <span className="font-medium">
                  {zh ? `多源检索专题配置（${topics.length} 个已保存专题）` : `Multi-Source Research Topics (${topics.length})`}
                </span>
                <ChevronDownIcon aria-hidden="true" className="size-3.5" />
              </CollapsibleTrigger>
              <CollapsiblePanel className="mt-3">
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
              </CollapsiblePanel>
            </Collapsible>
          ) : null}
        </TabsContent>

        {/* Tab 3: 统一文献库 (Single deduplicated view — no duplicate search bar!) */}
        <TabsContent className="mt-4 space-y-4" value="library">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SegmentedControl
              aria-label={zh ? '文献库筛选' : 'Library filter'}
              onValueChange={v => {
                if (v === 'all' || v === 'offline' || v === 'unread' || v === 'saved') setLibraryFilter(v)
              }}
              value={libraryFilter}
            >
              <SegmentedControlItem value="all">
                {zh ? `全部文献 (${unifiedLibrary.length})` : `All (${unifiedLibrary.length})`}
              </SegmentedControlItem>
              <SegmentedControlItem value="offline">
                {zh ? `离线全文 (${unifiedLibrary.filter(e => e.isOfflineRetained).length})` : 'Offline Full-Text'}
              </SegmentedControlItem>
              <SegmentedControlItem value="unread">
                {zh ? `待精读 (${unifiedLibrary.filter(e => e.readingStatus === 'unread').length})` : 'Unread'}
              </SegmentedControlItem>
              <SegmentedControlItem value="saved">
                {zh ? `已收藏 (${unifiedLibrary.filter(e => e.readingStatus === 'starred').length})` : 'Starred'}
              </SegmentedControlItem>
            </SegmentedControl>

            {advancedMode ? (
              <div className="flex items-center gap-1.5">
                <Input
                  aria-label={zh ? '公开医学网页 URL 采集' : 'Acquire public medical web page'}
                  className="h-8 w-64 text-xs"
                  onChange={e => setWebAcquireUrl(e.target.value)}
                  placeholder={zh ? '粘贴白名单指南网页 URL 采收入库…' : 'Paste allowed guideline URL…'}
                  value={webAcquireUrl}
                />
                <Button
                  disabled={!webAcquireUrl.trim() || acquireWebMutation.isPending}
                  onClick={() => acquireWebMutation.mutate(webAcquireUrl.trim())}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <GlobeIcon aria-hidden="true" className="mr-1 size-3" />
                  {zh ? '网页采集' : 'Acquire'}
                </Button>
              </div>
            ) : null}
          </div>

          {acquireWebError ? (
            <p className="text-xs text-destructive">{acquireWebError}</p>
          ) : null}

          {filteredLibrary.length === 0 ? (
            <Card>
              <CardContent className="flex flex-col items-center gap-2 py-10 text-center">
                <BookmarkCheckIcon aria-hidden="true" className="size-7 text-muted-foreground/60" />
                <div className="text-sm font-medium text-foreground">
                  {zh ? '文献库中暂无符合当前筛选的记录' : 'No literature matching this filter yet'}
                </div>
                <p className="max-w-md text-xs text-muted-foreground">
                  {zh
                    ? '在「今日前沿」或顶部智能检索框中搜索疾病/指南并点击「收藏」，即可统一沉淀至此并在证据笔记与课题中直接引用。'
                    : 'Save articles from Today or Smart Search to build your searchable clinical library.'}
                </p>
                <Button onClick={() => setActiveTab('today')} size="xs" type="button" variant="outline">
                  <SparklesIcon aria-hidden="true" className="mr-1 size-3" />
                  {zh ? '前往今日前沿浏览' : 'Go to Today'}
                </Button>
              </CardContent>
            </Card>
          ) : (
            <div className="divide-y divide-border rounded-lg border border-border bg-card" data-testid="unified-research-library">
              {filteredLibrary.map(entry => (
                <article className="space-y-2 p-4 transition-colors hover:bg-muted/25" key={entry.key}>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-info">{entry.journal}</span>
                      <span className="tabular-nums">· {entry.date}</span>
                      {entry.jurisdiction ? <Badge variant="outline">{entry.jurisdiction}</Badge> : null}
                      {entry.isOfflineRetained ? (
                        <Badge variant="secondary">{zh ? '离线可搜' : 'Offline'}</Badge>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1">
                      {entry.paperId ? (
                        <Button
                          onClick={() => paperStatusMutation.mutate({
                            paperId: entry.paperId!,
                            readingStatus: entry.readingStatus === 'read' ? 'starred' : 'read',
                          })}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          {entry.readingStatus === 'read' ? (zh ? '已精读' : 'Read') : (zh ? '标已读' : 'Mark Read')}
                        </Button>
                      ) : null}
                      <Button onClick={() => handleOpenReader(entry.readerArticle)} size="xs" type="button" variant="outline">
                        {zh ? '精读' : 'Read'}
                      </Button>
                      <Button onClick={() => handleExtractFromReader(entry.readerArticle)} size="xs" type="button" variant="ghost">
                        {zh ? '提炼证据' : 'Extract PICO'}
                      </Button>
                      <Button onClick={() => handleStartProjectFromArticle(entry.readerArticle)} size="xs" type="button" variant="ghost">
                        {zh ? '发起课题' : 'Start Study'}
                      </Button>
                    </div>
                  </div>
                  <Button
                    className="h-auto justify-start p-0 text-left font-serif text-base leading-snug font-semibold text-foreground whitespace-normal hover:text-info"
                    onClick={() => handleOpenReader(entry.readerArticle)}
                    type="button"
                    variant="link"
                  >
                    {entry.title}
                  </Button>
                  <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{entry.summary}</p>
                </article>
              ))}
            </div>
          )}
        </TabsContent>

        {/* Tab 4: 证据与笔记 */}
        <TabsContent className="mt-4" value="evidence-wiki">
          <EvidenceWikiTab
            advancedMode={advancedMode}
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
            retainedItems={retainedItems}
            savedPapers={savedPapers}
            savingEvidence={createEvidenceMutation.isPending}
            savingWiki={upsertWikiMutation.isPending}
            wikiHits={wikiQuery.data?.hits}
            wikiPages={wikiPages}
          />
        </TabsContent>

        {/* Tab 5: 临床研究流水线 */}
        <TabsContent className="mt-4" value="projects">
          <ProjectsStudioTab
            advancedMode={advancedMode}
            evidenceRecords={evidenceRecords}
            initialProjectId={targetProjectId}
            initialSeed={studySeed}
            locale={locale}
            onConsumeProjectId={() => setTargetProjectId(null)}
            onConsumeSeed={() => setStudySeed(null)}
            onNavigate={onNavigate}
            savedPapers={savedPapers}
            session={session}
          />
        </TabsContent>
      </Tabs>

      {/* Nature × Magpie Full-Height Article Reader with Inline PICO & Context-Preserving Study Launch */}
      <ArticleReaderSheet
        advancedMode={advancedMode}
        article={readerArticle}
        locale={locale}
        onCreateEvidence={handleExtractFromReader}
        onOpenChange={setReaderOpen}
        onRetained={() => {
          void queryClient.invalidateQueries({ queryKey: ['retrieval-retained-items', workspaceId] })
          void queryClient.invalidateQueries({ queryKey: ['research-radar-feed', workspaceId] })
        }}
        onSaveInlineEvidence={async (input) => {
          await createEvidenceMutation.mutateAsync(input)
        }}
        onSelectRelated={item => setReaderArticle(retrievalItemToReader(item))}
        onStartProject={handleStartProjectFromArticle}
        open={readerOpen}
      />
    </div>
  )
}
