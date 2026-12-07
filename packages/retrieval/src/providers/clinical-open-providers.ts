import { buildDefaultContentRights } from '@clinmesh/contracts/retrieval'
import { parseFeedDocument } from '../rss-parser.ts'
import {
  PoliteRateLimiter,
  type ProviderCallContext,
  type ProviderFetchInput,
  type ProviderFetchOutcome,
  type ProviderSearchInput,
  type ProviderSearchOutcome,
  type ProviderSyncInput,
  type ProviderSyncOutcome,
  type RetrievalCandidate,
  type RetrievalProvider,
} from '../types.ts'
import { assertSafeExternalUrl, extractAllTagBlocks, extractTagText, sanitizeExternalClinicalQuery, stripXmlTags } from './http-helpers.ts'

/* ========================= 1. openFDA Drug Label Provider (CC0, US-FDA) ========================= */
export class OpenFdaProvider implements RetrievalProvider {
  readonly id = 'openfda' as const
  readonly capabilities = { search: true, fetch: true, sync: false, discover: false } as const
  readonly #limiter = new PoliteRateLimiter()

  #mapLabel(rec: Record<string, unknown>): RetrievalCandidate | null {
    const openfda = rec.openfda as Record<string, unknown> | undefined
    const brand = Array.isArray(openfda?.brand_name) ? String(openfda.brand_name[0] ?? '') : ''
    const generic = Array.isArray(openfda?.generic_name) ? String(openfda.generic_name[0] ?? '') : ''
    const title = [brand, generic].filter(Boolean).join(' / ') || 'FDA Drug Label'
    const setId = typeof rec.set_id === 'string' ? rec.set_id : undefined
    const effective = typeof rec.effective_time === 'string' && rec.effective_time.length === 8
      ? `${rec.effective_time.slice(0, 4)}-${rec.effective_time.slice(4, 6)}-${rec.effective_time.slice(6, 8)}`
      : undefined

    const sections: { heading: string; locator: string; text: string }[] = []
    const fieldMap: readonly [string, string][] = [
      ['indications_and_usage', '适应证与用法（Indications & Usage）'],
      ['dosage_and_administration', '剂量与给药（Dosage & Administration）'],
      ['contraindications', '禁忌证（Contraindications）'],
      ['boxed_warning', '黑框警告（Boxed Warning）'],
      ['warnings_and_cautions', '警告与注意事项（Warnings）'],
      ['use_in_specific_populations', '特殊人群/肾肝功能（Specific Populations）'],
      ['drug_interactions', '药物相互作用（Drug Interactions）'],
    ]
    for (const [key, heading] of fieldMap) {
      const val = rec[key]
      if (Array.isArray(val) && val.length > 0) {
        const text = val.map(v => stripXmlTags(String(v))).join(' ').slice(0, 4_000)
        if (text.length > 0) {
          sections.push({
            heading,
            locator: `openFDA:${setId ?? generic}#${key}`,
            text,
          })
        }
      }
    }

    const abstract = sections.slice(0, 2).map(s => `${s.heading}: ${s.text.slice(0, 320)}`).join(' | ')
    return {
      kind: 'drug-label',
      providerId: 'openfda',
      title: `${title} — FDA 药品说明书`,
      abstract,
      authors: ['U.S. Food and Drug Administration'],
      journal: 'openFDA Drug Labeling',
      ...(effective ? { publishedAt: effective } : {}),
      ...(setId ? { url: `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${encodeURIComponent(setId)}` } : {}),
      identifiers: { ...(setId ? { setId } : {}) },
      jurisdiction: 'US-FDA（非中国 NMPA 获批文本）',
      fullTextSections: sections,
      rights: buildDefaultContentRights({ license: 'CC0-1.0 (openFDA)', jurisdiction: 'US-FDA', isCc0: true }),
    }
  }

  async search(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome> {
    if (!ctx.config.enabled) return { status: 'skipped', candidates: [], message: 'openFDA disabled' }
    const q = sanitizeExternalClinicalQuery(input.query)
    if (!q) return { status: 'ok', candidates: [] }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 250)

    try {
      const url = new URL('https://api.fda.gov/drug/label.json')
      const safe = q.replace(/["\\]/g, ' ')
      url.searchParams.set('search', `openfda.generic_name:"${safe}" OR openfda.brand_name:"${safe}" OR indications_and_usage:"${safe}"`)
      url.searchParams.set('limit', String(Math.min(Math.max(input.limit, 1), 10)))
      const res = await ctx.fetchImpl(url, { signal: ctx.signal })
      if (res.status === 404) return { status: 'ok', candidates: [] }
      if (!res.ok) return { status: 'error', candidates: [], message: `openFDA HTTP ${res.status}` }
      const body = await res.json() as { results?: Record<string, unknown>[] }
      return {
        status: 'ok',
        candidates: (body.results ?? []).map(r => this.#mapLabel(r)).filter((c): c is RetrievalCandidate => c !== null),
      }
    } catch (error) {
      return { status: 'error', candidates: [], message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/* ========================= 2. DailyMed SPL Provider (US-FDA) ========================= */
export class DailyMedProvider implements RetrievalProvider {
  readonly id = 'dailymed' as const
  readonly capabilities = { search: true, fetch: true, sync: true, discover: false } as const
  readonly #limiter = new PoliteRateLimiter()

  async search(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome> {
    if (!ctx.config.enabled) return { status: 'skipped', candidates: [], message: 'DailyMed disabled' }
    const q = sanitizeExternalClinicalQuery(input.query)
    if (!q) return { status: 'ok', candidates: [] }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 250)

    try {
      const url = new URL('https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json')
      url.searchParams.set('drug_name', q)
      url.searchParams.set('pagesize', String(Math.min(Math.max(input.limit, 1), 10)))
      const res = await ctx.fetchImpl(url, { signal: ctx.signal })
      if (!res.ok) return { status: 'error', candidates: [], message: `DailyMed HTTP ${res.status}` }
      const body = await res.json() as { data?: { setid?: string; title?: string; published_date?: string }[] }
      const candidates: RetrievalCandidate[] = (body.data ?? [])
        .filter(d => typeof d.title === 'string' && d.title.length > 0)
        .map(d => ({
          kind: 'drug-label',
          providerId: 'dailymed',
          title: d.title ?? 'DailyMed SPL',
          abstract: `DailyMed 结构化药品说明书（US-FDA，发布日期 ${d.published_date ?? '未知'}）。`,
          authors: ['NLM DailyMed'],
          journal: 'DailyMed SPL',
          ...(d.published_date ? { publishedAt: d.published_date } : {}),
          ...(d.setid ? { url: `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${encodeURIComponent(d.setid)}` } : {}),
          identifiers: { ...(d.setid ? { setId: d.setid } : {}) },
          jurisdiction: 'US-FDA（非中国 NMPA 获批文本）',
          rights: buildDefaultContentRights({ license: 'NLM-DailyMed-Public', jurisdiction: 'US-FDA', isOpenAccessCcBy: true }),
        }))
      return { status: 'ok', candidates }
    } catch (error) {
      return { status: 'error', candidates: [], message: error instanceof Error ? error.message : String(error) }
    }
  }

  async fetch(input: ProviderFetchInput, ctx: ProviderCallContext): Promise<ProviderFetchOutcome> {
    const setId = input.identifiers.setId
    if (!setId) return { status: 'not-found', message: 'DailyMed fetch requires setId' }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 250)
    try {
      const url = `https://dailymed.nlm.nih.gov/dailymed/services/v2/spls/${encodeURIComponent(setId)}.xml`
      const res = await ctx.fetchImpl(url, { signal: ctx.signal })
      if (res.status === 404) return { status: 'not-found' }
      if (!res.ok) return { status: 'error', message: `DailyMed XML HTTP ${res.status}` }
      const xml = await res.text()
      const sectionBlocks = extractAllTagBlocks(xml, 'section')
      const sections = sectionBlocks.slice(0, 20).map((sb, idx) => ({
        heading: extractTagText(sb, 'title') ?? `SPL Section ${idx + 1}`,
        locator: `SPL:${setId}#sec-${idx + 1}`,
        text: stripXmlTags(sb).slice(0, 6_000),
      }))
      return {
        status: 'ok',
        fullTextSections: sections,
        rawContent: xml,
        rawContentType: 'application/xml',
        rights: buildDefaultContentRights({ license: 'NLM-DailyMed-Public', jurisdiction: 'US-FDA', isOpenAccessCcBy: true }),
      }
    } catch (error) {
      return { status: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  async sync(input: ProviderSyncInput, ctx: ProviderCallContext): Promise<ProviderSyncOutcome> {
    const drug = typeof input.config.query === 'string' ? input.config.query : input.stableKey
    const outcome = await this.search({ query: drug, limit: input.limit }, ctx)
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

/* ========================= 3. MedlinePlus Public Health Topics Provider ========================= */
export class MedlinePlusProvider implements RetrievalProvider {
  readonly id = 'medlineplus' as const
  readonly capabilities = { search: true, fetch: false, sync: false, discover: false } as const
  readonly #limiter = new PoliteRateLimiter()

  async search(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome> {
    if (!ctx.config.enabled) return { status: 'skipped', candidates: [], message: 'MedlinePlus disabled' }
    const q = sanitizeExternalClinicalQuery(input.query)
    if (!q) return { status: 'ok', candidates: [] }
    await this.#limiter.wait(ctx.config.minIntervalMs ?? 250)

    try {
      const url = new URL('https://wsearch.nlm.nih.gov/ws/query')
      url.searchParams.set('db', 'healthTopics')
      url.searchParams.set('term', q)
      url.searchParams.set('retmax', String(Math.min(Math.max(input.limit, 1), 10)))
      const res = await ctx.fetchImpl(url, { signal: ctx.signal })
      if (!res.ok) return { status: 'error', candidates: [], message: `MedlinePlus HTTP ${res.status}` }
      const xml = await res.text()
      const docs = extractAllTagBlocks(xml, 'document')
      const candidates: RetrievalCandidate[] = []

      for (const doc of docs) {
        const urlMatch = /\burl="([^"]+)"/i.exec(doc)
        const docUrl = urlMatch?.[1]
        const titleMatch = /<content\s+name="title">([\s\S]*?)<\/content>/i.exec(doc)
        const summaryMatch = /<content\s+name="FullSummary">([\s\S]*?)<\/content>/i.exec(doc)
        const title = titleMatch?.[1] ? stripXmlTags(titleMatch[1]) : ''
        if (!title) continue
        candidates.push({
          kind: 'health-topic',
          providerId: 'medlineplus',
          title,
          abstract: summaryMatch?.[1] ? stripXmlTags(summaryMatch[1]).slice(0, 2_000) : '',
          authors: ['U.S. National Library of Medicine'],
          journal: 'MedlinePlus Health Topics',
          ...(docUrl ? { url: docUrl } : {}),
          identifiers: { externalId: docUrl ?? `medlineplus:${title.toLowerCase()}` },
          jurisdiction: 'US-NLM（患者健康教育参考）',
          rights: buildDefaultContentRights({ license: 'Public-Domain (MedlinePlus Open Topics)', jurisdiction: 'US-NLM', isCc0: true }),
        })
      }
      return { status: 'ok', candidates }
    } catch (error) {
      return { status: 'error', candidates: [], message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/* ========================= 4. RSS / Atom / JSON Feed Provider ========================= */
export class RssFeedProvider implements RetrievalProvider {
  readonly id = 'rss' as const
  readonly capabilities = { search: false, fetch: false, sync: true, discover: false } as const
  readonly #limiter = new PoliteRateLimiter()

  async sync(input: ProviderSyncInput, ctx: ProviderCallContext): Promise<ProviderSyncOutcome> {
    const rawFeedUrl = typeof input.config.feedUrl === 'string' ? input.config.feedUrl : input.stableKey
    let safeUrl: URL
    try {
      safeUrl = assertSafeExternalUrl(rawFeedUrl, false)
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

    await this.#limiter.wait(ctx.config.minIntervalMs ?? 200)
    const headers: Record<string, string> = {
      Accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml;q=0.9',
      'User-Agent': 'ClinMesh-Retrieval/1.0',
    }
    if (input.etag) headers['If-None-Match'] = input.etag
    if (input.lastModified) headers['If-Modified-Since'] = input.lastModified

    try {
      const res = await ctx.fetchImpl(safeUrl, { headers, signal: ctx.signal })
      if (res.status === 304) {
        return {
          status: 'not-modified',
          candidates: [],
          nextCursor: input.cursor,
          nextEtag: res.headers.get('etag') ?? input.etag,
          nextLastModified: res.headers.get('last-modified') ?? input.lastModified,
          watermark: ctx.now().toISOString(),
          hasMore: false,
        }
      }
      if (!res.ok) {
        return {
          status: 'error',
          candidates: [],
          nextCursor: input.cursor,
          nextEtag: input.etag,
          nextLastModified: input.lastModified,
          watermark: input.sinceWatermark,
          hasMore: false,
          message: `RSS HTTP ${res.status}`,
        }
      }

      const rawText = await res.text()
      const parsed = parseFeedDocument(rawText)
      const candidates: RetrievalCandidate[] = parsed.entries.slice(0, input.limit).map(entry => ({
        kind: 'paper',
        providerId: 'rss',
        title: entry.title,
        abstract: entry.summary,
        authors: entry.authors,
        journal: parsed.title,
        ...(entry.publishedAt ? { publishedAt: entry.publishedAt } : {}),
        ...(entry.link ? { url: entry.link } : {}),
        identifiers: {
          ...(entry.doi ? { doi: entry.doi } : {}),
          externalId: entry.id,
        },
        jurisdiction: 'Global',
        rights: buildDefaultContentRights({ license: 'Feed-Source-Terms', jurisdiction: 'Global' }),
        metadata: { feedFormat: parsed.format, categories: entry.categories },
      }))

      return {
        status: 'ok',
        candidates,
        nextCursor: candidates[0]?.identifiers.externalId ?? input.cursor,
        nextEtag: res.headers.get('etag') ?? input.etag,
        nextLastModified: res.headers.get('last-modified') ?? input.lastModified,
        watermark: ctx.now().toISOString(),
        hasMore: false,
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
}
