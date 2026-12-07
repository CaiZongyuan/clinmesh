import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  acquireWebResponseSchema,
  evidenceRecordSchema,
  listEvidenceRecordsResponseSchema,
  listLlmWikiResponseSchema,
  listResearchPapersResponseSchema,
  listResearchTopicsResponseSchema,
  llmWikiPageSchema,
  offlineKnowledgeCandidateDraftSchema,
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
  researchPaperSchema,
  researchSourceConfigSchema,
  researchTopicSchema,
  syncResearchTopicResponseSchema,
  unifiedResearchSearchResultSchema,
} from '@clinmesh/contracts/research'
import { afterEach, describe, expect, it } from 'vitest'
import { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import {
  applyMigrations,
  canonicalStateHash,
  DomainEventBus,
  openClinMeshDatabase,
  OutboxHandlerRegistry,
  PortRegistry,
  type ActorContext,
  type ClinMeshDatabase,
} from '../src/kernel/index.ts'
import { DATA_GOVERNANCE_PORT, type DataGovernancePort } from '../src/modules/data-governance/ports.ts'
import { IDENTITY_PORT, type IdentityPort } from '../src/modules/identity/ports.ts'
import {
  createLocalResearchSecretsPort,
  createResearchModule,
  createResearchRouter,
  deduplicateExternalCandidates,
  detectEvidenceContradictions,
  FirecrawlHttpAdapter,
  isPrivateOrReservedIp,
  parseJatsFullTextXml,
  PubMedConnector,
  RESEARCH_MODULE_METADATA,
  RESEARCH_PORT,
  ResearchIntelligenceService,
  validateFirecrawlBaseUrl,
  validateFirecrawlTargetUrl,
  type DnsLookupLike,
  type FetchLike,
  type ResearchGuidelineReadPort,
  type ResearchSecretsPort,
} from '../src/modules/research/index.ts'
import { decodeXmlEntities } from '../src/modules/research/infra/connectors/types.ts'

const tempDirs: string[] = []
const openDbs: ClinMeshDatabase[] = []
const openCorpora: GuidelineCorpus[] = []

afterEach(async () => {
  for (const corpus of openCorpora.splice(0)) corpus.close()
  for (const db of openDbs.splice(0)) db.close()
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

async function createMigratedTestDatabase(): Promise<{ db: ClinMeshDatabase; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-research-m4-'))
  tempDirs.push(dir)
  const db = openClinMeshDatabase({ databasePath: join(dir, 'clinmesh.sqlite'), busyTimeoutMs: 5_000 })
  openDbs.push(db)
  applyMigrations(db)
  return { db, dir }
}

function makeTestActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    actorId: 'actor-doc-1',
    workspaceId: 'ws-research-1',
    epoch: 'epoch-1',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'run-1',
    practitionerId: 'prac-1',
    practitionerRoleId: 'pr-1',
    ...overrides,
  }
}

function createRealGuidelineReadPort(dir: string): ResearchGuidelineReadPort {
  const corpus = new GuidelineCorpus({
    databasePath: join(dir, 'clinmesh-guidelines.sqlite'),
  })
  openCorpora.push(corpus)

  const sha256 = createHash('sha256').update('kdigo-ckd-2024-sample').digest('hex')
  corpus.importDocument({
    source: {
      id: 'kdigo-ckd-2024-demo',
      title: 'KDIGO 2024 Clinical Practice Guideline for the Evaluation and Management of Chronic Kidney Disease',
      publisher: 'KDIGO',
      documentType: 'guideline',
      version: '2024.1',
      publishedAt: '2024-04-01',
      url: 'https://kdigo.org/guidelines/ckd-evaluation-and-management/',
      scope: 'Chronic kidney disease adults with or without diabetes',
      format: 'text',
      sha256,
      status: 'active',
      population: 'adult',
      specialty: 'nephrology',
      license: {
        id: 'CC-BY-4.0',
        url: 'https://creativecommons.org/licenses/by/4.0/',
        usage: 'open',
      },
      topics: [
        {
          terms: ['empagliflozin', 'sglt2', 'chronic kidney disease', 'ckd', '慢性肾脏病'],
          diagnosisQueries: ['慢性肾脏病'],
        },
      ],
    },
    passages: [
      {
        locator: 'PDF 物理第 42 页 §3.7.1',
        text: 'We recommend treating patients with type 2 diabetes, CKD, and an eGFR >= 20 ml/min per 1.73 m2 with an SGLT2 inhibitor such as empagliflozin or dapagliflozin to reduce kidney disease progression and cardiovascular mortality.',
      },
    ],
  })

  return {
    isAvailable: () => true,
    sourceCount: () => corpus.sources().length,
    search: (query, options) => {
      const res = corpus.search(
        query,
        options?.population ? { population: options.population } : undefined,
      )
      return res.guidelines.slice(0, options?.limit ?? 8).map(g => ({
        ...g,
        isOfflineGuideline: true as const,
      }))
    },
  }
}

function createStubIdentityPort(actorRef: { current: ActorContext | undefined }): IdentityPort {
  return {
    assertTrustedMutation: () => undefined,
    resolveRequestActor: async () => actorRef.current as ActorContext,
  } as unknown as IdentityPort
}

const PUBLIC_DNS_LOOKUP: DnsLookupLike = async () => [{ address: '93.184.216.34', family: 4 }]

const SAMPLE_PUBMED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<PubmedArticleSet>
  <PubmedArticle>
    <MedlineCitation>
      <PMID>36331190</PMID>
      <Article>
        <Journal>
          <Title>New England Journal of Medicine</Title>
          <JournalIssue><PubDate><Year>2023</Year><Month>Jan</Month><Day>12</Day></PubDate></JournalIssue>
        </Journal>
        <ArticleTitle>Empagliflozin in Patients with Chronic Kidney Disease</ArticleTitle>
        <Abstract>
          <AbstractText Label="BACKGROUND">EMPA-KIDNEY evaluated empagliflozin in chronic kidney disease.</AbstractText>
          <AbstractText Label="RESULTS">Progression of kidney disease or death from cardiovascular causes occurred in 13.1% vs 16.9% (HR 0.72; 95% CI 0.64 to 0.82).</AbstractText>
        </Abstract>
        <AuthorList>
          <Author><LastName>Herrington</LastName><ForeName>William G</ForeName></Author>
          <Author><LastName>Staplin</LastName><ForeName>Natalie</ForeName></Author>
        </AuthorList>
        <PublicationTypeList>
          <PublicationType>Randomized Controlled Trial</PublicationType>
        </PublicationTypeList>
      </Article>
    </MedlineCitation>
    <PubmedData>
      <ArticleIdList>
        <ArticleId IdType="doi">10.1056/NEJMoa2204233</ArticleId>
        <ArticleId IdType="pmc">PMC7614055</ArticleId>
      </ArticleIdList>
    </PubmedData>
  </PubmedArticle>
</PubmedArticleSet>`

const SAMPLE_JATS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<article>
  <body>
    <sec>
      <title>Methods</title>
      <p>We randomized 6609 adults with chronic kidney disease (eGFR 20 to 90 ml/min) to empagliflozin 10 mg daily or matching placebo.</p>
    </sec>
    <sec>
      <title>Results</title>
      <p>During a median of 2.0 years of follow-up, progression of kidney disease or cardiovascular death occurred in 432 of 3304 patients (13.1%) in the empagliflozin group and 558 of 3305 patients (16.9%) in the placebo group.</p>
      <table-wrap>
        <label>Table 1</label>
        <caption><p>Primary Composite Outcome Summary</p></caption>
        <table>
          <tr><th>Group</th><th>Events</th><th>Hazard Ratio</th></tr>
          <tr><td>Empagliflozin</td><td>432 / 3304 (13.1%)</td><td>0.72 (0.64-0.82)</td></tr>
        </table>
      </table-wrap>
    </sec>
  </body>
</article>`

const SAMPLE_ARXIV_ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2501.01234v2</id>
    <title>Clinical Risk Calibration for Chronic Kidney Disease Agents</title>
    <summary>A preprint benchmark evaluating kidney risk stratification pipelines.</summary>
    <published>2025-01-15T00:00:00Z</published>
    <author><name>Alice Chen</name></author>
    <arxiv:doi>10.48550/arXiv.2501.01234</arxiv:doi>
  </entry>
</feed>`

function createMockFetch(options: {
  retractDoiOnOpenAlex?: boolean
  pubmedRetracted?: boolean
  firecrawlUnreachable?: boolean
  capturedRequests?: Array<{ url: string; headers: Record<string, string> }>
} = {}): FetchLike {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    const headersRecord: Record<string, string> = {}
    if (init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) headersRecord[k.toLowerCase()] = String(v)
    }
    options.capturedRequests?.push({ url, headers: headersRecord })

    if (url.includes('esearch.fcgi')) {
      return new Response(
        JSON.stringify({ esearchresult: { idlist: ['36331190'] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('efetch.fcgi')) {
      const xml = options.pubmedRetracted
        ? SAMPLE_PUBMED_XML.replace('Randomized Controlled Trial', 'Retracted Publication')
        : SAMPLE_PUBMED_XML
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } })
    }
    if (url.includes('/europepmc/webservices/rest/PMC7614055/fullTextXML')) {
      return new Response(SAMPLE_JATS_XML, { status: 200, headers: { 'content-type': 'application/xml' } })
    }
    if (url.includes('/europepmc/webservices/rest/search') && url.includes('SRC%3APPR')) {
      return new Response(
        JSON.stringify({
          resultList: {
            result: [
              {
                doi: '10.1101/2025.02.10.25321999',
                title: 'Early Preprint: Empagliflozin Real-World Kidney Outcomes',
                abstractText: 'Preliminary medRxiv observational cohort report.',
                authorString: 'Li W, Zhang Q.',
                bookOrReportDetails: { publisher: 'medRxiv' },
                firstPublicationDate: '2025-02-12',
                versionNumber: 1,
                isOpenAccess: 'Y',
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/europepmc/webservices/rest/search')) {
      return new Response(
        JSON.stringify({
          resultList: {
            result: [
              {
                pmid: '36331190',
                pmcid: 'PMC7614055',
                doi: '10.1056/NEJMoa2204233',
                title: 'Empagliflozin in Patients with Chronic Kidney Disease',
                abstractText: 'EMPA-KIDNEY trial in chronic kidney disease.',
                authorString: 'Herrington WG, Staplin N.',
                journalTitle: 'N Engl J Med',
                firstPublicationDate: '2023-01-12',
                citedByCount: 1450,
                isOpenAccess: 'Y',
                license: 'cc-by',
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('api.openalex.org/works')) {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: 'https://openalex.org/W4308123456',
              doi: 'https://doi.org/10.1056/NEJMoa2204233',
              display_name: 'Empagliflozin in Patients with Chronic Kidney Disease',
              publication_date: '2023-01-12',
              type: 'article',
              cited_by_count: 1620,
              is_retracted: options.retractDoiOnOpenAlex === true,
              ids: {
                doi: 'https://doi.org/10.1056/NEJMoa2204233',
                pmid: 'https://pubmed.ncbi.nlm.nih.gov/36331190',
              },
              primary_location: {
                landing_page_url: 'https://www.nejm.org/doi/full/10.1056/NEJMoa2204233',
                source: { display_name: 'New England Journal of Medicine' },
                license: 'cc-by',
              },
              open_access: { is_oa: true },
              authorships: [{ author: { display_name: 'William G. Herrington' } }],
              abstract_inverted_index: {
                Empagliflozin: [0],
                reduced: [1],
                kidney: [2],
                progression: [3],
              },
            },
            {
              id: 'https://openalex.org/W9999999999',
              doi: 'https://doi.org/10.1000/retracted.2024.001',
              display_name: 'Retracted Trial of Experimental Nephroprotectant',
              publication_date: '2024-03-01',
              type: 'article',
              cited_by_count: 12,
              is_retracted: true,
              ids: { doi: 'https://doi.org/10.1000/retracted.2024.001' },
              primary_location: { source: { display_name: 'Journal of Example Medicine' } },
              open_access: { is_oa: false },
              authorships: [{ author: { display_name: 'Jane Roe' } }],
              abstract_inverted_index: { Retracted: [0], study: [1] },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('clinicaltrials.gov/api/v2/studies')) {
      return new Response(
        JSON.stringify({
          studies: [
            {
              protocolSection: {
                identificationModule: {
                  nctId: 'NCT03594110',
                  briefTitle: 'EMPA-KIDNEY (The Study of Heart and Kidney Protection With Empagliflozin)',
                },
                statusModule: {
                  overallStatus: 'COMPLETED',
                  startDateStruct: { date: '2019-02-07' },
                },
                sponsorCollaboratorsModule: {
                  leadSponsor: { name: 'Boehringer Ingelheim' },
                },
                descriptionModule: {
                  briefSummary: 'Randomized double-blind trial of empagliflozin in CKD.',
                },
                designModule: { phases: ['PHASE3'] },
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('export.arxiv.org/api/query')) {
      return new Response(SAMPLE_ARXIV_ATOM, { status: 200, headers: { 'content-type': 'application/atom+xml' } })
    }
    if (url.includes('127.0.0.1:23119/api/users/0/items')) {
      return new Response(
        JSON.stringify([
          {
            key: 'ZOT123',
            data: {
              itemType: 'journalArticle',
              title: 'Local Zotero Reference on SGLT2i',
              abstractNote: 'Curated locally in Zotero desktop.',
              DOI: '10.1016/j.kint.2024.01.001',
              publicationTitle: 'Kidney International',
              date: '2024-02-01',
              extra: 'PMID: 38111222',
              creators: [{ lastName: 'Wang', firstName: 'Lin' }],
            },
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('127.0.0.1:3002/v1/scrape')) {
      if (options.firecrawlUnreachable) {
        throw new Error('ECONNREFUSED 127.0.0.1:3002')
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            markdown: '# WHO CKD Guidance\n\n## Screening\nScreen high-risk adults with eGFR and uACR.\n\n## Therapy\nConsider SGLT2 inhibitors for eligible CKD adults.',
            metadata: {
              title: 'WHO CKD Clinical Summary',
              sourceURL: 'https://www.who.int/publications/ckd-summary',
              license: 'CC-BY-NC-SA-3.0-IGO',
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    return new Response(JSON.stringify({ error: `Unhandled mock URL: ${url}` }), { status: 404 })
  }
}

async function listTsFilesRecursive(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...await listTsFilesRecursive(full))
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      files.push(full)
    }
  }
  return files
}

describe('Milestone M4: Research & Guideline Intelligence Module', () => {
  it('merges PubMed, Europe PMC (+ OA JATS XML sections), OpenAlex (retraction flag), ClinicalTrials, Preprints, Zotero Local, and real offline GuidelineCorpus in unified search', async () => {
    const { db, dir } = await createMigratedTestDatabase()
    const guidelinePort = createRealGuidelineReadPort(dir)
    const capturedRequests: Array<{ url: string; headers: Record<string, string> }> = []
    const secrets: ResearchSecretsPort = {
      getPubmedApiKey: () => 'secret-ncbi-key-do-not-expose',
      getFirecrawlApiKey: () => 'secret-firecrawl-key-do-not-expose',
    }
    const actorRef: { current: ActorContext | undefined } = {
      current: makeTestActor({ workspaceId: 'ws-research-1', roleCode: 'administrator' }),
    }

    const service = new ResearchIntelligenceService({
      database: db,
      guidelineReadPort: guidelinePort,
      secretsPort: secrets,
      fetchImpl: createMockFetch({ capturedRequests }),
      dnsLookup: PUBLIC_DNS_LOOKUP,
      connectorMinIntervalMs: 0,
    })
    const router = createResearchRouter({
      identity: createStubIdentityPort(actorRef),
      research: service,
    })

    // Enable Zotero Local + polite emails via PUT /api/research/v1/sources/config (administrator only)
    const cfgRes = await router.request('/api/research/v1/sources/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pubmed: { enabled: true, email: 'research@clinmesh.local' },
        openalex: { enabled: true, mailto: 'research@clinmesh.local' },
        zoteroLocal: { enabled: true, baseUrl: 'http://127.0.0.1:23119' },
      }),
    })
    expect(cfgRes.status).toBe(200)
    const cfg = researchSourceConfigSchema.parse(await cfgRes.json())
    expect(cfg.pubmed.hasApiKey).toBe(true)
    expect(cfg.firecrawl.hasApiKey).toBe(true)
    expect(cfg.guidelineCorpusAvailable).toBe(true)
    expect(cfg.guidelineSourceCount).toBe(1)
    expect(JSON.stringify(cfg)).not.toContain('secret-ncbi-key-do-not-expose')
    expect(JSON.stringify(cfg)).not.toContain('secret-firecrawl-key-do-not-expose')

    // Reject non-loopback Zotero URL
    const badZoteroRes = await router.request('/api/research/v1/sources/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        zoteroLocal: { enabled: true, baseUrl: 'https://evil.example.com' },
      }),
    })
    expect(badZoteroRes.status).toBe(400)

    // Unified Search across all connectors + offline 58-source GuidelineCorpus
    const searchRes = await router.request('/api/research/v1/search?q=empagliflozin')
    expect(searchRes.status).toBe(200)
    const search = unifiedResearchSearchResultSchema.parse(await searchRes.json())

    expect(search.clinicalFirewallNotice).toBe(RESEARCH_CLINICAL_FIREWALL_NOTICE)
    expect(search.guidelineCorpusAvailable).toBe(true)
    expect(search.guidelineSourceCount).toBe(1)
    expect(search.guidelines.length).toBeGreaterThan(0)
    expect(search.guidelines[0]?.isOfflineGuideline).toBe(true)
    expect(search.guidelines[0]?.publisher).toBe('KDIGO')

    // Confirm PubMed received NCBI key & OpenAlex received mailto
    expect(capturedRequests.some(r => r.url.includes('esearch.fcgi') && r.url.includes('api_key=secret-ncbi-key-do-not-expose'))).toBe(true)
    expect(capturedRequests.some(r => r.url.includes('api.openalex.org/works') && r.url.includes('mailto=research%40clinmesh.local'))).toBe(true)

    // Confirm EMPA-KIDNEY was deduplicated across PubMed, Europe PMC, and OpenAlex into 1 canonical candidate with JATS XML sections!
    const empaCandidates = search.externalPapers.filter(p => p.doi === '10.1056/nejmoa2204233')
    expect(empaCandidates).toHaveLength(1)
    expect(empaCandidates[0]?.pmid).toBe('36331190')
    expect(empaCandidates[0]?.pmcid).toBe('PMC7614055')
    expect(empaCandidates[0]?.fullTextAvailable).toBe(true)
    expect(empaCandidates[0]?.fullTextSections.map(s => s.locator)).toEqual([
      'PMCID:PMC7614055 §Methods',
      'PMCID:PMC7614055 §Results',
      'PMCID:PMC7614055 §Table 1',
    ])
    expect(empaCandidates[0]?.citationCount).toBe(1620)

    // Confirm OpenAlex retraction flag, ClinicalTrials NCT, arXiv/medRxiv preprints, and Zotero Local item all surfaced
    expect(search.externalPapers.some(p => p.doi === '10.1000/retracted.2024.001' && p.retractionStatus === 'retracted')).toBe(true)
    expect(search.externalPapers.some(p => p.nctId === 'NCT03594110' && p.sourceKind === 'clinicaltrials')).toBe(true)
    expect(search.externalPapers.some(p => p.arxivId === '2501.01234v2' && p.isPreprint === true)).toBe(true)
    expect(search.externalPapers.some(p => p.doi === '10.1101/2025.02.10.25321999' && p.isPreprint === true)).toBe(true)
    expect(search.externalPapers.some(p => p.sourceKind === 'zotero-local' && p.pmid === '38111222')).toBe(true)
  })

  it('enforces Firecrawl HTTP adapter disabled fallback, SSRF/metadata blocking, domain allowlist, unreachable fallback, and markdown paper capture', async () => {
    const { db } = await createMigratedTestDatabase()
    const actorRef: { current: ActorContext | undefined } = {
      current: makeTestActor({ workspaceId: 'ws-fc', roleCode: 'administrator' }),
    }
    const secrets: ResearchSecretsPort = {
      getPubmedApiKey: () => undefined,
      getFirecrawlApiKey: () => 'fc-secret-token',
    }
    const capturedRequests: Array<{ url: string; headers: Record<string, string> }> = []

    const service = new ResearchIntelligenceService({
      database: db,
      secretsPort: secrets,
      fetchImpl: createMockFetch({ capturedRequests }),
      dnsLookup: PUBLIC_DNS_LOOKUP,
      connectorMinIntervalMs: 0,
    })
    const router = createResearchRouter({
      identity: createStubIdentityPort(actorRef),
      research: service,
    })

    // 1. Disabled by default -> FIRECRAWL_NOT_CONFIGURED (503)
    const disabledRes = await router.request('/api/research/v1/acquire/web', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.who.int/publications/ckd-summary' }),
    })
    expect(disabledRes.status).toBe(503)
    expect((await disabledRes.json() as { error: { code: string } }).error.code).toBe('FIRECRAWL_NOT_CONFIGURED')

    // 2. Enable Firecrawl Local with explicit domain allowlist
    const cfgRes = await router.request('/api/research/v1/sources/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        firecrawl: {
          enabled: true,
          baseUrl: 'http://127.0.0.1:3002',
          allowedDomains: ['who.int', 'nice.org.uk'],
        },
      }),
    })
    expect(cfgRes.status).toBe(200)

    // 3. Block cloud metadata SSRF (169.254.169.254)
    const metadataRes = await router.request('/api/research/v1/acquire/web', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
    })
    expect(metadataRes.status).toBe(403)
    expect((await metadataRes.json() as { error: { code: string } }).error.code).toBe('FIRECRAWL_URL_BLOCKED')

    // 4. Block private network IP
    const privateRes = await router.request('/api/research/v1/acquire/web', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://10.0.0.42/admin' }),
    })
    expect(privateRes.status).toBe(403)
    expect((await privateRes.json() as { error: { code: string } }).error.code).toBe('FIRECRAWL_URL_BLOCKED')

    // 5. Block domain not in allowlist
    const unlistedRes = await router.request('/api/research/v1/acquire/web', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://unlisted.example.org/guideline' }),
    })
    expect(unlistedRes.status).toBe(403)
    expect((await unlistedRes.json() as { error: { code: string } }).error.code).toBe('FIRECRAWL_URL_BLOCKED')

    // 6. Succeed for allowlisted subdomain (www.who.int matches who.int) & save as paper
    const okRes = await router.request('/api/research/v1/acquire/web', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'https://www.who.int/publications/ckd-summary',
        saveAsPaper: true,
      }),
    })
    expect(okRes.status).toBe(200)
    const acquired = acquireWebResponseSchema.parse(await okRes.json())
    expect(acquired.adapter).toBe('firecrawl-http')
    expect(acquired.domain).toBe('www.who.int')
    expect(acquired.sections.length).toBeGreaterThanOrEqual(2)
    expect(acquired.savedPaper?.sourceKind).toBe('web-firecrawl')
    expect(capturedRequests.some(r => r.url === 'http://127.0.0.1:3002/v1/scrape' && r.headers.authorization === 'Bearer fc-secret-token')).toBe(true)

    // 7. Unreachable Firecrawl endpoint degrades cleanly with FIRECRAWL_UNREACHABLE
    const unreachableAdapter = new FirecrawlHttpAdapter(
      createMockFetch({ firecrawlUnreachable: true }),
      PUBLIC_DNS_LOOKUP,
    )
    await expect(
      unreachableAdapter.scrapeMarkdown({
        targetUrl: 'https://www.who.int/publications/ckd-summary',
        config: service.getSourceConfig(actorRef.current!),
        secrets,
      }),
    ).rejects.toMatchObject({ code: 'FIRECRAWL_UNREACHABLE', status: 502 })
  })

  it('deduplicates topic sync across PMID/DOI, escalates retraction without losing starred feedback, supports PICO Evidence + LLM Wiki search, and survives across Epochs', async () => {
    const { db } = await createMigratedTestDatabase()
    const actorRef: { current: ActorContext } = {
      current: makeTestActor({ workspaceId: 'ws-sync-1' }),
    }

    let retractOnSecondPass = false
    const dynamicFetch: FetchLike = (input, init) =>
      createMockFetch({ retractDoiOnOpenAlex: retractOnSecondPass })(input, init)

    const service = new ResearchIntelligenceService({
      database: db,
      fetchImpl: dynamicFetch,
      connectorMinIntervalMs: 0,
    })
    const router = createResearchRouter({
      identity: createStubIdentityPort(actorRef),
      research: service,
    })

    // 1. Create topic
    const createTopicRes = await router.request('/api/research/v1/topics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '心肾保护与 SGLT2i',
        description: '追踪慢性肾脏病与心衰 RCT 与指南更新',
        queries: ['empagliflozin chronic kidney disease'],
        meshTerms: ['Renal Insufficiency, Chronic'],
        preferredJournals: ['NEJM'],
        enabledSources: ['pubmed', 'europe-pmc', 'openalex', 'clinicaltrials'],
        refreshPolicy: 'daily',
      }),
    })
    expect(createTopicRes.status).toBe(201)
    const topic = researchTopicSchema.parse(await createTopicRes.json())

    // 2. First sync -> inserts deduplicated papers (EMPA-KIDNEY appears in PubMed, Europe PMC & OpenAlex, saved ONCE!)
    const sync1Res = await router.request(`/api/research/v1/topics/${topic.id}/sync`, {
      method: 'POST',
    })
    expect(sync1Res.status).toBe(200)
    const sync1 = syncResearchTopicResponseSchema.parse(await sync1Res.json())
    expect(sync1.insertedCount).toBe(3) // EMPA-KIDNEY (deduped across 3 sources) + Retracted OpenAlex + NCT03594110
    expect(sync1.deduplicatedCount).toBeGreaterThanOrEqual(2)
    expect(sync1.topic.lastSyncedAt).not.toBeNull()

    const empaPaper = sync1.papers.find(p => p.doi === '10.1056/nejmoa2204233')!
    expect(empaPaper).toBeDefined()
    expect(empaPaper.retractionStatus).toBe('active')

    // 3. User stars EMPA-KIDNEY with feedback notes
    const starRes = await router.request(`/api/research/v1/papers/${empaPaper.id}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        readingStatus: 'starred',
        feedbackNotes: '关键肾脏结局里程碑试验',
        topicId: topic.id,
      }),
    })
    expect(starRes.status).toBe(200)
    const starred = researchPaperSchema.parse(await starRes.json())
    expect(starred.readingStatus).toBe('starred')
    expect(starred.feedbackNotes).toBe('关键肾脏结局里程碑试验')

    // 4. Second sync with retraction update on same DOI -> ZERO duplicates, escalates retraction, preserves starred feedback!
    retractOnSecondPass = true
    const sync2Res = await router.request(`/api/research/v1/topics/${topic.id}/sync`, {
      method: 'POST',
    })
    expect(sync2Res.status).toBe(200)
    const sync2 = syncResearchTopicResponseSchema.parse(await sync2Res.json())
    expect(sync2.insertedCount).toBe(0)
    expect(sync2.updatedCount).toBe(1)

    const papersRes = await router.request('/api/research/v1/papers')
    const paperList = listResearchPapersResponseSchema.parse(await papersRes.json())
    expect(paperList.papers).toHaveLength(3)
    const updatedEmpa = paperList.papers.find(p => p.id === empaPaper.id)!
    expect(updatedEmpa.retractionStatus).toBe('retracted')
    expect(updatedEmpa.readingStatus).toBe('starred')
    expect(updatedEmpa.feedbackNotes).toBe('关键肾脏结局里程碑试验')

    // 5. Create opposing PICO Evidence Records -> verifies contradiction + retracted-source warning
    const ev1Res = await router.request('/api/research/v1/evidence', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        paperId: empaPaper.id,
        claim: 'Empagliflozin significantly reduced kidney disease progression in CKD adults.',
        population: 'Adults with CKD (eGFR 20-90)',
        intervention: 'Empagliflozin 10 mg daily',
        comparator: 'Placebo',
        outcome: 'Kidney progression or CV death',
        studyDesign: 'rct',
        effectEstimate: 'HR 0.72',
        confidenceInterval: '95% CI 0.64-0.82',
        limitations: 'Median follow-up 2.0 years',
        sourceLocator: 'PMCID:PMC7614055 §Results',
        sourceQuote: 'progression of kidney disease or cardiovascular death occurred in 432 of 3304 patients',
      }),
    })
    expect(ev1Res.status).toBe(201)
    const ev1 = evidenceRecordSchema.parse(await ev1Res.json())
    expect(ev1.clinicalFirewallNotice).toBe(RESEARCH_CLINICAL_FIREWALL_NOTICE)
    expect(ev1.contradictionFlags.some(f => f.startsWith('SOURCE_RETRACTED'))).toBe(true)

    const ev2Res = await router.request('/api/research/v1/evidence', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        claim: 'Empagliflozin showed no significant difference in kidney progression in a subgroup.',
        population: 'Adults with CKD',
        intervention: 'Empagliflozin 10 mg daily',
        comparator: 'Placebo',
        outcome: 'Kidney progression',
        studyDesign: 'cohort',
        limitations: 'Observational cohort',
        sourceLocator: 'PMID:38111222 §Abstract',
      }),
    })
    expect(ev2Res.status).toBe(201)
    const ev2 = evidenceRecordSchema.parse(await ev2Res.json())
    expect(ev2.contradictionFlags.some(f => f.includes('POTENTIAL_CONTRADICTION'))).toBe(true)

    // Review evidence record & export read-only offline candidate draft (Clinical Knowledge Firewall)
    const reviewRes = await router.request(`/api/research/v1/evidence/${ev1.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reviewStatus: 'reviewed' }),
    })
    expect(reviewRes.status).toBe(200)
    const reviewed = evidenceRecordSchema.parse(await reviewRes.json())
    expect(reviewed.reviewStatus).toBe('reviewed')
    expect(reviewed.reviewedByActorId).toBe('actor-doc-1')

    const draftRes = await router.request(`/api/research/v1/evidence/${ev1.id}/offline-candidate-draft`)
    expect(draftRes.status).toBe(200)
    const draft = offlineKnowledgeCandidateDraftSchema.parse(await draftRes.json())
    expect(draft.firewallEnforcement.firewallMode).toBe('offline-export-only')
    expect(draft.firewallEnforcement.autoClinicalActivationAllowed).toBe(false)
    expect(draft.firewallEnforcement.requiresOfflineDoctorSignoff).toBe(true)

    // 6. LLM Wiki create, version update, and bilingual ranked search
    const wiki1Res = await router.request('/api/research/v1/wiki/sglt2-ckd-notes', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'SGLT2 抑制剂心肾保护综述',
        summary: '综合 EMPA-KIDNEY 与 KDIGO 2024 指南要点',
        markdownBody: '## 心肾结局\n恩格列净显著降低慢性肾脏病进展风险 [PMCID:PMC7614055 §Results]。',
        tags: ['CKD', 'SGLT2i', '心肾保护'],
        sourcePaperIds: [empaPaper.id],
        evidenceRecordIds: [ev1.id],
      }),
    })
    expect(wiki1Res.status).toBe(200)
    const wikiV1 = llmWikiPageSchema.parse(await wiki1Res.json())
    expect(wikiV1.version).toBe(1)

    const wiki2Res = await router.request('/api/research/v1/wiki/sglt2-ckd-notes', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'SGLT2 抑制剂心肾保护综述（更新版）',
        summary: '补充随访局限性与撤稿告警说明',
        markdownBody: '## 心肾结局\n恩格列净降低慢性肾脏病复合终点，需留意撤稿状态复核。',
        tags: ['CKD', 'SGLT2i'],
        sourcePaperIds: [empaPaper.id],
        evidenceRecordIds: [ev1.id],
      }),
    })
    expect(wiki2Res.status).toBe(200)
    const wikiV2 = llmWikiPageSchema.parse(await wiki2Res.json())
    expect(wikiV2.version).toBe(2)

    const wikiSearchRes = await router.request('/api/research/v1/wiki?q=%E5%BF%83%E8%82%BE%E4%BF%9D%E6%8A%A4')
    expect(wikiSearchRes.status).toBe(200)
    const wikiSearch = listLlmWikiResponseSchema.parse(await wikiSearchRes.json())
    expect(wikiSearch.pages).toHaveLength(1)
    expect(wikiSearch.hits?.[0]?.score).toBeGreaterThan(0)
    expect(wikiSearch.hits?.[0]?.snippet).toContain('心肾')

    // 7. Cross-Epoch survival: switch actor to epoch-2 in same workspace -> all research assets remain intact!
    actorRef.current = { ...actorRef.current, epoch: 'epoch-2' }
    const topicsEpoch2 = listResearchTopicsResponseSchema.parse(
      await (await router.request('/api/research/v1/topics')).json(),
    )
    const papersEpoch2 = listResearchPapersResponseSchema.parse(
      await (await router.request('/api/research/v1/papers')).json(),
    )
    const evidenceEpoch2 = listEvidenceRecordsResponseSchema.parse(
      await (await router.request('/api/research/v1/evidence')).json(),
    )
    const wikiEpoch2 = listLlmWikiResponseSchema.parse(
      await (await router.request('/api/research/v1/wiki')).json(),
    )
    expect(topicsEpoch2.topics).toHaveLength(1)
    expect(papersEpoch2.papers).toHaveLength(3)
    expect(evidenceEpoch2.evidence).toHaveLength(2)
    expect(wikiEpoch2.pages).toHaveLength(1)

    // 8. Operational SQLite canonicalStateHash compatibility verification
    const hash = canonicalStateHash(db)
    expect(hash).toMatch(/^[a-f0-9]{64}$/)
  })

  it('registers cleanly as an L4 optional ModuleDefinition and enforces strict Clinical Knowledge Firewall (zero clinical write imports)', async () => {
    const { db } = await createMigratedTestDatabase()
    const actorRef: { current: ActorContext } = {
      current: makeTestActor({ workspaceId: 'ws-mod-1' }),
    }

    const ports = new PortRegistry()
    ports.register(IDENTITY_PORT, createStubIdentityPort(actorRef), { providerModuleId: 'identity' })
    ports.register(DATA_GOVERNANCE_PORT, {} as DataGovernancePort, { providerModuleId: 'data-governance' })

    const mounted: Array<{ basePath: string; router: unknown }> = []
    let attached = false
    const moduleDef = createResearchModule({
      database: db,
      fetchImpl: createMockFetch(),
      onAttach: () => {
        attached = true
      },
    })

    expect(RESEARCH_MODULE_METADATA.id).toBe('research')
    expect(RESEARCH_MODULE_METADATA.layer).toBe(4)
    expect(RESEARCH_MODULE_METADATA.tier).toBe('optional')
    expect(RESEARCH_MODULE_METADATA.ownedTables).toEqual([
      'research_actor_feed_item',
      'research_digest',
      'research_evidence_record',
      'research_experiment',
      'research_model_registry',
      'research_paper',
      'research_paper_collection',
      'research_project',
      'research_source_config',
      'research_subscription',
      'research_topic',
      'research_wiki_page',
    ])

    const instance = await moduleDef.register({
      moduleId: 'research',
      ports,
      events: new DomainEventBus(),
      outbox: new OutboxHandlerRegistry(),
      mountRoutes: (basePath, router) => mounted.push({ basePath, router }),
      registerHealthCheck: () => undefined,
    })

    expect(attached).toBe(true)
    expect(mounted).toHaveLength(1)
    expect(ports.resolve(RESEARCH_PORT)).toBeDefined()
    expect((await instance?.healthCheck?.())?.ok).toBe(true)
    await instance?.shutdown?.()

    // Static Clinical Knowledge Firewall check across all source files in apps/server/src/modules/research/
    const researchModuleDir = resolve(import.meta.dirname, '../src/modules/research')
    const tsFiles = await listTsFilesRecursive(researchModuleDir)
    expect(tsFiles.length).toBeGreaterThanOrEqual(12)

    const forbiddenPatterns = [
      /from\s+['"][^'"]*case-simulation/,
      /from\s+['"][^'"]*outpatient/,
      /from\s+['"][^'"]*inpatient/,
      /from\s+['"][^'"]*\/cds\b/,
      /from\s+['"][^'"]*guideline-corpus/,
      /\bKnowledgePipelineService\b/,
      /\bDiseasePackRuntimeService\b/,
    ]

    for (const file of tsFiles) {
      const source = await readFile(file, 'utf8')
      for (const pattern of forbiddenPatterns) {
        expect(source, `Firewall violation in ${file} matching ${pattern}`).not.toMatch(pattern)
      }
    }
  })

  it('upgrades a saved preprint to a peer-reviewed publication on matching DOI and supports topic PATCH/DELETE and wiki DELETE', async () => {
    const { db } = await createMigratedTestDatabase()
    const actorRef: { current: ActorContext } = {
      current: makeTestActor({ workspaceId: 'ws-upgrade-1' }),
    }
    const service = new ResearchIntelligenceService({
      database: db,
      fetchImpl: createMockFetch(),
      connectorMinIntervalMs: 0,
    })
    const router = createResearchRouter({
      identity: createStubIdentityPort(actorRef),
      research: service,
    })

    // Save initial preprint version
    const savePreprintRes = await router.request('/api/research/v1/papers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        readingStatus: 'starred',
        paper: {
          doi: '10.1056/NEJMoa2204233',
          sourceKind: 'preprints',
          title: 'Empagliflozin in CKD (Preprint)',
          abstract: 'Short preprint abstract.',
          authors: ['Herrington WG'],
          journal: 'medRxiv',
          publishedDate: '2022-10-01',
          versionLabel: 'preprint-v1',
          isPreprint: true,
          retractionStatus: 'active',
          fullTextAvailable: false,
          fullTextSections: [],
        },
      }),
    })
    expect(savePreprintRes.status).toBe(201)
    const preprintSaved = (await savePreprintRes.json()) as { paper: { id: string; isPreprint: boolean } }
    expect(preprintSaved.paper.isPreprint).toBe(true)

    // Save published journal version with same DOI -> upgrades in place, zero duplicate!
    const savePublishedRes = await router.request('/api/research/v1/papers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        paper: {
          pmid: '36331190',
          doi: 'https://doi.org/10.1056/NEJMoa2204233',
          pmcid: 'PMC7614055',
          sourceKind: 'pubmed',
          title: 'Empagliflozin in Patients with Chronic Kidney Disease',
          abstract: 'Full published peer-reviewed abstract from NEJM.',
          authors: ['Herrington WG', 'Staplin N'],
          journal: 'New England Journal of Medicine',
          publishedDate: '2023-01-12',
          versionLabel: 'published',
          isPreprint: false,
          retractionStatus: 'corrected',
          fullTextAvailable: true,
          fullTextSections: [
            { heading: 'Results', text: 'HR 0.72', locator: 'PMCID:PMC7614055 §Results' },
          ],
        },
      }),
    })
    expect(savePublishedRes.status).toBe(200)
    const upgraded = (await savePublishedRes.json()) as { paper: ReturnType<typeof researchPaperSchema.parse>; action: string }
    expect(upgraded.action).toBe('updated')
    expect(upgraded.paper.id).toBe(preprintSaved.paper.id)
    expect(upgraded.paper.isPreprint).toBe(false)
    expect(upgraded.paper.versionLabel).toBe('published')
    expect(upgraded.paper.retractionStatus).toBe('corrected')
    expect(upgraded.paper.readingStatus).toBe('starred')
    expect(upgraded.paper.pmid).toBe('36331190')

    // Topic create -> patch -> delete
    const createdTopic = researchTopicSchema.parse(
      await (await router.request('/api/research/v1/topics', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: '临时课题',
          queries: ['heart failure'],
        }),
      })).json(),
    )
    const patchedTopic = researchTopicSchema.parse(
      await (await router.request(`/api/research/v1/topics/${createdTopic.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '心衰前沿课题', refreshPolicy: 'weekly' }),
      })).json(),
    )
    expect(patchedTopic.title).toBe('心衰前沿课题')
    expect(patchedTopic.refreshPolicy).toBe('weekly')

    const delTopicRes = await router.request(`/api/research/v1/topics/${createdTopic.id}`, {
      method: 'DELETE',
    })
    expect(delTopicRes.status).toBe(200)
    expect(listResearchTopicsResponseSchema.parse(await (await router.request('/api/research/v1/topics')).json()).topics).toHaveLength(0)

    // Wiki POST -> GET -> DELETE
    const postWikiRes = await router.request('/api/research/v1/wiki', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Heart Failure Biomarkers',
        summary: 'NT-proBNP summary',
        markdownBody: '## NT-proBNP\nUseful for HF risk stratification.',
      }),
    })
    expect(postWikiRes.status).toBe(201)
    const createdWiki = llmWikiPageSchema.parse(await postWikiRes.json())
    expect(createdWiki.slug).toBe('heart-failure-biomarkers')

    const getWikiRes = await router.request(`/api/research/v1/wiki/${createdWiki.slug}`)
    expect(getWikiRes.status).toBe(200)

    const delWikiRes = await router.request(`/api/research/v1/wiki/${createdWiki.slug}`, {
      method: 'DELETE',
    })
    expect(delWikiRes.status).toBe(200)
  })

  it('allows fda.gov, blocks IPv4-mapped IPv6/NAT64/trailing-dot/DNS-rebinding/paywall/redirect SSRF, and prevents Firecrawl API key exfiltration to untrusted hosts', async () => {
    // 1. Pure URL guard: fda.gov MUST NOT be falsely flagged by IPv6 ULA prefix checks
    expect(isPrivateOrReservedIp('fda.gov')).toBe(false)
    expect(isPrivateOrReservedIp('www.fda.gov')).toBe(false)
    expect(validateFirecrawlTargetUrl('https://www.fda.gov/drugs/news-events-human-drugs', ['fda.gov'])).toMatchObject({
      ok: true,
      hostname: 'www.fda.gov',
    })
    expect(validateFirecrawlTargetUrl('https://fda.gov/safety/recalls', ['fda.gov'])).toMatchObject({
      ok: true,
      hostname: 'fda.gov',
    })

    // 2. IPv4-mapped IPv6 (dotted & WHATWG hex), NAT64, IPv6 link-local fe80::/10, ULA, trailing-dot metadata, embedded creds
    expect(isPrivateOrReservedIp('::ffff:169.254.169.254')).toBe(true)
    expect(isPrivateOrReservedIp('::ffff:a9fe:a9fe')).toBe(true)
    expect(isPrivateOrReservedIp('::ffff:7f00:1')).toBe(true)
    expect(isPrivateOrReservedIp('64:ff9b::169.254.169.254')).toBe(true)
    expect(isPrivateOrReservedIp('64:ff9b::a9fe:a9fe')).toBe(true)
    expect(isPrivateOrReservedIp('fe80::1')).toBe(true)
    expect(isPrivateOrReservedIp('fe90::1')).toBe(true)
    expect(isPrivateOrReservedIp('fea0::1')).toBe(true)
    expect(isPrivateOrReservedIp('febf::1')).toBe(true)
    expect(isPrivateOrReservedIp('fc00::1')).toBe(true)
    expect(isPrivateOrReservedIp('fd00:ec2::254')).toBe(true)
    expect(isPrivateOrReservedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false)

    for (const badUrl of [
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
      'http://[::ffff:7f00:1]/admin',
      'http://[64:ff9b::169.254.169.254]/latest',
      'http://[fe90::1]/internal',
      'http://metadata.google.internal./computeMetadata/v1/',
      'https://user:secret@www.fda.gov/drugs',
    ]) {
      expect(validateFirecrawlTargetUrl(badUrl, ['fda.gov', 'who.int', 'metadata.google.internal']).ok, badUrl).toBe(false)
    }

    // 3. Base URL guard rejects embedded credentials & private RFC1918/metadata IPs
    expect(validateFirecrawlBaseUrl('https://user:pass@api.firecrawl.dev').ok).toBe(false)
    expect(validateFirecrawlBaseUrl('https://10.0.0.5:3002').ok).toBe(false)
    expect(validateFirecrawlBaseUrl('https://169.254.169.254').ok).toBe(false)
    expect(validateFirecrawlBaseUrl('http://api.firecrawl.dev').ok).toBe(false)
    expect(validateFirecrawlBaseUrl('http://127.0.0.1:3002').ok).toBe(true)
    expect(validateFirecrawlBaseUrl('https://api.firecrawl.dev').ok).toBe(true)

    // 4. DNS rebinding guard blocks allowlisted domain resolving to private / IPv4-mapped IP BEFORE fetch
    const fetchSpyCalls: Array<{ url: string; headers: Record<string, string>; redirect?: string | undefined }> = []
    const spyFetch: FetchLike = async (input, init) => {
      const headersRecord: Record<string, string> = {}
      if (init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers)) headersRecord[k.toLowerCase()] = String(v)
      }
      fetchSpyCalls.push({ url: String(input), headers: headersRecord, redirect: init?.redirect })
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            markdown: '# FDA Drug Approval\n\n## Indications\nApproved for CKD adults.',
            metadata: {
              title: 'FDA Drug Label',
              sourceURL: 'https://www.fda.gov/drugs/news-events-human-drugs',
              statusCode: 200,
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const rebindDns: DnsLookupLike = async (hostname) => {
      if (hostname === 'rebind.fda.gov') {
        return [{ address: '::ffff:169.254.169.254', family: 6 }]
      }
      return [{ address: '93.184.216.34', family: 4 }]
    }

    const adapter = new FirecrawlHttpAdapter(spyFetch, rebindDns)
    const secrets: ResearchSecretsPort = {
      getPubmedApiKey: () => undefined,
      getFirecrawlApiKey: () => 'super-secret-fc-key',
    }
    const baseConfig = {
      pubmed: { enabled: true, hasApiKey: false },
      europePmc: { enabled: true, preferFullTextXml: true },
      openalex: { enabled: true },
      clinicalTrials: { enabled: true },
      preprints: { enabled: true, includeArxiv: true, includeBiorxiv: true, includeMedrxiv: true },
      zoteroLocal: { enabled: false, baseUrl: 'http://127.0.0.1:23119' },
      firecrawl: {
        enabled: true,
        baseUrl: 'https://untrusted-third-party.example.com',
        allowedDomains: ['fda.gov'],
        hasApiKey: true,
      },
      guidelineCorpusAvailable: false,
      guidelineSourceCount: 0,
    }

    // DNS rebinding blocked with 403 and ZERO fetch calls!
    await expect(
      adapter.scrapeMarkdown({
        targetUrl: 'https://rebind.fda.gov/secret',
        config: baseConfig,
        secrets,
      }),
    ).rejects.toMatchObject({ code: 'FIRECRAWL_URL_BLOCKED', status: 403 })
    expect(fetchSpyCalls).toHaveLength(0)

    // 5. API Key Exfiltration Guard: untrusted third-party host MUST NOT receive Authorization header!
    const okFda = await adapter.scrapeMarkdown({
      targetUrl: 'https://www.fda.gov/drugs/news-events-human-drugs',
      config: baseConfig,
      secrets,
    })
    expect(okFda.domain).toBe('www.fda.gov')
    expect(fetchSpyCalls).toHaveLength(1)
    expect(fetchSpyCalls[0]?.redirect).toBe('error')
    expect(fetchSpyCalls[0]?.headers.authorization).toBeUndefined()

    // Official https://api.firecrawl.dev DOES receive Authorization header
    await adapter.scrapeMarkdown({
      targetUrl: 'https://www.fda.gov/drugs/news-events-human-drugs',
      config: { ...baseConfig, firecrawl: { ...baseConfig.firecrawl, baseUrl: 'https://api.firecrawl.dev' } },
      secrets,
    })
    expect(fetchSpyCalls[1]?.headers.authorization).toBe('Bearer super-secret-fc-key')

    // 6. Paywall metadata returns fail-closed 422 FIRECRAWL_PAYWALL_BLOCKED
    const paywallAdapter = new FirecrawlHttpAdapter(async () => new Response(
      JSON.stringify({
        success: true,
        data: {
          markdown: '# Subscribe to read',
          metadata: {
            title: 'Paywalled Journal Article',
            sourceURL: 'https://www.fda.gov/drugs/paywalled',
            isPaywalled: true,
            statusCode: 402,
          },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ), PUBLIC_DNS_LOOKUP)
    await expect(
      paywallAdapter.scrapeMarkdown({
        targetUrl: 'https://www.fda.gov/drugs/paywalled',
        config: { ...baseConfig, firecrawl: { ...baseConfig.firecrawl, baseUrl: 'http://127.0.0.1:3002' } },
        secrets,
      }),
    ).rejects.toMatchObject({ code: 'FIRECRAWL_PAYWALL_BLOCKED', status: 422 })

    // 7. Redirected metadata.sourceURL outside allowlist is blocked with 403 FIRECRAWL_URL_BLOCKED
    const redirectBypassAdapter = new FirecrawlHttpAdapter(async () => new Response(
      JSON.stringify({
        success: true,
        data: {
          markdown: '# Internal Metadata',
          metadata: {
            title: 'Leaked',
            sourceURL: 'http://169.254.169.254/latest/meta-data/',
          },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ), PUBLIC_DNS_LOOKUP)
    await expect(
      redirectBypassAdapter.scrapeMarkdown({
        targetUrl: 'https://www.fda.gov/redirect-me',
        config: { ...baseConfig, firecrawl: { ...baseConfig.firecrawl, baseUrl: 'http://127.0.0.1:3002' } },
        secrets,
      }),
    ).rejects.toMatchObject({ code: 'FIRECRAWL_URL_BLOCKED', status: 403 })
  })

  it('enforces RBAC (403 RESEARCH_FORBIDDEN), 401 unauthenticated, protected local 0600 secret store (never in SQLite/responses), GET /papers/:paperId, query validation, and LIKE escaping', async () => {
    const { db, dir } = await createMigratedTestDatabase()
    const secretsPort = createLocalResearchSecretsPort({ runtimeDataDir: dir, env: {} })
    const actorRef: { current: ActorContext | undefined } = {
      current: makeTestActor({ workspaceId: 'ws-rbac-1', roleCode: 'outpatient-doctor' }),
    }

    const service = new ResearchIntelligenceService({
      database: db,
      secretsPort,
      fetchImpl: createMockFetch(),
      dnsLookup: PUBLIC_DNS_LOOKUP,
      connectorMinIntervalMs: 0,
    })
    const router = createResearchRouter({
      identity: createStubIdentityPort(actorRef),
      research: service,
    })

    // 1. Unauthenticated -> 401 (not 403)
    actorRef.current = undefined
    const unauthRes = await router.request('/api/research/v1/topics')
    expect(unauthRes.status).toBe(401)

    // 2. Non-admin (outpatient-doctor) cannot PUT /sources/config -> 403 RESEARCH_FORBIDDEN
    actorRef.current = makeTestActor({ workspaceId: 'ws-rbac-1', roleCode: 'outpatient-doctor' })
    const doctorCfgRes = await router.request('/api/research/v1/sources/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pubmed: { enabled: false } }),
    })
    expect(doctorCfgRes.status).toBe(403)
    expect((await doctorCfgRes.json() as { error: { code: string } }).error.code).toBe('RESEARCH_FORBIDDEN')

    // 3. Cashier & registrar blocked from ALL research mutations -> 403 RESEARCH_FORBIDDEN
    for (const blockedRole of ['cashier', 'registrar'] as const) {
      actorRef.current = makeTestActor({ workspaceId: 'ws-rbac-1', roleCode: blockedRole })
      const topicRes = await router.request('/api/research/v1/topics', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Blocked Topic', queries: ['ckd'] }),
      })
      expect(topicRes.status).toBe(403)
      expect((await topicRes.json() as { error: { code: string } }).error.code).toBe('RESEARCH_FORBIDDEN')

      const wikiRes = await router.request('/api/research/v1/wiki/blocked-page', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Blocked', markdownBody: 'No write' }),
      })
      expect(wikiRes.status).toBe(403)
    }

    // 4. Administrator saves write-only NCBI & Firecrawl keys -> stored ONLY in local file, NEVER in SQLite or HTTP response!
    actorRef.current = makeTestActor({ workspaceId: 'ws-rbac-1', roleCode: 'administrator' })
    const adminSaveRes = await router.request('/api/research/v1/sources/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pubmed: { enabled: true, apiKey: 'ncbi-local-secret-999' },
        firecrawl: {
          enabled: true,
          baseUrl: 'https://fc-trusted.hospital.example',
          allowedDomains: ['fda.gov'],
          apiKey: 'fc-local-secret-888',
        },
      }),
    })
    expect(adminSaveRes.status).toBe(200)
    const savedBody = await adminSaveRes.text()
    expect(savedBody).not.toContain('ncbi-local-secret-999')
    expect(savedBody).not.toContain('fc-local-secret-888')
    const parsedCfg = researchSourceConfigSchema.parse(JSON.parse(savedBody))
    expect(parsedCfg.pubmed.hasApiKey).toBe(true)
    expect(parsedCfg.firecrawl.hasApiKey).toBe(true)

    // Verify SQLite row does NOT contain raw API keys
    const rawSqlRow = db.driver
      .prepare('SELECT config_json FROM research_source_config WHERE workspace_id = ?')
      .get('ws-rbac-1') as { config_json: string }
    expect(rawSqlRow.config_json).not.toContain('ncbi-local-secret-999')
    expect(rawSqlRow.config_json).not.toContain('fc-local-secret-888')

    // Verify local secret port resolved the keys & trusted the paired baseUrl
    expect(secretsPort.getPubmedApiKey()).toBe('ncbi-local-secret-999')
    expect(secretsPort.getFirecrawlApiKey()).toBe('fc-local-secret-888')
    expect(secretsPort.isTrustedFirecrawlBaseUrl?.('https://fc-trusted.hospital.example')).toBe(true)
    expect(secretsPort.isTrustedFirecrawlBaseUrl?.('https://other.example.com')).toBe(false)

    // Changing Firecrawl baseUrl without re-entering apiKey revokes custom-host trust
    const changeHostRes = await router.request('/api/research/v1/sources/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        firecrawl: { baseUrl: 'https://different-host.example.com' },
      }),
    })
    expect(changeHostRes.status).toBe(200)
    expect(secretsPort.isTrustedFirecrawlBaseUrl?.('https://different-host.example.com')).toBe(false)

    // Clearing keys with null removes them cleanly
    const clearKeyRes = await router.request('/api/research/v1/sources/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pubmed: { apiKey: null },
        firecrawl: { apiKey: null },
      }),
    })
    expect(clearKeyRes.status).toBe(200)
    const clearedCfg = researchSourceConfigSchema.parse(await clearKeyRes.json())
    expect(clearedCfg.pubmed.hasApiKey).toBe(false)
    expect(clearedCfg.firecrawl.hasApiKey).toBe(false)

    // 5. GET /api/research/v1/papers/:paperId + LIKE wildcard escaping + query validation
    const saveRes = await router.request('/api/research/v1/papers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        paper: {
          sourceKind: 'manual',
          title: 'Literal 100% Success Rate in Test Cohort',
          abstract: 'Testing wildcard escaping.',
          authors: ['Dr. Test'],
          isPreprint: false,
          retractionStatus: 'active',
          fullTextAvailable: false,
          fullTextSections: [],
        },
      }),
    })
    expect(saveRes.status).toBe(201)
    const savedPaper = (await saveRes.json() as { paper: { id: string } }).paper

    const getPaperRes = await router.request(`/api/research/v1/papers/${savedPaper.id}`)
    expect(getPaperRes.status).toBe(200)
    expect(researchPaperSchema.parse(await getPaperRes.json()).id).toBe(savedPaper.id)

    const missingPaperRes = await router.request('/api/research/v1/papers/rpap-does-not-exist')
    expect(missingPaperRes.status).toBe(404)

    // Searching literal `_` must NOT match titles without underscore
    const underscoreRes = await router.request('/api/research/v1/papers?q=_')
    expect(underscoreRes.status).toBe(200)
    expect(listResearchPapersResponseSchema.parse(await underscoreRes.json()).papers).toHaveLength(0)

    // Searching literal `100%` matches the exact percent sign
    const percentRes = await router.request('/api/research/v1/papers?q=100%25')
    expect(percentRes.status).toBe(200)
    expect(listResearchPapersResponseSchema.parse(await percentRes.json()).papers).toHaveLength(1)

    // Invalid query params rejected with 400
    expect((await router.request('/api/research/v1/search?q=ckd&limit=999')).status).toBe(400)
    expect((await router.request('/api/research/v1/search?q=ckd&population=martian')).status).toBe(400)
    expect((await router.request(`/api/research/v1/search?q=${'a'.repeat(600)}`)).status).toBe(400)
  })

  it('extracts nested JATS <sec> XML cleanly, guards out-of-range XML entities, redacts PubMed key in errors, handles concurrent upsertWikiPage, transitive dedup, and stricter contradiction threshold', async () => {
    // 1. Nested JATS XML <sec> extraction (zero truncation!)
    const nestedJatsXml = `<?xml version="1.0" encoding="UTF-8"?>
<article>
  <body>
    <sec id="s1">
      <title>Methods</title>
      <p>Overview of randomized trial design.</p>
      <sec id="s1-1">
        <title>Study Population</title>
        <p>Adults with CKD and eGFR 20-90.</p>
        <sec id="s1-1-1">
          <title>Exclusion Criteria</title>
          <p>Type 1 diabetes or recent ketoacidosis.</p>
        </sec>
      </sec>
      <sec id="s1-2">
        <title>Statistical Analysis</title>
        <p>Cox proportional hazards regression was used.</p>
      </sec>
    </sec>
    <sec id="s2">
      <title>Results</title>
      <p>Empagliflozin reduced composite outcome by 28%.</p>
    </sec>
  </body>
</article>`

    const sections = parseJatsFullTextXml(nestedJatsXml, 'PMC9999999')
    expect(sections.map(s => s.heading)).toEqual([
      'Methods',
      'Methods > Study Population',
      'Methods > Study Population > Exclusion Criteria',
      'Methods > Statistical Analysis',
      'Results',
    ])
    expect(sections.find(s => s.heading === 'Methods > Statistical Analysis')?.text).toContain('Cox proportional hazards')
    expect(sections.find(s => s.heading === 'Results')?.text).toContain('28%')

    // 2. Out-of-range XML numeric entities do not throw RangeError and avoid double-decoding
    expect(() => decodeXmlEntities('Bad &#99999999; &#xFFFFFFFF; &#xD800; Good &#65; &amp;#66;')).not.toThrow()
    expect(decodeXmlEntities('Bad &#99999999; &#xFFFFFFFF; &#xD800; Good &#65; &amp;#66;')).toBe('Bad    Good A &#66;')

    // 3. PubMed error redacts api_key from thrown transport errors
    const pubmed = new PubMedConnector()
    const pubmedOutcome = await pubmed.search({
      query: 'empagliflozin',
      limit: 5,
      config: {
        pubmed: { enabled: true, hasApiKey: true },
        europePmc: { enabled: true, preferFullTextXml: true },
        openalex: { enabled: true },
        clinicalTrials: { enabled: true },
        preprints: { enabled: true, includeArxiv: true, includeBiorxiv: true, includeMedrxiv: true },
        zoteroLocal: { enabled: false, baseUrl: 'http://127.0.0.1:23119' },
        firecrawl: { enabled: false, allowedDomains: [], hasApiKey: false },
        guidelineCorpusAvailable: false,
        guidelineSourceCount: 0,
      },
      secrets: {
        getPubmedApiKey: () => 'ncbi-super-secret-xyz',
        getFirecrawlApiKey: () => undefined,
      },
      fetchImpl: async (url) => {
        throw new Error(`Request failed for ${String(url)}`)
      },
      minIntervalMs: 0,
    })
    expect(pubmedOutcome.status).toBe('error')
    expect(pubmedOutcome.message).toContain('api_key=[REDACTED]')
    expect(pubmedOutcome.message).not.toContain('ncbi-super-secret-xyz')

    // 4. Transitive dedup merges A(pmid) + B(doi) + C(pmid+doi) into 1 canonical candidate
    const transitive = deduplicateExternalCandidates([
      {
        pmid: '11122233',
        doi: null,
        pmcid: null,
        arxivId: null,
        nctId: null,
        sourceKind: 'pubmed',
        title: 'Transitive Paper',
        abstract: 'Short',
        authors: ['A'],
        journal: 'NEJM',
        publishedDate: '2025',
        url: null,
        versionLabel: 'published',
        isPreprint: false,
        retractionStatus: 'active',
        citationCount: 10,
        fullTextLicense: null,
        fullTextAvailable: false,
        fullTextSections: [],
      },
      {
        pmid: null,
        doi: '10.1000/transitive.1',
        pmcid: null,
        arxivId: null,
        nctId: null,
        sourceKind: 'openalex',
        title: 'Transitive Paper',
        abstract: 'Longer abstract from OpenAlex.',
        authors: ['A', 'B'],
        journal: 'NEJM',
        publishedDate: '2025',
        url: null,
        versionLabel: 'published',
        isPreprint: false,
        retractionStatus: 'active',
        citationCount: 42,
        fullTextLicense: null,
        fullTextAvailable: false,
        fullTextSections: [],
      },
      {
        pmid: '11122233',
        doi: '10.1000/transitive.1',
        pmcid: 'PMC123456',
        arxivId: null,
        nctId: null,
        sourceKind: 'europe-pmc',
        title: 'Transitive Paper',
        abstract: 'Medium',
        authors: ['A'],
        journal: 'NEJM',
        publishedDate: '2025',
        url: null,
        versionLabel: 'published',
        isPreprint: false,
        retractionStatus: 'active',
        citationCount: 25,
        fullTextLicense: 'cc-by',
        fullTextAvailable: true,
        fullTextSections: [],
      },
    ])
    expect(transitive).toHaveLength(1)
    expect(transitive[0]?.pmid).toBe('11122233')
    expect(transitive[0]?.doi).toBe('10.1000/transitive.1')
    expect(transitive[0]?.pmcid).toBe('PMC123456')
    expect(transitive[0]?.citationCount).toBe(42)

    // 5. Stricter contradiction threshold avoids false positives for distinct drugs in same population
    const existingEvidence = [
      {
        id: 'revi-a',
        workspaceId: 'ws-1',
        paperId: null,
        guidelineId: null,
        claim: 'Empagliflozin significantly reduced kidney progression in CKD.',
        population: 'Adults with CKD',
        intervention: 'Empagliflozin 10 mg',
        comparator: 'Placebo',
        outcome: 'Kidney progression',
        studyDesign: 'rct' as const,
        effectEstimate: 'HR 0.72',
        confidenceInterval: null,
        limitations: '',
        sourceLocator: 'PMID:1 §Results',
        sourceQuote: null,
        reviewStatus: 'reviewed' as const,
        contradictionFlags: [],
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
        createdByActorId: 'actor-1',
        reviewedByActorId: 'actor-1',
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      },
    ]
    const unrelatedFlags = detectEvidenceContradictions(
      {
        id: 'revi-b',
        claim: 'Atorvastatin showed no significant difference in stroke among CKD adults.',
        population: 'Adults with CKD',
        intervention: 'Atorvastatin 40 mg',
        outcome: 'Ischemic stroke',
        effectEstimate: null,
        paperId: null,
      },
      existingEvidence,
      null,
    )
    expect(unrelatedFlags).toEqual([])

    // 6. Atomic concurrent upsertWikiPage increments version cleanly without conflict
    const { db } = await createMigratedTestDatabase()
    const service = new ResearchIntelligenceService({
      database: db,
      fetchImpl: createMockFetch(),
      dnsLookup: PUBLIC_DNS_LOOKUP,
      connectorMinIntervalMs: 0,
    })
    const actor = makeTestActor({ workspaceId: 'ws-wiki-atomic', roleCode: 'outpatient-doctor' })
    const results = await Promise.all([1, 2, 3, 4].map(n => Promise.resolve().then(() =>
      service.upsertWikiPage(actor, 'atomic-wiki-slug', {
        title: `Atomic Revision ${n}`,
        summary: `Summary ${n}`,
        markdownBody: `Body ${n}`,
        tags: ['atomic'],
        sourcePaperIds: [],
        evidenceRecordIds: [],
      }),
    )))
    const versions = results.map(r => r.version).toSorted((a, b) => a - b)
    expect(versions).toEqual([1, 2, 3, 4])
    expect(service.getWikiPage(actor, 'atomic-wiki-slug').version).toBe(4)
  })
})
