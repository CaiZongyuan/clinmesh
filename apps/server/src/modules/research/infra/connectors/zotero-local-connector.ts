import { z } from 'zod'
import { normalizeDoi, normalizePmid } from '../../domain/paper-dedup.ts'
import { validateZoteroLocalBaseUrl } from '../../domain/source-url-guard.ts'
import type {
  ConnectorPaperCandidate,
  ConnectorSearchContext,
  ConnectorSearchOutcome,
  LiteratureConnector,
} from './types.ts'

const zoteroItemSchema = z.object({
  key: z.string().optional(),
  data: z.object({
    itemType: z.string().optional(),
    title: z.string().optional(),
    abstractNote: z.string().optional(),
    DOI: z.string().optional(),
    url: z.string().optional(),
    date: z.string().optional(),
    publicationTitle: z.string().optional(),
    extra: z.string().optional(),
    creators: z.array(z.object({
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      name: z.string().optional(),
    })).optional(),
  }).optional(),
})

const zoteroResponseSchema = z.array(zoteroItemSchema)

export class ZoteroLocalConnector implements LiteratureConnector {
  readonly sourceKind = 'zotero-local' as const

  async search(context: ConnectorSearchContext): Promise<ConnectorSearchOutcome> {
    if (!context.config.zoteroLocal.enabled) {
      return { source: this.sourceKind, status: 'skipped', papers: [], message: 'Zotero Local 未启用' }
    }

    const urlCheck = validateZoteroLocalBaseUrl(context.config.zoteroLocal.baseUrl)
    if (!urlCheck.ok || !urlCheck.normalizedUrl) {
      return {
        source: this.sourceKind,
        status: 'error',
        papers: [],
        message: urlCheck.reason ?? 'Zotero Local 地址非法',
      }
    }

    try {
      const params = new URLSearchParams({
        q: context.query.trim(),
        limit: String(Math.min(Math.max(context.limit, 1), 25)),
        format: 'json',
      })
      const endpoint = `${urlCheck.normalizedUrl}/api/users/0/items?${params.toString()}`
      const res = await context.fetchImpl(endpoint, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) {
        return {
          source: this.sourceKind,
          status: 'error',
          papers: [],
          message: `Zotero Local HTTP ${res.status}`,
        }
      }

      const items = zoteroResponseSchema.parse(await res.json())
      const papers: ConnectorPaperCandidate[] = []

      for (const item of items) {
        const data = item.data
        const title = data?.title?.trim() ?? ''
        if (!title) continue
        if (data?.itemType === 'attachment' || data?.itemType === 'note') continue

        const doi = normalizeDoi(data?.DOI)
        const pmidMatch = /PMID:\s*(\d+)/i.exec(data?.extra ?? '')
        const pmid = normalizePmid(pmidMatch?.[1])
        const authors = (data?.creators ?? [])
          .map(c => c.name?.trim() || [c.lastName, c.firstName].filter(Boolean).join(' ').trim())
          .filter(Boolean)
          .slice(0, 30)

        papers.push({
          pmid,
          doi,
          pmcid: null,
          arxivId: null,
          nctId: null,
          sourceKind: 'zotero-local',
          title,
          abstract: data?.abstractNote?.trim() ?? '',
          authors,
          journal: data?.publicationTitle?.trim() || null,
          publishedDate: data?.date?.trim() || null,
          url: data?.url && /^https?:\/\//i.test(data.url) ? data.url : (doi ? `https://doi.org/${doi}` : null),
          versionLabel: 'zotero-local',
          isPreprint: data?.itemType === 'preprint',
          retractionStatus: 'active',
          citationCount: null,
          fullTextLicense: null,
          fullTextAvailable: false,
          fullTextSections: [],
        })
      }

      return { source: this.sourceKind, status: 'ok', papers }
    } catch (error) {
      return {
        source: this.sourceKind,
        status: 'error',
        papers: [],
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }
}
