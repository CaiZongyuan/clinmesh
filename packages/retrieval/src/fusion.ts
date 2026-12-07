import { createHash } from 'node:crypto'
import type {
  RetrievalIdentifiers,
  RetrievalItem,
  RetrievalSearchHit,
} from '@clinmesh/contracts/retrieval'

export function normalizeDoi(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .replace(/[.,;)\]]+$/, '')
    .toLowerCase()
  return /^10\.\d{4,9}\/\S+$/.test(cleaned) ? cleaned : undefined
}

export function normalizePmid(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const cleaned = raw.trim().replace(/^pmid:\s*/i, '')
  return /^\d{4,12}$/.test(cleaned) ? cleaned : undefined
}

export function normalizePmcid(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const cleaned = raw.trim().replace(/^pmcid:\s*/i, '').toUpperCase()
  return /^PMC\d{4,12}$/.test(cleaned) ? cleaned : undefined
}

export function normalizeNctId(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const cleaned = raw.trim().toUpperCase()
  return /^NCT\d{8}$/.test(cleaned) ? cleaned : undefined
}

export function normalizeIssn(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const cleaned = raw.trim().toUpperCase().replace(/^ISSN:\s*/i, '')
  return /^\d{4}-\d{3}[\dX]$/.test(cleaned) ? cleaned : undefined
}

export function normalizeIdentifiers(ids: RetrievalIdentifiers): RetrievalIdentifiers {
  const doi = normalizeDoi(ids.doi)
  const pmid = normalizePmid(ids.pmid)
  const pmcid = normalizePmcid(ids.pmcid)
  const nctId = normalizeNctId(ids.nctId)
  const issn = normalizeIssn(ids.issn)
  return {
    ...(doi ? { doi } : {}),
    ...(pmid ? { pmid } : {}),
    ...(pmcid ? { pmcid } : {}),
    ...(ids.arxivId?.trim() ? { arxivId: ids.arxivId.trim().toLowerCase() } : {}),
    ...(nctId ? { nctId } : {}),
    ...(issn ? { issn } : {}),
    ...(ids.setId?.trim() ? { setId: ids.setId.trim() } : {}),
    ...(ids.guidelineId?.trim() ? { guidelineId: ids.guidelineId.trim() } : {}),
    ...(ids.externalId?.trim() ? { externalId: ids.externalId.trim() } : {}),
  }
}

export function computeCanonicalKey(input: {
  readonly identifiers: RetrievalIdentifiers
  readonly title: string
  readonly kind?: string | undefined
}): string {
  const norm = normalizeIdentifiers(input.identifiers)
  if (norm.doi) return `doi:${norm.doi}`
  if (norm.pmid) return `pmid:${norm.pmid}`
  if (norm.pmcid) return `pmcid:${norm.pmcid}`
  if (norm.nctId) return `nct:${norm.nctId}`
  if (norm.arxivId) return `arxiv:${norm.arxivId}`
  if (norm.setId) return `spl:${norm.setId}`
  if (norm.guidelineId) return `guideline:${norm.guidelineId}`
  if (norm.externalId) return `ext:${norm.externalId}`

  const normalizedTitle = input.title
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
  const hash = createHash('sha256')
    .update(`${input.kind ?? 'doc'}:${normalizedTitle}`)
    .digest('hex')
    .slice(0, 24)
  return `title:${hash}`
}

export type SmartInputIntent =
  | { readonly kind: 'doi'; readonly value: string }
  | { readonly kind: 'pmid'; readonly value: string }
  | { readonly kind: 'pmcid'; readonly value: string }
  | { readonly kind: 'nct'; readonly value: string }
  | { readonly kind: 'rss-url'; readonly value: string }
  | { readonly kind: 'url'; readonly value: string }
  | { readonly kind: 'query'; readonly value: string }

/**
 * Classifies a pasted search bar input so doctors can paste a DOI, PMID, PMCID,
 * NCT trial ID, or RSS URL directly into the single search box without switching forms.
 */
export function detectSmartSearchInput(raw: string): SmartInputIntent {
  const trimmed = raw.trim()
  const doi = normalizeDoi(trimmed)
  if (doi) return { kind: 'doi', value: doi }

  if (/^pmid:\s*\d{4,12}$/i.test(trimmed) || /^\d{7,9}$/.test(trimmed)) {
    const pmid = normalizePmid(trimmed)
    if (pmid) return { kind: 'pmid', value: pmid }
  }

  const pmcid = normalizePmcid(trimmed)
  if (pmcid) return { kind: 'pmcid', value: pmcid }

  const nct = normalizeNctId(trimmed)
  if (nct) return { kind: 'nct', value: nct }

  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    if (/(?:\.rss|\.xml|\.atom|\/rss\b|\/feed\b|showFeed|[?&](?:format|feed)=(?:rss|atom)|feed\.json)/i.test(trimmed)) {
      return { kind: 'rss-url', value: trimmed }
    }
    return { kind: 'url', value: trimmed }
  }

  return { kind: 'query', value: trimmed }
}

/**
 * Reciprocal Rank Fusion (RRF) combining ranked lists from heterogeneous providers
 * (local FTS5, PubMed, Europe PMC, Crossref, OpenAlex, openFDA, DailyMed, etc.)
 * without comparing incompatible raw relevance scores.
 */
export function fuseRankedHitsRrf(
  rankedLists: readonly (readonly RetrievalSearchHit[])[],
  options: { readonly k?: number | undefined; readonly limit?: number | undefined } = {},
): RetrievalSearchHit[] {
  const k = options.k ?? 60
  const limit = options.limit ?? 20
  const byKey = new Map<string, { score: number; best: RetrievalSearchHit }>()

  for (const list of rankedLists) {
    for (let idx = 0; idx < list.length; idx += 1) {
      const hit = list[idx]
      if (!hit) continue
      const key = computeCanonicalKey({
        identifiers: hit.identifiers,
        title: hit.title,
        kind: hit.kind,
      })
      const contribution = 1 / (k + idx + 1)
      const existing = byKey.get(key)
      if (!existing) {
        byKey.set(key, { score: contribution, best: hit })
      } else {
        existing.score += contribution
        // Prefer retained / cached items or richer snippets over reference-only
        const rankWeight = (h: RetrievalSearchHit): number =>
          (h.retention === 'retained' ? 3 : h.retention === 'cached' ? 2 : 1)
          + (h.snippet.length > 40 ? 1 : 0)
        if (rankWeight(hit) > rankWeight(existing.best)) {
          existing.best = hit
        }
      }
    }
  }

  return [...byKey.values()]
    .toSorted((a, b) => b.score - a.score || (b.best.publishedAt ?? '').localeCompare(a.best.publishedAt ?? ''))
    .slice(0, limit)
    .map((entry, idx) => ({
      ...entry.best,
      score: Number(entry.score.toFixed(5)),
      rank: idx + 1,
    }))
}

export type CitationFormat = 'gbt7714' | 'vancouver' | 'bibtex'

/**
 * Deterministic academic citation formatter for doctors writing manuscripts or department slides.
 */
export function formatItemCitation(
  item: Pick<RetrievalItem, 'id' | 'title' | 'authors' | 'journal' | 'publishedAt' | 'identifiers' | 'url'>,
  format: CitationFormat,
): string {
  const year = item.publishedAt?.slice(0, 4) || 'n.d.'
  const authors = item.authors.length > 0 ? item.authors : ['Unknown Author']
  const journal = item.journal || 'Online Source'
  const doi = item.identifiers.doi

  if (format === 'gbt7714') {
    const authorText = authors.length > 3
      ? `${authors.slice(0, 3).join(', ')}, 等`
      : authors.join(', ')
    const doiPart = doi ? `. DOI: ${doi}.` : '.'
    return `${authorText}. ${item.title}[J]. ${journal}, ${year}${doiPart}`
  }

  if (format === 'vancouver') {
    const authorText = authors.length > 6
      ? `${authors.slice(0, 6).join(', ')}, et al`
      : authors.join(', ')
    const doiPart = doi ? ` doi:${doi}.` : ''
    const pmidPart = item.identifiers.pmid ? ` PMID: ${item.identifiers.pmid}.` : ''
    return `${authorText}. ${item.title}. ${journal}. ${year}.${doiPart}${pmidPart}`
  }

  const firstAuthor = (authors[0] ?? 'ref').replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'ref'
  const citeKey = `${firstAuthor}${year}${item.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6)}`
  const lines = [
    `@article{${citeKey},`,
    `  title = {${item.title}},`,
    `  author = {${authors.join(' and ')}},`,
    `  journal = {${journal}},`,
    `  year = {${year}},`,
  ]
  if (doi) lines.push(`  doi = {${doi}},`)
  if (item.url) lines.push(`  url = {${item.url}},`)
  lines.push('}')
  return lines.join('\n')
}
