import {
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
  type EvidenceRecord,
  type LlmWikiPage,
  type OfflineKnowledgeCandidateDraft,
  type ResearchPaper,
  type ResearchSourceConfig,
  type ResearchTopic,
  type SyncResearchTopicResponse,
  type UnifiedResearchSearchResult,
} from '@clinmesh/contracts/research'
import { Command } from 'commander'
import { describe, expect, it, vi } from 'vitest'
import {
  registerResearchCommands,
  type ResearchCommandBridge,
} from '../src/research-cli.ts'

const SAMPLE_PAPER: ResearchPaper = {
  id: 'rpap-1',
  workspaceId: 'ws-demo',
  pmid: '36331190',
  doi: '10.1056/nejmoa2204233',
  pmcid: 'PMC7614055',
  arxivId: null,
  nctId: null,
  sourceKind: 'pubmed',
  title: 'Empagliflozin in Patients with Chronic Kidney Disease',
  abstract: 'EMPA-KIDNEY trial.',
  authors: ['Herrington WG'],
  journal: 'NEJM',
  publishedDate: '2023-01-12',
  url: 'https://pubmed.ncbi.nlm.nih.gov/36331190/',
  versionLabel: 'published',
  isPreprint: false,
  retractionStatus: 'active',
  citationCount: 1620,
  fullTextLicense: 'cc-by',
  fullTextAvailable: true,
  fullTextSections: [],
  readingStatus: 'starred',
  feedbackNotes: null,
  topicIds: ['rtop-1'],
  createdAt: '2026-12-03T09:00:00Z',
  updatedAt: '2026-12-03T09:00:00Z',
}

const SAMPLE_TOPIC: ResearchTopic = {
  id: 'rtop-1',
  workspaceId: 'ws-demo',
  ownerId: 'actor-doc-1',
  title: 'SGLT2i & CKD',
  description: 'Cardiorenal trials',
  queries: ['empagliflozin chronic kidney disease'],
  preferredJournals: ['NEJM'],
  meshTerms: ['Renal Insufficiency, Chronic'],
  relatedDatasetIds: [],
  enabledSources: ['pubmed', 'europe-pmc', 'openalex', 'clinicaltrials'],
  refreshPolicy: 'daily',
  lastSyncedAt: '2026-12-03T10:00:00Z',
  paperCount: 1,
  createdAt: '2026-12-01T08:00:00Z',
  updatedAt: '2026-12-03T10:00:00Z',
}

const SAMPLE_EVIDENCE: EvidenceRecord = {
  id: 'revi-1',
  workspaceId: 'ws-demo',
  paperId: 'rpap-1',
  guidelineId: null,
  claim: 'Empagliflozin reduced kidney progression.',
  population: 'Adults with CKD',
  intervention: 'Empagliflozin 10 mg',
  comparator: 'Placebo',
  outcome: 'Kidney progression or CV death',
  studyDesign: 'rct',
  effectEstimate: 'HR 0.72',
  confidenceInterval: '95% CI 0.64-0.82',
  limitations: '2-year median follow-up',
  sourceLocator: 'PMCID:PMC7614055 §Results',
  sourceQuote: null,
  reviewStatus: 'reviewed',
  contradictionFlags: [],
  clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
  createdByActorId: 'actor-doc-1',
  reviewedByActorId: 'actor-doc-1',
  createdAt: '2026-12-03T10:00:00Z',
  updatedAt: '2026-12-03T10:00:00Z',
}

const SAMPLE_WIKI: LlmWikiPage = {
  id: 'rwik-1',
  workspaceId: 'ws-demo',
  slug: 'sglt2-ckd',
  title: 'SGLT2i in CKD',
  summary: 'Evidence synthesis',
  markdownBody: '## Summary\nEmpagliflozin HR 0.72.',
  tags: ['CKD', 'SGLT2i'],
  sourcePaperIds: ['rpap-1'],
  evidenceRecordIds: ['revi-1'],
  clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
  updatedByActorId: 'actor-doc-1',
  createdAt: '2026-12-03T10:00:00Z',
  updatedAt: '2026-12-03T10:00:00Z',
  version: 2,
}

const SAMPLE_CONFIG: ResearchSourceConfig = {
  pubmed: { enabled: true, email: 'research@clinmesh.local', hasApiKey: true },
  europePmc: { enabled: true, preferFullTextXml: true },
  openalex: { enabled: true, mailto: 'research@clinmesh.local' },
  clinicalTrials: { enabled: true },
  preprints: { enabled: true, includeArxiv: true, includeBiorxiv: true, includeMedrxiv: true },
  zoteroLocal: { enabled: false, baseUrl: 'http://127.0.0.1:23119' },
  firecrawl: { enabled: false, allowedDomains: ['who.int'], hasApiKey: false },
  guidelineCorpusAvailable: true,
  guidelineSourceCount: 58,
}

function createHarness() {
  const calls: Array<{
    readonly kind: 'GET' | 'POST' | 'DELETE'
    readonly profile: string
    readonly operationId: string
    readonly path: string
    readonly body?: unknown
  }> = []
  const outputs: unknown[] = []

  const draft: OfflineKnowledgeCandidateDraft = {
    schemaVersion: 'clinmesh.offline-knowledge-candidate-draft.v1',
    exportedAt: '2026-12-03T12:00:00Z',
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    firewallEnforcement: {
      firewallMode: 'offline-export-only',
      autoClinicalActivationAllowed: false,
      requiresOfflineDoctorSignoff: true,
      requiresActivationGateExam: true,
    },
    evidence: SAMPLE_EVIDENCE,
    sourcePaperSummary: {
      paperId: SAMPLE_PAPER.id,
      title: SAMPLE_PAPER.title,
      pmid: SAMPLE_PAPER.pmid ?? null,
      doi: SAMPLE_PAPER.doi ?? null,
      pmcid: SAMPLE_PAPER.pmcid ?? null,
      isPreprint: false,
      retractionStatus: 'active',
    },
    locatorCheck: { verified: true, warnings: [] },
  }

  const searchResult: UnifiedResearchSearchResult = {
    query: 'empagliflozin',
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    externalPapers: [],
    savedPapers: [SAMPLE_PAPER],
    guidelines: [],
    guidelineCorpusAvailable: true,
    guidelineSourceCount: 58,
    sourceStatuses: [{ source: 'pubmed', status: 'ok', count: 1 }],
    totals: { externalPapers: 0, savedPapers: 1, guidelines: 0 },
  }

  const syncResult: SyncResearchTopicResponse = {
    topic: SAMPLE_TOPIC,
    insertedCount: 1,
    updatedCount: 0,
    deduplicatedCount: 2,
    papers: [SAMPLE_PAPER],
    sourceStatuses: [{ source: 'pubmed', status: 'ok', count: 1 }],
    syncedAt: '2026-12-03T12:00:00Z',
  }

  const bridge: ResearchCommandBridge = {
    humanQuery: vi.fn(async (profile, operationId, path, schema) => {
      calls.push({ kind: 'GET', profile, operationId, path })
      if (path.startsWith('/api/research/v1/search')) return schema.parse(searchResult)
      if (path.startsWith('/api/research/v1/papers')) return schema.parse({ papers: [SAMPLE_PAPER] })
      if (path === '/api/research/v1/topics') return schema.parse({ topics: [SAMPLE_TOPIC] })
      if (path.startsWith('/api/research/v1/evidence/revi-1/offline-candidate-draft')) return schema.parse(draft)
      if (path.startsWith('/api/research/v1/evidence')) {
        return schema.parse({ evidence: [SAMPLE_EVIDENCE], clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE })
      }
      if (path === '/api/research/v1/wiki/sglt2-ckd') return schema.parse(SAMPLE_WIKI)
      if (path.startsWith('/api/research/v1/wiki')) {
        return schema.parse({ pages: [SAMPLE_WIKI], clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE })
      }
      if (path === '/api/research/v1/sources/config') return schema.parse(SAMPLE_CONFIG)
      throw new Error(`Unexpected GET ${path}`)
    }),
    humanMutation: vi.fn(async (profile, operationId, path, body, schema) => {
      calls.push({ kind: 'POST', profile, operationId, path, body })
      if (path === '/api/research/v1/papers') return schema.parse({ paper: SAMPLE_PAPER, action: 'inserted' })
      if (path === '/api/research/v1/topics') return schema.parse(SAMPLE_TOPIC)
      if (path === '/api/research/v1/topics/rtop-1/sync') return schema.parse(syncResult)
      throw new Error(`Unexpected POST ${path}`)
    }),
    humanDelete: vi.fn(async (profile, operationId, path, schema) => {
      calls.push({ kind: 'DELETE', profile, operationId, path })
      if (path === '/api/research/v1/topics/rtop-1') return schema.parse({ deleted: true, topicId: 'rtop-1' })
      throw new Error(`Unexpected DELETE ${path}`)
    }),
    writeSuccess: (data) => {
      outputs.push(data)
    },
  }

  const run = async (argv: readonly string[]) => {
    const program = new Command().name('clinmesh').exitOverride()
    registerResearchCommands(program, bridge)
    await program.parseAsync([...argv], { from: 'user' })
    return outputs.at(-1)
  }

  return { bridge, calls, outputs, run }
}

describe('clinmesh research CLI command family', () => {
  it('supports literature search, list, and save with query parameter validation', async () => {
    const { calls, run } = createHarness()

    const searchOut = await run([
      'research', 'literature', 'search', 'empagliflozin',
      '--profile', 'doctor',
      '--sources', 'pubmed,europe-pmc',
      '--population', 'adult',
      '--limit', '10',
      '--no-saved',
    ])
    expect(searchOut).toMatchObject({ query: 'empagliflozin', guidelineSourceCount: 58 })

    const listOut = await run([
      'research', 'literature', 'list',
      '--profile', 'doctor',
      '--topic-id', 'rtop-1',
      '--status', 'starred',
      '--query', 'kidney',
      '--limit', '20',
    ])
    expect(listOut).toMatchObject({ papers: [{ id: 'rpap-1' }] })

    const saveOut = await run([
      'research', 'literature', 'save',
      '--profile', 'doctor',
      '--title', 'Empagliflozin in Patients with Chronic Kidney Disease',
      '--source-kind', 'pubmed',
      '--pmid', '36331190',
      '--doi', '10.1056/NEJMoa2204233',
      '--status', 'starred',
    ])
    expect(saveOut).toMatchObject({ action: 'inserted', paper: { id: 'rpap-1' } })

    expect(calls.map(c => `${c.kind} ${c.path}`)).toEqual([
      'GET /api/research/v1/search?q=empagliflozin&sources=pubmed%2Ceurope-pmc&includeSaved=false&population=adult&limit=10',
      'GET /api/research/v1/papers?topicId=rtop-1&readingStatus=starred&q=kidney&limit=20',
      'POST /api/research/v1/papers',
    ])
  })

  it('supports topic list, create, sync, and delete', async () => {
    const { calls, run } = createHarness()

    expect(await run(['research', 'topic', 'list', '--profile', 'doctor'])).toMatchObject({
      topics: [{ id: 'rtop-1' }],
    })

    expect(await run([
      'research', 'topic', 'create',
      '--profile', 'doctor',
      '--title', 'SGLT2i & CKD',
      '--query', 'empagliflozin chronic kidney disease',
      '--mesh', 'Renal Insufficiency, Chronic',
      '--journal', 'NEJM',
      '--sources', 'pubmed,europe-pmc,preprints',
      '--refresh-policy', 'daily',
    ])).toMatchObject({ id: 'rtop-1' })

    expect(await run(['research', 'topic', 'sync', 'rtop-1', '--profile', 'doctor'])).toMatchObject({
      insertedCount: 1,
      deduplicatedCount: 2,
    })

    expect(await run(['research', 'topic', 'delete', 'rtop-1', '--profile', 'doctor'])).toEqual({
      deleted: true,
      topicId: 'rtop-1',
    })

    expect(calls.map(c => `${c.kind} ${c.path}`)).toEqual([
      'GET /api/research/v1/topics',
      'POST /api/research/v1/topics',
      'POST /api/research/v1/topics/rtop-1/sync',
      'DELETE /api/research/v1/topics/rtop-1',
    ])
    expect(calls[1]?.body).toMatchObject({
      title: 'SGLT2i & CKD',
      queries: ['empagliflozin chronic kidney disease'],
      enabledSources: ['pubmed', 'europe-pmc', 'preprints'],
      refreshPolicy: 'daily',
    })
  })

  it('supports evidence list/export-draft, wiki list/get, and sources get', async () => {
    const { calls, run } = createHarness()

    expect(await run([
      'research', 'evidence', 'list',
      '--profile', 'doctor',
      '--paper-id', 'rpap-1',
      '--review-status', 'reviewed',
    ])).toMatchObject({
      clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      evidence: [{ id: 'revi-1' }],
    })

    expect(await run([
      'research', 'evidence', 'export-draft', 'revi-1',
      '--profile', 'doctor',
    ])).toMatchObject({
      schemaVersion: 'clinmesh.offline-knowledge-candidate-draft.v1',
      firewallEnforcement: {
        firewallMode: 'offline-export-only',
        autoClinicalActivationAllowed: false,
      },
    })

    expect(await run([
      'research', 'wiki', 'list',
      '--profile', 'doctor',
      '--query', 'SGLT2i',
    ])).toMatchObject({
      pages: [{ slug: 'sglt2-ckd' }],
    })

    expect(await run([
      'research', 'wiki', 'get', 'sglt2-ckd',
      '--profile', 'doctor',
    ])).toMatchObject({
      slug: 'sglt2-ckd',
      version: 2,
    })

    expect(await run([
      'research', 'sources', 'get',
      '--profile', 'admin',
    ])).toMatchObject({
      pubmed: { enabled: true, hasApiKey: true },
      guidelineCorpusAvailable: true,
      guidelineSourceCount: 58,
    })

    expect(calls.map(c => `${c.kind} ${c.path}`)).toEqual([
      'GET /api/research/v1/evidence?paperId=rpap-1&reviewStatus=reviewed',
      'GET /api/research/v1/evidence/revi-1/offline-candidate-draft',
      'GET /api/research/v1/wiki?q=SGLT2i',
      'GET /api/research/v1/wiki/sglt2-ckd',
      'GET /api/research/v1/sources/config',
    ])
  })

  it('rejects invalid CLI parameters before dispatching HTTP requests', async () => {
    const { calls, run } = createHarness()

    await expect(run(['research', 'literature', 'search', 'ckd', '--sources', 'invalid-source'])).rejects.toThrow()
    await expect(run(['research', 'wiki', 'get', 'INVALID_SLUG!'])).rejects.toThrow()
    await expect(run(['research', 'literature', 'list', '--limit', '999'])).rejects.toThrow()
    expect(calls).toHaveLength(0)
  })
})
