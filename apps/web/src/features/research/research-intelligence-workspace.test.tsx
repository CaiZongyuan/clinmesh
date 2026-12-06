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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ResearchSourcesSettingsCard } from '../settings/research-sources-settings-card.tsx'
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
    virtualDate: '2026-12-03',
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

describe('ResearchIntelligenceWorkspace', () => {
  it('renders unified search with guideline/preprint/retracted/OA badges, supports starring papers, topic sync, source drawer, and Evidence/Wiki firewall views', async () => {
    const user = userEvent.setup()
    let papersState = [...SAMPLE_PAPERS]

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url === '/api/research/v1/sources/config' && method === 'GET') {
        return new Response(JSON.stringify(SAMPLE_CONFIG), { status: 200 })
      }
      if (url === '/api/research/v1/topics' && method === 'GET') {
        return new Response(JSON.stringify({ topics: SAMPLE_TOPICS }), { status: 200 })
      }
      if (url === '/api/research/v1/papers' && method === 'GET') {
        return new Response(JSON.stringify({ papers: papersState }), { status: 200 })
      }
      if (url === '/api/research/v1/evidence' && method === 'GET') {
        return new Response(
          JSON.stringify({ evidence: SAMPLE_EVIDENCE, clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }),
          { status: 200 },
        )
      }
      if (url.startsWith('/api/research/v1/wiki') && method === 'GET') {
        return new Response(
          JSON.stringify({ pages: SAMPLE_WIKI, clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }),
          { status: 200 },
        )
      }
      if (url.startsWith('/api/research/v1/search') && method === 'GET') {
        return new Response(JSON.stringify(SAMPLE_SEARCH_RESULT), { status: 200 })
      }
      if (url === '/api/research/v1/papers/rpap-1/status' && method === 'PATCH') {
        papersState = papersState.map(p => (p.id === 'rpap-1' ? { ...p, readingStatus: 'starred' } : p))
        return new Response(JSON.stringify(papersState[0]), { status: 200 })
      }
      if (url === '/api/research/v1/topics/rtop-1/sync' && method === 'POST') {
        return new Response(
          JSON.stringify({
            topic: SAMPLE_TOPICS[0],
            insertedCount: 2,
            updatedCount: 1,
            deduplicatedCount: 3,
            papers: papersState,
            sourceStatuses: [{ source: 'pubmed', status: 'ok', count: 2 }],
            syncedAt: '2026-12-03T12:00:00Z',
          }),
          { status: 200 },
        )
      }

      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: `Unexpected ${method} ${url}` } }), { status: 404 })
    })

    renderWithQuery(<ResearchIntelligenceWorkspace locale="zh-CN" session={DEMO_SESSION} />)

    // Initial library loaded with OA badge
    await waitFor(() => {
      expect(screen.getByText('Empagliflozin in Patients with Chronic Kidney Disease')).toBeTruthy()
    })
    expect(screen.getByText('OA 全文')).toBeTruthy()

    // Execute unified search -> shows Guideline, Preprint, Retracted badges
    await user.type(screen.getByTestId('research-unified-search-input'), 'empagliflozin')
    await user.click(screen.getByTestId('research-unified-search-btn'))

    await waitFor(() => {
      expect(screen.getByText('KDIGO 2024 Chronic Kidney Disease Guideline')).toBeTruthy()
    })
    expect(screen.getByText('指南')).toBeTruthy()
    expect(screen.getByText('预印本')).toBeTruthy()
    expect(screen.getByText('已撤稿')).toBeTruthy()

    // Star saved paper
    await user.click(screen.getByTestId('paper-star-btn-rpap-1'))
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/research/v1/papers/rpap-1/status',
        expect.objectContaining({ method: 'PATCH' }),
      )
    })

    // Switch to Topics tab & trigger one-click sync
    await user.click(screen.getByTestId('research-tab-topics'))
    await waitFor(() => {
      expect(screen.getByText('心肾保护与 SGLT2i')).toBeTruthy()
    })
    await user.click(screen.getByTestId('sync-topic-btn-rtop-1'))
    await waitFor(() => {
      expect(screen.getByTestId('topic-sync-summary-alert')).toBeTruthy()
    })

    // Open Source Connector Config Drawer -> verify Firecrawl Local section visible
    await user.click(screen.getByTestId('open-source-config-drawer-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('research-source-config-sheet')).toBeTruthy()
    })
    expect(screen.getByText('Firecrawl HTTP Adapter')).toBeTruthy()

    // Close drawer and switch to Evidence & Wiki tab
    await user.keyboard('{Escape}')
    await user.click(screen.getByTestId('research-tab-evidence-wiki'))
    await waitFor(() => {
      expect(screen.getByTestId('clinical-firewall-banner')).toBeTruthy()
    })
    expect(screen.getByText('恩格列净显著降低 CKD 患者肾脏进展或心血管死亡风险')).toBeTruthy()
    expect(screen.getByText('SGLT2 抑制剂与心肾保护综述')).toBeTruthy()
  })

  it('supports creating a PICO Evidence Record, exporting read-only offline candidate draft, and saving an LLM Wiki page in English locale', async () => {
    const user = userEvent.setup()
    let evidenceState = [...SAMPLE_EVIDENCE]
    let wikiState = [...SAMPLE_WIKI]

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url === '/api/research/v1/sources/config') {
        return new Response(JSON.stringify(SAMPLE_CONFIG), { status: 200 })
      }
      if (url === '/api/research/v1/topics') {
        return new Response(JSON.stringify({ topics: SAMPLE_TOPICS }), { status: 200 })
      }
      if (url === '/api/research/v1/papers') {
        return new Response(JSON.stringify({ papers: SAMPLE_PAPERS }), { status: 200 })
      }
      if (url === '/api/research/v1/evidence' && method === 'GET') {
        return new Response(
          JSON.stringify({ evidence: evidenceState, clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }),
          { status: 200 },
        )
      }
      if (url === '/api/research/v1/evidence' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        const created: EvidenceRecord = {
          id: 'revi-2',
          workspaceId: 'workspace-demo',
          paperId: null,
          guidelineId: null,
          claim: String(body.claim),
          population: null,
          intervention: null,
          comparator: null,
          outcome: null,
          studyDesign: 'rct',
          effectEstimate: null,
          confidenceInterval: null,
          limitations: '',
          sourceLocator: String(body.sourceLocator),
          sourceQuote: null,
          reviewStatus: 'draft',
          contradictionFlags: [],
          clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          createdByActorId: 'actor-doctor-1',
          reviewedByActorId: null,
          createdAt: '2026-12-03T11:00:00Z',
          updatedAt: '2026-12-03T11:00:00Z',
        }
        evidenceState = [created, ...evidenceState]
        return new Response(JSON.stringify(created), { status: 201 })
      }
      if (url === '/api/research/v1/evidence/revi-1/offline-candidate-draft' && method === 'GET') {
        return new Response(
          JSON.stringify({
            schemaVersion: 'clinmesh.offline-knowledge-candidate-draft.v1',
            exportedAt: '2026-12-03T12:00:00Z',
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
            firewallEnforcement: {
              firewallMode: 'offline-export-only',
              autoClinicalActivationAllowed: false,
              requiresOfflineDoctorSignoff: true,
              requiresActivationGateExam: true,
            },
            evidence: SAMPLE_EVIDENCE[0],
            sourcePaperSummary: null,
            locatorCheck: { verified: true, warnings: [] },
          }),
          { status: 200 },
        )
      }
      if (url.startsWith('/api/research/v1/wiki') && method === 'GET') {
        return new Response(
          JSON.stringify({ pages: wikiState, clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }),
          { status: 200 },
        )
      }
      if (url === '/api/research/v1/wiki/cardiorenal-brief' && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        const created: LlmWikiPage = {
          id: 'rwik-2',
          workspaceId: 'workspace-demo',
          slug: 'cardiorenal-brief',
          title: String(body.title),
          summary: String(body.summary ?? ''),
          markdownBody: String(body.markdownBody ?? ''),
          tags: ['CKD'],
          sourcePaperIds: ['rpap-1'],
          evidenceRecordIds: ['revi-1'],
          clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          updatedByActorId: 'actor-doctor-1',
          createdAt: '2026-12-03T12:00:00Z',
          updatedAt: '2026-12-03T12:00:00Z',
          version: 1,
        }
        wikiState = [created, ...wikiState]
        return new Response(JSON.stringify(created), { status: 200 })
      }
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: url } }), { status: 404 })
    })

    renderWithQuery(<ResearchIntelligenceWorkspace locale="en" session={DEMO_SESSION} />)

    await user.click(screen.getByTestId('research-tab-evidence-wiki'))
    await waitFor(() => {
      expect(screen.getByTestId('clinical-firewall-banner')).toBeTruthy()
    })

    // Create new Evidence Record
    await user.type(screen.getByTestId('evidence-claim-input'), 'Dapagliflozin reduces HF hospitalization.')
    await user.type(screen.getByTestId('evidence-locator-input'), 'PMID:31535829 §Results')
    await user.click(screen.getByTestId('create-evidence-btn'))
    await waitFor(() => {
      expect(screen.getByText('Dapagliflozin reduces HF hospitalization.')).toBeTruthy()
    })

    // Export read-only offline candidate draft
    await user.click(screen.getByTestId('export-offline-draft-btn-revi-1'))
    await waitFor(() => {
      expect(screen.getByTestId('offline-candidate-draft-preview')).toBeTruthy()
    })

    // Save a new LLM Wiki page
    await user.type(screen.getByTestId('wiki-slug-input'), 'cardiorenal-brief')
    await user.type(screen.getByTestId('wiki-title-input'), 'Cardiorenal Brief')
    await user.type(screen.getByTestId('wiki-body-input'), '## Summary\nKey trial synthesis.')
    await user.click(screen.getByTestId('save-wiki-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('wiki-card-cardiorenal-brief')).toBeTruthy()
    })
  })

  it('preserves existing Wiki provenance IDs on edit, reflects real guidelineSourceCount, exposes ignored filter, and enforces agent-confirm & settings secret redaction', async () => {
    const user = userEvent.setup()
    const capturedWikiPuts: Array<{ url: string; body: Record<string, unknown> }> = []
    const ignoredPaper: ResearchPaper = {
      ...SAMPLE_PAPERS[0]!,
      id: 'rpap-ignored-1',
      title: 'Ignored Observational Paper',
      readingStatus: 'ignored',
    }
    const existingWikiWithOrphan: LlmWikiPage = {
      ...SAMPLE_WIKI[0]!,
      sourcePaperIds: ['rpap-1', 'rpap-historical-99'],
      evidenceRecordIds: ['revi-1'],
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url === '/api/research/v1/sources/config' && method === 'GET') {
        return new Response(JSON.stringify(SAMPLE_CONFIG), { status: 200 })
      }
      if (url === '/api/research/v1/sources/config' && method === 'PUT') {
        return new Response(JSON.stringify({
          ...SAMPLE_CONFIG,
          pubmed: { ...SAMPLE_CONFIG.pubmed, hasApiKey: true },
        }), { status: 200 })
      }
      if (url === '/api/research/v1/topics' && method === 'GET') {
        return new Response(JSON.stringify({ topics: SAMPLE_TOPICS }), { status: 200 })
      }
      if (url === '/api/research/v1/papers' && method === 'GET') {
        return new Response(JSON.stringify({ papers: [...SAMPLE_PAPERS, ignoredPaper] }), { status: 200 })
      }
      if (url === '/api/research/v1/evidence' && method === 'GET') {
        return new Response(
          JSON.stringify({ evidence: SAMPLE_EVIDENCE, clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }),
          { status: 200 },
        )
      }
      if (url.startsWith('/api/research/v1/wiki') && method === 'GET') {
        return new Response(
          JSON.stringify({ pages: [existingWikiWithOrphan], clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }),
          { status: 200 },
        )
      }
      if (url === '/api/research/v1/wiki/sglt2-ckd-synthesis' && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        capturedWikiPuts.push({ url, body })
        return new Response(
          JSON.stringify({
            ...existingWikiWithOrphan,
            title: String(body.title),
            sourcePaperIds: body.sourcePaperIds,
            evidenceRecordIds: body.evidenceRecordIds,
            version: 2,
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: url } }), { status: 404 })
    })

    const { unmount } = renderWithQuery(<ResearchIntelligenceWorkspace locale="zh-CN" session={DEMO_SESSION} />)

    // Real guidelineSourceCount (12 from config, NOT hardcoded 58)
    await waitFor(() => {
      expect(screen.getByTestId('guideline-source-count-kpi').textContent).toBe('12')
    })

    // Ignored filter reveals ignored papers
    expect(screen.queryByText('Ignored Observational Paper')).toBeNull()
    await user.click(screen.getByTestId('feed-scope-ignored'))
    expect(screen.getByText('Ignored Observational Paper')).toBeTruthy()

    // Topics delete button carries data-agent-confirm & supports preprints/zotero-local checkboxes
    await user.click(screen.getByTestId('research-tab-topics'))
    await waitFor(() => {
      expect(screen.getByTestId('delete-topic-btn-rtop-1').hasAttribute('data-agent-confirm')).toBe(true)
    })
    expect(screen.getByTestId('topic-source-checkbox-preprints')).toBeTruthy()
    expect(screen.getByTestId('topic-source-checkbox-zotero-local')).toBeTruthy()

    // Editing an existing Wiki page preserves its linked sourcePaperIds (including older IDs) & evidenceRecordIds
    await user.click(screen.getByTestId('research-tab-evidence-wiki'))
    await waitFor(() => {
      expect(screen.getByTestId('wiki-edit-btn-sglt2-ckd-synthesis')).toBeTruthy()
    })
    await user.click(screen.getByTestId('wiki-edit-btn-sglt2-ckd-synthesis'))
    await user.click(screen.getByTestId('save-wiki-btn'))
    await waitFor(() => {
      expect(capturedWikiPuts).toHaveLength(1)
    })
    expect(capturedWikiPuts[0]?.body.sourcePaperIds).toEqual(['rpap-1', 'rpap-historical-99'])
    expect(capturedWikiPuts[0]?.body.evidenceRecordIds).toEqual(['revi-1'])

    unmount()

    // Verify /settings ResearchSourcesSettingsCard renders secret inputs with data-agent-secret and confirm guard
    const adminSession: SessionContext = {
      ...DEMO_SESSION,
      actor: { ...DEMO_SESSION.actor, roleCode: 'administrator' },
    }
    renderWithQuery(<ResearchSourcesSettingsCard locale="zh-CN" session={adminSession} />)
    await waitFor(() => {
      expect(screen.getByTestId('research-sources-settings-card')).toBeTruthy()
    })
    expect(screen.getByTestId('settings-pubmed-apikey-input').hasAttribute('data-agent-secret')).toBe(true)
    expect(screen.getByTestId('settings-firecrawl-apikey-input').hasAttribute('data-agent-secret')).toBe(true)
    expect(screen.getByTestId('settings-save-research-sources-btn').hasAttribute('data-agent-confirm')).toBe(true)
  })
})
