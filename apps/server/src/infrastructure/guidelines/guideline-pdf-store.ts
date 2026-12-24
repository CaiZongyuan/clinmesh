import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import type { CdsGuidelinePdfStorePort } from '../../modules/cds/ports.ts'
import { guidelinePathSchema } from './guideline-release.ts'

const MAX_GUIDELINE_PDF_BYTES = 128 * 1024 * 1024
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024
const SOURCE_ID_RE = /^[a-zA-Z0-9._-]{1,256}$/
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

function assertSafeRelativeSegments(root: string, segments: readonly string[]): string | undefined {
  let current = root
  try {
    const rootStat = lstatSync(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return undefined
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!
      if (!segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\')) {
        return undefined
      }
      current = join(current, segment)
      if (!isWithinRoot(root, current)) return undefined
      const info = lstatSync(current)
      const isLast = index === segments.length - 1
      if (info.isSymbolicLink()) return undefined
      if (isLast) {
        if (!info.isFile() || info.size <= 0 || info.size > MAX_GUIDELINE_PDF_BYTES) return undefined
      } else if (!info.isDirectory()) {
        return undefined
      }
    }
    return current
  } catch {
    return undefined
  }
}

async function assertSafeRelativeSegmentsAsync(root: string, segments: readonly string[]): Promise<string | undefined> {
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
        if (!info.isFile() || info.size <= 0 || info.size > MAX_GUIDELINE_PDF_BYTES) return undefined
      } else if (!info.isDirectory()) {
        return undefined
      }
    }
    return current
  } catch {
    return undefined
  }
}

function findManifestCandidateSegmentsSync(
  releaseRoot: string,
  sourceId: string,
  expectedSha256: string,
): readonly string[] | undefined {
  const manifestPath = assertSafeRelativeSegments(releaseRoot, ['manifest.json'])
  if (manifestPath === undefined) return undefined
  try {
    const stat = lstatSync(manifestPath)
    if (stat.size > MAX_MANIFEST_BYTES) return undefined
    const parsed = releaseManifestPdfIndexSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')))
    if (!parsed.success) return undefined
    const match = parsed.data.sources.find(item =>
      item.source.id === sourceId
      && item.source.format === 'pdf'
      && item.source.sha256 === expectedSha256
      && item.original.sha256 === expectedSha256)
    return match?.original.path.split('/')
  } catch {
    return undefined
  }
}

async function findManifestCandidateSegmentsAsync(
  releaseRoot: string,
  sourceId: string,
  expectedSha256: string,
): Promise<readonly string[] | undefined> {
  const manifestPath = await assertSafeRelativeSegmentsAsync(releaseRoot, ['manifest.json'])
  if (manifestPath === undefined) return undefined
  try {
    const stat = await lstat(manifestPath)
    if (stat.size > MAX_MANIFEST_BYTES) return undefined
    const parsed = releaseManifestPdfIndexSchema.safeParse(JSON.parse(await readFile(manifestPath, 'utf8')))
    if (!parsed.success) return undefined
    const match = parsed.data.sources.find(item =>
      item.source.id === sourceId
      && item.source.format === 'pdf'
      && item.source.sha256 === expectedSha256
      && item.original.sha256 === expectedSha256)
    return match?.original.path.split('/')
  } catch {
    return undefined
  }
}

export class GuidelinePdfStore implements CdsGuidelinePdfStorePort {
  readonly #roots: readonly string[]
  readonly #hasPdfCache = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly valid: boolean }>()

  constructor(options: { readonly roots: readonly string[] }) {
    this.#roots = [...new Set(options.roots.map(root => resolve(root)))]
  }

  hasPdf(sourceId: string, expectedSha256: string): boolean {
    if (!SOURCE_ID_RE.test(sourceId) || !SHA256_RE.test(expectedSha256)) return false
    for (const root of this.#roots) {
      const candidatePath = this.#resolveCandidateSync(root, sourceId, expectedSha256)
      if (candidatePath === undefined) continue
      if (this.#verifyCandidateSync(candidatePath, expectedSha256)) return true
    }
    return false
  }

  async readPdf(sourceId: string, expectedSha256: string): Promise<Uint8Array | undefined> {
    if (!SOURCE_ID_RE.test(sourceId) || !SHA256_RE.test(expectedSha256)) return undefined
    for (const root of this.#roots) {
      const candidatePath = await this.#resolveCandidateAsync(root, sourceId, expectedSha256)
      if (candidatePath === undefined) continue
      try {
        const bytes = await readFile(candidatePath)
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_GUIDELINE_PDF_BYTES) continue
        if (!hasPdfSignature(bytes)) continue
        if (sha256Hex(bytes) !== expectedSha256) continue
        return Uint8Array.from(bytes)
      } catch {
        continue
      }
    }
    return undefined
  }

  #verifyCandidateSync(candidatePath: string, expectedSha256: string): boolean {
    try {
      const info = lstatSync(candidatePath)
      if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_GUIDELINE_PDF_BYTES) {
        return false
      }
      const cacheKey = `${candidatePath}\0${expectedSha256}`
      const cached = this.#hasPdfCache.get(cacheKey)
      if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return cached.valid
      }
      const bytes = readFileSync(candidatePath)
      const valid = bytes.byteLength === info.size && hasPdfSignature(bytes) && sha256Hex(bytes) === expectedSha256
      this.#hasPdfCache.set(cacheKey, { mtimeMs: info.mtimeMs, size: info.size, valid })
      if (this.#hasPdfCache.size > 256) {
        const oldestKey = this.#hasPdfCache.keys().next().value
        if (oldestKey !== undefined) this.#hasPdfCache.delete(oldestKey)
      }
      return valid
    } catch {
      return false
    }
  }

  #resolveCandidateSync(root: string, sourceId: string, expectedSha256: string): string | undefined {
    const fileName = `${expectedSha256}.pdf`
    for (const segments of [
      [fileName],
      ['cache', fileName],
      ['local-originals', fileName],
    ] as const) {
      const resolved = assertSafeRelativeSegments(root, segments)
      if (resolved !== undefined) return resolved
    }

    const directManifestSegments = findManifestCandidateSegmentsSync(root, sourceId, expectedSha256)
    if (directManifestSegments !== undefined) {
      const resolved = assertSafeRelativeSegments(root, directManifestSegments)
      if (resolved !== undefined) return resolved
    }

    try {
      const rootInfo = lstatSync(root)
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return undefined
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !SHA256_RE.test(entry.name)) continue
        const releaseRoot = join(root, entry.name)
        const manifestSegments = findManifestCandidateSegmentsSync(releaseRoot, sourceId, expectedSha256)
        if (manifestSegments === undefined) continue
        const resolved = assertSafeRelativeSegments(releaseRoot, manifestSegments)
        if (resolved !== undefined) return resolved
      }
    } catch {
      return undefined
    }
    return undefined
  }

  async #resolveCandidateAsync(root: string, sourceId: string, expectedSha256: string): Promise<string | undefined> {
    const fileName = `${expectedSha256}.pdf`
    for (const segments of [
      [fileName],
      ['cache', fileName],
      ['local-originals', fileName],
    ] as const) {
      const resolved = await assertSafeRelativeSegmentsAsync(root, segments)
      if (resolved !== undefined) return resolved
    }

    const directManifestSegments = await findManifestCandidateSegmentsAsync(root, sourceId, expectedSha256)
    if (directManifestSegments !== undefined) {
      const resolved = await assertSafeRelativeSegmentsAsync(root, directManifestSegments)
      if (resolved !== undefined) return resolved
    }

    try {
      const rootInfo = await lstat(root)
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return undefined
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !SHA256_RE.test(entry.name)) continue
        const releaseRoot = join(root, entry.name)
        const manifestSegments = await findManifestCandidateSegmentsAsync(releaseRoot, sourceId, expectedSha256)
        if (manifestSegments === undefined) continue
        const resolved = await assertSafeRelativeSegmentsAsync(releaseRoot, manifestSegments)
        if (resolved !== undefined) return resolved
      }
    } catch {
      return undefined
    }
    return undefined
  }
}
