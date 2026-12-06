import type { LlmWikiPage, LlmWikiSearchHit } from '@clinmesh/contracts/research'

/**
 * Tokenizes English/ASCII terms and CJK 2-3 character n-grams for deterministic
 * bilingual BM25 ranking without requiring FTS5 shadow tables in operational SQLite.
 */
export function tokenizeWikiQuery(raw: string): string[] {
  const trimmed = raw.trim().toLowerCase().normalize('NFKC')
  if (trimmed.length === 0) return []
  const runs = trimmed.match(/\p{Script=Han}+|[a-z0-9]+(?:[-_.][a-z0-9]+)*/gu) ?? []
  const tokens: string[] = []
  for (const run of runs) {
    if (/^\p{Script=Han}+$/u.test(run)) {
      tokens.push(run)
      if (run.length >= 2) {
        for (let i = 0; i <= run.length - 2; i += 1) {
          tokens.push(run.slice(i, i + 2))
        }
      }
      if (run.length >= 3) {
        for (let i = 0; i <= run.length - 3; i += 1) {
          tokens.push(run.slice(i, i + 3))
        }
      }
    } else if (run.length >= 2) {
      tokens.push(run)
    }
  }
  return [...new Set(tokens)].slice(0, 64)
}

export function buildWikiSearchText(input: {
  readonly title: string
  readonly summary: string
  readonly tags: readonly string[]
  readonly markdownBody: string
}): string {
  return [input.title, input.summary, input.tags.join(' '), input.markdownBody]
    .join('\n')
    .toLowerCase()
    .normalize('NFKC')
}

export function slugifyWikiTitle(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96)
  if (ascii.length >= 2) return ascii
  // Deterministic non-empty fallback for CJK-only titles
  let hash = 2166136261
  for (const ch of raw.trim()) {
    hash ^= ch.codePointAt(0) ?? 0
    hash = Math.imul(hash, 16777619)
  }
  return `wiki-${(hash >>> 0).toString(36)}`
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0
  let count = 0
  let pos = 0
  while (true) {
    const idx = haystack.indexOf(needle, pos)
    if (idx === -1) break
    count += 1
    pos = idx + needle.length
  }
  return count
}

function extractSnippet(page: LlmWikiPage, terms: readonly string[]): string {
  const source = `${page.summary ? `${page.summary}\n` : ''}${page.markdownBody}`.trim()
  if (source.length === 0) return page.title
  const lower = source.toLowerCase()
  let bestIdx = -1
  for (const term of terms) {
    const idx = lower.indexOf(term)
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx
    }
  }
  if (bestIdx === -1) return source.slice(0, 180)
  const start = Math.max(0, bestIdx - 48)
  const end = Math.min(source.length, bestIdx + 140)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < source.length ? '…' : ''
  return `${prefix}${source.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`
}

/**
 * Ranks LLM Wiki pages using BM25-inspired weighted term frequency and IDF across
 * title (3.0x), tags (2.5x), summary (2.0x), and markdown body (1.0x).
 */
export function rankWikiPages(
  pages: readonly LlmWikiPage[],
  query: string,
): LlmWikiSearchHit[] {
  const terms = tokenizeWikiQuery(query)
  if (terms.length === 0) {
    return pages.map(page => ({
      page,
      score: 1,
      snippet: (page.summary || page.markdownBody || page.title).slice(0, 180),
    }))
  }

  const totalDocs = Math.max(pages.length, 1)
  const docBodies = pages.map(page => ({
    page,
    title: page.title.toLowerCase().normalize('NFKC'),
    tags: page.tags.join(' ').toLowerCase().normalize('NFKC'),
    summary: page.summary.toLowerCase().normalize('NFKC'),
    body: page.markdownBody.toLowerCase().normalize('NFKC'),
  }))

  const docFreq = new Map<string, number>()
  for (const term of terms) {
    let df = 0
    for (const doc of docBodies) {
      if (
        doc.title.includes(term)
        || doc.tags.includes(term)
        || doc.summary.includes(term)
        || doc.body.includes(term)
      ) {
        df += 1
      }
    }
    docFreq.set(term, df)
  }

  const avgBodyLen =
    docBodies.reduce((sum, doc) => sum + Math.max(doc.body.length, 1), 0) / totalDocs
  const k1 = 1.2
  const b = 0.75

  const hits: LlmWikiSearchHit[] = []
  for (const doc of docBodies) {
    let score = 0
    const lenNorm = 1 - b + b * (Math.max(doc.body.length, 1) / Math.max(avgBodyLen, 1))
    for (const term of terms) {
      const df = docFreq.get(term) ?? 0
      if (df === 0) continue
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5))
      const tf =
        countOccurrences(doc.title, term) * 3.0
        + countOccurrences(doc.tags, term) * 2.5
        + countOccurrences(doc.summary, term) * 2.0
        + countOccurrences(doc.body, term) * 1.0
      if (tf > 0) {
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * lenNorm))
      }
    }
    if (score > 0) {
      hits.push({
        page: doc.page,
        score: Number(score.toFixed(4)),
        snippet: extractSnippet(doc.page, terms),
      })
    }
  }

  return hits.toSorted(
    (left, right) => right.score - left.score || right.page.updatedAt.localeCompare(left.page.updatedAt),
  )
}
