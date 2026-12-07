import { buildDefaultContentRights, type ContentRights } from '@clinmesh/contracts/retrieval'
import { normalizeDoi, normalizeIssn, normalizeNctId, normalizePmcid, normalizePmid } from '../fusion.ts'
import { PoliteRateLimiter, type DiscoveredSourceCandidate, type ProviderCallContext, type ProviderFetchInput, type ProviderFetchOutcome, type ProviderSearchInput, type ProviderSearchOutcome, type ProviderSyncInput, type ProviderSyncOutcome, type RetrievalCandidate, type RetrievalProvider } from '../types.ts'
import { extractAllTagBlocks, extractTagText, sanitizeExternalClinicalQuery, stripXmlTags } from './http-helpers.ts'

function parseLicenseRights(rawLicense?: string | null, jurisdiction = 'Global'): ContentRights {
  const lower = (rawLicense ?? '').toLowerCase()
  if (lower.includes('cc0') || lower.includes('publicdomain/zero')) {
    return buildDefaultContentRights({ license: rawLicense ?? 'CC0-1.0', jurisdiction, isCc0: true })
  }
  if (lower.includes('by-nc')) {
    return buildDefaultContentRights({ license: rawLicense ?? 'CC-BY-NC', jurisdiction, isNonCommercial: true })
  }
  if (lower.includes('creativecommons.org/licenses/by') || lower.includes('cc-by') || lower.includes('cc by')) {
    return buildDefaultContentRights({ license: rawLicense ?? 'CC-BY-4.0', jurisdiction, isOpenAccessCcBy: true })
  }
  return buildDefaultContentRights({ license: rawLicense ?? 'unknown', jurisdiction })
}

/* ========================= 1. Crossref Provider ========================= */
export class CrossrefProvider implements RetrievalProvider {
  readonly id = 'crossref' as const
  readonly capabilities = {
    search: true,
    fetch: true,
    sync: true,
    discover: true,
    retractionCheck: true,
  } as const
  readonly #limiter = new PoliteRateLimiter()

  #headers(ctx: ProviderCallContext): Record<string, string> {
    const mailto = ctx.config.mailto ? ` (mailto:${ctx.config.mailto})` : ''
    return {
      Accept: 'application/json',
      'User-Agent': `ClinMesh-Retrieval/1.0${mailto}`,
    }
  }

  #mapWork(work: Record<string, unknown>): RetrievalCandidate | null {
    const titles = Array.isArray(work.title) ? work.title : []
    const title = typeof titles[0] === 'string' ? stripXmlTags(titles[0]) : ''
    if (!title) return null

    const doi = normalizeDoi(typeof work.DOI === 'string' ? work.DOI : undefined)
    const container = Array.isArray(work['container-title']) ? work['container-title'] : []
    const journal = typeof container[0] === 'string' ? stripXmlTags(container[0]) : undefined
    const issnList = Array.isArray(work.ISSN) ? work.ISSN : []
    const issn = normalizeIssn(typeof issnList[0] === 'string' ? issnList[0] : undefined)
    const authors = Array.isArray(work.author)
      ? work.author
          .map((a) => {
            if (!a || typeof a !== 'object') return ''
            const rec = a as Record<string, unknown>
            return [rec.given, rec.family].filter(x => typeof x === 'string' && x.length > 0).join(' ').trim()
          })
          .filter(Boolean)
      : []

    const issued = (work.issued ?? work.created) as { 'date-parts'?: unknown } | undefined
    const parts = Array.isArray(issued?.['date-parts']) && Array.isArray(issued['date-parts'][0])
      ? (issued['date-parts'][0] as number[])
      : []
    const publishedAt = parts.length > 0
      ? `${parts[0]}-${String(parts[1] ?? 1).padStart(2, '0')}-${String(parts[2] ?? 1).padStart(2, '0')}`
      : undefined

    const abstract = typeof work.abstract === 'string' ? stripXmlTags(work.abstract) : ''
    const licenseArr = Array.isArray(work.license) ? work.license : []
    const licenseUrl = typeof (licenseArr[0] as Record<string, unknown> | undefined)?.URL === 'string'
      ? ((licenseArr[0] as Record<string, unknown>).URL as string)
      : undefined

    // Retraction / correction detection via Crossref update-to / relation metadata
    const updates = Array.isArray(work['update-to']) ? work['update-to'] : []
    let retractionStatus: 'active' | 'corrected' | 'retracted' = 'active'
    const lowerTitle = title.toLowerCase()
    if (lowerTitle.startsWith('retraction:') || lowerTitle.startsWith('retracted:')) {
      retractionStatus = 'retracted'
    } else if (updates.some(u => typeof (u as Record<string, unknown>)?.type === 'string' && String((u as Record<string, unknown>).type).toLowerCase().includes('retract'))) {
      retractionStatus = 'retracted'
    } else if (updates.some(u => typeof (u as Record<string, unknown>)?.type === 'string' && String((u as Record<string, unknown>).type).toLowerCase().includes('correct'))) {
      retractionStatus = 'corrected'
    }

    const relation = work.relation as Record<string, unknown> | undefined
    const isPreprint = work.type === 'posted-content'
    const publishedRel = Array.isArray(relation?.['is-preprint-of']) ? relation['is-preprint-of'][0] as Record<string, unknown> | undefined : undefined
    const publishedVersionDoi = normalizeDoi(typeof publishedRel?.id === 'string' ? publishedRel.id : undefined)

    return {
      kind: 'paper',
      providerId: 'crossref',
      title,
      abstract,
      authors,
      ...(journal ? { journal } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      url: typeof work.URL === 'string' ? work.URL : (doi ? `https://doi.org/${doi}` : undefined),
      identifiers: {
        ...(doi ? { doi } : {}),
        ...(issn ? { issn } : {}),
      },
      jurisdiction: 'Global',
      retractionStatus,
      isPreprint,
      ...(publishedVersionDoi ? { publishedVersionDoi } : {}),
      ...(typeof work['is-referenced-by-count'] === 'number' ? { citationCount: work['is-referenced-by-count'] } : {}),
      rights: parseLicenseRights(licenseUrl ?? 'Crossref-Metadata'),
    }
  }

  async search(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome> {
    if (!ctx.config.enabled) return { status: 'skipped', candidates: [], message: 'Crossref disabled' }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 200)
    const q = sanitizeExternalClinicalQuery(input.query)
    if (!q) return { status: 'ok', candidates: [] }
    const url = new URL('https://api.crossref.org/works')
    url.searchParams.set('query', q)
    url.searchParams.set('rows', String(Math.min(Math.max(input.limit, 1), 25)))
    if (ctx.config.mailto) url.searchParams.set('mailto', ctx.config.mailto)

    try {
      const res = await ctx.fetchImpl(url, { headers: this.#headers(ctx), signal: ctx.signal })
      if (!res.ok) return { status: 'error', candidates: [], message: `Crossref HTTP ${res.status}` }
      const body = await res.json() as { message?: { items?: Record<string, unknown>[] } }
      const items = Array.isArray(body.message?.items) ? body.message.items : []
      const candidates = items.map(w => this.#mapWork(w)).filter((c): c is RetrievalCandidate => c !== null)
      return { status: 'ok', candidates }
    } catch (error) {
      return { status: 'error', candidates: [], message: error instanceof Error ? error.message : String(error) }
    }
  }

  async fetch(input: ProviderFetchInput, ctx: ProviderCallContext): Promise<ProviderFetchOutcome> {
    const doi = normalizeDoi(input.identifiers.doi)
    if (!doi) return { status: 'not-found', message: 'Crossref fetch requires DOI' }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 200)
    try {
      const url = new URL(`https://api.crossref.org/works/${encodeURIComponent(doi)}`)
      if (ctx.config.mailto) url.searchParams.set('mailto', ctx.config.mailto)
      const res = await ctx.fetchImpl(url, { headers: this.#headers(ctx), signal: ctx.signal })
      if (res.status === 404) return { status: 'not-found' }
      if (!res.ok) return { status: 'error', message: `Crossref HTTP ${res.status}` }
      const body = await res.json() as { message?: Record<string, unknown> }
      const candidate = body.message ? this.#mapWork(body.message) : null
      if (!candidate) return { status: 'not-found' }
      return { status: 'ok', candidate, rights: candidate.rights }
    } catch (error) {
      return { status: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  async sync(input: ProviderSyncInput, ctx: ProviderCallContext): Promise<ProviderSyncOutcome> {
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 200)
    const issn = normalizeIssn(
      typeof input.config.issn === 'string' ? input.config.issn : input.stableKey,
    )
    const url = issn
      ? new URL(`https://api.crossref.org/journals/${encodeURIComponent(issn)}/works`)
      : new URL('https://api.crossref.org/works')

    const filters: string[] = []
    if (input.sinceWatermark) {
      // Overlap lookback by 2 days to catch delayed journal indexing
      const sinceMs = Date.parse(input.sinceWatermark)
      const overlapDate = Number.isNaN(sinceMs)
        ? input.sinceWatermark.slice(0, 10)
        : new Date(sinceMs - 2 * 86_400_000).toISOString().slice(0, 10)
      filters.push(`from-index-date:${overlapDate}`)
    }
    if (filters.length > 0) url.searchParams.set('filter', filters.join(','))
    if (!issn && typeof input.config.query === 'string' && input.config.query.trim()) {
      url.searchParams.set('query', sanitizeExternalClinicalQuery(input.config.query))
    }
    url.searchParams.set('rows', String(Math.min(Math.max(input.limit, 1), 50)))
    url.searchParams.set('sort', 'indexed')
    url.searchParams.set('order', 'desc')
    url.searchParams.set('cursor', input.cursor ?? '*')
    if (ctx.config.mailto) url.searchParams.set('mailto', ctx.config.mailto)

    try {
      const res = await ctx.fetchImpl(url, { headers: this.#headers(ctx), signal: ctx.signal })
      if (!res.ok) {
        return {
          status: 'error',
          candidates: [],
          nextCursor: input.cursor,
          nextEtag: input.etag,
          nextLastModified: input.lastModified,
          watermark: input.sinceWatermark,
          hasMore: false,
          message: `Crossref sync HTTP ${res.status}`,
        }
      }
      const body = await res.json() as {
        message?: { items?: Record<string, unknown>[]; 'next-cursor'?: string }
      }
      const items = Array.isArray(body.message?.items) ? body.message.items : []
      const candidates = items.map(w => this.#mapWork(w)).filter((c): c is RetrievalCandidate => c !== null)
      const nextCursor = typeof body.message?.['next-cursor'] === 'string' ? body.message['next-cursor'] : null
      return {
        status: 'ok',
        candidates,
        nextCursor,
        nextEtag: null,
        nextLastModified: null,
        watermark: ctx.now().toISOString(),
        hasMore: candidates.length >= input.limit && nextCursor !== null && nextCursor !== input.cursor,
      }
    } catch (error) {
      return {
        status: 'error',
        candidates: [],
        nextCursor: input.cursor,
        nextEtag: input.etag,
        nextLastModified: input.lastModified,
        watermark: input.sinceWatermark,
        hasMore: false,
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async discover(query: string, ctx: ProviderCallContext): Promise<readonly DiscoveredSourceCandidate[]> {
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 200)
    const url = new URL('https://api.crossref.org/journals')
    url.searchParams.set('query', query.trim())
    url.searchParams.set('rows', '8')
    try {
      const res = await ctx.fetchImpl(url, { headers: this.#headers(ctx), signal: ctx.signal })
      if (!res.ok) return []
      const body = await res.json() as { message?: { items?: Record<string, unknown>[] } }
      const items = Array.isArray(body.message?.items) ? body.message.items : []
      return items
        .map((j): DiscoveredSourceCandidate | null => {
          const title = typeof j.title === 'string' ? j.title.trim() : ''
          const issns = Array.isArray(j.ISSN) ? j.ISSN : []
          const issn = normalizeIssn(typeof issns[0] === 'string' ? issns[0] : undefined)
          if (!title || !issn) return null
          return {
            kind: 'journal',
            providerId: 'crossref',
            name: title,
            stableKey: `issn:${issn}`,
            issn,
            description: typeof j.publisher === 'string' ? j.publisher : undefined,
          }
        })
        .filter((x): x is DiscoveredSourceCandidate => x !== null)
    } catch {
      return []
    }
  }
}

/* ========================= 2. PubMed Provider ========================= */
export class PubMedProvider implements RetrievalProvider {
  readonly id = 'pubmed' as const
  readonly capabilities = { search: true, fetch: true, sync: true, discover: false } as const
  readonly #limiter = new PoliteRateLimiter()

  #buildTerm(input: ProviderSearchInput): string {
    const parts: string[] = [sanitizeExternalClinicalQuery(input.query)]
    if (input.meshTerms && input.meshTerms.length > 0) {
      parts.push(`(${input.meshTerms.map(t => `"${t.replace(/"/g, '')}"[MeSH Terms]`).join(' OR ')})`)
    }
    if (input.preferredJournals && input.preferredJournals.length > 0) {
      parts.push(`(${input.preferredJournals.map(j => `"${j.replace(/"/g, '')}"[Journal]`).join(' OR ')})`)
    }
    if (input.sinceDate) {
      parts.push(`("${input.sinceDate.replace(/-/g, '/')}"[EDAT] : "3000"[EDAT])`)
    }
    return parts.filter(Boolean).join(' AND ')
  }

  async #fetchByPmids(pmids: readonly string[], ctx: ProviderCallContext): Promise<RetrievalCandidate[]> {
    if (pmids.length === 0) return []
    const fetchUrl = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi')
    fetchUrl.searchParams.set('db', 'pubmed')
    fetchUrl.searchParams.set('id', pmids.join(','))
    fetchUrl.searchParams.set('retmode', 'xml')
    if (ctx.config.apiKey) fetchUrl.searchParams.set('api_key', ctx.config.apiKey)
    if (ctx.config.mailto) fetchUrl.searchParams.set('email', ctx.config.mailto)

    await this.#limiter.wait(ctx.config.minIntervalMs ?? (ctx.config.apiKey ? 120 : 350))
    const res = await ctx.fetchImpl(fetchUrl, { signal: ctx.signal })
    if (!res.ok) throw new Error(`PubMed efetch HTTP ${res.status}`)
    const xml = await res.text()
    const blocks = extractAllTagBlocks(xml, 'PubmedArticle')
    const out: RetrievalCandidate[] = []

    for (const block of blocks) {
      const pmid = normalizePmid(extractTagText(block, 'PMID'))
      const title = extractTagText(block, 'ArticleTitle')
      if (!title) continue
      const abstractBlocks = extractAllTagBlocks(block, 'AbstractText')
      const abstract = abstractBlocks.map(b => stripXmlTags(b)).filter(Boolean).join(' ')
      const journal = extractTagText(block, 'Title') ?? extractTagText(block, 'ISOAbbreviation') ?? undefined
      const year = extractTagText(block, 'Year')
      const month = extractTagText(block, 'Month')
      const publishedAt = year ? `${year}${month && /^\d{1,2}$/.test(month) ? `-${month.padStart(2, '0')}` : ''}` : undefined
      const doiMatch = /<ArticleId\s+IdType="doi">([^<]+)<\/ArticleId>/i.exec(block)
      const pmcMatch = /<ArticleId\s+IdType="pmc">([^<]+)<\/ArticleId>/i.exec(block)
      const doi = normalizeDoi(doiMatch?.[1])
      const pmcid = normalizePmcid(pmcMatch?.[1])
      const authorBlocks = extractAllTagBlocks(block, 'Author')
      const authors = authorBlocks
        .map((ab) => {
          const last = extractTagText(ab, 'LastName')
          const fore = extractTagText(ab, 'ForeName') ?? extractTagText(ab, 'Initials')
          return [fore, last].filter(Boolean).join(' ').trim()
        })
        .filter(Boolean)

      const pubTypes = extractAllTagBlocks(block, 'PublicationType').map(b => stripXmlTags(b).toLowerCase())
      const retractionStatus = pubTypes.some(t => t.includes('retracted'))
        ? 'retracted'
        : (pubTypes.some(t => t.includes('erratum') || t.includes('corrected')) ? 'corrected' : 'active')

      out.push({
        kind: 'paper',
        providerId: 'pubmed',
        title,
        abstract,
        authors,
        ...(journal ? { journal } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        ...(pmid ? { url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` } : {}),
        identifiers: {
          ...(pmid ? { pmid } : {}),
          ...(doi ? { doi } : {}),
          ...(pmcid ? { pmcid } : {}),
        },
        jurisdiction: 'Global',
        retractionStatus,
        isPreprint: false,
        rights: buildDefaultContentRights({ license: 'PubMed-Metadata (Abstract Copyrighted)', jurisdiction: 'Global' }),
      })
    }
    return out
  }

  async search(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome> {
    if (!ctx.config.enabled) return { status: 'skipped', candidates: [], message: 'PubMed disabled' }
    const term = this.#buildTerm(input)
    if (!term) return { status: 'ok', candidates: [] }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? (ctx.config.apiKey ? 120 : 350))

    try {
      const searchUrl = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi')
      searchUrl.searchParams.set('db', 'pubmed')
      searchUrl.searchParams.set('retmode', 'json')
      searchUrl.searchParams.set('sort', 'relevance')
      searchUrl.searchParams.set('retmax', String(Math.min(Math.max(input.limit, 1), 25)))
      searchUrl.searchParams.set('term', term)
      if (ctx.config.apiKey) searchUrl.searchParams.set('api_key', ctx.config.apiKey)
      if (ctx.config.mailto) searchUrl.searchParams.set('email', ctx.config.mailto)

      const res = await ctx.fetchImpl(searchUrl, { signal: ctx.signal })
      if (!res.ok) return { status: 'error', candidates: [], message: `PubMed esearch HTTP ${res.status}` }
      const body = await res.json() as { esearchresult?: { idlist?: string[] } }
      const pmids = Array.isArray(body.esearchresult?.idlist) ? body.esearchresult.idlist : []
      const candidates = await this.#fetchByPmids(pmids, ctx)
      return { status: 'ok', candidates }
    } catch (error) {
      return { status: 'error', candidates: [], message: error instanceof Error ? error.message : String(error) }
    }
  }

  async fetch(input: ProviderFetchInput, ctx: ProviderCallContext): Promise<ProviderFetchOutcome> {
    const pmid = normalizePmid(input.identifiers.pmid)
    if (!pmid) return { status: 'not-found', message: 'PubMed fetch requires PMID' }
    try {
      const items = await this.#fetchByPmids([pmid], ctx)
      const first = items[0]
      if (!first) return { status: 'not-found' }
      return { status: 'ok', candidate: first, rights: first.rights }
    } catch (error) {
      return { status: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  async sync(input: ProviderSyncInput, ctx: ProviderCallContext): Promise<ProviderSyncOutcome> {
    const query = typeof input.config.query === 'string' && input.config.query.trim()
      ? input.config.query.trim()
      : input.stableKey
    const sinceMs = input.sinceWatermark ? Date.parse(input.sinceWatermark) : Number.NaN
    const sinceDate = Number.isNaN(sinceMs)
      ? undefined
      : new Date(sinceMs - 2 * 86_400_000).toISOString().slice(0, 10)
    const outcome = await this.search({ query, limit: input.limit, sinceDate }, ctx)
    if (outcome.status !== 'ok') {
      return {
        status: 'error',
        candidates: [],
        nextCursor: input.cursor,
        nextEtag: input.etag,
        nextLastModified: input.lastModified,
        watermark: input.sinceWatermark,
        hasMore: false,
        message: outcome.message,
      }
    }
    return {
      status: 'ok',
      candidates: outcome.candidates,
      nextCursor: null,
      nextEtag: null,
      nextLastModified: null,
      watermark: ctx.now().toISOString(),
      hasMore: false,
    }
  }
}

/* ========================= 3. Europe PMC Provider ========================= */
export class EuropePmcProvider implements RetrievalProvider {
  readonly id = 'europe-pmc' as const
  readonly capabilities = { search: true, fetch: true, sync: true, discover: false } as const
  readonly #limiter = new PoliteRateLimiter()

  async search(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome> {
    if (!ctx.config.enabled) return { status: 'skipped', candidates: [], message: 'Europe PMC disabled' }
    const q = sanitizeExternalClinicalQuery(input.query)
    if (!q) return { status: 'ok', candidates: [] }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 150)

    try {
      const url = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search')
      url.searchParams.set('query', input.sinceDate ? `(${q}) AND (FIRST_PDATE:[${input.sinceDate} TO 3000-12-31])` : q)
      url.searchParams.set('format', 'json')
      url.searchParams.set('resultType', 'core')
      url.searchParams.set('pageSize', String(Math.min(Math.max(input.limit, 1), 25)))
      const res = await ctx.fetchImpl(url, { signal: ctx.signal })
      if (!res.ok) return { status: 'error', candidates: [], message: `Europe PMC HTTP ${res.status}` }
      const body = await res.json() as { resultList?: { result?: Record<string, unknown>[] } }
      const results = Array.isArray(body.resultList?.result) ? body.resultList.result : []
      const candidates: RetrievalCandidate[] = []

      for (const r of results) {
        const title = typeof r.title === 'string' ? stripXmlTags(r.title) : ''
        if (!title) continue
        const pmid = normalizePmid(typeof r.pmid === 'string' ? r.pmid : undefined)
        const pmcid = normalizePmcid(typeof r.pmcid === 'string' ? r.pmcid : undefined)
        const doi = normalizeDoi(typeof r.doi === 'string' ? r.doi : undefined)
        const isOa = r.isOpenAccess === 'Y'
        const authors = typeof r.authorString === 'string'
          ? r.authorString.split(',').map(s => s.trim()).filter(Boolean)
          : []
        candidates.push({
          kind: 'paper',
          providerId: 'europe-pmc',
          title,
          abstract: typeof r.abstractText === 'string' ? stripXmlTags(r.abstractText) : '',
          authors,
          ...(typeof r.journalTitle === 'string' ? { journal: r.journalTitle } : {}),
          ...(typeof r.firstPublicationDate === 'string' ? { publishedAt: r.firstPublicationDate } : {}),
          url: pmcid ? `https://europepmc.org/article/PMC/${pmcid}` : (pmid ? `https://europepmc.org/article/MED/${pmid}` : undefined),
          identifiers: { ...(pmid ? { pmid } : {}), ...(pmcid ? { pmcid } : {}), ...(doi ? { doi } : {}) },
          jurisdiction: 'Global',
          ...(typeof r.citedByCount === 'number' ? { citationCount: r.citedByCount } : {}),
          rights: parseLicenseRights(isOa ? 'CC-BY (Europe PMC OA)' : 'EuropePMC-Metadata'),
        })
      }
      return { status: 'ok', candidates }
    } catch (error) {
      return { status: 'error', candidates: [], message: error instanceof Error ? error.message : String(error) }
    }
  }

  async fetch(input: ProviderFetchInput, ctx: ProviderCallContext): Promise<ProviderFetchOutcome> {
    const pmcid = normalizePmcid(input.identifiers.pmcid)
    if (!pmcid) return { status: 'not-found', message: 'Europe PMC full-text XML requires PMCID' }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 200)
    try {
      const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/${encodeURIComponent(pmcid)}/fullTextXML`
      const res = await ctx.fetchImpl(url, { signal: ctx.signal })
      if (res.status === 404) return { status: 'not-found' }
      if (!res.ok) return { status: 'error', message: `Europe PMC XML HTTP ${res.status}` }
      const xml = await res.text()
      const secBlocks = extractAllTagBlocks(xml, 'sec')
      const sections = secBlocks.slice(0, 30).map((sec, idx) => {
        const heading = extractTagText(sec, 'title') ?? `Section ${idx + 1}`
        const text = stripXmlTags(sec).slice(0, 8_000)
        return {
          heading,
          locator: `${pmcid}#sec-${idx + 1}`,
          text,
        }
      })
      const licText = extractTagText(xml, 'license') ?? 'EuropePMC-OA'
      return {
        status: 'ok',
        fullTextSections: sections,
        rawContent: xml,
        rawContentType: 'application/xml',
        rights: parseLicenseRights(licText),
      }
    } catch (error) {
      return { status: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  async sync(input: ProviderSyncInput, ctx: ProviderCallContext): Promise<ProviderSyncOutcome> {
    const query = typeof input.config.query === 'string' ? input.config.query : input.stableKey
    const sinceDate = input.sinceWatermark ? input.sinceWatermark.slice(0, 10) : undefined
    const outcome = await this.search({ query, limit: input.limit, sinceDate }, ctx)
    if (outcome.status !== 'ok') {
      return {
        status: 'error',
        candidates: [],
        nextCursor: input.cursor,
        nextEtag: input.etag,
        nextLastModified: input.lastModified,
        watermark: input.sinceWatermark,
        hasMore: false,
        message: outcome.message,
      }
    }
    return {
      status: 'ok',
      candidates: outcome.candidates,
      nextCursor: null,
      nextEtag: null,
      nextLastModified: null,
      watermark: ctx.now().toISOString(),
      hasMore: false,
    }
  }
}

/* ========================= 4. OpenAlex Provider ========================= */
export class OpenAlexProvider implements RetrievalProvider {
  readonly id = 'openalex' as const
  readonly capabilities = { search: true, fetch: true, sync: false, discover: true, citations: true } as const
  readonly #limiter = new PoliteRateLimiter()

  #reconstructAbstract(inverted?: Record<string, number[]> | null): string {
    if (!inverted || typeof inverted !== 'object') return ''
    const words: string[] = []
    for (const [token, positions] of Object.entries(inverted)) {
      if (!Array.isArray(positions)) continue
      for (const pos of positions) {
        if (typeof pos === 'number' && pos >= 0 && pos < 5000) words[pos] = token
      }
    }
    return words.filter(Boolean).join(' ')
  }

  #mapWork(work: Record<string, unknown>): RetrievalCandidate | null {
    const title = typeof work.display_name === 'string' ? work.display_name.trim() : ''
    if (!title) return null
    const doi = normalizeDoi(typeof work.doi === 'string' ? work.doi : undefined)
    const ids = work.ids as Record<string, unknown> | undefined
    const pmid = normalizePmid(typeof ids?.pmid === 'string' ? ids.pmid.replace(/^https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\//i, '').replace(/\/$/, '') : undefined)
    const pmcid = normalizePmcid(typeof ids?.pmcid === 'string' ? ids.pmcid.replace(/^https?:\/\/www\.ncbi\.nlm\.nih\.gov\/pmc\/articles\//i, '').replace(/\/$/, '') : undefined)
    const primary = work.primary_location as { source?: { display_name?: string; issn_l?: string } } | undefined
    const journal = primary?.source?.display_name
    const issn = normalizeIssn(primary?.source?.issn_l)
    const authors = Array.isArray(work.authorships)
      ? work.authorships
          .map(a => ((a as { author?: { display_name?: string } })?.author?.display_name ?? '').trim())
          .filter(Boolean)
      : []
    const oa = work.open_access as { is_oa?: boolean; oa_url?: string } | undefined

    return {
      kind: 'paper',
      providerId: 'openalex',
      title,
      abstract: this.#reconstructAbstract(work.abstract_inverted_index as Record<string, number[]> | undefined),
      authors,
      ...(journal ? { journal } : {}),
      ...(typeof work.publication_date === 'string' ? { publishedAt: work.publication_date } : {}),
      url: oa?.oa_url ?? (doi ? `https://doi.org/${doi}` : (typeof work.id === 'string' ? work.id : undefined)),
      identifiers: {
        ...(doi ? { doi } : {}),
        ...(pmid ? { pmid } : {}),
        ...(pmcid ? { pmcid } : {}),
        ...(issn ? { issn } : {}),
        ...(typeof work.id === 'string' ? { externalId: work.id } : {}),
      },
      jurisdiction: 'Global',
      retractionStatus: work.is_retracted === true ? 'retracted' : 'active',
      isPreprint: work.type === 'preprint',
      ...(typeof work.cited_by_count === 'number' ? { citationCount: work.cited_by_count } : {}),
      rights: buildDefaultContentRights({ license: 'CC0-1.0 (OpenAlex Metadata)', jurisdiction: 'Global', isCc0: true }),
    }
  }

  async search(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome> {
    if (!ctx.config.enabled) return { status: 'skipped', candidates: [], message: 'OpenAlex disabled' }
    const q = sanitizeExternalClinicalQuery(input.query)
    if (!q) return { status: 'ok', candidates: [] }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 150)

    try {
      const url = new URL('https://api.openalex.org/works')
      url.searchParams.set('search', q)
      url.searchParams.set('per-page', String(Math.min(Math.max(input.limit, 1), 25)))
      if (ctx.config.mailto) url.searchParams.set('mailto', ctx.config.mailto)
      const res = await ctx.fetchImpl(url, { signal: ctx.signal })
      if (!res.ok) return { status: 'error', candidates: [], message: `OpenAlex HTTP ${res.status}` }
      const body = await res.json() as { results?: Record<string, unknown>[] }
      const results = Array.isArray(body.results) ? body.results : []
      return {
        status: 'ok',
        candidates: results.map(w => this.#mapWork(w)).filter((c): c is RetrievalCandidate => c !== null),
      }
    } catch (error) {
      return { status: 'error', candidates: [], message: error instanceof Error ? error.message : String(error) }
    }
  }

  async fetchRelated(identifiers: ProviderFetchInput['identifiers'], ctx: ProviderCallContext): Promise<readonly RetrievalCandidate[]> {
    const doi = normalizeDoi(identifiers.doi)
    if (!doi) return []
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 150)
    try {
      const workUrl = new URL(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`)
      if (ctx.config.mailto) workUrl.searchParams.set('mailto', ctx.config.mailto)
      const res = await ctx.fetchImpl(workUrl, { signal: ctx.signal })
      if (!res.ok) return []
      const work = await res.json() as { cited_by_api_url?: string }
      if (!work.cited_by_api_url) return []
      const citedUrl = new URL(work.cited_by_api_url)
      citedUrl.searchParams.set('per-page', '8')
      if (ctx.config.mailto) citedUrl.searchParams.set('mailto', ctx.config.mailto)
      const citedRes = await ctx.fetchImpl(citedUrl, { signal: ctx.signal })
      if (!citedRes.ok) return []
      const citedBody = await citedRes.json() as { results?: Record<string, unknown>[] }
      return (citedBody.results ?? []).map(w => this.#mapWork(w)).filter((c): c is RetrievalCandidate => c !== null)
    } catch {
      return []
    }
  }
}

/* ========================= 5. ClinicalTrials.gov v2 Provider ========================= */
export class ClinicalTrialsProvider implements RetrievalProvider {
  readonly id = 'clinicaltrials' as const
  readonly capabilities = { search: true, fetch: true, sync: true, discover: false } as const
  readonly #limiter = new PoliteRateLimiter()

  #mapStudy(study: Record<string, unknown>): RetrievalCandidate | null {
    const proto = study.protocolSection as Record<string, unknown> | undefined
    const ident = proto?.identificationModule as Record<string, unknown> | undefined
    const statusMod = proto?.statusModule as Record<string, unknown> | undefined
    const descMod = proto?.descriptionModule as Record<string, unknown> | undefined
    const nctId = normalizeNctId(typeof ident?.nctId === 'string' ? ident.nctId : undefined)
    const title = typeof ident?.briefTitle === 'string' ? ident.briefTitle.trim() : ''
    if (!title || !nctId) return null

    const overallStatus = typeof statusMod?.overallStatus === 'string' ? statusMod.overallStatus : ''
    const startStruct = statusMod?.startDateStruct as { date?: string } | undefined

    return {
      kind: 'clinical-trial',
      providerId: 'clinicaltrials',
      title,
      abstract: typeof descMod?.briefSummary === 'string' ? descMod.briefSummary.trim() : '',
      authors: [],
      journal: `ClinicalTrials.gov (${overallStatus || 'Trial'})`,
      ...(startStruct?.date ? { publishedAt: startStruct.date } : {}),
      url: `https://clinicaltrials.gov/study/${nctId}`,
      identifiers: { nctId },
      jurisdiction: 'Global',
      rights: buildDefaultContentRights({ license: 'ClinicalTrials.gov-Terms', jurisdiction: 'Global', isOpenAccessCcBy: true }),
    }
  }

  async search(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome> {
    if (!ctx.config.enabled) return { status: 'skipped', candidates: [], message: 'ClinicalTrials disabled' }
    const q = sanitizeExternalClinicalQuery(input.query)
    if (!q) return { status: 'ok', candidates: [] }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 200)
    try {
      const url = new URL('https://clinicaltrials.gov/api/v2/studies')
      url.searchParams.set('query.term', q)
      url.searchParams.set('pageSize', String(Math.min(Math.max(input.limit, 1), 20)))
      const res = await ctx.fetchImpl(url, { signal: ctx.signal })
      if (!res.ok) return { status: 'error', candidates: [], message: `ClinicalTrials HTTP ${res.status}` }
      const body = await res.json() as { studies?: Record<string, unknown>[] }
      return {
        status: 'ok',
        candidates: (body.studies ?? []).map(s => this.#mapStudy(s)).filter((c): c is RetrievalCandidate => c !== null),
      }
    } catch (error) {
      return { status: 'error', candidates: [], message: error instanceof Error ? error.message : String(error) }
    }
  }

  async fetch(input: ProviderFetchInput, ctx: ProviderCallContext): Promise<ProviderFetchOutcome> {
    const nctId = normalizeNctId(input.identifiers.nctId)
    if (!nctId) return { status: 'not-found' }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 200)
    try {
      const res = await ctx.fetchImpl(`https://clinicaltrials.gov/api/v2/studies/${encodeURIComponent(nctId)}`, { signal: ctx.signal })
      if (res.status === 404) return { status: 'not-found' }
      if (!res.ok) return { status: 'error', message: `ClinicalTrials HTTP ${res.status}` }
      const study = await res.json() as Record<string, unknown>
      const candidate = this.#mapStudy(study)
      if (!candidate) return { status: 'not-found' }
      return { status: 'ok', candidate, rights: candidate.rights }
    } catch (error) {
      return { status: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/* ========================= 6. Preprints (arXiv + medRxiv/bioRxiv) Provider ========================= */
export class PreprintsProvider implements RetrievalProvider {
  readonly id = 'preprints' as const
  readonly capabilities = { search: true, fetch: false, sync: true, discover: false } as const
  readonly #limiter = new PoliteRateLimiter()

  async search(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome> {
    if (!ctx.config.enabled) return { status: 'skipped', candidates: [], message: 'Preprints disabled' }
    const q = sanitizeExternalClinicalQuery(input.query)
    if (!q) return { status: 'ok', candidates: [] }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 250)
    try {
      const url = new URL('https://export.arxiv.org/api/query')
      url.searchParams.set('search_query', `all:${q}`)
      url.searchParams.set('max_results', String(Math.min(Math.max(input.limit, 1), 15)))
      const res = await ctx.fetchImpl(url, { signal: ctx.signal })
      if (!res.ok) return { status: 'error', candidates: [], message: `arXiv HTTP ${res.status}` }
      const xml = await res.text()
      const entries = extractAllTagBlocks(xml, 'entry')
      const candidates: RetrievalCandidate[] = []
      for (const entry of entries) {
        const title = extractTagText(entry, 'title')
        if (!title) continue
        const rawId = extractTagText(entry, 'id') ?? ''
        const arxivId = rawId.replace(/^https?:\/\/arxiv\.org\/abs\//i, '').trim() || undefined
        const summary = extractTagText(entry, 'summary') ?? ''
        const publishedAt = extractTagText(entry, 'published')?.slice(0, 10)
        const authors = extractAllTagBlocks(entry, 'author').map(a => extractTagText(a, 'name') ?? '').filter(Boolean)
        candidates.push({
          kind: 'paper',
          providerId: 'preprints',
          title,
          abstract: summary,
          authors,
          journal: 'arXiv (Preprint)',
          ...(publishedAt ? { publishedAt } : {}),
          ...(rawId ? { url: rawId } : {}),
          identifiers: { ...(arxivId ? { arxivId } : {}) },
          jurisdiction: 'Global',
          isPreprint: true,
          rights: buildDefaultContentRights({ license: 'arXiv-Per-Article-License', jurisdiction: 'Global' }),
        })
      }
      return { status: 'ok', candidates }
    } catch (error) {
      return { status: 'error', candidates: [], message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/* ========================= 7. Unpaywall Provider ========================= */
export class UnpaywallProvider implements RetrievalProvider {
  readonly id = 'unpaywall' as const
  readonly capabilities = { search: false, fetch: true, sync: false, discover: false } as const
  readonly #limiter = new PoliteRateLimiter()

  async fetch(input: ProviderFetchInput, ctx: ProviderCallContext): Promise<ProviderFetchOutcome> {
    const doi = normalizeDoi(input.identifiers.doi)
    if (!doi) return { status: 'not-found', message: 'Unpaywall requires DOI' }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 150)
    try {
      const email = ctx.config.mailto ?? 'clinmesh@example.org'
      const url = `https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?email=${encodeURIComponent(email)}`
      const res = await ctx.fetchImpl(url, { signal: ctx.signal })
      if (res.status === 404) return { status: 'not-found' }
      if (!res.ok) return { status: 'error', message: `Unpaywall HTTP ${res.status}` }
      const body = await res.json() as {
        title?: string
        is_oa?: boolean
        best_oa_location?: { url_for_pdf?: string; url?: string; license?: string }
      }
      if (!body.is_oa || !body.best_oa_location) return { status: 'not-found' }
      const rights = parseLicenseRights(body.best_oa_location.license ?? 'OA-Unverified')
      return {
        status: 'ok',
        rights,
        candidate: {
          kind: 'paper',
          providerId: 'unpaywall',
          title: body.title ?? input.title ?? doi,
          abstract: '',
          authors: [],
          url: body.best_oa_location.url_for_pdf ?? body.best_oa_location.url,
          identifiers: { doi },
          jurisdiction: 'Global',
          rights,
        },
      }
    } catch (error) {
      return { status: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/* ========================= 8. MeSH Bilingual Clinical Expansion Provider ========================= */
const BILINGUAL_CLINICAL_MESH_MAP: Readonly<Record<string, readonly string[]>> = {
  脑卒中: ['Stroke', 'Ischemic Stroke', 'Cerebrovascular Disorders'],
  缺血性卒中: ['Ischemic Stroke', 'Thrombectomy', 'Brain Ischemia'],
  取栓: ['Thrombectomy', 'Endovascular Procedures'],
  心力衰竭: ['Heart Failure', 'Ventricular Dysfunction'],
  心衰: ['Heart Failure', 'Sodium-Glucose Transporter 2 Inhibitors'],
  糖尿病: ['Diabetes Mellitus, Type 2', 'Glycated Hemoglobin'],
  慢性肾脏病: ['Renal Insufficiency, Chronic', 'Glomerular Filtration Rate'],
  达格列净: ['dapagliflozin', 'Sodium-Glucose Transporter 2 Inhibitors'],
  冠心病: ['Coronary Artery Disease', 'Percutaneous Coronary Intervention'],
  高血压: ['Hypertension', 'Antihypertensive Agents'],
  肺炎: ['Pneumonia', 'Community-Acquired Infections'],
  乳腺癌: ['Breast Neoplasms', 'Mammography'],
}

export class MeshProvider implements RetrievalProvider {
  readonly id = 'mesh' as const
  readonly capabilities = { search: false, fetch: false, sync: false, discover: true } as const

  expandClinicalTerms(query: string): string[] {
    const found = new Set<string>()
    for (const [zhTerm, meshList] of Object.entries(BILINGUAL_CLINICAL_MESH_MAP)) {
      if (query.includes(zhTerm)) {
        for (const m of meshList) found.add(m)
      }
    }
    return [...found].slice(0, 8)
  }

  async discover(query: string, ctx: ProviderCallContext): Promise<readonly DiscoveredSourceCandidate[]> {
    const localTerms = this.expandClinicalTerms(query)
    if (localTerms.length > 0) {
      return localTerms.map(term => ({
        kind: 'topic-query',
        providerId: 'pubmed',
        name: `MeSH: ${term}`,
        stableKey: `mesh:${term.toLowerCase()}`,
        description: '医学主题词（MeSH）标准检索词',
      }))
    }
    try {
      const url = new URL('https://id.nlm.nih.gov/mesh/lookup/descriptor')
      url.searchParams.set('label', query.trim())
      url.searchParams.set('match', 'contains')
      url.searchParams.set('limit', '6')
      const res = await ctx.fetchImpl(url, { signal: ctx.signal })
      if (!res.ok) return []
      const rows = await res.json() as { label?: string; resource?: string }[]
      return rows
        .filter(r => typeof r.label === 'string' && r.label.length > 0)
        .map(r => ({
          kind: 'topic-query' as const,
          providerId: 'pubmed' as const,
          name: `MeSH: ${r.label}`,
          stableKey: `mesh:${String(r.label).toLowerCase()}`,
          description: r.resource,
        }))
    } catch {
      return []
    }
  }
}
