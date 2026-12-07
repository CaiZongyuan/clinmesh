import { describe, expect, it, vi } from 'vitest'
import {
  buildDefaultContentRights,
  evaluateContentRights,
} from '@clinmesh/contracts/retrieval'
import {
  computeCanonicalKey,
  detectSmartSearchInput,
  formatItemCitation,
  fuseRankedHitsRrf,
  InMemoryItemStore,
  parseFeedDocument,
  RetrievalEngine,
  sanitizeExternalClinicalQuery,
  SqliteFtsSearchIndex,
  TwoTierResultCache,
  type FetchLike,
} from '../src/index.ts'

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

function textResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/xml', ...headers },
  })
}

describe('ContentRights dual-mode evaluation', () => {
  it('permits unknown/non-commercial full-text retention with warnings in advisory mode but blocks in strict mode', () => {
    const whoNc = buildDefaultContentRights({
      license: 'CC-BY-NC-SA-3.0-IGO',
      jurisdiction: 'WHO',
      isNonCommercial: true,
    })
    const advisory = evaluateContentRights(whoNc, 'full-text-retain', 'advisory')
    expect(advisory.allowed).toBe(true)
    expect(advisory.decision).toBe('advisory')
    expect(advisory.warnings.length).toBeGreaterThan(0)

    const strict = evaluateContentRights(whoNc, 'full-text-retain', 'strict')
    expect(strict.allowed).toBe(false)
    expect(strict.decision).toBe('deny')
    expect(strict.reasonCode).toBe('CONTENT_RIGHTS_BLOCKED')

    const cc0 = buildDefaultContentRights({ license: 'CC0-1.0', jurisdiction: 'US-FDA', isCc0: true })
    expect(evaluateContentRights(cc0, 'commercial-index', 'strict').allowed).toBe(true)
    expect(evaluateContentRights(whoNc, 'redistribution', 'advisory').allowed).toBe(false)
  })
})

describe('SqliteFtsSearchIndex bilingual search & rebuildability', () => {
  it('indexes and retrieves Chinese and English clinical documents with BM25 ranking', () => {
    const index = new SqliteFtsSearchIndex({ dbPath: ':memory:' })
    index.upsertBatch([
      {
        itemId: 'doc_stroke_cn',
        workspaceId: 'ws1',
        kind: 'guideline',
        providerId: 'local-guidelines',
        title: '中国急性缺血性卒中诊治指南 2023',
        abstract: '急性大核心梗死患者发病24小时内血管内取栓推荐意见与静脉溶栓桥接策略。',
        bodyText: '对于 ASPECTS 3-5 分的急性大核心梗死患者，建议尽早评估血管内取栓治疗。',
        journal: '中华神经科杂志',
        jurisdiction: 'CN',
        retention: 'retained',
        retractionStatus: 'active',
        publishedAt: '2023-10-01',
        updatedAt: '2026-12-07T00:00:00Z',
      },
      {
        itemId: 'doc_hf_en',
        workspaceId: 'ws1',
        kind: 'paper',
        providerId: 'europe-pmc',
        title: 'Dapagliflozin in Chronic Kidney Disease and Heart Failure',
        abstract: 'SGLT2 inhibition reduced cardiovascular death or worsening heart failure by 26%.',
        bodyText: 'Patients with eGFR 25 to 75 mL/min/1.73m2 derived consistent benefit.',
        journal: 'NEJM',
        identifiersText: '10.1056/nejmoa2024816',
        jurisdiction: 'Global',
        retention: 'retained',
        retractionStatus: 'active',
        publishedAt: '2025-05-01',
        updatedAt: '2026-12-07T00:00:00Z',
      },
    ])

    const cnHits = index.search({ workspaceId: 'ws1', query: '大核心梗死 取栓', limit: 5 })
    expect(cnHits[0]?.itemId).toBe('doc_stroke_cn')
    expect(cnHits[0]?.snippet).toContain('取栓')

    const enHits = index.search({ workspaceId: 'ws1', query: 'dapagliflozin eGFR', limit: 5 })
    expect(enHits[0]?.itemId).toBe('doc_hf_en')

    const doiHits = index.search({ workspaceId: 'ws1', query: '10.1056/nejmoa2024816', limit: 5 })
    expect(doiHits[0]?.itemId).toBe('doc_hf_en')

    // Clearing L2 cache does NOT clear the FTS5 index
    const cacheBackend = index.asCacheBackend()
    cacheBackend.set('k1', '{"ok":true}', Date.now() + 60_000)
    expect(cacheBackend.get('k1', Date.now())).toBe('{"ok":true}')
    cacheBackend.clear()
    expect(cacheBackend.get('k1', Date.now())).toBeUndefined()
    expect(index.count('ws1')).toBe(2)

    index.close()
  })
})

describe('TwoTierResultCache (L1 + L2 + Singleflight + no error caching)', () => {
  it('deduplicates concurrent calls, falls back to L2, and never caches failures', async () => {
    const index = new SqliteFtsSearchIndex({ dbPath: ':memory:' })
    let clock = 10_000
    const cacheA = new TwoTierResultCache({
      persistent: index.asCacheBackend(),
      now: () => clock,
    })

    let calls = 0
    const [r1, r2] = await Promise.all([
      cacheA.getOrCompute('search:1', 60_000, async () => {
        calls += 1
        await new Promise(resolve => setTimeout(resolve, 15))
        return { ok: true, count: 3 }
      }),
      cacheA.getOrCompute('search:1', 60_000, async () => {
        calls += 1
        return { ok: true, count: 99 }
      }),
    ])
    expect(calls).toBe(1)
    expect(r1.value.count).toBe(3)
    expect(r2.value.count).toBe(3)

    // New process (empty L1) hits L2 persistent SQLite cache
    const cacheB = new TwoTierResultCache({
      persistent: index.asCacheBackend(),
      now: () => clock + 1_000,
    })
    const fromL2 = await cacheB.getOrCompute('search:1', 60_000, async () => {
      calls += 1
      return { ok: true, count: 42 }
    })
    expect(fromL2.cacheHit).toBe('l2')
    expect(fromL2.value.count).toBe(3)
    expect(calls).toBe(1)

    // Never caches error values when shouldCache returns false
    let errCalls = 0
    await cacheB.getOrCompute<{ status: 'ok' | 'error' }>('err:1', 60_000, async () => {
      errCalls += 1
      return { status: 'error' }
    }, v => v.status !== 'error')
    await cacheB.getOrCompute<{ status: 'ok' | 'error' }>('err:1', 60_000, async () => {
      errCalls += 1
      return { status: 'ok' }
    }, v => v.status !== 'error')
    expect(errCalls).toBe(2)

    // Expiry invalidates entry
    clock += 120_000
    const afterExpiry = await cacheB.getOrCompute('search:1', 60_000, async () => ({ ok: true, count: 7 }))
    expect(afterExpiry.cacheHit).toBe('miss')
    expect(afterExpiry.value.count).toBe(7)

    index.close()
  })
})

describe('RSS / Atom / JSON Feed parser & academic metadata extraction', () => {
  it('parses RSS 2.0 with prism:doi, Atom 1.0, JSON Feed 1.1 and rejects XXE', () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:prism="http://prismstandard.org/namespaces/basic/2.0/">
        <channel>
          <title>NEJM Current Issue</title>
          <item>
            <title>Endovascular Thrombectomy in Large-Core Stroke</title>
            <link>https://www.nejm.org/doi/full/10.1056/NEJMoa2401111</link>
            <guid>nejm-2401111</guid>
            <dc:creator>Li W</dc:creator>
            <prism:doi>10.1056/NEJMoa2401111</prism:doi>
            <pubDate>Tue, 01 Dec 2026 08:00:00 GMT</pubDate>
            <description>Randomized trial across 32 stroke centers.</description>
          </item>
        </channel>
      </rss>`
    const parsedRss = parseFeedDocument(rssXml)
    expect(parsedRss.format).toBe('rss')
    expect(parsedRss.title).toBe('NEJM Current Issue')
    expect(parsedRss.entries[0]?.doi).toBe('10.1056/nejmoa2401111')
    expect(parsedRss.entries[0]?.authors).toEqual(['Li W'])

    const atomXml = `<feed xmlns="http://www.w3.org/2005/Atom">
      <title>Nature Medicine</title>
      <entry>
        <id>urn:doi:10.1038/s41591-026-0001-1</id>
        <title>Clinical Foundation Model Audit</title>
        <link href="https://www.nature.com/articles/s41591-026-0001-1"/>
        <updated>2026-12-06T00:00:00Z</updated>
        <author><name>Chen Y</name></author>
        <summary>Prospective multisite clinical evaluation.</summary>
      </entry>
    </feed>`
    const parsedAtom = parseFeedDocument(atomXml)
    expect(parsedAtom.format).toBe('atom')
    expect(parsedAtom.entries[0]?.doi).toBe('10.1038/s41591-026-0001-1')

    const jsonFeed = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Clinical Feed',
      items: [{ id: '1', title: 'Update on SGLT2', url: 'https://example.org/1', content_text: 'Body', date_published: '2026-12-05' }],
    })
    expect(parseFeedDocument(jsonFeed).format).toBe('json-feed')

    expect(() => parseFeedDocument('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss/>')).toThrow(/DOCTYPE|ENTITY/i)
  })
})

describe('Smart input detection, PHI stripping, RRF fusion, and citation formatting', () => {
  it('detects DOI, PMID, PMCID, NCT, RSS URL, and strips PHI tokens from external queries', () => {
    expect(detectSmartSearchInput('https://doi.org/10.1056/NEJMoa2401111')).toEqual({ kind: 'doi', value: '10.1056/nejmoa2401111' })
    expect(detectSmartSearchInput('PMID: 39123456')).toEqual({ kind: 'pmid', value: '39123456' })
    expect(detectSmartSearchInput('PMC11223344')).toEqual({ kind: 'pmcid', value: 'PMC11223344' })
    expect(detectSmartSearchInput('NCT05912345')).toEqual({ kind: 'nct', value: 'NCT05912345' })
    expect(detectSmartSearchInput('https://www.nejm.org/action/showFeed?type=etoc&feed=rss')).toMatchObject({ kind: 'rss-url' })

    const sanitized = sanitizeExternalClinicalQuery('患者 13812345678 身份证 110101199001011234 ENC-99881 达格列净 CKD')
    expect(sanitized).not.toContain('13812345678')
    expect(sanitized).not.toContain('110101199001011234')
    expect(sanitized).not.toContain('ENC-99881')
    expect(sanitized).toContain('达格列净')
  })

  it('fuses cross-provider hits by canonical DOI and formats GB/T 7714, Vancouver, BibTeX', () => {
    const rights = buildDefaultContentRights({ isOpenAccessCcBy: true })
    const makeHit = (providerId: 'pubmed' | 'europe-pmc', retention: 'reference-only' | 'retained') => ({
      itemId: `id_${providerId}`,
      kind: 'paper' as const,
      title: 'Dapagliflozin in CKD',
      snippet: 'Longer snippet for retained full text item in local index.',
      keyMetrics: [],
      locator: 'doi:10.1056/nejmoa2024816',
      providerId,
      sourceName: providerId,
      journal: 'NEJM',
      publishedAt: '2025-05-01',
      jurisdiction: 'Global',
      retention,
      rights,
      retractionStatus: 'active' as const,
      isPreprint: false,
      score: 1,
      rank: 1,
      identifiers: { doi: '10.1056/NEJMoa2024816' },
      retrievedAt: '2026-12-07T00:00:00Z',
    })

    const fused = fuseRankedHitsRrf([[makeHit('pubmed', 'reference-only')], [makeHit('europe-pmc', 'retained')]])
    expect(fused).toHaveLength(1)
    expect(fused[0]?.retention).toBe('retained')
    expect(computeCanonicalKey({ identifiers: { doi: '10.1056/NEJMoa2024816' }, title: 'x' })).toBe('doi:10.1056/nejmoa2024816')

    const citeItem = {
      id: 'ret_123456',
      title: 'Dapagliflozin in CKD',
      authors: ['Heerspink HJL', 'Stefansson BV', 'Correa-Rotter R', 'Chertow GM'],
      journal: 'NEJM',
      publishedAt: '2025-05-01',
      identifiers: { doi: '10.1056/nejmoa2024816', pmid: '32970396' },
      url: 'https://doi.org/10.1056/nejmoa2024816',
    }
    expect(formatItemCitation(citeItem, 'gbt7714')).toContain(', 等. Dapagliflozin in CKD[J]. NEJM, 2025. DOI: 10.1056/nejmoa2024816.')
    expect(formatItemCitation(citeItem, 'vancouver')).toContain('PMID: 32970396.')
    expect(formatItemCitation(citeItem, 'bibtex')).toContain('@article{')
  })
})

describe('RetrievalEngine end-to-end orchestration', () => {
  it('supports search(balanced) -> fetch -> retain(advisory vs strict) -> search(fast) and freezes watermark on sync error', async () => {
    const index = new SqliteFtsSearchIndex({ dbPath: ':memory:' })
    const store = new InMemoryItemStore()
    const blobPut = vi.fn(async (content: Uint8Array | Buffer | string) => ({
      sha256: 'sha256_mock_blob',
      byteLength: typeof content === 'string' ? content.length : content.byteLength,
    }))

    let shouldFailRss = false
    const fetchMock: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('ebi.ac.uk/europepmc/webservices/rest/search')) {
        return jsonResponse({
          resultList: {
            result: [{
              title: 'SGLT2 Inhibitors in Stage 4 CKD',
              abstractText: 'Dapagliflozin reduced renal progression across eGFR 20-30 mL/min.',
              authorString: 'Zhang L, Wang M',
              journalTitle: 'Lancet',
              firstPublicationDate: '2026-11-15',
              doi: '10.1016/s0140-6736(26)00123-4',
              pmid: '40001234',
              pmcid: 'PMC12345678',
              isOpenAccess: 'Y',
            }],
          },
        })
      }
      if (url.includes('PMC12345678/fullTextXML')) {
        return textResponse('<article><sec><title>Methods</title><p>Multicenter randomized clinical trial with 1820 patients.</p></sec></article>')
      }
      if (url.includes('api.fda.gov/drug/label.json')) {
        return jsonResponse({
          results: [{
            set_id: 'fda-set-dapa',
            effective_time: '20261001',
            openfda: { brand_name: ['FARXIGA'], generic_name: ['DAPAGLIFLOZIN'] },
            dosage_and_administration: ['10 mg orally once daily; initiation not recommended if eGFR < 25.'],
            boxed_warning: ['Monitor volume status and ketoacidosis risk.'],
          }],
        })
      }
      if (url.includes('journal.example.org/rss.xml')) {
        if (shouldFailRss) {
          return textResponse('Too Many Requests', 429)
        }
        return textResponse(`<?xml version="1.0"?><rss version="2.0"><channel><title>Cardiology Today</title><item><title>AFib Screening Trial</title><link>https://journal.example.org/1</link><guid>afib-1</guid><description>Wearable ECG trial.</description></item></channel></rss>`, 200, {
          ETag: '"etag-v1"',
        })
      }
      return jsonResponse({}, 404)
    }

    const engine = new RetrievalEngine({
      index,
      itemStore: store,
      cacheBackend: index.asCacheBackend(),
      blobStore: { put: blobPut },
      fetchImpl: fetchMock,
      now: () => new Date('2026-12-07T08:00:00Z'),
    })

    // 1. Clinical scenario balanced search hits openFDA + Europe PMC
    const searchRes = await engine.search('ws1', {
      query: 'dapagliflozin',
      mode: 'balanced',
      scenario: 'clinical',
      providers: ['europe-pmc', 'openfda'],
      limit: 10,
    })
    expect(searchRes.hits.length).toBe(2)
    const paperHit = searchRes.hits.find(h => h.providerId === 'europe-pmc')!
    const fdaHit = searchRes.hits.find(h => h.providerId === 'openfda')!
    expect(fdaHit.jurisdiction).toContain('US-FDA')

    // 2. Retain CC-BY paper into permanent FTS5 + BlobStore
    const retainRes = await engine.retain({ workspaceId: 'ws1', itemId: paperHit.itemId })
    expect(retainRes.retained).toBe(true)
    expect(retainRes.item.retention).toBe('retained')
    expect(retainRes.item.indexedInFts5).toBe(true)
    expect(retainRes.item.blobSha256).toBe('sha256_mock_blob')
    expect(blobPut).toHaveBeenCalledTimes(1)

    // 3. Fast search now finds the retained full-text section offline in milliseconds
    const fastRes = await engine.search('ws1', {
      query: 'Multicenter randomized 1820',
      mode: 'fast',
      scenario: 'research',
      limit: 5,
    })
    expect(fastRes.hits[0]?.itemId).toBe(paperHit.itemId)

    // 4. RSS sync succeeds with ETag, then freezes watermark on 429 error
    const okSync = await engine.syncSource({
      workspaceId: 'ws1',
      providerId: 'rss',
      stableKey: 'https://journal.example.org/rss.xml',
      config: { feedUrl: 'https://journal.example.org/rss.xml' },
      cursor: null,
      etag: null,
      lastModified: null,
      sinceWatermark: '2026-12-01T00:00:00Z',
    })
    expect(okSync.outcome.status).toBe('ok')
    expect(okSync.outcome.nextEtag).toBe('"etag-v1"')
    expect(okSync.newItemIds).toHaveLength(1)

    shouldFailRss = true
    const errSync = await engine.syncSource({
      workspaceId: 'ws1',
      providerId: 'rss',
      stableKey: 'https://journal.example.org/rss.xml',
      config: { feedUrl: 'https://journal.example.org/rss.xml' },
      cursor: okSync.outcome.nextCursor,
      etag: okSync.outcome.nextEtag,
      lastModified: null,
      sinceWatermark: okSync.outcome.watermark,
    })
    expect(errSync.outcome.status).toBe('error')
    // Watermark MUST NOT advance on error
    expect(errSync.outcome.watermark).toBe(okSync.outcome.watermark)

    // 5. Rebuild index recovers full-text count cleanly
    index.clear('ws1')
    expect(index.count('ws1')).toBe(0)
    const rebuilt = engine.rebuildIndex('ws1')
    expect(rebuilt.indexedCount).toBe(1)
    expect(index.count('ws1')).toBe(1)

    index.close()
  })
})
