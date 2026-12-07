// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import {
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
  type EvidenceRecord,
  type LlmWikiPage,
  type ResearchPaper,
  type ResearchSourceConfig,
  type ResearchTopic,
  type UnifiedResearchSearchResult,
} from '@clinmesh/contracts/research'
import { buildDefaultContentRights, type ResearchActorFeedItem, type SearchSourceProviderSetting } from '@clinmesh/contracts/retrieval'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SearchSourcesSettingsPage } from '../settings/search-sources-settings-page.tsx'
import { ResearchIntelligenceWorkspace } from './research-intelligence-workspace.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      {ui}
    </QueryClientProvider>,
  )
}

const DEMO_SESSION: SessionContext = {
  actor: {
    actorId: 'actor-doctor-1',
    displayName: '林医生',
    email: 'doctor@demo.clinmesh.local',
    epoch: 'epoch-1',
    practitionerId: 'prac-1',
    practitionerRoleId: 'pr-1',
    roleCode: 'outpatient-doctor',
    roleDisplay: '门诊医生',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [{ roleCode: 'outpatient-doctor', roleDisplay: '门诊医生' }],
  workspace: {
    activeEpoch: 'epoch-1',
    scenarioId: 'demo',
    scenarioRunId: 'run-1',
    virtualDate: '2026-12-07',
    workspaceId: 'workspace-demo',
    workspaceName: '合成市立医院演示空间',
  },
} as unknown as SessionContext

const SAMPLE_CONFIG: ResearchSourceConfig = {
  pubmed: { enabled: true, email: 'research@clinmesh.local', hasApiKey: false },
  europePmc: { enabled: true, preferFullTextXml: true },
  openalex: { enabled: true, mailto: 'research@clinmesh.local' },
  clinicalTrials: { enabled: true },
  preprints: { enabled: true, includeArxiv: true, includeBiorxiv: true, includeMedrxiv: true },
  zoteroLocal: { enabled: false, baseUrl: 'http://127.0.0.1:23119' },
  firecrawl: { enabled: false, allowedDomains: ['who.int'], hasApiKey: false },
  guidelineCorpusAvailable: true,
  guidelineSourceCount: 12,
}

const SAMPLE_FEED: ResearchActorFeedItem[] = [
  {
    id: 'rfeed-1',
    workspaceId: 'workspace-demo',
    actorId: 'actor-doctor-1',
    itemId: 'ret_lead_1',
    subscriptionId: 'rsub-1',
    matchReason: '来自您关注的「NEJM」· 卒中',
    status: 'unread',
    starred: false,
    deliveredAt: null,
    createdAt: '2026-12-07T08:00:00Z',
    updatedAt: '2026-12-07T08:00:00Z',
    item: {
      id: 'ret_lead_1',
      workspaceId: 'workspace-demo',
      kind: 'paper',
      title: '大核心急性缺血性卒中发病 24 小时内血管内取栓 RCT 突破',
      abstract: '多中心随机对照研究显示，大核心梗死患者发病 24 小时内取栓显著改善 90 天功能独立率。',
      takeaway: 'ASPECTS 3-5 分的大核心梗死患者 24h 内取栓使 mRS 0-2 比例提升 17%。',
      keyMetrics: [
        { value: '+17%', label: '90天功能独立率' },
        { value: '1,020', label: '纳入患者数' },
        { value: 'p<0.001', label: '主要终点显著性' },
      ],
      authors: ['Li W', 'Wang Y'],
      journal: 'NEJM',
      publishedAt: '2026-12-05',
      url: 'https://doi.org/10.1056/nejmoa2600001',
      identifiers: { doi: '10.1056/nejmoa2600001' },
      canonicalKey: 'doi:10.1056/nejmoa2600001',
      providerId: 'crossref',
      jurisdiction: 'Global',
      retention: 'reference-only',
      indexedInFts5: false,
      fullTextSections: [],
      retractionStatus: 'active',
      isPreprint: false,
      rights: buildDefaultContentRights({ isOpenAccessCcBy: true }),
      metadata: {},
      createdAt: '2026-12-07T08:00:00Z',
      updatedAt: '2026-12-07T08:00:00Z',
    },
  },
]

const SAMPLE_PAPERS: ResearchPaper[] = [
  {
    id: 'rpap-1',
    workspaceId: 'workspace-demo',
    pmid: '36331190',
    doi: '10.1056/nejmoa2204233',
    pmcid: 'PMC7614055',
    arxivId: null,
    nctId: null,
    sourceKind: 'europe-pmc',
    title: 'Empagliflozin in Patients with Chronic Kidney Disease',
    abstract: 'EMPA-KIDNEY demonstrated kidney protection with empagliflozin.',
    authors: ['Herrington WG', 'Staplin N'],
    journal: 'N Engl J Med',
    publishedDate: '2023-01-12',
    url: 'https://europepmc.org/article/PMC/PMC7614055',
    versionLabel: 'published',
    isPreprint: false,
    retractionStatus: 'active',
    citationCount: 1620,
    fullTextLicense: 'cc-by',
    fullTextAvailable: true,
    fullTextSections: [
      {
        heading: 'Results',
        text: 'Primary composite outcome HR 0.72 (95% CI 0.64 to 0.82).',
        locator: 'PMCID:PMC7614055 §Results',
      },
    ],
    readingStatus: 'unread',
    feedbackNotes: null,
    topicIds: ['rtop-1'],
    createdAt: '2026-12-03T09:00:00Z',
    updatedAt: '2026-12-03T09:00:00Z',
  },
]

const SAMPLE_TOPICS: ResearchTopic[] = [
  {
    id: 'rtop-1',
    workspaceId: 'workspace-demo',
    ownerId: 'actor-doctor-1',
    title: '心肾保护与 SGLT2i',
    description: '追踪慢性肾脏病与心衰关键研究',
    queries: ['empagliflozin chronic kidney disease'],
    preferredJournals: ['NEJM'],
    meshTerms: ['Renal Insufficiency, Chronic'],
    relatedDatasetIds: [],
    enabledSources: ['pubmed', 'europe-pmc', 'openalex', 'clinicaltrials'],
    refreshPolicy: 'daily',
    lastSyncedAt: '2026-12-03T08:00:00Z',
    paperCount: 1,
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-03T08:00:00Z',
  },
]

const SAMPLE_EVIDENCE: EvidenceRecord[] = [
  {
    id: 'revi-1',
    workspaceId: 'workspace-demo',
    paperId: 'rpap-1',
    guidelineId: null,
    claim: '恩格列净显著降低 CKD 患者肾脏进展或心血管死亡风险',
    population: '成人慢性肾脏病患者',
    intervention: '恩格列净 10 mg qd',
    comparator: '安慰剂',
    outcome: '肾脏进展或心血管死亡复合终点',
    studyDesign: 'rct',
    effectEstimate: 'HR 0.72',
    confidenceInterval: '95% CI 0.64-0.82',
    limitations: '中位随访 2.0 年',
    sourceLocator: 'PMCID:PMC7614055 §Results',
    sourceQuote: 'Primary composite outcome HR 0.72',
    reviewStatus: 'draft',
    contradictionFlags: [],
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    createdByActorId: 'actor-doctor-1',
    reviewedByActorId: null,
    createdAt: '2026-12-03T10:00:00Z',
    updatedAt: '2026-12-03T10:00:00Z',
  },
]

const SAMPLE_WIKI: LlmWikiPage[] = [
  {
    id: 'rwik-1',
    workspaceId: 'workspace-demo',
    slug: 'sglt2-ckd-synthesis',
    title: 'SGLT2 抑制剂与心肾保护综述',
    summary: '综合 EMPA-KIDNEY 与 KDIGO 2024 指南核心证据',
    markdownBody: '## 核心证据\n- 恩格列净降低心肾复合终点风险 [PMCID:PMC7614055 §Results]。',
    tags: ['CKD', 'SGLT2i'],
    sourcePaperIds: ['rpap-1'],
    evidenceRecordIds: ['revi-1'],
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    updatedByActorId: 'actor-doctor-1',
    createdAt: '2026-12-03T10:00:00Z',
    updatedAt: '2026-12-03T10:00:00Z',
    version: 1,
  },
]

const SAMPLE_SEARCH_RESULT: UnifiedResearchSearchResult = {
  query: 'empagliflozin',
  clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
  externalPapers: [
    {
      pmid: null,
      doi: '10.1000/retracted.2024.001',
      pmcid: null,
      arxivId: '2501.01234v1',
      nctId: null,
      sourceKind: 'preprints',
      title: 'Preprint Study with Retraction Notice on Kidney Risk',
      abstract: 'Sample preprint that has been retracted.',
      authors: ['Alice Chen'],
      journal: 'medRxiv',
      publishedDate: '2025-01-15',
      url: 'https://arxiv.org/abs/2501.01234v1',
      versionLabel: 'v1',
      isPreprint: true,
      retractionStatus: 'retracted',
      citationCount: 5,
      fullTextLicense: 'cc-by',
      fullTextAvailable: true,
      fullTextSections: [],
      alreadySaved: false,
      savedPaperId: null,
    },
  ],
  savedPapers: SAMPLE_PAPERS,
  guidelines: [
    {
      id: 'gl-kdigo-1',
      title: 'KDIGO 2024 Chronic Kidney Disease Guideline',
      publisher: 'KDIGO',
      documentType: 'guideline',
      version: '2024.1',
      url: 'https://kdigo.org/guidelines/ckd-evaluation-and-management/',
      locator: 'PDF 物理第 42 页 §3.7.1',
      scope: 'Adult CKD',
      text: 'Recommend SGLT2 inhibitor for CKD adults with eGFR >= 20.',
      sourceHash: 'a'.repeat(64),
      isOfflineGuideline: true,
    },
  ],
  guidelineCorpusAvailable: true,
  guidelineSourceCount: 58,
  sourceStatuses: [
    { source: 'pubmed', status: 'ok', count: 1 },
    { source: 'offline-guidelines', status: 'ok', count: 1 },
  ],
  totals: { externalPapers: 1, savedPapers: 1, guidelines: 1 },
}

const SAMPLE_PROVIDERS: SearchSourceProviderSetting[] = [
  {
    providerId: 'pubmed',
    nameZh: 'PubMed / MEDLINE',
    nameEn: 'NCBI PubMed',
    group: 'academic',
    descriptionZh: '美国国家医学图书馆生物医学核心摘要库。',
    jurisdiction: 'Global (NLM)',
    defaultLicense: 'Public Domain',
    enabled: true,
    scenarios: { clinical: true, research: true, subscribe: true },
    priority: 92,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: true,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'openfda',
    nameZh: '美国 FDA 药品说明书（openFDA）',
    nameEn: 'openFDA Drug Labels',
    group: 'clinical-open',
    descriptionZh: '官方免费 CC0 药品黑框警告与禁忌证。',
    jurisdiction: 'US-FDA（非中国 NMPA 获批文本）',
    defaultLicense: 'CC0-1.0',
    enabled: true,
    scenarios: { clinical: true, research: false, subscribe: false },
    priority: 85,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: false,
    nonCommercialRestricted: false,
  },
]

describe('ResearchIntelligenceWorkspace (Variant B Nature Front Page + Unified Search Sources)', () => {
  it('renders Nature Lead Spotlight, opens Article Reader, runs smart search with Guideline/Preprint/Retracted badges, navigates to /settings/search-sources, and manages Library & Evidence/Wiki', async () => {
    const user = userEvent.setup()
    const onNavigate = vi.fn()

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.startsWith('/api/research/v1/radar/feed')) {
        return new Response(JSON.stringify({ items: SAMPLE_FEED }), { status: 200 })
      }
      if (url === '/api/research/v1/radar/subscriptions') {
        return new Response(JSON.stringify({ subscriptions: [] }), { status: 200 })
      }
      if (url === '/api/research/v1/radar/digests') {
        return new Response(JSON.stringify({ digests: [] }), { status: 200 })
      }
      if (url.startsWith('/api/retrieval/v1/items')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 })
      }
      if (url === '/api/retrieval/v1/search' && method === 'POST') {
        return new Response(JSON.stringify({
          query: 'empagliflozin',
          expandedTerms: [],
          mode: 'balanced',
          scenario: 'research',
          hits: [],
          providerStatuses: [],
          totalLatencyMs: 12,
          searchedAt: '2026-12-07T08:00:00Z',
        }), { status: 200 })
      }
      if (url === '/api/research/v1/sources/config') {
        return new Response(JSON.stringify(SAMPLE_CONFIG), { status: 200 })
      }
      if (url === '/api/research/v1/topics') {
        return new Response(JSON.stringify({ topics: SAMPLE_TOPICS }), { status: 200 })
      }
      if (url === '/api/research/v1/papers') {
        return new Response(JSON.stringify({ papers: SAMPLE_PAPERS }), { status: 200 })
      }
      if (url === '/api/research/v1/evidence') {
        return new Response(
          JSON.stringify({ evidence: SAMPLE_EVIDENCE, clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }),
          { status: 200 },
        )
      }
      if (url.startsWith('/api/research/v1/wiki')) {
        return new Response(
          JSON.stringify({ pages: SAMPLE_WIKI, clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }),
          { status: 200 },
        )
      }
      if (url.startsWith('/api/research/v1/search') && method === 'GET') {
        return new Response(JSON.stringify(SAMPLE_SEARCH_RESULT), { status: 200 })
      }
      if (url === '/api/research/v1/topics/rtop-1/sync' && method === 'POST') {
        return new Response(JSON.stringify({
          topic: SAMPLE_TOPICS[0],
          insertedCount: 2,
          updatedCount: 1,
          deduplicatedCount: 3,
          papers: SAMPLE_PAPERS,
          sourceStatuses: [{ source: 'pubmed', status: 'ok', count: 2 }],
          syncedAt: '2026-12-07T08:00:00Z',
        }), { status: 200 })
      }

      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: url } }), { status: 404 })
    })

    renderWithQuery(<ResearchIntelligenceWorkspace locale="zh-CN" onNavigate={onNavigate} session={DEMO_SESSION} />)

    // 1. Nature Lead Spotlight renders with quantitative metrics
    await waitFor(() => {
      expect(screen.getByTestId('nature-lead-spotlight')).toBeTruthy()
    })
    expect(screen.getByText('大核心急性缺血性卒中发病 24 小时内血管内取栓 RCT 突破')).toBeTruthy()
    expect(screen.getByText('+17%')).toBeTruthy()

    // 2. Clicking lead story opens the Nature Article Reader sheet
    await user.click(screen.getByText('阅读临床要点'))
    await waitFor(() => {
      expect(screen.getByTestId('article-reader-sheet')).toBeTruthy()
    })
    expect(screen.getByTestId('reader-retain-btn')).toBeTruthy()
    expect(screen.getByTestId('reader-copy-citation-btn')).toBeTruthy()
    await user.keyboard('{Escape}')

    // 3. Clicking "检索源管理" routes to unified /settings/search-sources (no duplicated SourceConfigSheet)
    await user.click(screen.getByTestId('open-search-sources-link'))
    expect(onNavigate).toHaveBeenCalledWith('/settings/search-sources')

    // 4. Smart search surfaces Guideline, Preprint, and Retracted badges cleanly
    await user.type(screen.getByTestId('research-unified-search-input'), 'empagliflozin')
    await user.click(screen.getByTestId('research-unified-search-btn'))
    await waitFor(() => {
      expect(screen.getByText('KDIGO 2024 Chronic Kidney Disease Guideline')).toBeTruthy()
    })
    expect(screen.getByText('指南')).toBeTruthy()
    expect(screen.getByText('预印本')).toBeTruthy()
    expect(screen.getByText('已撤稿')).toBeTruthy()

    // 5. Switch to "我的关注" tab and verify Topics & Following render
    await user.click(screen.getByTestId('research-tab-topics'))
    await waitFor(() => {
      expect(screen.getByTestId('radar-following-tab')).toBeTruthy()
      expect(screen.getByText('心肾保护与 SGLT2i')).toBeTruthy()
    })

    // 6. Switch to "我的文献库" tab and verify saved papers
    await user.click(screen.getByTestId('research-tab-library'))
    await waitFor(() => {
      expect(screen.getByText('Empagliflozin in Patients with Chronic Kidney Disease')).toBeTruthy()
    })

    // 7. Switch to "证据与笔记" tab and verify clinical firewall & Wiki
    await user.click(screen.getByTestId('research-tab-evidence-wiki'))
    await waitFor(() => {
      expect(screen.getByTestId('clinical-firewall-banner')).toBeTruthy()
    })
    expect(screen.getByText('恩格列净显著降低 CKD 患者肾脏进展或心血管死亡风险')).toBeTruthy()
  })

  it('renders unified /settings/search-sources with scenario switches, jurisdiction badges, and secret-protected API key inputs', async () => {
    const user = userEvent.setup()

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/api/retrieval/v1/settings/providers') {
        return new Response(JSON.stringify({
          providers: SAMPLE_PROVIDERS,
          diagnostics: { engineName: 'sqlite-fts5', indexedDocumentCount: 12, cacheStats: { l1Hits: 4, l2Hits: 2, misses: 1, l1Size: 5 } },
        }), { status: 200 })
      }
      if (url === '/api/automation/v1/webhooks') {
        return new Response(JSON.stringify({ webhooks: [] }), { status: 200 })
      }
      if (url === '/api/data/v1/policy') {
        return new Response(JSON.stringify({ workspaceId: 'workspace-demo', enforcementMode: 'advisory' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    const adminSession: SessionContext = {
      ...DEMO_SESSION,
      actor: { ...DEMO_SESSION.actor, roleCode: 'administrator' },
    }
    renderWithQuery(<SearchSourcesSettingsPage locale="zh-CN" session={adminSession} />)

    await waitFor(() => {
      expect(screen.getByTestId('search-sources-settings-page')).toBeTruthy()
      expect(screen.getByTestId('provider-row-pubmed')).toBeTruthy()
      expect(screen.getByTestId('provider-row-openfda')).toBeTruthy()
    })
    expect(screen.getByText('US-FDA（非中国 NMPA 获批文本）')).toBeTruthy()

    // Expand PubMed config to verify data-agent-secret on API key input
    const configBtn = screen.getByText('配置')
    await user.click(configBtn)
    await waitFor(() => {
      const keyInput = document.getElementById('key-pubmed')
      expect(keyInput?.getAttribute('data-agent-secret')).toBe('true')
    })
  })
})
