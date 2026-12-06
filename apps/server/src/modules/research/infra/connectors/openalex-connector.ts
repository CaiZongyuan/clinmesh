import { z } from 'zod'
import {
  normalizeDoi,
  normalizePmcid,
  normalizePmid,
} from '../../domain/paper-dedup.ts'
import type {
  ConnectorPaperCandidate,
  ConnectorSearchContext,
  ConnectorSearchOutcome,
  LiteratureConnector,
} from './types.ts'

const openAlexWorkSchema = z.object({
  id: z.string().optional(),
  doi: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  display_name: z.string().nullable().optional(),
  publication_date: z.string().nullable().optional(),
  publication_year: z.number().int().nullable().optional(),
  type: z.string().nullable().optional(),
  cited_by_count: z.number().int().nonnegative().optional(),
  is_retracted: z.boolean().optional(),
  ids: z.object({
    doi: z.string().nullable().optional(),
    pmid: z.string().nullable().optional(),
    pmcid: z.string().nullable().optional(),
  }).optional(),
  primary_location: z.object({
    landing_page_url: z.string().nullable().optional(),
    source: z.object({
      display_name: z.string().nullable().optional(),
    }).nullable().optional(),
    license: z.string().nullable().optional(),
  }).nullable().optional(),
  open_access: z.object({
    is_oa: z.boolean().optional(),
    oa_url: z.string().nullable().optional(),
  }).optional(),
  best_oa_location: z.object({
    license: z.string().nullable().optional(),
    landing_page_url: z.string().nullable().optional(),
  }).nullable().optional(),
  authorships: z.array(z.object({
    author: z.object({
      display_name: z.string().nullable().optional(),
    }).optional(),
  })).optional(),
  abstract_inverted_index: z.record(z.string(), z.array(z.number().int().nonnegative())).nullable().optional(),
})

const openAlexResponseSchema = z.object({
  results: z.array(openAlexWorkSchema).default([]),
})

const OPENALEX_BASE = 'https://api.openalex.org/works'

export function reconstructOpenAlexAbstract(
  invertedIndex: Readonly<Record<string, readonly number[]>> | null | undefined,
): string {
  if (!invertedIndex) return ''
  const positioned: Array<{ readonly pos: number; readonly word: string }> = []
  for (const [word, positions] of Object.entries(invertedIndex)) {
    for (const pos of positions) {
      positioned.push({ pos, word })
    }
  }
  positioned.sort((a, b) => a.pos - b.pos)
  return positioned.map(p => p.word).join(' ').trim()
}

export class OpenAlexConnector implements LiteratureConnector {
  readonly sourceKind = 'openalex' as const

  async search(context: ConnectorSearchContext): Promise<ConnectorSearchOutcome> {
    if (!context.config.openalex.enabled) {
      return { source: this.sourceKind, status: 'skipped', papers: [], message: 'OpenAlex 已禁用' }
    }

    try {
      const params = new URLSearchParams({
        search: context.query.trim(),
        'per-page': String(Math.min(Math.max(context.limit, 1), 25)),
      })
      if (context.config.openalex.mailto) {
        params.set('mailto', context.config.openalex.mailto)
      }

      const res = await context.fetchImpl(`${OPENALEX_BASE}?${params.toString()}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) {
        return {
          source: this.sourceKind,
          status: 'error',
          papers: [],
          message: `OpenAlex HTTP ${res.status}`,
        }
      }

      const parsed = openAlexResponseSchema.parse(await res.json())
      const papers: ConnectorPaperCandidate[] = []

      for (const work of parsed.results) {
        const title = (work.display_name ?? work.title ?? '').trim()
        if (!title) continue
        const doi = normalizeDoi(work.doi ?? work.ids?.doi)
        const pmid = normalizePmid(work.ids?.pmid)
        const pmcid = normalizePmcid(work.ids?.pmcid)
        const isPreprint = (work.type ?? '').toLowerCase() === 'preprint'
        const retractionStatus = work.is_retracted === true ? 'retracted' : 'active'

        const authors = (work.authorships ?? [])
          .map(a => a.author?.display_name?.trim() ?? '')
          .filter(Boolean)
          .slice(0, 30)

        const url =
          work.primary_location?.landing_page_url
          ?? work.best_oa_location?.landing_page_url
          ?? work.open_access?.oa_url
          ?? (doi ? `https://doi.org/${doi}` : null)

        papers.push({
          pmid,
          doi,
          pmcid,
          arxivId: null,
          nctId: null,
          sourceKind: 'openalex',
          title,
          abstract: reconstructOpenAlexAbstract(work.abstract_inverted_index),
          authors,
          journal: work.primary_location?.source?.display_name?.trim() || null,
          publishedDate: work.publication_date ?? (work.publication_year ? String(work.publication_year) : null),
          url: url && /^https?:\/\//i.test(url) ? url : null,
          versionLabel: isPreprint ? 'preprint' : 'published',
          isPreprint,
          retractionStatus,
          citationCount: work.cited_by_count ?? null,
          fullTextLicense: work.best_oa_location?.license ?? work.primary_location?.license ?? null,
          fullTextAvailable: work.open_access?.is_oa === true,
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
