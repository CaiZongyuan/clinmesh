import { z } from 'zod'
import { normalizeArxivId, normalizeDoi } from '../../domain/paper-dedup.ts'
import {
  extractAllTagBlocks,
  extractTagText,
  stripXmlTags,
  type ConnectorPaperCandidate,
  type ConnectorSearchContext,
  type ConnectorSearchOutcome,
  type LiteratureConnector,
} from './types.ts'

const ARXIV_BASE = 'https://export.arxiv.org/api/query'
const EUROPE_PMC_PREPRINT_BASE = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search'

const preprintEpmcResponseSchema = z.object({
  resultList: z.object({
    result: z.array(z.object({
      doi: z.string().optional(),
      title: z.string().optional(),
      abstractText: z.string().optional(),
      authorString: z.string().optional(),
      bookOrReportDetails: z.object({ publisher: z.string().optional() }).optional(),
      journalTitle: z.string().optional(),
      firstPublicationDate: z.string().optional(),
      versionNumber: z.number().int().positive().optional(),
      isOpenAccess: z.string().optional(),
    })).default([]),
  }).optional(),
})

function parseArxivAtomXml(xml: string): ConnectorPaperCandidate[] {
  const entries = extractAllTagBlocks(xml, 'entry')
  const papers: ConnectorPaperCandidate[] = []

  for (const entry of entries) {
    const rawId = extractTagText(entry, 'id')
    const arxivId = normalizeArxivId(rawId)
    const title = extractTagText(entry, 'title')
    if (!title) continue

    const abstract = extractTagText(entry, 'summary') ?? ''
    const authors = extractAllTagBlocks(entry, 'author')
      .map(block => extractTagText(block, 'name') ?? '')
      .filter(Boolean)
      .slice(0, 30)

    const published = extractTagText(entry, 'published')?.slice(0, 10) ?? null
    const versionMatch = arxivId ? /(v\d+)$/i.exec(arxivId) : null
    const doi = normalizeDoi(extractTagText(entry, 'arxiv:doi'))

    papers.push({
      pmid: null,
      doi,
      pmcid: null,
      arxivId,
      nctId: null,
      sourceKind: 'preprints',
      title,
      abstract,
      authors,
      journal: 'arXiv',
      publishedDate: published,
      url: arxivId ? `https://arxiv.org/abs/${arxivId}` : null,
      versionLabel: versionMatch?.[1] ?? 'v1',
      isPreprint: true,
      retractionStatus: 'active',
      citationCount: null,
      fullTextLicense: 'arxiv-non-exclusive',
      fullTextAvailable: true,
      fullTextSections: [],
    })
  }

  return papers
}

export class PreprintConnector implements LiteratureConnector {
  readonly sourceKind = 'preprints' as const

  async search(context: ConnectorSearchContext): Promise<ConnectorSearchOutcome> {
    if (!context.config.preprints.enabled) {
      return { source: this.sourceKind, status: 'skipped', papers: [], message: '预印本源已禁用' }
    }

    const collected: ConnectorPaperCandidate[] = []
    const errors: string[] = []
    const perSubSourceLimit = Math.max(1, Math.min(context.limit, 10))

    if (context.config.preprints.includeArxiv) {
      try {
        const params = new URLSearchParams({
          search_query: `all:${context.query.trim()}`,
          start: '0',
          max_results: String(perSubSourceLimit),
        })
        const res = await context.fetchImpl(`${ARXIV_BASE}?${params.toString()}`, {
          method: 'GET',
          headers: { accept: 'application/atom+xml, application/xml' },
          signal: AbortSignal.timeout(15_000),
        })
        if (res.ok) {
          collected.push(...parseArxivAtomXml(await res.text()))
        } else {
          errors.push(`arXiv HTTP ${res.status}`)
        }
      } catch (error) {
        errors.push(`arXiv: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const bioMedServers: string[] = []
    if (context.config.preprints.includeBiorxiv) bioMedServers.push('"bioRxiv"')
    if (context.config.preprints.includeMedrxiv) bioMedServers.push('"medRxiv"')

    if (bioMedServers.length > 0) {
      try {
        const serverFilter = bioMedServers.map(s => `PUBLISHER:${s}`).join(' OR ')
        const params = new URLSearchParams({
          query: `(${context.query.trim()}) AND SRC:PPR AND (${serverFilter})`,
          format: 'json',
          resultType: 'core',
          pageSize: String(perSubSourceLimit),
        })
        const res = await context.fetchImpl(`${EUROPE_PMC_PREPRINT_BASE}?${params.toString()}`, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
        })
        if (res.ok) {
          const parsed = preprintEpmcResponseSchema.parse(await res.json())
          for (const item of parsed.resultList?.result ?? []) {
            const title = item.title ? stripXmlTags(item.title) : ''
            if (!title) continue
            const doi = normalizeDoi(item.doi)
            const publisher = item.bookOrReportDetails?.publisher ?? item.journalTitle ?? 'medRxiv/bioRxiv'
            const authors = item.authorString
              ? item.authorString.split(',').map(a => a.trim().replace(/\.$/, '')).filter(Boolean).slice(0, 30)
              : []
            collected.push({
              pmid: null,
              doi,
              pmcid: null,
              arxivId: null,
              nctId: null,
              sourceKind: 'preprints',
              title,
              abstract: item.abstractText ? stripXmlTags(item.abstractText) : '',
              authors,
              journal: publisher,
              publishedDate: item.firstPublicationDate ?? null,
              url: doi ? `https://doi.org/${doi}` : null,
              versionLabel: item.versionNumber ? `preprint-v${item.versionNumber}` : 'preprint-v1',
              isPreprint: true,
              retractionStatus: 'active',
              citationCount: null,
              fullTextLicense: item.isOpenAccess === 'Y' ? 'preprint-oa' : null,
              fullTextAvailable: item.isOpenAccess === 'Y',
              fullTextSections: [],
            })
          }
        } else {
          errors.push(`bioRxiv/medRxiv HTTP ${res.status}`)
        }
      } catch (error) {
        errors.push(`bioRxiv/medRxiv: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    if (collected.length === 0 && errors.length > 0) {
      return {
        source: this.sourceKind,
        status: 'error',
        papers: [],
        message: errors.join('; '),
      }
    }

    return {
      source: this.sourceKind,
      status: 'ok',
      papers: collected,
      ...(errors.length > 0 ? { message: errors.join('; ') } : {}),
    }
  }
}
