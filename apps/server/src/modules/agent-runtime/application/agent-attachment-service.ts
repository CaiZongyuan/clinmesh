import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import {
  AGENT_ATTACHMENT_IMAGE_MIME_TYPES,
  AGENT_ATTACHMENT_LIMITS,
  type AgentAttachment,
  type AgentAttachmentKind,
  type AgentContentBlock,
} from '@clinmesh/contracts/agent-sessions'
import type { ImageContent } from '@earendil-works/pi-ai'
import { fitImage } from '@earendil-works/pi-durable/images/fit'
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node'
import { parse as parseCsvSync } from 'csv-parse/sync'
import { AgentSessionError } from '../ports.ts'

const SAFE_ATTACHMENT_ID_RE = /^att-[a-f0-9-]{8,64}$/
const MAX_CONCURRENT_IMAGE_FITS = 2
const MAX_PDF_PAGES_TO_EXTRACT = 40
const MAX_CSV_PREVIEW_ROWS = 40
const MAX_CSV_PREVIEW_COLS = 24
const IMAGE_FIT_LIMITS = {
  maxWidth: 1_600,
  maxHeight: 1_600,
  maxBytes: 3_500_000,
} as const

const SUPPORTED_IMAGE_MIMES = new Set<string>(AGENT_ATTACHMENT_IMAGE_MIME_TYPES)

const TABLE_EXTENSIONS = new Set(['.csv', '.tsv'])
const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.jsonl',
  '.xml',
  '.yaml',
  '.yml',
  '.hl7',
  '.fhir',
  '.log',
  '.sql',
  '.py',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.html',
  '.css',
])

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.hl7': 'text/plain',
  '.fhir': 'application/fhir+json',
  '.log': 'text/plain',
  '.sql': 'application/sql',
  '.py': 'text/x-python',
  '.ts': 'text/typescript',
  '.tsx': 'text/tsx',
  '.js': 'text/javascript',
  '.jsx': 'text/jsx',
  '.html': 'text/html',
  '.css': 'text/css',
}

export interface StoredAttachmentRecord {
  readonly attachmentId: string
  readonly workspaceId: string
  readonly actorId: string
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly kind: AgentAttachmentKind
  readonly sha256: string
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly pageCount?: number | undefined
  readonly rowCount?: number | undefined
  readonly columnCount?: number | undefined
  readonly extractedText?: string | undefined
  readonly extractedChars?: number | undefined
  readonly truncated?: boolean | undefined
  readonly previewSnippet?: string | undefined
  readonly createdAt: string
}

export interface PreparedAttachmentForTurn {
  readonly record: StoredAttachmentRecord
  readonly promptBlock: string
  readonly imageContent?: ImageContent | undefined
  readonly imageNotes: readonly string[]
}

export interface AgentAttachmentServiceOptions {
  readonly storageDir?: string | undefined
}

type PhotonProcessor = Awaited<ReturnType<typeof createNodePhotonImages>>

function sanitizeAttachmentFileName(rawName: string): string {
  const base = rawName.split(/[\\/]/).at(-1) ?? ''
  const cleaned = base
    .replaceAll(/[\p{Cc}<>"|?*]/gu, '')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, 180)
  return cleaned.length > 0 ? cleaned : 'attachment'
}

/**
 * Sniffs actual binary magic bytes for supported raster images and PDF.
 * Explicitly rejects SVG (`image/svg+xml`) and mismatched spoofed types.
 */
export function sniffBinaryMagicMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
    && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    return 'image/jpeg'
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp'
  }
  if (bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif'
  }
  if (bytes.length >= 5
    && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2D) {
    return 'application/pdf'
  }
  return null
}

function hasBinaryNulBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 8_192)
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0x00) return true
  }
  return false
}

function readImageDimensions(bytes: Uint8Array, mimeType: string): { width?: number; height?: number } {
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (mimeType === 'image/png' && bytes.length >= 24) {
      const width = view.getUint32(16, false)
      const height = view.getUint32(20, false)
      if (width > 0 && height > 0) return { width, height }
    }
    if (mimeType === 'image/gif' && bytes.length >= 10) {
      const width = view.getUint16(6, true)
      const height = view.getUint16(8, true)
      if (width > 0 && height > 0) return { width, height }
    }
    if (mimeType === 'image/jpeg' && bytes.length >= 4) {
      let offset = 2
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xFF) break
        const marker = bytes[offset + 1]!
        offset += 2
        if (marker === 0xD8 || marker === 0xD9) continue
        const segLen = view.getUint16(offset, false)
        if (segLen < 2 || offset + segLen > bytes.length) break
        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        if ((marker >= 0xC0 && marker <= 0xC3)
          || (marker >= 0xC5 && marker <= 0xC7)
          || (marker >= 0xC9 && marker <= 0xCB)
          || (marker >= 0xCD && marker <= 0xCF)) {
          const height = view.getUint16(offset + 3, false)
          const width = view.getUint16(offset + 5, false)
          if (width > 0 && height > 0) return { width, height }
          break
        }
        offset += segLen
      }
    }
    if (mimeType === 'image/webp' && bytes.length >= 30) {
      const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!)
      if (chunk === 'VP8X' && bytes.length >= 30) {
        const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
        const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
        if (width > 0 && height > 0) return { width, height }
      } else if (chunk === 'VP8 ' && bytes.length >= 30) {
        const width = view.getUint16(26, true) & 0x3FFF
        const height = view.getUint16(28, true) & 0x3FFF
        if (width > 0 && height > 0) return { width, height }
      } else if (chunk === 'VP8L' && bytes.length >= 25) {
        const bits = view.getUint32(21, true)
        const width = (bits & 0x3FFF) + 1
        const height = ((bits >> 14) & 0x3FFF) + 1
        if (width > 0 && height > 0) return { width, height }
      }
    }
  } catch {
    // Dimensions are optional metadata; ignore malformed headers.
  }
  return {}
}

async function extractPdfText(bytes: Uint8Array): Promise<{
  text: string
  pageCount: number
  truncated: boolean
}> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  })
  const doc = await loadingTask.promise
  try {
    const totalPages = doc.numPages
    const maxPages = Math.min(totalPages, MAX_PDF_PAGES_TO_EXTRACT)
    const parts: string[] = []
    let charCount = 0
    let truncated = totalPages > maxPages

    for (let pageNo = 1; pageNo <= maxPages; pageNo += 1) {
      const page = await doc.getPage(pageNo)
      const content = await page.getTextContent()
      const lineText = content.items
        .map(item => ('str' in item && typeof item.str === 'string' ? item.str : ''))
        .join(' ')
        .replaceAll(/\s+/g, ' ')
        .trim()
      if (lineText.length > 0) {
        const block = `[Page ${pageNo}/${totalPages}]\n${lineText}`
        if (charCount + block.length > AGENT_ATTACHMENT_LIMITS.maxExtractedCharsPerFile) {
          const remaining = Math.max(0, AGENT_ATTACHMENT_LIMITS.maxExtractedCharsPerFile - charCount)
          if (remaining > 80) {
            parts.push(block.slice(0, remaining))
          }
          truncated = true
          break
        }
        parts.push(block)
        charCount += block.length
      }
    }

    return {
      text: parts.join('\n\n'),
      pageCount: totalPages,
      truncated,
    }
  } finally {
    await loadingTask.destroy().catch(() => undefined)
  }
}

function escapeMarkdownCell(raw: unknown): string {
  return String(raw ?? '')
    .replaceAll(/[\r\n]+/g, ' ')
    .replaceAll('|', '\\|')
    .trim()
    .slice(0, 120)
}

function extractDelimitedTableText(bytes: Uint8Array, isTsv: boolean): {
  text: string
  rowCount: number
  columnCount: number
  truncated: boolean
} {
  const rawUtf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  const records = parseCsvSync(rawUtf8, {
    delimiter: isTsv ? '\t' : ',',
    relax_column_count: true,
    skip_empty_lines: true,
    bom: true,
  }) as string[][]

  if (records.length === 0) {
    return { text: '(空表格)', rowCount: 0, columnCount: 0, truncated: false }
  }

  const headerRow = records[0] ?? []
  const dataRows = records.slice(1)
  const columnCount = headerRow.length
  const rowCount = dataRows.length
  const visibleCols = Math.min(columnCount, MAX_CSV_PREVIEW_COLS)
  const visibleRows = dataRows.slice(0, MAX_CSV_PREVIEW_ROWS)
  const truncated = rowCount > visibleRows.length || columnCount > visibleCols

  const headers = headerRow.slice(0, visibleCols).map((col, idx) => escapeMarkdownCell(col) || `col_${idx + 1}`)
  const lines: string[] = [
    `表格概览：共 ${rowCount} 行 × ${columnCount} 列（展示前 ${visibleRows.length} 行 × ${visibleCols} 列）`,
    `列名：${headerRow.map(c => escapeMarkdownCell(c)).join(', ')}`,
    '',
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...visibleRows.map(row => `| ${headers.map((_, idx) => escapeMarkdownCell(row[idx])).join(' | ')} |`),
  ]
  const joined = lines.join('\n')
  if (joined.length > AGENT_ATTACHMENT_LIMITS.maxExtractedCharsPerFile) {
    return {
      text: joined.slice(0, AGENT_ATTACHMENT_LIMITS.maxExtractedCharsPerFile),
      rowCount,
      columnCount,
      truncated: true,
    }
  }
  return { text: joined, rowCount, columnCount, truncated }
}

function extractPlainText(bytes: Uint8Array): { text: string; truncated: boolean } {
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  if (decoded.length <= AGENT_ATTACHMENT_LIMITS.maxExtractedCharsPerFile) {
    return { text: decoded, truncated: false }
  }
  return {
    text: decoded.slice(0, AGENT_ATTACHMENT_LIMITS.maxExtractedCharsPerFile),
    truncated: true,
  }
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function unescapeXmlAttr(value: string): string {
  return value
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&')
}

export function buildAttachmentPublicUrl(attachmentId: string): string {
  return `/api/agents/attachments/${encodeURIComponent(attachmentId)}`
}

export function toPublicAgentAttachment(record: StoredAttachmentRecord): AgentAttachment {
  return {
    attachmentId: record.attachmentId,
    name: record.name,
    mimeType: record.mimeType,
    sizeBytes: record.sizeBytes,
    kind: record.kind,
    url: buildAttachmentPublicUrl(record.attachmentId),
    ...(record.width === undefined ? {} : { width: record.width }),
    ...(record.height === undefined ? {} : { height: record.height }),
    ...(record.pageCount === undefined ? {} : { pageCount: record.pageCount }),
    ...(record.rowCount === undefined ? {} : { rowCount: record.rowCount }),
    ...(record.columnCount === undefined ? {} : { columnCount: record.columnCount }),
    ...(record.extractedChars === undefined ? {} : { extractedChars: record.extractedChars }),
    ...(record.truncated === undefined ? {} : { truncated: record.truncated }),
    ...(record.previewSnippet === undefined ? {} : { previewSnippet: record.previewSnippet }),
    sha256: record.sha256,
  }
}

export function formatAttachmentPromptBlock(
  record: StoredAttachmentRecord,
  options: {
    readonly bodyText: string
    readonly imageIndex?: number | undefined
  },
): string {
  const attrs: string[] = [
    `id="${escapeXmlAttr(record.attachmentId)}"`,
    `kind="${escapeXmlAttr(record.kind)}"`,
    `name="${escapeXmlAttr(record.name)}"`,
    `mime="${escapeXmlAttr(record.mimeType)}"`,
    `size="${record.sizeBytes}"`,
  ]
  if (record.width !== undefined) attrs.push(`width="${record.width}"`)
  if (record.height !== undefined) attrs.push(`height="${record.height}"`)
  if (record.pageCount !== undefined) attrs.push(`pages="${record.pageCount}"`)
  if (record.rowCount !== undefined) attrs.push(`rows="${record.rowCount}"`)
  if (record.columnCount !== undefined) attrs.push(`cols="${record.columnCount}"`)
  if (record.truncated === true) attrs.push('truncated="true"')
  if (options.imageIndex !== undefined) attrs.push(`imageIndex="${options.imageIndex}"`)

  return `<clinmesh-attachment ${attrs.join(' ')}>\n${options.bodyText}\n</clinmesh-attachment>`
}

const ATTACHMENT_BLOCK_RE = /<clinmesh-attachment\s+([^>]+)>([\s\S]*?)<\/clinmesh-attachment>/g
const ATTR_PAIR_RE = /([a-zA-Z0-9_-]+)="([^"]*)"/g

export type AttachmentContentBlock = Extract<AgentContentBlock, { type: 'attachment' }>

/**
 * Strips `<clinmesh-attachment ...>...</clinmesh-attachment>` metadata/extracted blocks
 * from committed `UserEntry` text and projects them into clean UI attachment blocks.
 * When `sessionId` and `entryId` are supplied and an image was committed inline,
 * points `url` to the immutable authenticated entry-image endpoint so images survive
 * even if temporary upload files are pruned.
 */
export function extractAttachmentBlocksFromUserText(
  rawText: string,
  options?: {
    readonly sessionId?: string | undefined
    readonly entryId?: number | undefined
    readonly inlineImageCount?: number | undefined
  },
): {
  readonly cleanText: string
  readonly attachments: AttachmentContentBlock[]
} {
  const attachments: AttachmentContentBlock[] = []
  const cleanText = rawText
    .replace(ATTACHMENT_BLOCK_RE, (_match, rawAttrs: string) => {
      const attrs = new Map<string, string>()
      for (const m of rawAttrs.matchAll(ATTR_PAIR_RE)) {
        if (m[1] !== undefined && m[2] !== undefined) {
          attrs.set(m[1], unescapeXmlAttr(m[2]))
        }
      }
      const attachmentId = attrs.get('id') ?? `att-${attachments.length + 1}`
      const rawKind = attrs.get('kind')
      const kind: AgentAttachmentKind =
        rawKind === 'image' || rawKind === 'document' || rawKind === 'table' || rawKind === 'text'
          ? rawKind
          : 'text'
      const name = attrs.get('name') ?? 'attachment'
      const mimeType = attrs.get('mime') ?? 'application/octet-stream'
      const sizeBytes = Math.max(0, Number.parseInt(attrs.get('size') ?? '0', 10) || 0)
      const width = Number.parseInt(attrs.get('width') ?? '', 10)
      const height = Number.parseInt(attrs.get('height') ?? '', 10)
      const pageCount = Number.parseInt(attrs.get('pages') ?? '', 10)
      const rowCount = Number.parseInt(attrs.get('rows') ?? '', 10)
      const columnCount = Number.parseInt(attrs.get('cols') ?? '', 10)
      const imageIndex = Number.parseInt(attrs.get('imageIndex') ?? '', 10)
      const truncated = attrs.get('truncated') === 'true'

      const useEntryImageUrl =
        kind === 'image'
        && options?.sessionId !== undefined
        && options?.entryId !== undefined
        && Number.isInteger(imageIndex)
        && imageIndex >= 0
        && (options.inlineImageCount === undefined || imageIndex < options.inlineImageCount)

      const url = useEntryImageUrl
        ? `/api/agents/sessions/${encodeURIComponent(options.sessionId!)}/entries/${options.entryId!}/images/${imageIndex}`
        : buildAttachmentPublicUrl(attachmentId)

      attachments.push({
        type: 'attachment',
        attachmentId,
        name,
        mimeType,
        sizeBytes,
        kind,
        url,
        ...(Number.isInteger(width) && width > 0 ? { width } : {}),
        ...(Number.isInteger(height) && height > 0 ? { height } : {}),
        ...(Number.isInteger(pageCount) && pageCount > 0 ? { pageCount } : {}),
        ...(Number.isInteger(rowCount) && rowCount >= 0 ? { rowCount } : {}),
        ...(Number.isInteger(columnCount) && columnCount >= 0 ? { columnCount } : {}),
        ...(truncated ? { truncated: true } : {}),
      })
      return ''
    })
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim()

  return { cleanText, attachments }
}

/**
 * Concurrency-bounded queue (borrowed from pi-pocket `AT_ONCE = 2`) with priority
 * so active send turns always run ahead of background upload pre-warming.
 */
class ImageFitQueue {
  #active = 0
  readonly #waiters: Array<{ readonly resolve: () => void; readonly priority: boolean }> = []

  async run<T>(task: () => Promise<T>, priority = false): Promise<T> {
    if (this.#active >= MAX_CONCURRENT_IMAGE_FITS) {
      await new Promise<void>((resolveWait) => {
        if (priority) {
          this.#waiters.unshift({ resolve: resolveWait, priority: true })
        } else {
          this.#waiters.push({ resolve: resolveWait, priority: false })
        }
      })
    }
    this.#active += 1
    try {
      return await task()
    } finally {
      this.#active -= 1
      const next = this.#waiters.shift()
      next?.resolve()
    }
  }
}

export class AgentAttachmentService {
  readonly #storageDir: string | undefined
  readonly #records = new Map<string, StoredAttachmentRecord>()
  readonly #memoryBytes = new Map<string, Uint8Array>()
  readonly #fittedImageCache = new Map<string, Promise<{ image?: ImageContent; notes: readonly string[] }>>()
  readonly #fitQueue = new ImageFitQueue()
  #photonPromise: Promise<PhotonProcessor | null> | null = null

  constructor(options: AgentAttachmentServiceOptions = {}) {
    this.#storageDir = options.storageDir ? resolve(options.storageDir) : undefined
  }

  #getPhotonProcessor(): Promise<PhotonProcessor | null> {
    if (this.#photonPromise === null) {
      this.#photonPromise = createNodePhotonImages({ worker: true, idleMs: 30_000 })
        .catch(() => null)
    }
    return this.#photonPromise
  }

  #workspaceDir(workspaceId: string): string {
    const safeWs = workspaceId.replaceAll(/[^A-Za-z0-9._-]/g, '_')
    return join(this.#storageDir!, safeWs)
  }

  #blobFilePath(workspaceId: string, attachmentId: string): string {
    return join(this.#workspaceDir(workspaceId), `${attachmentId}.bin`)
  }

  #metaFilePath(workspaceId: string, attachmentId: string): string {
    return join(this.#workspaceDir(workspaceId), `${attachmentId}.meta.json`)
  }

  #persistRecord(record: StoredAttachmentRecord, bytes: Uint8Array): void {
    this.#records.set(record.attachmentId, record)
    if (this.#storageDir !== undefined) {
      const dir = this.#workspaceDir(record.workspaceId)
      mkdirSync(dir, { recursive: true })
      writeFileSync(this.#blobFilePath(record.workspaceId, record.attachmentId), bytes, {
        mode: 0o600,
        flag: 'wx',
      })
      writeFileSync(
        this.#metaFilePath(record.workspaceId, record.attachmentId),
        JSON.stringify(record),
        { encoding: 'utf8', mode: 0o600, flag: 'wx' },
      )
    } else {
      this.#memoryBytes.set(record.attachmentId, bytes)
    }
  }

  #loadRecord(workspaceId: string, attachmentId: string): StoredAttachmentRecord | null {
    if (!SAFE_ATTACHMENT_ID_RE.test(attachmentId)) return null
    const cached = this.#records.get(attachmentId)
    if (cached !== undefined) {
      return cached.workspaceId === workspaceId ? cached : null
    }
    if (this.#storageDir === undefined) return null
    const metaPath = this.#metaFilePath(workspaceId, attachmentId)
    if (!existsSync(metaPath)) return null
    try {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as StoredAttachmentRecord
      if (parsed.workspaceId !== workspaceId || parsed.attachmentId !== attachmentId) return null
      this.#records.set(attachmentId, parsed)
      return parsed
    } catch {
      return null
    }
  }

  #loadBytes(record: StoredAttachmentRecord): Uint8Array | null {
    const mem = this.#memoryBytes.get(record.attachmentId)
    if (mem !== undefined) return mem
    if (this.#storageDir === undefined) return null
    const blobPath = this.#blobFilePath(record.workspaceId, record.attachmentId)
    if (!existsSync(blobPath)) return null
    try {
      return new Uint8Array(readFileSync(blobPath))
    } catch {
      return null
    }
  }

  async uploadAttachment(input: {
    readonly workspaceId: string
    readonly actorId: string
    readonly fileName: string
    readonly declaredMimeType?: string | undefined
    readonly bytes: Uint8Array
  }): Promise<AgentAttachment> {
    if (input.bytes.byteLength === 0) {
      throw new AgentSessionError('ATTACHMENT_EMPTY', '不能上传空文件。', 400)
    }

    const safeName = sanitizeAttachmentFileName(input.fileName)
    const ext = extname(safeName).toLowerCase()
    const declared = (input.declaredMimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''

    if (declared === 'image/svg+xml' || ext === '.svg') {
      throw new AgentSessionError(
        'ATTACHMENT_UNSUPPORTED_TYPE',
        '出于安全原因，暂不支持直接上传 SVG 矢量脚本文件，请导出为 PNG/JPEG/WebP 后上传。',
        400,
      )
    }

    const sniffed = sniffBinaryMagicMime(input.bytes)
    let resolvedMime: string
    let kind: AgentAttachmentKind

    if (sniffed !== null && SUPPORTED_IMAGE_MIMES.has(sniffed)) {
      if (input.bytes.byteLength > AGENT_ATTACHMENT_LIMITS.maxImageBytes) {
        throw new AgentSessionError(
          'ATTACHMENT_TOO_LARGE',
          `单张图片不能超过 ${Math.round(AGENT_ATTACHMENT_LIMITS.maxImageBytes / (1024 * 1024))} MB。`,
          413,
        )
      }
      resolvedMime = sniffed
      kind = 'image'
    } else if (sniffed === 'application/pdf' || ext === '.pdf' || declared === 'application/pdf') {
      if (sniffed !== 'application/pdf') {
        throw new AgentSessionError(
          'ATTACHMENT_INVALID_FORMAT',
          '文件扩展名为 PDF，但文件头校验未通过（非有效 PDF 文档）。',
          400,
        )
      }
      if (input.bytes.byteLength > AGENT_ATTACHMENT_LIMITS.maxDocumentBytes) {
        throw new AgentSessionError(
          'ATTACHMENT_TOO_LARGE',
          `单个文档不能超过 ${Math.round(AGENT_ATTACHMENT_LIMITS.maxDocumentBytes / (1024 * 1024))} MB。`,
          413,
        )
      }
      resolvedMime = 'application/pdf'
      kind = 'document'
    } else if (TABLE_EXTENSIONS.has(ext) || declared === 'text/csv' || declared === 'text/tab-separated-values') {
      if (input.bytes.byteLength > AGENT_ATTACHMENT_LIMITS.maxDocumentBytes) {
        throw new AgentSessionError(
          'ATTACHMENT_TOO_LARGE',
          `单个数据表文件不能超过 ${Math.round(AGENT_ATTACHMENT_LIMITS.maxDocumentBytes / (1024 * 1024))} MB。`,
          413,
        )
      }
      if (hasBinaryNulBytes(input.bytes)) {
        throw new AgentSessionError('ATTACHMENT_INVALID_FORMAT', '检测到二进制内容，无法作为 CSV/TSV 表格读取。', 400)
      }
      resolvedMime = ext === '.tsv' || declared === 'text/tab-separated-values'
        ? 'text/tab-separated-values'
        : 'text/csv'
      kind = 'table'
    } else if (
      TEXT_EXTENSIONS.has(ext)
      || declared.startsWith('text/')
      || declared === 'application/json'
      || declared === 'application/xml'
      || declared === 'application/fhir+json'
    ) {
      if (input.bytes.byteLength > AGENT_ATTACHMENT_LIMITS.maxDocumentBytes) {
        throw new AgentSessionError(
          'ATTACHMENT_TOO_LARGE',
          `单个文本文件不能超过 ${Math.round(AGENT_ATTACHMENT_LIMITS.maxDocumentBytes / (1024 * 1024))} MB。`,
          413,
        )
      }
      if (hasBinaryNulBytes(input.bytes)) {
        throw new AgentSessionError('ATTACHMENT_INVALID_FORMAT', '检测到二进制空字节，不支持作为纯文本读取。', 400)
      }
      resolvedMime = EXTENSION_MIME_MAP[ext] ?? (declared || 'text/plain')
      kind = 'text'
    } else {
      throw new AgentSessionError(
        'ATTACHMENT_UNSUPPORTED_TYPE',
        `暂不支持该文件格式（${safeName}）。支持 PNG/JPEG/WebP/GIF 图片及 PDF、CSV/TSV、JSON、Markdown、TXT、XML、HL7 等文本与数据文件。`,
        400,
      )
    }

    const attachmentId = `att-${randomUUID()}`
    const sha256 = createHash('sha256').update(input.bytes).digest('hex')

    let width: number | undefined
    let height: number | undefined
    let pageCount: number | undefined
    let rowCount: number | undefined
    let columnCount: number | undefined
    let extractedText: string | undefined
    let extractedChars: number | undefined
    let truncated: boolean | undefined
    let previewSnippet: string | undefined

    if (kind === 'image') {
      const dims = readImageDimensions(input.bytes, resolvedMime)
      width = dims.width
      height = dims.height
    } else if (kind === 'document' && resolvedMime === 'application/pdf') {
      try {
        const pdfResult = await extractPdfText(input.bytes)
        pageCount = pdfResult.pageCount
        extractedText = pdfResult.text
        extractedChars = pdfResult.text.length
        truncated = pdfResult.truncated
        previewSnippet = pdfResult.text.slice(0, 220)
      } catch {
        throw new AgentSessionError(
          'ATTACHMENT_PARSE_FAILED',
          'PDF 文档解析失败（可能已加密或损坏），请检查文件后重试。',
          400,
        )
      }
    } else if (kind === 'table') {
      try {
        const tableResult = extractDelimitedTableText(input.bytes, resolvedMime === 'text/tab-separated-values')
        rowCount = tableResult.rowCount
        columnCount = tableResult.columnCount
        extractedText = tableResult.text
        extractedChars = tableResult.text.length
        truncated = tableResult.truncated
        previewSnippet = tableResult.text.split('\n').slice(0, 2).join(' · ').slice(0, 220)
      } catch {
        throw new AgentSessionError('ATTACHMENT_PARSE_FAILED', 'CSV/TSV 表格解析失败，请确认分隔符与编码格式。', 400)
      }
    } else {
      const plain = extractPlainText(input.bytes)
      extractedText = plain.text
      extractedChars = plain.text.length
      truncated = plain.truncated
      previewSnippet = plain.text.replaceAll(/\s+/g, ' ').trim().slice(0, 220)
    }

    const record: StoredAttachmentRecord = {
      attachmentId,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      name: safeName,
      mimeType: resolvedMime,
      sizeBytes: input.bytes.byteLength,
      kind,
      sha256,
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
      ...(pageCount === undefined ? {} : { pageCount }),
      ...(rowCount === undefined ? {} : { rowCount }),
      ...(columnCount === undefined ? {} : { columnCount }),
      ...(extractedText === undefined ? {} : { extractedText }),
      ...(extractedChars === undefined ? {} : { extractedChars }),
      ...(truncated === undefined ? {} : { truncated }),
      ...(previewSnippet === undefined ? {} : { previewSnippet }),
      createdAt: new Date().toISOString(),
    }

    this.#persistRecord(record, input.bytes)

    // Pre-warm image fitting asynchronously while the user finishes typing (pi-pocket pattern)
    if (kind === 'image') {
      void this.#fitImageForRecord(record, false)
    }

    return toPublicAgentAttachment(record)
  }

  #fitImageForRecord(
    record: StoredAttachmentRecord,
    priority: boolean,
  ): Promise<{ image?: ImageContent; notes: readonly string[] }> {
    const existing = this.#fittedImageCache.get(record.attachmentId)
    if (existing !== undefined) return existing

    const promise = this.#fitQueue.run(async () => {
      const rawBytes = this.#loadBytes(record)
      if (rawBytes === null) {
        return { notes: [`图片附件 "${record.name}" 源字节不可用，已省略像素。`] }
      }
      const processor = await this.#getPhotonProcessor()
      if (processor !== null) {
        const fitted = await fitImage(rawBytes, record.mimeType, IMAGE_FIT_LIMITS, processor)
        if (fitted.kind === 'fitted') {
          return { image: fitted.image, notes: fitted.notes }
        }
        return { notes: [fitted.note] }
      }
      // Fallback if Photon WASM is unavailable in a constrained test environment:
      // only inline images already well below the byte budget after magic-byte verification.
      const base64 = Buffer.from(rawBytes).toString('base64')
      if (base64.length > IMAGE_FIT_LIMITS.maxBytes) {
        return { notes: [`图片 "${record.name}" 体积超出模型上限，已省略像素。`] }
      }
      return {
        image: {
          type: 'image' as const,
          mimeType: record.mimeType,
          data: base64,
        },
        notes: [],
      }
    }, priority)

    this.#fittedImageCache.set(record.attachmentId, promise)
    // Cap in-memory fitted cache to 32 entries so memory stays bounded
    if (this.#fittedImageCache.size > 32) {
      const oldestKey = this.#fittedImageCache.keys().next().value
      if (oldestKey !== undefined) this.#fittedImageCache.delete(oldestKey)
    }
    return promise
  }

  async prepareAttachmentsForTurn(input: {
    readonly workspaceId: string
    readonly actorId: string
    readonly attachmentIds: readonly string[]
    readonly modelSupportsImages: boolean
  }): Promise<PreparedAttachmentForTurn[]> {
    const uniqueIds = [...new Set(input.attachmentIds)]
    if (uniqueIds.length > AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage) {
      throw new AgentSessionError(
        'ATTACHMENT_LIMIT_EXCEEDED',
        `单条消息最多附带 ${AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage} 个附件。`,
        400,
      )
    }

    const records: StoredAttachmentRecord[] = []
    for (const id of uniqueIds) {
      const rec = this.#loadRecord(input.workspaceId, id)
      if (rec === null || rec.actorId !== input.actorId) {
        throw new AgentSessionError(
          'ATTACHMENT_NOT_FOUND',
          `附件 "${id}" 不存在或不属于当前登录账号。`,
          404,
        )
      }
      records.push(rec)
    }

    // Fit images concurrently (bounded by AT_ONCE = 2, prioritized ahead of background pre-warming)
    const imageFitResults = new Map<string, { image?: ImageContent; notes: readonly string[] }>()
    if (input.modelSupportsImages) {
      const imageRecords = records.filter(r => r.kind === 'image')
      const settled = await Promise.allSettled(
        imageRecords.map(async rec => [rec.attachmentId, await this.#fitImageForRecord(rec, true)] as const),
      )
      for (const entry of settled) {
        if (entry.status === 'fulfilled') {
          imageFitResults.set(entry.value[0], entry.value[1])
        }
      }
    }

    const prepared: PreparedAttachmentForTurn[] = []
    let nextImageIndex = 0
    let remainingTotalTextBudget: number = AGENT_ATTACHMENT_LIMITS.maxExtractedCharsPerMessage

    for (const rec of records) {
      if (rec.kind === 'image') {
        if (!input.modelSupportsImages) {
          const note = `已附带图片「${rec.name}」（${rec.mimeType}, ${Math.max(1, Math.round(rec.sizeBytes / 1024))} KB${rec.width && rec.height ? `, ${rec.width}×${rec.height}` : ''}），但当前所选模型不支持视觉输入，未向模型发送图像像素。请提醒用户切换至支持视觉的多模态模型或补充文字描述。`
          prepared.push({
            record: rec,
            promptBlock: formatAttachmentPromptBlock(rec, { bodyText: note }),
            imageNotes: [note],
          })
          continue
        }

        const fitRes = imageFitResults.get(rec.attachmentId)
        if (fitRes?.image !== undefined) {
          const idx = nextImageIndex
          nextImageIndex += 1
          const noteLine = [
            `用户上传图片「${rec.name}」（${fitRes.image.mimeType}, ${Math.max(1, Math.round(rec.sizeBytes / 1024))} KB${rec.width && rec.height ? `, ${rec.width}×${rec.height}` : ''}）`,
            ...fitRes.notes,
          ].join(' · ')
          prepared.push({
            record: rec,
            promptBlock: formatAttachmentPromptBlock(rec, { bodyText: noteLine, imageIndex: idx }),
            imageContent: fitRes.image,
            imageNotes: fitRes.notes,
          })
        } else {
          const omissionNote = fitRes?.notes[0] ?? `图片「${rec.name}」解码失败或超出限制，未附带像素。`
          prepared.push({
            record: rec,
            promptBlock: formatAttachmentPromptBlock(rec, { bodyText: omissionNote }),
            imageNotes: [omissionNote],
          })
        }
        continue
      }

      // Document / Table / Text attachment
      const rawText = rec.extractedText ?? ''
      let bodyText: string
      let truncatedInTurn = rec.truncated === true
      if (rawText.length === 0) {
        bodyText = `(文件 "${rec.name}" 未提取到可读文本内容，可能是纯扫描件；若为扫描 PDF，建议截图后以图片形式上传)`
      } else if (rawText.length > remainingTotalTextBudget) {
        bodyText = remainingTotalTextBudget > 120
          ? `${rawText.slice(0, remainingTotalTextBudget)}\n... [已按单轮上下文预算截断]`
          : '[本轮多文件总文本超出上限，已省略此文件正文]'
        remainingTotalTextBudget = 0
        truncatedInTurn = true
      } else {
        bodyText = rawText
        remainingTotalTextBudget -= rawText.length
      }

      const recordForPrompt: StoredAttachmentRecord = truncatedInTurn && !rec.truncated
        ? { ...rec, truncated: true }
        : rec

      prepared.push({
        record: recordForPrompt,
        promptBlock: formatAttachmentPromptBlock(recordForPrompt, { bodyText }),
        imageNotes: [],
      })
    }

    return prepared
  }

  readOwnedAttachmentContent(input: {
    readonly workspaceId: string
    readonly actorId: string
    readonly attachmentId: string
  }): { readonly record: StoredAttachmentRecord; readonly bytes: Uint8Array } {
    const rec = this.#loadRecord(input.workspaceId, input.attachmentId)
    if (rec === null || rec.actorId !== input.actorId) {
      throw new AgentSessionError('ATTACHMENT_NOT_FOUND', '附件不存在或无权访问。', 404)
    }
    const bytes = this.#loadBytes(rec)
    if (bytes === null) {
      throw new AgentSessionError('ATTACHMENT_NOT_FOUND', '附件原始内容不可用。', 404)
    }
    return { record: rec, bytes }
  }

  deleteOwnedAttachment(input: {
    readonly workspaceId: string
    readonly actorId: string
    readonly attachmentId: string
  }): void {
    const rec = this.#loadRecord(input.workspaceId, input.attachmentId)
    if (rec === null || rec.actorId !== input.actorId) return
    this.#records.delete(rec.attachmentId)
    this.#memoryBytes.delete(rec.attachmentId)
    this.#fittedImageCache.delete(rec.attachmentId)
    if (this.#storageDir !== undefined) {
      rmSync(this.#blobFilePath(rec.workspaceId, rec.attachmentId), { force: true })
      rmSync(this.#metaFilePath(rec.workspaceId, rec.attachmentId), { force: true })
    }
  }

  close(): void {
    this.#fittedImageCache.clear()
    this.#memoryBytes.clear()
    this.#records.clear()
  }
}
