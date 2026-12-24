import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { guidelineSourceIdSchema } from '@clinmesh/contracts/guideline-topics'
import { z } from 'zod'
import type { CdsGuidelinePdfStorePort } from '../../modules/cds/ports.ts'
import { guidelinePathSchema } from './guideline-release.ts'

const MAX_GUIDELINE_PDF_BYTES = 128 * 1024 * 1024
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024
const SHA256_RE = /^[a-f0-9]{64}$/
const PDF_HEADER = '%PDF-'

const releaseManifestPdfIndexSchema = z.object({
  sources: z.array(z.object({
    original: z.object({
      path: guidelinePathSchema,
      sha256: z.string().regex(SHA256_RE),
      sizeBytes: z.number().int().positive().max(MAX_GUIDELINE_PDF_BYTES),
    }),
    source: z.object({
      format: z.enum(['pdf', 'text']),
      id: z.string().min(1),
      sha256: z.string().regex(SHA256_RE),
    }),
  })),
})

type ReleaseManifestPdfIndex = z.infer<typeof releaseManifestPdfIndexSchema>

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function hasPdfSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 5 && Buffer.from(bytes.subarray(0, 5)).toString('ascii') === PDF_HEADER
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

async function resolveSafeFile(
  root: string,
  segments: readonly string[],
  maxBytes: number,
): Promise<{ readonly path: string; readonly mtimeMs: number; readonly size: number } | undefined> {
  let current = root
  try {
    const rootStat = await lstat(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return undefined
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!
      if (!segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\')) {
        return undefined
      }
      current = join(current, segment)
      if (!isWithinRoot(root, current)) return undefined
      const info = await lstat(current)
      const isLast = index === segments.length - 1
      if (info.isSymbolicLink()) return undefined
      if (isLast) {
        if (!info.isFile() || info.nlink !== 1 || info.size <= 0 || info.size > maxBytes) return undefined
        return { path: current, mtimeMs: info.mtimeMs, size: info.size }
      }
      if (!info.isDirectory()) return undefined
    }
    return undefined
  } catch {
    return undefined
  }
}

export class GuidelinePdfStore implements CdsGuidelinePdfStorePort {
  readonly #roots: readonly string[]
  readonly #hasPdfCache = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly valid: boolean }>()
  readonly #manifestCache = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly parsed: ReleaseManifestPdfIndex | undefined }>()

  constructor(options: { readonly roots: readonly string[] }) {
    this.#roots = [...new Set(options.roots.map(root => resolve(root)))]
  }

  async hasPdf(sourceId: string, expectedSha256: string): Promise<boolean> {
    if (!guidelineSourceIdSchema.safeParse(sourceId).success || !SHA256_RE.test(expectedSha256)) return false
    for (const root of this.#roots) {
      const candidates = await this.#collectCandidates(root, sourceId, expectedSha256)
      for (const candidate of candidates) {
        if (await this.#verifyCandidateCached(candidate, expectedSha256)) return true
      }
    }
    return false
  }

  async readPdf(sourceId: string, expectedSha256: string): Promise<Uint8Array | undefined> {
    if (!guidelineSourceIdSchema.safeParse(sourceId).success || !SHA256_RE.test(expectedSha256)) return undefined
    for (const root of this.#roots) {
      const candidates = await this.#collectCandidates(root, sourceId, expectedSha256)
      for (const candidate of candidates) {
        try {
          const bytes = await readFile(candidate.path)
          if (bytes.byteLength !== candidate.size || bytes.byteLength === 0 || bytes.byteLength > MAX_GUIDELINE_PDF_BYTES) {
            continue
          }
          if (!hasPdfSignature(bytes)) continue
          if (sha256Hex(bytes) !== expectedSha256) continue
          return Uint8Array.from(bytes)
        } catch {
          continue
        }
      }
    }
    return undefined
  }

  async #verifyCandidateCached(
    candidate: { readonly path: string; readonly mtimeMs: number; readonly size: number },
    expectedSha256: string,
  ): Promise<boolean> {
    const cacheKey = `${candidate.path}\0${expectedSha256}`
    const cached = this.#hasPdfCache.get(cacheKey)
    if (cached !== undefined && cached.mtimeMs === candidate.mtimeMs && cached.size === candidate.size) {
      return cached.valid
    }
    try {
      const bytes = await readFile(candidate.path)
      const valid = bytes.byteLength === candidate.size && hasPdfSignature(bytes) && sha256Hex(bytes) === expectedSha256
      this.#hasPdfCache.set(cacheKey, { mtimeMs: candidate.mtimeMs, size: candidate.size, valid })
      if (this.#hasPdfCache.size > 256) {
        const oldestKey = this.#hasPdfCache.keys().next().value
        if (oldestKey !== undefined) this.#hasPdfCache.delete(oldestKey)
      }
      return valid
    } catch {
      return false
    }
  }

  async #readReleaseManifestIndex(releaseRoot: string): Promise<ReleaseManifestPdfIndex | undefined> {
    const manifestFile = await resolveSafeFile(releaseRoot, ['manifest.json'], MAX_MANIFEST_BYTES)
    if (manifestFile === undefined) return undefined
    const cached = this.#manifestCache.get(manifestFile.path)
    if (cached !== undefined && cached.mtimeMs === manifestFile.mtimeMs && cached.size === manifestFile.size) {
      return cached.parsed
    }
    let parsed: ReleaseManifestPdfIndex | undefined
    try {
      const result = releaseManifestPdfIndexSchema.safeParse(JSON.parse(await readFile(manifestFile.path, 'utf8')))
      parsed = result.success ? result.data : undefined
    } catch {
      parsed = undefined
    }
    this.#manifestCache.set(manifestFile.path, {
      mtimeMs: manifestFile.mtimeMs,
      size: manifestFile.size,
      parsed,
    })
    if (this.#manifestCache.size > 64) {
      const oldestKey = this.#manifestCache.keys().next().value
      if (oldestKey !== undefined) this.#manifestCache.delete(oldestKey)
    }
    return parsed
  }

  async #findManifestCandidate(
    releaseRoot: string,
    sourceId: string,
    expectedSha256: string,
  ): Promise<{ readonly path: string; readonly mtimeMs: number; readonly size: number } | undefined> {
    const index = await this.#readReleaseManifestIndex(releaseRoot)
    if (index === undefined) return undefined
    const match = index.sources.find(item =>
      item.source.id === sourceId
      && item.source.format === 'pdf'
      && item.source.sha256 === expectedSha256
      && item.original.sha256 === expectedSha256)
    if (match === undefined) return undefined
    return resolveSafeFile(releaseRoot, match.original.path.split('/'), MAX_GUIDELINE_PDF_BYTES)
  }

  async #collectCandidates(
    root: string,
    sourceId: string,
    expectedSha256: string,
  ): Promise<Array<{ readonly path: string; readonly mtimeMs: number; readonly size: number }>> {
    const candidates: Array<{ readonly path: string; readonly mtimeMs: number; readonly size: number }> = []
    const seen = new Set<string>()
    const add = (candidate: { readonly path: string; readonly mtimeMs: number; readonly size: number } | undefined) => {
      if (candidate === undefined || seen.has(candidate.path)) return
      seen.add(candidate.path)
      candidates.push(candidate)
    }

    const fileName = `${expectedSha256}.pdf`
    for (const segments of [
      [fileName],
      ['cache', fileName],
      ['local-originals', fileName],
    ] as const) {
      add(await resolveSafeFile(root, segments, MAX_GUIDELINE_PDF_BYTES))
    }

    add(await this.#findManifestCandidate(root, sourceId, expectedSha256))

    try {
      const rootInfo = await lstat(root)
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return candidates
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !SHA256_RE.test(entry.name)) continue
        const releaseRoot = join(root, entry.name)
        add(await this.#findManifestCandidate(releaseRoot, sourceId, expectedSha256))
      }
    } catch {
      return candidates
    }
    return candidates
  }
}
