import type {
  AcademicApiSourceKind,
  ExternalPaperCandidate,
  ResearchSourceConfig,
} from '@clinmesh/contracts/research'
import type { ResearchSecretsPort } from '../../ports.ts'

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

export type ConnectorPaperCandidate = Omit<ExternalPaperCandidate, 'alreadySaved' | 'savedPaperId'>

export interface ConnectorSearchContext {
  readonly query: string
  readonly limit: number
  readonly config: ResearchSourceConfig
  readonly secrets: ResearchSecretsPort
  readonly fetchImpl: FetchLike
  readonly preferredJournals?: readonly string[] | undefined
  readonly meshTerms?: readonly string[] | undefined
  readonly minIntervalMs?: number | undefined
}

export interface ConnectorSearchOutcome {
  readonly source: AcademicApiSourceKind
  readonly status: 'ok' | 'skipped' | 'error'
  readonly papers: readonly ConnectorPaperCandidate[]
  readonly message?: string | undefined
}

export interface LiteratureConnector {
  readonly sourceKind: AcademicApiSourceKind
  search(context: ConnectorSearchContext): Promise<ConnectorSearchOutcome>
}

const NAMED_XML_ENTITIES: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
}

function safeFromCodePoint(cp: number): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10FFFF) return ''
  // Ignore UTF-16 surrogate halves which are invalid Unicode scalar values in XML
  if (cp >= 0xD800 && cp <= 0xDFFF) return ''
  return String.fromCodePoint(cp)
}

export function decodeXmlEntities(input: string): string {
  return input.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(lt|gt|amp|quot|apos));/g,
    (_, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (dec !== undefined) {
        return safeFromCodePoint(Number.parseInt(dec, 10))
      }
      if (hex !== undefined) {
        return safeFromCodePoint(Number.parseInt(hex, 16))
      }
      if (named !== undefined) {
        return NAMED_XML_ENTITIES[named] ?? ''
      }
      return ''
    },
  )
}

export function stripXmlTags(input: string): string {
  return decodeXmlEntities(input.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

export function extractTagText(xml: string, tagName: string): string | null {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i')
  const match = re.exec(xml)
  if (!match?.[1]) return null
  const text = stripXmlTags(match[1])
  return text.length > 0 ? text : null
}

export function extractAllTagBlocks(xml: string, tagName: string): string[] {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'gi')
  const blocks: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    if (match[0]) blocks.push(match[0])
  }
  return blocks
}

export class PoliteRateLimiter {
  #lastRequestAt = 0
  #queue: Promise<void> = Promise.resolve()

  async wait(minIntervalMs: number): Promise<void> {
    if (minIntervalMs <= 0) return
    const turn = this.#queue.then(async () => {
      const now = Date.now()
      const elapsed = now - this.#lastRequestAt
      if (elapsed < minIntervalMs) {
        await new Promise<void>(resolve => setTimeout(resolve, minIntervalMs - elapsed))
      }
      this.#lastRequestAt = Date.now()
    })
    this.#queue = turn.catch(() => undefined)
    await turn
  }
}
