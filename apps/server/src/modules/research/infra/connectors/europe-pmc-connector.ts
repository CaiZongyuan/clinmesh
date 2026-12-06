import type { ResearchPaperSection } from '@clinmesh/contracts/research'
import { z } from 'zod'
import {
  normalizeDoi,
  normalizePmcid,
  normalizePmid,
} from '../../domain/paper-dedup.ts'
import {
  extractAllTagBlocks,
  extractTagText,
  stripXmlTags,
  type ConnectorPaperCandidate,
  type ConnectorSearchContext,
  type ConnectorSearchOutcome,
  type LiteratureConnector,
} from './types.ts'

const europePmcItemSchema = z.object({
  id: z.string().optional(),
  source: z.string().optional(),
  pmid: z.string().optional(),
  pmcid: z.string().optional(),
  doi: z.string().optional(),
  title: z.string().optional(),
  abstractText: z.string().optional(),
  authorString: z.string().optional(),
  journalTitle: z.string().optional(),
  firstPublicationDate: z.string().optional(),
  pubYear: z.string().optional(),
  citedByCount: z.number().int().nonnegative().optional(),
  isOpenAccess: z.string().optional(),
  inPMC: z.string().optional(),
  pubType: z.string().optional(),
  hasTextMinedTerms: z.string().optional(),
  license: z.string().optional(),
  versionNumber: z.number().int().positive().optional(),
})

const europePmcSearchResponseSchema = z.object({
  resultList: z.object({
    result: z.array(europePmcItemSchema).default([]),
  }).optional(),
})

const EUROPE_PMC_BASE = 'https://www.ebi.ac.uk/europepmc/webservices/rest'
const CONNECTOR_TIMEOUT_MS = 15_000

interface JatsSecNode {
  readonly start: number
  readonly innerStart: number
  innerEnd: number
  end: number
  readonly children: JatsSecNode[]
}

function parseJatsSecTree(bodyXml: string): JatsSecNode[] {
  const roots: JatsSecNode[] = []
  const stack: JatsSecNode[] = []
  const tagRe = /<(\/)?sec(?=\s|\/?>)[^>]*>/gi
  let match: RegExpExecArray | null

  while ((match = tagRe.exec(bodyXml)) !== null) {
    const rawTag = match[0]
    const isClosing = match[1] === '/'
    const isSelfClosing = !isClosing && rawTag.endsWith('/>')
    if (isSelfClosing) continue

    if (!isClosing) {
      const node: JatsSecNode = {
        start: match.index,
        innerStart: match.index + rawTag.length,
        innerEnd: bodyXml.length,
        end: bodyXml.length,
        children: [],
      }
      const parent = stack[stack.length - 1]
      if (parent) {
        parent.children.push(node)
      } else {
        roots.push(node)
      }
      stack.push(node)
    } else if (stack.length > 0) {
      const top = stack.pop()!
      top.innerEnd = match.index
      top.end = match.index + rawTag.length
    }
  }

  return roots
}

function extractOwnSecXml(bodyXml: string, node: JatsSecNode): string {
  if (node.children.length === 0) {
    return bodyXml.slice(node.innerStart, node.innerEnd)
  }
  const chunks: string[] = []
  let cursor = node.innerStart
  for (const child of node.children) {
    if (child.start > cursor) {
      chunks.push(bodyXml.slice(cursor, Math.min(child.start, node.innerEnd)))
    }
    cursor = Math.max(cursor, child.end)
  }
  if (cursor < node.innerEnd) {
    chunks.push(bodyXml.slice(cursor, node.innerEnd))
  }
  return chunks.join(' ')
}

/**
 * Parses PMC Open Access JATS XML (`<body><sec>...</sec></body>` including arbitrary nested `<sec>`
 * subsections and `<table-wrap>`) into clean structured sections with deterministic locators.
 */
export function parseJatsFullTextXml(
  xml: string,
  pmcid: string,
): ResearchPaperSection[] {
  const sections: ResearchPaperSection[] = []
  const bodyMatch = /<body(?:\s[^>]*)?>([\s\S]*?)<\/body>/i.exec(xml)
  const bodyXml = bodyMatch?.[1] ?? xml

  const secRoots = parseJatsSecTree(bodyXml)
  const seenHeadings = new Set<string>()
  let unnamedCounter = 0

  const visitNodes = (nodes: readonly JatsSecNode[], parentHeading: string | null): void => {
    for (const node of nodes) {
      if (sections.length >= 32) return

      const ownXml = extractOwnSecXml(bodyXml, node)
      // Remove nested tables so section text stays crisp; tables are captured separately below.
      const withoutTables = ownXml.replace(/<table-wrap(?:\s[^>]*)?>[\s\S]*?<\/table-wrap>/gi, ' ')
      const ownTitle = extractTagText(withoutTables, 'title')
      const headingForChildren = ownTitle
        ? (parentHeading ? `${parentHeading} > ${ownTitle}` : ownTitle)
        : parentHeading

      const withoutTitle = withoutTables.replace(/<title(?:\s[^>]*)?>[\s\S]*?<\/title>/i, ' ')
      const paragraphs = extractAllTagBlocks(withoutTitle, 'p')
        .map(stripXmlTags)
        .filter(p => p.length > 0)
      const text = (paragraphs.length > 0 ? paragraphs.join('\n') : stripXmlTags(withoutTitle))
        .slice(0, 16_000)
        .trim()

      if (text.length > 0) {
        let heading = headingForChildren
        if (!heading) {
          unnamedCounter += 1
          heading = `Section ${unnamedCounter}`
        }
        const headingKey = heading.toLowerCase()
        if (!seenHeadings.has(headingKey)) {
          seenHeadings.add(headingKey)
          sections.push({
            heading: heading.slice(0, 200),
            text,
            locator: `PMCID:${pmcid} §${heading.slice(0, 120)}`,
          })
        }
      }

      if (node.children.length > 0) {
        visitNodes(node.children, headingForChildren)
      }
    }
  }

  visitNodes(secRoots, null)

  const tableBlocks = extractAllTagBlocks(bodyXml, 'table-wrap')
  for (let i = 0; i < tableBlocks.length && sections.length < 48; i += 1) {
    const tableXml = tableBlocks[i]!
    const label = extractTagText(tableXml, 'label') ?? `Table ${i + 1}`
    const caption = extractTagText(tableXml, 'caption') ?? ''
    const rows = extractAllTagBlocks(tableXml, 'tr')
      .map((tr) => {
        const cells = [...extractAllTagBlocks(tr, 'th'), ...extractAllTagBlocks(tr, 'td')]
          .map(stripXmlTags)
          .filter(Boolean)
        return cells.join(' | ')
      })
      .filter(Boolean)
      .slice(0, 40)

    const text = [caption, ...rows].filter(Boolean).join('\n').slice(0, 16_000).trim()
    if (text.length === 0) continue
    sections.push({
      heading: label.slice(0, 200),
      text,
      locator: `PMCID:${pmcid} §${label.slice(0, 120)}`,
    })
  }

  return sections
}

export class EuropePmcConnector implements LiteratureConnector {
  readonly sourceKind = 'europe-pmc' as const

  async search(context: ConnectorSearchContext): Promise<ConnectorSearchOutcome> {
    if (!context.config.europePmc.enabled) {
      return { source: this.sourceKind, status: 'skipped', papers: [], message: 'Europe PMC 已禁用' }
    }

    try {
      const params = new URLSearchParams({
        query: context.query.trim(),
        format: 'json',
        resultType: 'core',
        pageSize: String(Math.min(Math.max(context.limit, 1), 25)),
      })

      const res = await context.fetchImpl(`${EUROPE_PMC_BASE}/search?${params.toString()}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(CONNECTOR_TIMEOUT_MS),
      })
      if (!res.ok) {
        return {
          source: this.sourceKind,
          status: 'error',
          papers: [],
          message: `Europe PMC search HTTP ${res.status}`,
        }
      }

      const parsed = europePmcSearchResponseSchema.parse(await res.json())
      const items = parsed.resultList?.result ?? []
      const papers: ConnectorPaperCandidate[] = []

      // Fetch OA JATS XML for top eligible OA articles (bounded to 5 per search to stay lightweight).
      let xmlFetchedCount = 0

      for (const item of items) {
        const title = item.title ? stripXmlTags(item.title) : ''
        if (!title) continue
        const pmid = normalizePmid(item.pmid)
        const pmcid = normalizePmcid(item.pmcid)
        const doi = normalizeDoi(item.doi)
        const isOa = item.isOpenAccess === 'Y'
        const isPreprint = item.source === 'PPR' || /preprint/i.test(item.pubType ?? '')
        const pubTypeLower = (item.pubType ?? '').toLowerCase()
        const retractionStatus = pubTypeLower.includes('retracted')
          ? 'retracted'
          : pubTypeLower.includes('erratum') || pubTypeLower.includes('correction')
            ? 'corrected'
            : 'active'

        let fullTextSections: ResearchPaperSection[] = []
        if (
          context.config.europePmc.preferFullTextXml
          && pmcid
          && isOa
          && xmlFetchedCount < 5
        ) {
          xmlFetchedCount += 1
          try {
            const xmlRes = await context.fetchImpl(`${EUROPE_PMC_BASE}/${pmcid}/fullTextXML`, {
              method: 'GET',
              headers: { accept: 'application/xml, text/xml' },
              signal: AbortSignal.timeout(CONNECTOR_TIMEOUT_MS),
            })
            if (xmlRes.ok) {
              const jatsXml = await xmlRes.text()
              fullTextSections = parseJatsFullTextXml(jatsXml, pmcid)
            }
          } catch {
            // Non-fatal: retain abstract metadata if JATS XML fetch fails
          }
        }

        const authors = item.authorString
          ? item.authorString.split(',').map(a => a.trim().replace(/\.$/, '')).filter(Boolean).slice(0, 30)
          : []

        papers.push({
          pmid,
          doi,
          pmcid,
          arxivId: null,
          nctId: null,
          sourceKind: 'europe-pmc',
          title,
          abstract: item.abstractText ? stripXmlTags(item.abstractText) : '',
          authors,
          journal: item.journalTitle?.trim() || null,
          publishedDate: item.firstPublicationDate ?? item.pubYear ?? null,
          url: pmcid
            ? `https://europepmc.org/article/PMC/${pmcid}`
            : pmid
              ? `https://europepmc.org/article/MED/${pmid}`
              : doi
                ? `https://doi.org/${doi}`
                : null,
          versionLabel: item.versionNumber ? `v${item.versionNumber}` : (isPreprint ? 'preprint' : 'published'),
          isPreprint,
          retractionStatus,
          citationCount: item.citedByCount ?? null,
          fullTextLicense: item.license ?? (isOa ? 'open-access' : null),
          fullTextAvailable: isOa || fullTextSections.length > 0,
          fullTextSections,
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
