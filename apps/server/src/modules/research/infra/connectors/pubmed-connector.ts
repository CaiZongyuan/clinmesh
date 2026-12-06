import { z } from 'zod'
import {
  normalizeDoi,
  normalizePmcid,
  normalizePmid,
} from '../../domain/paper-dedup.ts'
import {
  extractAllTagBlocks,
  extractTagText,
  PoliteRateLimiter,
  stripXmlTags,
  type ConnectorPaperCandidate,
  type ConnectorSearchContext,
  type ConnectorSearchOutcome,
  type LiteratureConnector,
} from './types.ts'

const esearchResponseSchema = z.object({
  esearchresult: z.object({
    idlist: z.array(z.string()).default([]),
  }).optional(),
})

const PUBMED_BASE = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils'
const CONNECTOR_TIMEOUT_MS = 15_000

function redactPubmedErrorMessage(raw: string, apiKey: string | undefined): string {
  let sanitized = raw.replace(/api_key=[^&\s]+/gi, 'api_key=[REDACTED]')
  if (apiKey && apiKey.length > 0) {
    sanitized = sanitized.replaceAll(apiKey, '[REDACTED]')
    sanitized = sanitized.replaceAll(encodeURIComponent(apiKey), '[REDACTED]')
  }
  return sanitized
}

function buildPubmedTerm(
  query: string,
  meshTerms?: readonly string[],
  preferredJournals?: readonly string[],
): string {
  const parts: string[] = [query.trim()]
  if (meshTerms && meshTerms.length > 0) {
    const meshClause = meshTerms.slice(0, 5).map(t => `"${t}"[MeSH Terms]`).join(' OR ')
    parts.push(`(${meshClause})`)
  }
  if (preferredJournals && preferredJournals.length > 0) {
    const journalClause = preferredJournals.slice(0, 5).map(j => `"${j}"[Journal]`).join(' OR ')
    parts.push(`(${journalClause})`)
  }
  return parts.filter(p => p.length > 0).join(' AND ')
}

function parsePubmedArticleXml(articleXml: string): ConnectorPaperCandidate | null {
  const pmid = normalizePmid(extractTagText(articleXml, 'PMID'))
  const title = extractTagText(articleXml, 'ArticleTitle')
  if (!title) return null

  const abstractBlocks = extractAllTagBlocks(articleXml, 'AbstractText')
  const abstract = abstractBlocks
    .map((block) => {
      const labelMatch = /Label="([^"]+)"/i.exec(block)
      const text = stripXmlTags(block)
      if (!text) return ''
      return labelMatch?.[1] ? `${labelMatch[1]}: ${text}` : text
    })
    .filter(Boolean)
    .join('\n')

  const authors = extractAllTagBlocks(articleXml, 'Author')
    .map((authorXml) => {
      const last = extractTagText(authorXml, 'LastName')
      const fore = extractTagText(authorXml, 'ForeName') ?? extractTagText(authorXml, 'Initials')
      const collective = extractTagText(authorXml, 'CollectiveName')
      if (last && fore) return `${last} ${fore}`
      return last ?? collective ?? ''
    })
    .filter(Boolean)
    .slice(0, 30)

  const journal = extractTagText(articleXml, 'Title') ?? extractTagText(articleXml, 'ISOAbbreviation')

  const pubDateBlock = extractAllTagBlocks(articleXml, 'PubDate')[0] ?? ''
  const year = extractTagText(pubDateBlock, 'Year') ?? extractTagText(articleXml, 'Year')
  const month = extractTagText(pubDateBlock, 'Month')
  const day = extractTagText(pubDateBlock, 'Day')
  const publishedDate = year
    ? [year, month, day].filter(Boolean).join('-')
    : null

  let doi: string | null = null
  let pmcid: string | null = null
  const articleIdBlocks = extractAllTagBlocks(articleXml, 'ArticleId')
  for (const idBlock of articleIdBlocks) {
    const idType = /IdType="([^"]+)"/i.exec(idBlock)?.[1]?.toLowerCase()
    const value = stripXmlTags(idBlock)
    if (idType === 'doi' && !doi) doi = normalizeDoi(value)
    if (idType === 'pmc' && !pmcid) pmcid = normalizePmcid(value)
  }

  const pubTypes = extractAllTagBlocks(articleXml, 'PublicationType').map(stripXmlTags)
  const lowerTypes = pubTypes.map(t => t.toLowerCase())
  const retractionStatus = lowerTypes.some(t => t.includes('retracted publication'))
    ? 'retracted'
    : lowerTypes.some(t => t.includes('published erratum') || t.includes('corrected'))
      ? 'corrected'
      : 'active'
  const isPreprint = lowerTypes.some(t => t.includes('preprint'))

  return {
    pmid,
    doi,
    pmcid,
    arxivId: null,
    nctId: null,
    sourceKind: 'pubmed',
    title,
    abstract,
    authors,
    journal,
    publishedDate,
    url: pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : (doi ? `https://doi.org/${doi}` : null),
    versionLabel: isPreprint ? 'preprint' : 'published',
    isPreprint,
    retractionStatus,
    citationCount: null,
    fullTextLicense: null,
    fullTextAvailable: pmcid !== null,
    fullTextSections: [],
  }
}

export class PubMedConnector implements LiteratureConnector {
  readonly sourceKind = 'pubmed' as const
  readonly #limiter = new PoliteRateLimiter()

  async search(context: ConnectorSearchContext): Promise<ConnectorSearchOutcome> {
    if (!context.config.pubmed.enabled) {
      return { source: this.sourceKind, status: 'skipped', papers: [], message: 'PubMed 已禁用' }
    }

    const apiKey = context.secrets.getPubmedApiKey()
    const minIntervalMs = context.minIntervalMs ?? (apiKey ? 120 : 360)
    const term = buildPubmedTerm(context.query, context.meshTerms, context.preferredJournals)

    const commonParams = new URLSearchParams({
      db: 'pubmed',
      tool: 'clinmesh-research',
      ...(context.config.pubmed.email ? { email: context.config.pubmed.email } : {}),
      ...(apiKey ? { api_key: apiKey } : {}),
    })

    try {
      await this.#limiter.wait(minIntervalMs)
      const searchParams = new URLSearchParams(commonParams)
      searchParams.set('retmode', 'json')
      searchParams.set('retmax', String(Math.min(Math.max(context.limit, 1), 25)))
      searchParams.set('term', term)

      const esearchRes = await context.fetchImpl(`${PUBMED_BASE}/esearch.fcgi?${searchParams.toString()}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(CONNECTOR_TIMEOUT_MS),
      })
      if (!esearchRes.ok) {
        return {
          source: this.sourceKind,
          status: 'error',
          papers: [],
          message: `PubMed esearch HTTP ${esearchRes.status}`,
        }
      }

      const esearchJson = esearchResponseSchema.parse(await esearchRes.json())
      const ids = esearchJson.esearchresult?.idlist ?? []
      if (ids.length === 0) {
        return { source: this.sourceKind, status: 'ok', papers: [] }
      }

      await this.#limiter.wait(minIntervalMs)
      const fetchParams = new URLSearchParams(commonParams)
      fetchParams.set('retmode', 'xml')
      fetchParams.set('id', ids.join(','))

      const efetchRes = await context.fetchImpl(`${PUBMED_BASE}/efetch.fcgi?${fetchParams.toString()}`, {
        method: 'GET',
        headers: { accept: 'application/xml, text/xml' },
        signal: AbortSignal.timeout(CONNECTOR_TIMEOUT_MS),
      })
      if (!efetchRes.ok) {
        return {
          source: this.sourceKind,
          status: 'error',
          papers: [],
          message: `PubMed efetch HTTP ${efetchRes.status}`,
        }
      }

      const xml = await efetchRes.text()
      const articles = extractAllTagBlocks(xml, 'PubmedArticle')
      const papers = articles
        .map(parsePubmedArticleXml)
        .filter((item): item is ConnectorPaperCandidate => item !== null)

      return { source: this.sourceKind, status: 'ok', papers }
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error)
      return {
        source: this.sourceKind,
        status: 'error',
        papers: [],
        message: redactPubmedErrorMessage(rawMessage, apiKey),
      }
    }
  }
}
