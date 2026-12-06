import type {
  ExternalPaperCandidate,
  ResearchPaper,
  ResearchPaperSection,
  ResearchRetractionStatus,
} from '@clinmesh/contracts/research'

export type PaperIdentityInput = Pick<
  ExternalPaperCandidate,
  'pmid' | 'doi' | 'pmcid' | 'arxivId' | 'nctId' | 'url' | 'title'
>

export function normalizePmid(value: string | null | undefined): string | null {
  if (!value) return null
  const digits = value.trim().replace(/^pmid:\s*/i, '').replace(/\D+/g, '')
  return digits.length > 0 ? digits : null
}

export function normalizeDoi(value: string | null | undefined): string | null {
  if (!value) return null
  const cleaned = value
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim()
    .toLowerCase()
  return cleaned.length > 0 && cleaned.includes('/') ? cleaned : null
}

export function normalizePmcid(value: string | null | undefined): string | null {
  if (!value) return null
  const cleaned = value.trim().replace(/^pmcid:\s*/i, '').toUpperCase()
  if (/^PMC\d+$/.test(cleaned)) return cleaned
  if (/^\d+$/.test(cleaned)) return `PMC${cleaned}`
  return null
}

export function normalizeArxivId(value: string | null | undefined): string | null {
  if (!value) return null
  const cleaned = value
    .trim()
    .replace(/^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i, '')
    .replace(/^arxiv:\s*/i, '')
    .replace(/\.pdf$/i, '')
    .trim()
  return cleaned.length > 0 ? cleaned : null
}

export function stripArxivVersion(arxivId: string | null | undefined): string | null {
  const normalized = normalizeArxivId(arxivId)
  if (!normalized) return null
  return normalized.replace(/v\d+$/i, '')
}

export function normalizeNctId(value: string | null | undefined): string | null {
  if (!value) return null
  const match = /NCT\d{6,10}/i.exec(value.trim())
  return match ? match[0].toUpperCase() : null
}

export function normalizeTitleSlug(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, 160)
}

export function computePaperCanonicalKey(input: PaperIdentityInput): string {
  const doi = normalizeDoi(input.doi)
  if (doi) return `doi:${doi}`
  const pmid = normalizePmid(input.pmid)
  if (pmid) return `pmid:${pmid}`
  const pmcid = normalizePmcid(input.pmcid)
  if (pmcid) return `pmcid:${pmcid}`
  const arxivBase = stripArxivVersion(input.arxivId)
  if (arxivBase) return `arxiv:${arxivBase.toLowerCase()}`
  const nct = normalizeNctId(input.nctId)
  if (nct) return `nct:${nct}`
  if (input.url) {
    try {
      const parsed = new URL(input.url)
      return `url:${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`
    } catch {
      // fall through to title hash
    }
  }
  return `title:${normalizeTitleSlug(input.title)}`
}

const RETRACTION_SEVERITY: Readonly<Record<ResearchRetractionStatus, number>> = {
  active: 0,
  corrected: 1,
  retracted: 2,
}

export function resolveRetractionStatus(
  existing: ResearchRetractionStatus,
  incoming: ResearchRetractionStatus,
): ResearchRetractionStatus {
  return RETRACTION_SEVERITY[incoming] >= RETRACTION_SEVERITY[existing] ? incoming : existing
}

function mergeSections(
  existing: readonly ResearchPaperSection[],
  incoming: readonly ResearchPaperSection[],
): ResearchPaperSection[] {
  if (incoming.length === 0) return [...existing]
  if (existing.length === 0) return [...incoming]
  const byLocator = new Map<string, ResearchPaperSection>()
  for (const section of existing) byLocator.set(section.locator, section)
  for (const section of incoming) {
    const prev = byLocator.get(section.locator)
    if (!prev || section.text.length > prev.text.length) {
      byLocator.set(section.locator, section)
    }
  }
  return [...byLocator.values()].slice(0, 64)
}

export interface MergedPaperPatch {
  readonly changed: boolean
  readonly pmid: string | null
  readonly doi: string | null
  readonly pmcid: string | null
  readonly arxivId: string | null
  readonly nctId: string | null
  readonly title: string
  readonly abstract: string
  readonly authors: string[]
  readonly journal: string | null
  readonly publishedDate: string | null
  readonly url: string | null
  readonly versionLabel: string | null
  readonly isPreprint: boolean
  readonly retractionStatus: ResearchRetractionStatus
  readonly citationCount: number | null
  readonly fullTextLicense: string | null
  readonly fullTextAvailable: boolean
  readonly fullTextSections: ResearchPaperSection[]
}

/**
 * Merges incoming connector metadata into an existing canonical paper record:
 * - Preserves existing reading status & feedback notes (never overwritten by sync)
 * - Upgrades preprint -> peer-reviewed published record when journal/PMID arrives
 * - Escalates retraction status (`active -> corrected -> retracted`), never silently clears retraction
 * - Enriches abstract, OA JATS XML sections, license, and citation counts
 */
export function mergePaperMetadata(
  existing: ResearchPaper,
  incoming: Omit<ExternalPaperCandidate, 'alreadySaved' | 'savedPaperId'>,
): MergedPaperPatch {
  const pmid = existing.pmid ?? normalizePmid(incoming.pmid)
  const doi = existing.doi ?? normalizeDoi(incoming.doi)
  const pmcid = existing.pmcid ?? normalizePmcid(incoming.pmcid)
  const arxivId = normalizeArxivId(incoming.arxivId) ?? existing.arxivId ?? null
  const nctId = existing.nctId ?? normalizeNctId(incoming.nctId)

  const title = incoming.title.trim().length > existing.title.length && !incoming.isPreprint
    ? incoming.title.trim()
    : existing.title
  const abstract = incoming.abstract.trim().length > existing.abstract.trim().length
    ? incoming.abstract.trim()
    : existing.abstract
  const authors = incoming.authors.length > existing.authors.length
    ? [...incoming.authors]
    : [...existing.authors]

  const isPreprint = existing.isPreprint && incoming.isPreprint
  const journal = (!incoming.isPreprint && incoming.journal)
    ? incoming.journal
    : (existing.journal ?? incoming.journal ?? null)
  const publishedDate = (!incoming.isPreprint && incoming.publishedDate)
    ? incoming.publishedDate
    : (existing.publishedDate ?? incoming.publishedDate ?? null)
  const url = existing.url ?? incoming.url ?? null

  let versionLabel = existing.versionLabel ?? null
  if (existing.isPreprint && !incoming.isPreprint) {
    versionLabel = incoming.versionLabel ?? 'published'
  } else if (incoming.versionLabel && incoming.versionLabel !== existing.versionLabel) {
    versionLabel = incoming.versionLabel
  }

  const retractionStatus = resolveRetractionStatus(existing.retractionStatus, incoming.retractionStatus)
  const citationCount = incoming.citationCount !== undefined && incoming.citationCount !== null
    ? Math.max(existing.citationCount ?? 0, incoming.citationCount)
    : (existing.citationCount ?? null)
  const fullTextLicense = existing.fullTextLicense ?? incoming.fullTextLicense ?? null
  const fullTextSections = mergeSections(existing.fullTextSections, incoming.fullTextSections ?? [])
  const fullTextAvailable = existing.fullTextAvailable || incoming.fullTextAvailable || fullTextSections.length > 0

  const changed =
    pmid !== (existing.pmid ?? null)
    || doi !== (existing.doi ?? null)
    || pmcid !== (existing.pmcid ?? null)
    || arxivId !== (existing.arxivId ?? null)
    || nctId !== (existing.nctId ?? null)
    || title !== existing.title
    || abstract !== existing.abstract
    || authors.length !== existing.authors.length
    || journal !== (existing.journal ?? null)
    || publishedDate !== (existing.publishedDate ?? null)
    || url !== (existing.url ?? null)
    || versionLabel !== (existing.versionLabel ?? null)
    || isPreprint !== existing.isPreprint
    || retractionStatus !== existing.retractionStatus
    || citationCount !== (existing.citationCount ?? null)
    || fullTextLicense !== (existing.fullTextLicense ?? null)
    || fullTextAvailable !== existing.fullTextAvailable
    || fullTextSections.length !== existing.fullTextSections.length

  return {
    changed,
    pmid,
    doi,
    pmcid,
    arxivId,
    nctId,
    title,
    abstract,
    authors,
    journal,
    publishedDate,
    url,
    versionLabel,
    isPreprint,
    retractionStatus,
    citationCount,
    fullTextLicense,
    fullTextAvailable,
    fullTextSections,
  }
}

type DedupCandidate = Omit<ExternalPaperCandidate, 'alreadySaved' | 'savedPaperId'>

function mergeCandidatePair(existing: DedupCandidate, incoming: DedupCandidate): DedupCandidate {
  const mergedSections = mergeSections(existing.fullTextSections ?? [], incoming.fullTextSections ?? [])
  return {
    ...existing,
    pmid: existing.pmid ?? incoming.pmid ?? null,
    doi: existing.doi ?? incoming.doi ?? null,
    pmcid: existing.pmcid ?? incoming.pmcid ?? null,
    arxivId: incoming.arxivId ?? existing.arxivId ?? null,
    nctId: existing.nctId ?? incoming.nctId ?? null,
    title: incoming.title.trim().length > existing.title.length && !incoming.isPreprint
      ? incoming.title.trim()
      : existing.title,
    abstract: incoming.abstract.length > existing.abstract.length ? incoming.abstract : existing.abstract,
    authors: incoming.authors.length > existing.authors.length ? incoming.authors : existing.authors,
    journal: (!incoming.isPreprint && incoming.journal)
      ? incoming.journal
      : (existing.journal ?? incoming.journal ?? null),
    publishedDate: (!incoming.isPreprint && incoming.publishedDate)
      ? incoming.publishedDate
      : (existing.publishedDate ?? incoming.publishedDate ?? null),
    url: existing.url ?? incoming.url ?? null,
    isPreprint: existing.isPreprint && incoming.isPreprint,
    versionLabel: (!incoming.isPreprint && existing.isPreprint)
      ? (incoming.versionLabel ?? 'published')
      : (existing.versionLabel ?? incoming.versionLabel ?? null),
    retractionStatus: resolveRetractionStatus(existing.retractionStatus, incoming.retractionStatus),
    citationCount: incoming.citationCount !== undefined && incoming.citationCount !== null
      ? Math.max(existing.citationCount ?? 0, incoming.citationCount)
      : (existing.citationCount ?? null),
    fullTextLicense: existing.fullTextLicense ?? incoming.fullTextLicense ?? null,
    fullTextAvailable: existing.fullTextAvailable || incoming.fullTextAvailable || mergedSections.length > 0,
    fullTextSections: mergedSections,
  }
}

export function deduplicateExternalCandidates(
  candidates: readonly DedupCandidate[],
): DedupCandidate[] {
  const byKey = new Map<string, DedupCandidate>()
  const pmidIndex = new Map<string, string>()
  const doiIndex = new Map<string, string>()
  const pmcidIndex = new Map<string, string>()
  const arxivIndex = new Map<string, string>()
  const nctIndex = new Map<string, string>()

  const registerIdentifiers = (candidate: DedupCandidate, key: string): void => {
    if (candidate.doi) doiIndex.set(candidate.doi, key)
    if (candidate.pmid) pmidIndex.set(candidate.pmid, key)
    if (candidate.pmcid) pmcidIndex.set(candidate.pmcid, key)
    const arxivBase = stripArxivVersion(candidate.arxivId)?.toLowerCase()
    if (arxivBase) arxivIndex.set(arxivBase, key)
    if (candidate.nctId) nctIndex.set(candidate.nctId, key)
  }

  const repointIndex = (index: Map<string, string>, fromKey: string, toKey: string): void => {
    for (const [id, mappedKey] of index.entries()) {
      if (mappedKey === fromKey) index.set(id, toKey)
    }
  }

  for (const raw of candidates) {
    const pmid = normalizePmid(raw.pmid)
    const doi = normalizeDoi(raw.doi)
    const pmcid = normalizePmcid(raw.pmcid)
    const arxivId = normalizeArxivId(raw.arxivId)
    const arxivBase = stripArxivVersion(arxivId)?.toLowerCase() ?? null
    const nctId = normalizeNctId(raw.nctId)

    const normalized: DedupCandidate = {
      ...raw,
      pmid,
      doi,
      pmcid,
      arxivId,
      nctId,
      fullTextSections: raw.fullTextSections ?? [],
    }
    const canonicalKey = computePaperCanonicalKey(normalized)

    const matchedKeySet = new Set<string>()
    const lookupKeys = [
      doi ? doiIndex.get(doi) : undefined,
      pmid ? pmidIndex.get(pmid) : undefined,
      pmcid ? pmcidIndex.get(pmcid) : undefined,
      arxivBase ? arxivIndex.get(arxivBase) : undefined,
      nctId ? nctIndex.get(nctId) : undefined,
      byKey.has(canonicalKey) ? canonicalKey : undefined,
    ]
    for (const k of lookupKeys) {
      if (k !== undefined && byKey.has(k)) {
        matchedKeySet.add(k)
      }
    }

    if (matchedKeySet.size === 0) {
      byKey.set(canonicalKey, normalized)
      registerIdentifiers(normalized, canonicalKey)
      continue
    }

    const matchedKeys = [...matchedKeySet]
    const primaryKey = matchedKeys[0]!
    let merged = byKey.get(primaryKey)!

    // Transitive link closure: merge any other previously distinct buckets linked by this candidate
    for (const secondaryKey of matchedKeys.slice(1)) {
      const secondary = byKey.get(secondaryKey)
      if (!secondary) continue
      merged = mergeCandidatePair(merged, secondary)
      byKey.delete(secondaryKey)
      repointIndex(doiIndex, secondaryKey, primaryKey)
      repointIndex(pmidIndex, secondaryKey, primaryKey)
      repointIndex(pmcidIndex, secondaryKey, primaryKey)
      repointIndex(arxivIndex, secondaryKey, primaryKey)
      repointIndex(nctIndex, secondaryKey, primaryKey)
    }

    merged = mergeCandidatePair(merged, normalized)
    byKey.set(primaryKey, merged)
    registerIdentifiers(merged, primaryKey)
  }

  return [...byKey.values()]
}
