import type { SessionContext } from '@clinmesh/contracts/his'
import type {
  AcquireWebResponse,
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
  UpdateResearchSourceConfigRequest,
  UpsertLlmWikiPageRequest,
} from '@clinmesh/contracts/research'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookMarkedIcon, FlaskConicalIcon, FolderKanbanIcon, SearchIcon, Settings2Icon, ShieldCheckIcon } from 'lucide-react'
import { useState } from 'react'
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
  updateResearchSourceConfig,
  upsertLlmWikiPage,
} from './api.ts'
import { EvidenceWikiTab, type EvidencePrefill } from './evidence-wiki-tab.tsx'
import { FeedLibraryTab } from './feed-library-tab.tsx'
import { ProjectsStudioTab } from './projects-studio-tab.tsx'
import { SourceConfigSheet, type ResearchLocale } from './source-config-sheet.tsx'
import { TopicsTab } from './topics-tab.tsx'

type ResearchTabValue = 'feed' | 'topics' | 'evidence-wiki' | 'projects'

interface SubmittedSearchState {
  readonly query: string
  readonly nonce: number
}

export interface ResearchIntelligenceWorkspaceProps {
  readonly locale: ResearchLocale
  readonly session: SessionContext
  readonly onNavigate?: ((path: string) => void) | undefined
}

export function ResearchIntelligenceWorkspace({
  locale,
  session,
  onNavigate,
}: ResearchIntelligenceWorkspaceProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const workspaceId = session.actor.workspaceId
  const isAdmin = session.actor.roleCode === 'administrator'

  const [activeTab, setActiveTab] = useState<ResearchTabValue>('feed')
  const [sourceSheetOpen, setSourceSheetOpen] = useState(false)
  const [submittedSearch, setSubmittedSearch] = useState<SubmittedSearchState | null>(null)
  const [acquiredWeb, setAcquiredWeb] = useState<AcquireWebResponse | null>(null)
  const [acquireWebError, setAcquireWebError] = useState<string | null>(null)
  const [lastSyncSummary, setLastSyncSummary] = useState<SyncResearchTopicResponse | null>(null)
  const [topicError, setTopicError] = useState<string | null>(null)
  const [sourceConfigError, setSourceConfigError] = useState<string | null>(null)
  const [evidenceError, setEvidenceError] = useState<string | null>(null)
  const [evidencePrefill, setEvidencePrefill] = useState<EvidencePrefill | null>(null)
  const [exportedDraft, setExportedDraft] = useState<OfflineKnowledgeCandidateDraft | null>(null)
  const [wikiSearchQuery, setWikiSearchQuery] = useState('')

  const sourceConfigQuery = useQuery({
    queryKey: ['research-source-config', workspaceId],
    queryFn: ({ signal }) => getResearchSourceConfig(signal),
  })

  const topicsQuery = useQuery({
    queryKey: ['research-topics', workspaceId],
    queryFn: ({ signal }) => listResearchTopics(signal),
  })

  const papersQuery = useQuery({
    queryKey: ['research-papers', workspaceId],
    queryFn: ({ signal }) => listResearchPapers(undefined, signal),
  })

  const evidenceQuery = useQuery({
    queryKey: ['research-evidence', workspaceId],
    queryFn: ({ signal }) => listEvidenceRecords(undefined, signal),
  })

  const wikiQuery = useQuery({
    queryKey: ['research-wiki', workspaceId, wikiSearchQuery],
    queryFn: ({ signal }) => listLlmWikiPages(wikiSearchQuery || undefined, signal),
  })

  // Abortable TanStack Query keyed on submitted search params prevents out-of-order overwrites.
  const searchQueryKey = ['research-unified-search', workspaceId, submittedSearch?.query ?? '', submittedSearch?.nonce ?? 0] as const
  const searchQuery = useQuery({
    queryKey: searchQueryKey,
    enabled: submittedSearch !== null && submittedSearch.query.length > 0,
    queryFn: ({ signal }) => searchUnifiedResearch({ q: submittedSearch?.query ?? '' }, signal),
  })

  const savePaperMutation = useMutation({
    mutationFn: (paper: ExternalPaperCandidate) => {
      const { alreadySaved: _a, savedPaperId: _s, ...candidate } = paper
      return saveResearchPaper({ paper: candidate })
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['research-papers', workspaceId] })
      if (submittedSearch !== null) {
        queryClient.setQueryData<UnifiedResearchSearchResult | undefined>(
          searchQueryKey,
          (prev) => {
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
          },
        )
      }
    },
  })

  const paperStatusMutation = useMutation({
    mutationFn: ({ paperId, readingStatus }: { paperId: string; readingStatus: ResearchReadingStatus }) =>
      updateResearchPaperStatus(paperId, { readingStatus }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['research-papers', workspaceId] })
    },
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
    onError: (error) => {
      setTopicError(error instanceof Error ? error.message : String(error))
    },
  })

  const syncTopicMutation = useMutation({
    mutationFn: (topicId: string) => syncResearchTopic(topicId),
    onSuccess: (summary) => {
      setTopicError(null)
      setLastSyncSummary(summary)
      void queryClient.invalidateQueries({ queryKey: ['research-topics', workspaceId] })
      void queryClient.invalidateQueries({ queryKey: ['research-papers', workspaceId] })
    },
    onError: (error) => {
      setTopicError(error instanceof Error ? error.message : String(error))
    },
  })

  const deleteTopicMutation = useMutation({
    mutationFn: (topicId: string) => deleteResearchTopic(topicId),
    onSuccess: () => {
      setTopicError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-topics', workspaceId] })
    },
    onError: (error) => {
      setTopicError(error instanceof Error ? error.message : String(error))
    },
  })

  const updateSourceConfigMutation = useMutation({
    mutationFn: (input: UpdateResearchSourceConfigRequest) => updateResearchSourceConfig(input),
    onSuccess: () => {
      setSourceConfigError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-source-config', workspaceId] })
      setSourceSheetOpen(false)
    },
    onError: (error) => {
      setSourceConfigError(error instanceof Error ? error.message : String(error))
    },
  })

  const createEvidenceMutation = useMutation({
    mutationFn: (input: CreateEvidenceRecordRequest) => createEvidenceRecord(input),
    onSuccess: () => {
      setEvidenceError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-evidence', workspaceId] })
    },
    onError: (error) => {
      setEvidenceError(error instanceof Error ? error.message : String(error))
    },
  })

  const updateEvidenceMutation = useMutation({
    mutationFn: ({
      evidenceId,
      reviewStatus,
    }: {
      evidenceId: string
      reviewStatus: ResearchEvidenceReviewStatus
    }) => updateEvidenceRecord(evidenceId, { reviewStatus }),
    onSuccess: () => {
      setEvidenceError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-evidence', workspaceId] })
    },
    onError: (error) => {
      setEvidenceError(error instanceof Error ? error.message : String(error))
    },
  })

  const exportDraftMutation = useMutation({
    mutationFn: (evidenceId: string) => exportOfflineKnowledgeCandidateDraft(evidenceId),
    onSuccess: (draft) => {
      setEvidenceError(null)
      setExportedDraft(draft)
    },
    onError: (error) => {
      setEvidenceError(error instanceof Error ? error.message : String(error))
    },
  })

  const upsertWikiMutation = useMutation({
    mutationFn: ({ slug, input }: { slug: string; input: UpsertLlmWikiPageRequest }) =>
      upsertLlmWikiPage(slug, input),
    onSuccess: () => {
      setEvidenceError(null)
      void queryClient.invalidateQueries({ queryKey: ['research-wiki', workspaceId] })
    },
    onError: (error) => {
      setEvidenceError(error instanceof Error ? error.message : String(error))
    },
  })

  const savedPapers = papersQuery.data?.papers ?? []
  const topics = topicsQuery.data?.topics ?? []
  const evidenceRecords = evidenceQuery.data?.evidence ?? []
  const wikiPages = wikiQuery.data?.pages ?? []
  const searchResult = searchQuery.data
  const searchError = searchQuery.error
    ? (searchQuery.error instanceof Error ? searchQuery.error.message : String(searchQuery.error))
    : null
  const guidelineSourceCount = searchResult?.guidelineSourceCount ?? sourceConfigQuery.data?.guidelineSourceCount ?? 0
  const guidelineCorpusAvailable = searchResult?.guidelineCorpusAvailable ?? sourceConfigQuery.data?.guidelineCorpusAvailable ?? false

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

  return (
    <div
      className="flex flex-col gap-5"
      data-testid="research-intelligence-workspace"
    >
      {/* Top Header & KPI Strip */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-lg font-semibold text-foreground">
              {zh ? '科研与指南情报工作台' : 'Research & Guideline Intelligence'}
            </h1>
            <Badge variant="warning">
              <ShieldCheckIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '探索性科研知识（与临床规则隔离）' : 'Exploratory Research Only'}</span>
            </Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {zh
              ? '统一检索外部学术文献与本地离线医学指南库，沉淀跨 Epoch 持久文献库、PICO 证据卡片与可检索 LLM Wiki。'
              : 'Unified search over academic APIs and the local offline clinical guideline corpus, with cross-Epoch paper library, PICO evidence cards, and searchable LLM Wiki.'}
          </p>
        </div>
        <Button
          data-testid="header-source-config-btn"
          onClick={() => setSourceSheetOpen(true)}
          size="sm"
          type="button"
          variant="outline"
        >
          <Settings2Icon aria-hidden="true" className="size-4" />
          <span>{zh ? '数据源配置' : 'Source Settings'}</span>
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="text-xs">{zh ? '已保存文献 / 已收藏' : 'Saved / Starred Papers'}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {savedPapers.length} / {savedPapers.filter(p => p.readingStatus === 'starred').length}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-[11px] text-muted-foreground">
            {zh ? '自动按 PMID/DOI 去重，跨 Epoch 存续' : 'PMID/DOI deduplicated, survives Epoch resets'}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="text-xs">{zh ? '关注课题' : 'Research Topics'}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{topics.length}</CardTitle>
          </CardHeader>
          <CardContent className="text-[11px] text-muted-foreground">
            {zh ? '支持多学术源一键增量同步' : 'One-click multi-source incremental sync'}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="text-xs">{zh ? 'PICO 证据 / LLM Wiki' : 'Evidence / Wiki Pages'}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {evidenceRecords.length} / {wikiPages.length}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-[11px] text-muted-foreground">
            {zh ? '临床知识防火墙严格隔离' : 'Hard Clinical Knowledge Firewall enforced'}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="text-xs">{zh ? '离线医学指南全文库' : 'Offline Guideline Corpus'}</CardDescription>
            <CardTitle className="text-2xl tabular-nums" data-testid="guideline-source-count-kpi">
              {guidelineSourceCount}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-[11px] text-muted-foreground">
            {guidelineCorpusAvailable
              ? (zh ? '只读挂载 · 与外部论文并排对照' : 'Read-only mount · Cross-checked with papers')
              : (zh ? '当前实例未挂载离线指南库' : 'Offline guideline corpus not mounted')}
          </CardContent>
        </Card>
      </div>

      {/* Main 4 Tabs */}
      <Tabs
        onValueChange={(val) => {
          if (val === 'feed' || val === 'topics' || val === 'evidence-wiki' || val === 'projects') {
            setActiveTab(val)
          }
        }}
        value={activeTab}
      >
        <TabsList>
          <TabsTrigger data-testid="research-tab-feed" value="feed">
            <SearchIcon aria-hidden="true" className="size-4" />
            <span>{zh ? '论文与指南检索' : 'Feed & Library'}</span>
          </TabsTrigger>
          <TabsTrigger data-testid="research-tab-topics" value="topics">
            <FolderKanbanIcon aria-hidden="true" className="size-4" />
            <span>{zh ? '关注课题' : 'Topics'}</span>
          </TabsTrigger>
          <TabsTrigger data-testid="research-tab-evidence-wiki" value="evidence-wiki">
            <BookMarkedIcon aria-hidden="true" className="size-4" />
            <span>{zh ? '证据库与 LLM Wiki' : 'Evidence & Wiki'}</span>
          </TabsTrigger>
          <TabsTrigger data-testid="research-tab-projects" value="projects">
            <FlaskConicalIcon aria-hidden="true" className="size-4" />
            <span>{zh ? '科研项目与复现包' : 'Projects & Bundles'}</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent className="mt-3" value="feed">
          <FeedLibraryTab
            acquiredWeb={acquiredWeb}
            acquireWebError={acquireWebError}
            acquiringWeb={acquireWebMutation.isPending}
            locale={locale}
            onAcquireWeb={url => acquireWebMutation.mutate(url)}
            onExtractEvidenceFromGuideline={handleExtractFromGuideline}
            onExtractEvidenceFromPaper={handleExtractFromPaper}
            onSaveExternalPaper={paper => savePaperMutation.mutate(paper)}
            onSearch={(q) => {
              const trimmed = q.trim()
              if (trimmed.length === 0) return
              setSubmittedSearch(prev => ({
                query: trimmed,
                nonce: (prev?.nonce ?? 0) + 1,
              }))
            }}
            onUpdatePaperStatus={(paperId, readingStatus) =>
              paperStatusMutation.mutate({ paperId, readingStatus })}
            savedPapers={savedPapers}
            searchError={searchError}
            searching={searchQuery.isFetching}
            searchResult={searchResult}
            sourceConfig={sourceConfigQuery.data}
          />
        </TabsContent>

        <TabsContent className="mt-3" value="topics">
          <TopicsTab
            creating={createTopicMutation.isPending}
            errorMessage={topicError}
            lastSyncSummary={lastSyncSummary}
            locale={locale}
            onCreateTopic={(input, callbacks) =>
              createTopicMutation.mutate(input, {
                onSuccess: () => callbacks?.onSuccess?.(),
              })}
            onDeleteTopic={topicId => deleteTopicMutation.mutate(topicId)}
            onOpenSourceConfig={() => setSourceSheetOpen(true)}
            onSyncTopic={topicId => syncTopicMutation.mutate(topicId)}
            sourceConfig={sourceConfigQuery.data}
            syncingTopicId={syncTopicMutation.isPending ? (syncTopicMutation.variables ?? null) : null}
            topics={topics}
          />
        </TabsContent>

        <TabsContent className="mt-3" value="evidence-wiki">
          <EvidenceWikiTab
            errorMessage={evidenceError}
            evidenceRecords={evidenceRecords}
            exportedDraft={exportedDraft}
            locale={locale}
            onClearPrefill={() => setEvidencePrefill(null)}
            onCreateEvidence={(input, callbacks) =>
              createEvidenceMutation.mutate(input, {
                onSuccess: () => callbacks?.onSuccess?.(),
              })}
            onExportOfflineDraft={evidenceId => exportDraftMutation.mutate(evidenceId)}
            onSearchWiki={q => setWikiSearchQuery(q)}
            onUpdateEvidenceStatus={(evidenceId, reviewStatus) =>
              updateEvidenceMutation.mutate({ evidenceId, reviewStatus })}
            onUpsertWikiPage={(slug, input, callbacks) =>
              upsertWikiMutation.mutate(
                { slug, input },
                { onSuccess: () => callbacks?.onSuccess?.() },
              )}
            prefill={evidencePrefill}
            savedPapers={savedPapers}
            savingEvidence={createEvidenceMutation.isPending}
            savingWiki={upsertWikiMutation.isPending}
            wikiHits={wikiQuery.data?.hits}
            wikiPages={wikiPages}
          />
        </TabsContent>

        <TabsContent className="mt-3" value="projects">
          {activeTab === 'projects' ? (
            <ProjectsStudioTab
              evidenceRecords={evidenceRecords}
              locale={locale}
              onNavigate={onNavigate}
              savedPapers={savedPapers}
              session={session}
            />
          ) : null}
        </TabsContent>
      </Tabs>

      <SourceConfigSheet
        config={sourceConfigQuery.data}
        errorMessage={sourceConfigError}
        isAdmin={isAdmin}
        locale={locale}
        onOpenChange={setSourceSheetOpen}
        onSave={(input, callbacks) =>
          updateSourceConfigMutation.mutate(input, {
            onSuccess: () => callbacks?.onSuccess?.(),
          })}
        open={sourceSheetOpen}
        saving={updateSourceConfigMutation.isPending}
      />
    </div>
  )
}
