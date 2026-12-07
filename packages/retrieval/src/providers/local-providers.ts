import {
  buildDefaultContentRights,
  type SearchSourceProviderSetting,
} from '@clinmesh/contracts/retrieval'
import {
  PoliteRateLimiter,
  type GuidelineCorpusAdapter,
  type ProviderCallContext,
  type ProviderFetchInput,
  type ProviderFetchOutcome,
  type ProviderSearchInput,
  type ProviderSearchOutcome,
  type RetrievalCandidate,
  type RetrievalProvider,
} from '../types.ts'
import { assertSafeExternalUrl, stripXmlTags } from './http-helpers.ts'

/* ========================= 1. Local Guidelines Provider (Offline 58 Guides) ========================= */
export class LocalGuidelinesProvider implements RetrievalProvider {
  readonly id = 'local-guidelines' as const
  readonly capabilities = { search: true, fetch: false, sync: false, discover: false } as const
  readonly #corpus: GuidelineCorpusAdapter | undefined

  constructor(corpus?: GuidelineCorpusAdapter) {
    this.#corpus = corpus
  }

  async search(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome> {
    if (!ctx.config.enabled) {
      return { status: 'skipped', candidates: [], message: 'Local guidelines disabled' }
    }
    if (!this.#corpus || !this.#corpus.isAvailable()) {
      return { status: 'skipped', candidates: [], message: 'Local guideline corpus unavailable' }
    }
    const hits = this.#corpus.search(input.query, { limit: Math.min(Math.max(input.limit, 1), 20) })
    const candidates: RetrievalCandidate[] = hits.map((hit) => {
      const license = hit.licenseId ?? 'unverified'
      const isNc = (hit.licenseUsage ?? '').toLowerCase().includes('non-commercial') || license.toLowerCase().includes('nc')
      const isCc0 = license.toLowerCase().includes('cc0')
      const isCcBy = !isNc && license.toLowerCase().includes('cc-by')
      const jurisdiction = hit.publisher.includes('WHO') || hit.publisher.includes('World Health')
        ? 'WHO 国际指南'
        : 'CN 中国官方临床指南'
      return {
        kind: 'guideline',
        providerId: 'local-guidelines',
        title: `${hit.title} (${hit.version})`,
        abstract: hit.text.slice(0, 600),
        authors: [hit.publisher],
        journal: hit.publisher,
        ...(hit.publishedAt ? { publishedAt: hit.publishedAt } : {}),
        ...(hit.url ? { url: hit.url } : {}),
        identifiers: { guidelineId: `${hit.id}#${hit.locator}` },
        jurisdiction,
        fullTextSections: [
          {
            heading: hit.title,
            locator: hit.locator,
            text: hit.text,
          },
        ],
        rights: buildDefaultContentRights({
          license,
          jurisdiction,
          isCc0,
          isOpenAccessCcBy: isCcBy,
          isNonCommercial: isNc,
        }),
        metadata: {
          guidelineId: hit.id,
          version: hit.version,
          locator: hit.locator,
        },
      }
    })
    return { status: 'ok', candidates }
  }
}

/* ========================= 2. Local Library / FTS5 Provider Marker ========================= */
/**
 * Local retained library, PICO evidence cards, and wiki notes are indexed in `SqliteFtsSearchIndex`
 * and queried directly by `RetrievalEngine` on every `fast` / `balanced` / `deep` search.
 */
export class LocalLibraryProvider implements RetrievalProvider {
  readonly id = 'local-library' as const
  readonly capabilities = { search: true, fetch: false, sync: false, discover: false } as const

  async search(): Promise<ProviderSearchOutcome> {
    return { status: 'ok', candidates: [] }
  }
}

/* ========================= 3. Local Zotero Desktop Connector (Read-Only Localhost) ========================= */
export class ZoteroLocalProvider implements RetrievalProvider {
  readonly id = 'zotero-local' as const
  readonly capabilities = { search: true, fetch: false, sync: false, discover: false } as const

  async search(input: ProviderSearchInput, ctx: ProviderCallContext): Promise<ProviderSearchOutcome> {
    if (!ctx.config.enabled) {
      return { status: 'skipped', candidates: [], message: 'Zotero local disabled' }
    }
    const baseUrl = (ctx.config.baseUrl ?? 'http://127.0.0.1:23119').replace(/\/$/, '')
    try {
      const parsed = new URL(baseUrl)
      if (!['127.0.0.1', 'localhost'].includes(parsed.hostname.toLowerCase())) {
        return { status: 'error', candidates: [], message: 'Zotero local connector only permits localhost endpoints.' }
      }
      const url = new URL(`${baseUrl}/api/users/0/items`)
      url.searchParams.set('q', input.query)
      url.searchParams.set('limit', String(Math.min(Math.max(input.limit, 1), 15)))
      const res = await ctx.fetchImpl(url, {
        headers: { Accept: 'application/json' },
        signal: ctx.signal,
      })
      if (!res.ok) return { status: 'error', candidates: [], message: `Zotero local HTTP ${res.status}` }
      const rows = await res.json() as {
        key?: string
        data?: {
          title?: string
          abstractNote?: string
          DOI?: string
          publicationTitle?: string
          date?: string
          url?: string
          creators?: { firstName?: string; lastName?: string; name?: string }[]
        }
      }[]
      const candidates: RetrievalCandidate[] = rows
        .filter(r => typeof r.data?.title === 'string' && r.data.title.length > 0)
        .map(r => ({
          kind: 'paper',
          providerId: 'zotero-local',
          title: r.data?.title ?? 'Untitled',
          abstract: r.data?.abstractNote ?? '',
          authors: (r.data?.creators ?? [])
            .map(c => c.name ?? [c.firstName, c.lastName].filter(Boolean).join(' ').trim())
            .filter(Boolean),
          ...(r.data?.publicationTitle ? { journal: r.data.publicationTitle } : {}),
          ...(r.data?.date ? { publishedAt: r.data.date } : {}),
          ...(r.data?.url ? { url: r.data.url } : {}),
          identifiers: {
            ...(r.data?.DOI ? { doi: r.data.DOI } : {}),
            ...(r.key ? { externalId: `zotero:${r.key}` } : {}),
          },
          jurisdiction: '个人本地文献库（Zotero）',
          rights: buildDefaultContentRights({ license: 'Personal-Library', jurisdiction: 'Local' }),
        }))
      return { status: 'ok', candidates }
    } catch (error) {
      return { status: 'error', candidates: [], message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/* ========================= 4. Firecrawl / Clean Webpage Reader (Optional BYOK) ========================= */
export class FirecrawlWebProvider implements RetrievalProvider {
  readonly id = 'firecrawl' as const
  readonly capabilities = { search: false, fetch: true, sync: false, discover: false } as const
  readonly #limiter = new PoliteRateLimiter()

  async fetch(input: ProviderFetchInput, ctx: ProviderCallContext): Promise<ProviderFetchOutcome> {
    if (!ctx.config.enabled || !input.url) {
      return { status: 'not-found', message: 'Firecrawl disabled or missing URL' }
    }
    let safeUrl: URL
    try {
      safeUrl = assertSafeExternalUrl(input.url, false)
    } catch (error) {
      return { status: 'error', message: error instanceof Error ? error.message : String(error) }
    }

    if (ctx.config.allowedDomains && ctx.config.allowedDomains.length > 0) {
      const host = safeUrl.hostname.toLowerCase()
      const ok = ctx.config.allowedDomains.some(d => host === d.toLowerCase() || host.endsWith(`.${d.toLowerCase()}`))
      if (!ok) {
        return { status: 'error', message: `Host "${host}" is not in Firecrawl allowedDomains.` }
      }
    }

    await this.#limiter.wait(ctx.config.minIntervalMs ?? 400)
    try {
      if (ctx.config.apiKey) {
        const endpoint = (ctx.config.baseUrl ?? 'https://api.firecrawl.dev/v1/scrape').replace(/\/$/, '')
        const res = await ctx.fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ctx.config.apiKey}`,
          },
          body: JSON.stringify({ url: safeUrl.toString(), formats: ['markdown'] }),
          signal: ctx.signal,
        })
        if (!res.ok) return { status: 'error', message: `Firecrawl HTTP ${res.status}` }
        const body = await res.json() as {
          data?: { markdown?: string; metadata?: { title?: string; description?: string } }
        }
        const markdown = body.data?.markdown ?? ''
        const title = body.data?.metadata?.title ?? input.title ?? safeUrl.hostname
        const rights = buildDefaultContentRights({ license: 'Web-Source-Terms', jurisdiction: 'Global' })
        return {
          status: 'ok',
          rawContent: markdown,
          rawContentType: 'text/markdown',
          rights,
          fullTextSections: markdown
            ? [{ heading: title, locator: safeUrl.toString(), text: markdown.slice(0, 60_000) }]
            : [],
          candidate: {
            kind: 'webpage',
            providerId: 'firecrawl',
            title,
            abstract: (body.data?.metadata?.description ?? markdown).slice(0, 500),
            authors: [],
            journal: safeUrl.hostname,
            url: safeUrl.toString(),
            identifiers: { externalId: safeUrl.toString() },
            jurisdiction: 'Global',
            rights,
          },
        }
      }

      // Direct polite HTML fallback when no Firecrawl key is configured
      const res = await ctx.fetchImpl(safeUrl, {
        headers: { 'User-Agent': 'ClinMesh-Retrieval/1.0' },
        signal: ctx.signal,
      })
      if (!res.ok) return { status: 'error', message: `Webpage HTTP ${res.status}` }
      const html = await res.text()
      const text = stripXmlTags(html).slice(0, 40_000)
      const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
      const title = titleMatch?.[1] ? stripXmlTags(titleMatch[1]) : (input.title ?? safeUrl.hostname)
      const rights = buildDefaultContentRights({ license: 'Web-Source-Terms', jurisdiction: 'Global' })
      return {
        status: 'ok',
        rawContent: text,
        rawContentType: 'text/plain',
        rights,
        fullTextSections: [{ heading: title, locator: safeUrl.toString(), text }],
        candidate: {
          kind: 'webpage',
          providerId: 'firecrawl',
          title,
          abstract: text.slice(0, 500),
          authors: [],
          journal: safeUrl.hostname,
          url: safeUrl.toString(),
          identifiers: { externalId: safeUrl.toString() },
          jurisdiction: 'Global',
          rights,
        },
      }
    } catch (error) {
      return { status: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/* ========================= 5. Doctor-Friendly Unified Source Catalog ========================= */
export const DEFAULT_SEARCH_SOURCE_CATALOG: readonly SearchSourceProviderSetting[] = [
  {
    providerId: 'local-guidelines',
    nameZh: '中国官方临床指南库',
    nameEn: 'CN Official Guidelines (Offline)',
    group: 'local',
    descriptionZh: '国家卫健委及 WHO 离线权威临床诊疗指南全文，本地毫秒级检索，无外网延迟。',
    jurisdiction: '中国 / WHO',
    defaultLicense: 'Mixed (CN-NHC / WHO CC-BY-NC-SA)',
    enabled: true,
    scenarios: { clinical: true, research: true, subscribe: false },
    priority: 100,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: false,
    nonCommercialRestricted: true,
  },
  {
    providerId: 'local-library',
    nameZh: '我的文献库与临床笔记',
    nameEn: 'Saved Library & Evidence Wiki',
    group: 'local',
    descriptionZh: '已收藏文献全文、PICO 证据卡与个人临床笔记，自动全文检索。',
    jurisdiction: '本院 / 个人工作区',
    defaultLicense: 'Workspace-Local',
    enabled: true,
    scenarios: { clinical: true, research: true, subscribe: false },
    priority: 98,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: false,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'pubmed',
    nameZh: 'PubMed / MEDLINE',
    nameEn: 'NCBI PubMed',
    group: 'academic',
    descriptionZh: '美国国家医学图书馆生物医学核心摘要库，支持 MeSH 主题词检索与专题订阅。',
    jurisdiction: 'Global (NLM)',
    defaultLicense: 'Public Domain Metadata (US Gov)',
    enabled: true,
    scenarios: { clinical: true, research: true, subscribe: true },
    priority: 92,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: true,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'europe-pmc',
    nameZh: 'Europe PMC（含开放全文）',
    nameEn: 'Europe PMC',
    group: 'academic',
    descriptionZh: '覆盖 PubMed、PMC 开放获取全文 XML 及临床预印本，支持正文检索与引用统计。',
    jurisdiction: 'Global (EMBL-EBI)',
    defaultLicense: 'CC-BY / OA Subset',
    enabled: true,
    scenarios: { clinical: true, research: true, subscribe: true },
    priority: 90,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: true,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'crossref',
    nameZh: 'Crossref 期刊与 DOI 更新',
    nameEn: 'Crossref Works & Journals',
    group: 'academic',
    descriptionZh: '按期刊 ISSN 追踪 NEJM、Lancet、Nature Medicine 等最新发表、更正与撤稿状态。',
    jurisdiction: 'Global',
    defaultLicense: 'CC0 Metadata',
    enabled: true,
    scenarios: { clinical: false, research: true, subscribe: true },
    priority: 86,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: true,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'openalex',
    nameZh: 'OpenAlex 引文与相关文献',
    nameEn: 'OpenAlex',
    group: 'academic',
    descriptionZh: '完全 CC0 开放学术图谱，用于检索高引论文、相关文献与被引用追踪。',
    jurisdiction: 'Global',
    defaultLicense: 'CC0-1.0',
    enabled: true,
    scenarios: { clinical: false, research: true, subscribe: true },
    priority: 84,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: true,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'clinicaltrials',
    nameZh: 'ClinicalTrials.gov 临床试验',
    nameEn: 'ClinicalTrials.gov',
    group: 'academic',
    descriptionZh: '全球注册临床试验方案、入排标准与主要终点状态（支持直接粘贴 NCT 编号）。',
    jurisdiction: 'Global (US NIH)',
    defaultLicense: 'Public Domain (US Gov)',
    enabled: true,
    scenarios: { clinical: true, research: true, subscribe: true },
    priority: 82,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: true,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'preprints',
    nameZh: 'medRxiv / bioRxiv / arXiv 预印本',
    nameEn: 'Preprints (medRxiv / arXiv)',
    group: 'academic',
    descriptionZh: '最新未同行评审医学与生信前沿预印本，卡片明确标注“预印本”提示。',
    jurisdiction: 'Global',
    defaultLicense: 'Per-Article Preprint License',
    enabled: true,
    scenarios: { clinical: false, research: true, subscribe: true },
    priority: 72,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: true,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'unpaywall',
    nameZh: 'Unpaywall 合法开放全文解析',
    nameEn: 'Unpaywall OA Resolver',
    group: 'academic',
    descriptionZh: '通过 DOI 自动寻找合法开放获取（OA）PDF 链接与精确许可条款。',
    jurisdiction: 'Global',
    defaultLicense: 'OA Metadata',
    enabled: true,
    scenarios: { clinical: false, research: true, subscribe: false },
    priority: 70,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: false,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'mesh',
    nameZh: 'MeSH 中英医学主题词扩展',
    nameEn: 'NLM MeSH Terminology',
    group: 'academic',
    descriptionZh: '自动把中文临床检索词扩展为标准英文 MeSH 医学主题词，提升文献查全率。',
    jurisdiction: 'Global (NLM)',
    defaultLicense: 'Public Domain (US Gov)',
    enabled: true,
    scenarios: { clinical: true, research: true, subscribe: false },
    priority: 88,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: false,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'openfda',
    nameZh: '美国 FDA 药品说明书（openFDA）',
    nameEn: 'openFDA Drug Labels',
    group: 'clinical-open',
    descriptionZh: '官方免费 CC0 药品黑框警告、肾肝功能调量与禁忌证（明确标注美国法域）。',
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
  {
    providerId: 'dailymed',
    nameZh: 'DailyMed 药品结构化说明书（SPL）',
    nameEn: 'NLM DailyMed SPL',
    group: 'clinical-open',
    descriptionZh: 'NLM 维护的最新结构化药品说明书章节与更新动态（美国 FDA 法域）。',
    jurisdiction: 'US-FDA（非中国 NMPA 获批文本）',
    defaultLicense: 'Public Domain (US Gov)',
    enabled: true,
    scenarios: { clinical: true, research: false, subscribe: true },
    priority: 80,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: true,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'medlineplus',
    nameZh: 'MedlinePlus 患者宣教科普',
    nameEn: 'NLM MedlinePlus Health Topics',
    group: 'clinical-open',
    descriptionZh: 'NLM 权威免费患者健康科普与用药指导，适合出院宣教与患教材料起草。',
    jurisdiction: 'US-NLM（公共患者宣教参考）',
    defaultLicense: 'Public Domain (US Gov)',
    enabled: true,
    scenarios: { clinical: true, research: false, subscribe: false },
    priority: 76,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: false,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'rss',
    nameZh: '医学期刊与学会 RSS / Atom 订阅',
    nameEn: 'RSS / Atom / JSON Feed',
    group: 'subscription',
    descriptionZh: '直接粘贴任意期刊、学会或博客 RSS 链接即可持续追踪更新，自动防重与断点续传。',
    jurisdiction: 'Global',
    defaultLicense: 'Per-Feed Terms',
    enabled: true,
    scenarios: { clinical: false, research: true, subscribe: true },
    priority: 84,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: true,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'zotero-local',
    nameZh: '本机 Zotero 个人文献库（只读）',
    nameEn: 'Zotero Local Desktop',
    group: 'external',
    descriptionZh: '可选连接本机运行的 Zotero 客户端（127.0.0.1:23119），直接检索个人文献库。',
    jurisdiction: '本机个人工作区',
    defaultLicense: 'Personal-Library',
    enabled: false,
    scenarios: { clinical: false, research: true, subscribe: false },
    priority: 65,
    baseUrl: 'http://127.0.0.1:23119',
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: false,
    nonCommercialRestricted: false,
  },
  {
    providerId: 'firecrawl',
    nameZh: '网页全文阅读抓取（可选 BYOK）',
    nameEn: 'Webpage / Firecrawl Reader',
    group: 'external',
    descriptionZh: '粘贴公开医学网页链接时自动提取干净正文；支持可选配置 Firecrawl API Key。',
    jurisdiction: 'Global',
    defaultLicense: 'Web-Source-Terms',
    enabled: false,
    scenarios: { clinical: false, research: true, subscribe: false },
    priority: 50,
    allowedDomains: [],
    hasApiKey: false,
    supportsSubscribe: false,
    nonCommercialRestricted: false,
  },
]
