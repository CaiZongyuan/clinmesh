import { normalizeDoi } from './fusion.ts'

export interface ParsedFeedEntry {
  readonly id: string
  readonly title: string
  readonly link?: string | undefined
  readonly summary: string
  readonly authors: readonly string[]
  readonly publishedAt?: string | undefined
  readonly doi?: string | undefined
  readonly categories: readonly string[]
}

export interface ParsedFeedDocument {
  readonly format: 'rss' | 'atom' | 'json-feed'
  readonly title: string
  readonly link?: string | undefined
  readonly entries: readonly ParsedFeedEntry[]
}

const MAX_FEED_BYTES = 5 * 1024 * 1024

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export function decodeXmlEntities(raw: string): string {
  return raw.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos|nbsp));/g,
    (_, dec?: string, hex?: string, named?: string) => {
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10)
        return cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : ''
      }
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16)
        return cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : ''
      }
      return named ? (NAMED_ENTITIES[named] ?? '') : ''
    },
  )
}

function unwrapCdata(raw: string): string {
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
}

function stripTags(raw: string): string {
  return decodeXmlEntities(unwrapCdata(raw).replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function extractFirstTag(xml: string, tagPattern: string): string | undefined {
  const re = new RegExp(`<(${tagPattern})(?:\\s[^>]*)?>([\\s\\S]*?)<\\/\\1>`, 'i')
  const match = re.exec(xml)
  if (!match?.[2]) return undefined
  const text = stripTags(match[2])
  return text.length > 0 ? text : undefined
}

function extractAllTags(xml: string, tagPattern: string): string[] {
  const re = new RegExp(`<(${tagPattern})(?:\\s[^>]*)?>([\\s\\S]*?)<\\/\\1>`, 'gi')
  const out: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    if (match[2]) {
      const text = stripTags(match[2])
      if (text.length > 0) out.push(text)
    }
  }
  return out
}

function extractBlocks(xml: string, tagName: string): string[] {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tagName}>`, 'gi')
  const out: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    if (match[0]) out.push(match[0])
  }
  return out
}

function normalizeDateString(raw?: string): string | undefined {
  if (!raw) return undefined
  const parsed = Date.parse(raw)
  if (Number.isNaN(parsed)) return raw.slice(0, 32)
  return new Date(parsed).toISOString().slice(0, 10)
}

function extractDoiFromText(text: string): string | undefined {
  const match = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)\b/.exec(text)
  return match?.[1] ? normalizeDoi(match[1]) : undefined
}

function parseJsonFeed(text: string): ParsedFeedDocument {
  const parsed = JSON.parse(text) as {
    title?: unknown
    home_page_url?: unknown
    items?: unknown
  }
  const items = Array.isArray(parsed.items) ? parsed.items : []
  const entries: ParsedFeedEntry[] = []

  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object') continue
    const rec = rawItem as Record<string, unknown>
    const title = typeof rec.title === 'string' && rec.title.trim().length > 0
      ? rec.title.trim()
      : (typeof rec.summary === 'string' ? rec.summary.trim().slice(0, 140) : '')
    if (!title) continue

    const link = typeof rec.url === 'string' ? rec.url.trim() : undefined
    const id = typeof rec.id === 'string' && rec.id.trim().length > 0
      ? rec.id.trim()
      : (link ?? title)
    const rawSummary = typeof rec.summary === 'string'
      ? rec.summary
      : (typeof rec.content_text === 'string'
          ? rec.content_text
          : (typeof rec.content_html === 'string' ? stripTags(rec.content_html) : ''))
    const authors: string[] = []
    if (Array.isArray(rec.authors)) {
      for (const a of rec.authors) {
        if (a && typeof a === 'object' && typeof (a as Record<string, unknown>).name === 'string') {
          authors.push(((a as Record<string, unknown>).name as string).trim())
        }
      }
    }
    const publishedAt = normalizeDateString(
      typeof rec.date_published === 'string'
        ? rec.date_published
        : (typeof rec.date_modified === 'string' ? rec.date_modified : undefined),
    )
    const categories = Array.isArray(rec.tags)
      ? rec.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : []
    const doi = extractDoiFromText(`${id} ${link ?? ''} ${rawSummary}`)
    entries.push({
      id,
      title,
      ...(link ? { link } : {}),
      summary: rawSummary.trim().slice(0, 4_000),
      authors,
      ...(publishedAt ? { publishedAt } : {}),
      ...(doi ? { doi } : {}),
      categories,
    })
  }

  return {
    format: 'json-feed',
    title: typeof parsed.title === 'string' && parsed.title.trim().length > 0 ? parsed.title.trim() : 'JSON Feed',
    ...(typeof parsed.home_page_url === 'string' ? { link: parsed.home_page_url.trim() } : {}),
    entries,
  }
}

function parseAtomFeed(xml: string): ParsedFeedDocument {
  const entryBlocks = extractBlocks(xml, 'entry')
  const headerXml = xml.replace(/<entry[\s\S]*$/i, '')
  const feedTitle = extractFirstTag(headerXml, 'title') ?? 'Atom Feed'
  const linkMatch = /<link\b[^>]*href=["']([^"']+)["'][^>]*>/i.exec(headerXml)
  const feedLink = linkMatch?.[1] ? decodeXmlEntities(linkMatch[1].trim()) : undefined

  const entries: ParsedFeedEntry[] = []
  for (const block of entryBlocks) {
    const title = extractFirstTag(block, 'title')
    if (!title) continue

    const altLink = /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*>/i.exec(block)
      ?? /<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["'][^>]*>/i.exec(block)
      ?? /<link\b[^>]*href=["']([^"']+)["'][^>]*>/i.exec(block)
    const link = altLink?.[1] ? decodeXmlEntities(altLink[1].trim()) : undefined
    const id = extractFirstTag(block, 'id') ?? link ?? title
    const summary = extractFirstTag(block, 'summary') ?? extractFirstTag(block, 'content') ?? ''
    const authorBlocks = extractBlocks(block, 'author')
    const authors = authorBlocks
      .map(ab => extractFirstTag(ab, 'name'))
      .filter((a): a is string => Boolean(a))
    const publishedAt = normalizeDateString(
      extractFirstTag(block, 'published') ?? extractFirstTag(block, 'updated'),
    )
    const prismDoi = extractFirstTag(block, 'prism:doi') ?? extractFirstTag(block, 'dc:identifier')
    const doi = normalizeDoi(prismDoi) ?? extractDoiFromText(`${id} ${link ?? ''} ${summary}`)

    const categories: string[] = []
    const catRe = /<category\b[^>]*term=["']([^"']+)["'][^>]*>/gi
    let cm: RegExpExecArray | null
    while ((cm = catRe.exec(block)) !== null) {
      if (cm[1]) categories.push(decodeXmlEntities(cm[1].trim()))
    }

    entries.push({
      id,
      title,
      ...(link ? { link } : {}),
      summary: summary.slice(0, 4_000),
      authors,
      ...(publishedAt ? { publishedAt } : {}),
      ...(doi ? { doi } : {}),
      categories,
    })
  }

  return {
    format: 'atom',
    title: feedTitle,
    ...(feedLink ? { link: feedLink } : {}),
    entries,
  }
}

function parseRssFeed(xml: string): ParsedFeedDocument {
  const itemBlocks = extractBlocks(xml, 'item')
  const headerXml = xml.replace(/<item[\s\S]*$/i, '')
  const feedTitle = extractFirstTag(headerXml, 'title') ?? 'RSS Feed'
  const feedLink = extractFirstTag(headerXml, 'link')

  const entries: ParsedFeedEntry[] = []
  for (const block of itemBlocks) {
    const title = extractFirstTag(block, 'title')
    if (!title) continue
    const link = extractFirstTag(block, 'link')
    const id = extractFirstTag(block, 'guid') ?? link ?? title
    const summary = extractFirstTag(block, 'description') ?? extractFirstTag(block, 'content:encoded') ?? ''
    const authors = [
      ...extractAllTags(block, 'dc:creator'),
      ...extractAllTags(block, 'author'),
    ]
    const publishedAt = normalizeDateString(
      extractFirstTag(block, 'pubDate')
      ?? extractFirstTag(block, 'dc:date')
      ?? extractFirstTag(block, 'prism:publicationDate'),
    )
    const prismDoi = extractFirstTag(block, 'prism:doi') ?? extractFirstTag(block, 'dc:identifier')
    const doi = normalizeDoi(prismDoi) ?? extractDoiFromText(`${id} ${link ?? ''} ${summary}`)
    const categories = extractAllTags(block, 'category')

    entries.push({
      id,
      title,
      ...(link ? { link } : {}),
      summary: summary.slice(0, 4_000),
      authors: [...new Set(authors)],
      ...(publishedAt ? { publishedAt } : {}),
      ...(doi ? { doi } : {}),
      categories,
    })
  }

  return {
    format: 'rss',
    title: feedTitle,
    ...(feedLink ? { link: feedLink } : {}),
    entries,
  }
}

/**
 * Parses RSS 2.0, Atom 1.0, and JSON Feed 1.1 with academic namespace extraction
 * (`prism:doi`, `dc:creator`, `dc:date`, `dc:identifier`) and XXE/size protection.
 */
export function parseFeedDocument(rawText: string): ParsedFeedDocument {
  if (Buffer.byteLength(rawText, 'utf8') > MAX_FEED_BYTES) {
    throw new Error('Feed document exceeds maximum allowed size (5 MiB).')
  }
  const trimmed = rawText.trim()
  if (trimmed.length === 0) {
    throw new Error('Feed document is empty.')
  }
  if (/<!ENTITY\b/i.test(trimmed)) {
    throw new Error('XML entity declarations are forbidden for security.')
  }
  if (trimmed.startsWith('{')) {
    return parseJsonFeed(trimmed)
  }
  if (/<feed[\s>]/i.test(trimmed)) {
    return parseAtomFeed(trimmed)
  }
  if (/<(?:rss|rdf:RDF)[\s>]/i.test(trimmed) || /<channel[\s>]/i.test(trimmed)) {
    return parseRssFeed(trimmed)
  }
  throw new Error('Unsupported feed format (expected RSS 2.0, Atom 1.0, or JSON Feed 1.1).')
}
