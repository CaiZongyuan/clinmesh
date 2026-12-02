import { lstat, mkdir, readdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { AgentDevReflection } from '@clinmesh/contracts/agent-sessions'
import {
  DEFAULT_MAX_INDEX_BYTES,
  DEFAULT_MAX_INDEX_LINES,
  DEFAULT_MAX_REFLECTION_FILE_BYTES,
  DEFAULT_MAX_REFLECTION_FILES,
  formatDevReflectionMarkdown,
  normalizeDevReflectionFlag,
  OWNED_REFLECTION_FILENAME_RE,
  redactDevReflection,
  redactSensitiveDevText,
  sanitizeDatePrefix,
  sanitizeShortId,
  slugifyDevReflectionCategory,
  type DevReflectionDiskWriteOptions,
  type DevReflectionDiskWritePolicyOptions,
} from '../domain/agent-dev-reflection-rules.ts'

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../../../../../..')
const TRUNCATION_FOOTER = '\n\n> [Truncated: exceeded max dev reflection file size]\n'

const OWNED_INDEX_CANDIDATES = [
  'index.jsonl',
  'dev-reflections.index.jsonl',
  'clinmesh-dev-reflections.index.jsonl',
] as const

function normalizePathForComparison(targetPath: string): string {
  const resolved = resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function escapesBase(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)
}

function isPathInsideOrEqual(candidate: string, baseDir: string): boolean {
  const normCandidate = normalizePathForComparison(candidate)
  const normBase = normalizePathForComparison(baseDir)
  const rel = relative(normBase, normCandidate)
  return rel === '' || !escapesBase(rel)
}

export function resolveDevReflectionDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim().length > 0) {
    return resolve(overrideDir)
  }
  return resolve(DEFAULT_REPO_ROOT, '.dev-reflections')
}

export function isDevReflectionDiskWriteAllowed(
  options: DevReflectionDiskWritePolicyOptions = {},
): boolean {
  const targetDir = resolveDevReflectionDir(options.outputDir)
  const defaultRepoDir = resolveDevReflectionDir()
  const nodeEnv = normalizeDevReflectionFlag(options.nodeEnv ?? process.env.NODE_ENV)
  const envFlag = normalizeDevReflectionFlag(options.envFlag ?? process.env.CLINMESH_DEV_REFLECTION)

  if (options.enabledOverride === false || envFlag === '0' || envFlag === 'false') {
    return false
  }

  const explicitlyEnabled = options.enabledOverride === true || envFlag === '1' || envFlag === 'true'

  if (nodeEnv === 'test') {
    if (isPathInsideOrEqual(targetDir, defaultRepoDir)) {
      return false
    }
    return explicitlyEnabled
  }

  if (nodeEnv === 'production') {
    return explicitlyEnabled
  }

  return true
}

function sliceUtf8ByBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let endIndex = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    bytes += chBytes
    endIndex += ch.length
  }
  return text.slice(0, endIndex)
}

function truncateUtf8ToMaxBytes(content: string, maxBytes: number): string {
  const safeMaxBytes = Math.max(64, Math.floor(maxBytes))
  if (Buffer.byteLength(content, 'utf8') <= safeMaxBytes) {
    return content
  }
  const footerBytes = Buffer.byteLength(TRUNCATION_FOOTER, 'utf8')
  if (safeMaxBytes <= footerBytes) {
    return sliceUtf8ByBytes(content, safeMaxBytes)
  }
  const budget = safeMaxBytes - footerBytes
  const prefix = sliceUtf8ByBytes(content, budget).replace(/\s+$/, '')
  return `${prefix}${TRUNCATION_FOOTER}`
}

function assertContainedPath(realBaseDir: string, candidatePath: string): void {
  const normBase = normalizePathForComparison(realBaseDir)
  const normCandidate = normalizePathForComparison(candidatePath)
  const rel = relative(normBase, normCandidate)
  if (rel === '' || escapesBase(rel)) {
    throw new Error('Invalid dev reflection path.')
  }
}

async function assertSafeTargetFile(realBaseDir: string, filePath: string): Promise<void> {
  assertContainedPath(realBaseDir, filePath)
  let stats
  try {
    stats = await lstat(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return
    }
    throw error
  }
  if (stats.isSymbolicLink()) {
    throw new Error('Refusing to write dev reflection through symbolic link.')
  }
  if (!stats.isFile()) {
    throw new Error('Dev reflection target path is not a regular file.')
  }
  const realFile = await realpath(filePath)
  assertContainedPath(realBaseDir, realFile)
}

async function pruneOldReflectionFiles(
  realTargetDir: string,
  maxFiles: number,
  protectedFileName: string,
): Promise<void> {
  const entries = await readdir(realTargetDir, { withFileTypes: true })
  const mdFiles: Array<{ name: string; fullPath: string; mtimeMs: number }> = []

  for (const entry of entries) {
    if (!entry.isFile() || !OWNED_REFLECTION_FILENAME_RE.test(entry.name)) continue
    const candidatePath = resolve(realTargetDir, entry.name)
    assertContainedPath(realTargetDir, candidatePath)
    let stats
    try {
      stats = await lstat(candidatePath)
    } catch {
      continue
    }
    if (stats.isSymbolicLink() || !stats.isFile()) continue
    mdFiles.push({
      name: entry.name,
      fullPath: candidatePath,
      mtimeMs: stats.mtimeMs,
    })
  }

  const excess = mdFiles.length - maxFiles
  if (excess <= 0) return

  const removable = mdFiles
    .filter(item => item.name !== protectedFileName)
    .sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name))

  for (const item of removable.slice(0, excess)) {
    try {
      await unlink(item.fullPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw error
      }
    }
  }
}

const diskWriteQueueByDir = new Map<string, Promise<void>>()

async function withSerializedReflectionDir<T>(
  realTargetDir: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = normalizePathForComparison(realTargetDir)
  const previous = diskWriteQueueByDir.get(key) ?? Promise.resolve()
  let releaseCurrent!: () => void
  const currentGate = new Promise<void>((resolveGate) => {
    releaseCurrent = resolveGate
  })
  const tail = previous.then(() => currentGate, () => currentGate)
  diskWriteQueueByDir.set(key, tail)

  await previous.catch(() => undefined)
  try {
    return await operation()
  } finally {
    releaseCurrent()
    if (diskWriteQueueByDir.get(key) === tail) {
      diskWriteQueueByDir.delete(key)
    }
  }
}

function buildCompactIndexLine(
  sanitized: AgentDevReflection,
  fileName: string,
  maxIndexBytes: number,
): string | null {
  const safeId = sliceUtf8ByBytes(redactSensitiveDevText(sanitized.reflectionId).trim(), 64)
  const safeCreatedAt = sliceUtf8ByBytes(redactSensitiveDevText(sanitized.createdAt).trim(), 32)
  const basePayload = {
    reflectionId: safeId,
    createdAt: safeCreatedAt,
    source: sanitized.source,
    category: sanitized.category,
    title: sanitized.title,
    affectedTools: sanitized.affectedTools,
    telemetry: sanitized.telemetry,
    file: fileName,
  }
  const candidates = [
    JSON.stringify(basePayload),
    JSON.stringify({
      ...basePayload,
      title: sliceUtf8ByBytes(basePayload.title, 60),
      affectedTools: basePayload.affectedTools.slice(0, 4),
    }),
    JSON.stringify({
      reflectionId: safeId,
      createdAt: safeCreatedAt,
      source: sanitized.source,
      category: sanitized.category,
      title: sliceUtf8ByBytes(basePayload.title, 24),
      file: fileName,
    }),
    JSON.stringify({
      reflectionId: sliceUtf8ByBytes(safeId, 24),
      file: fileName,
    }),
  ]
  for (const line of candidates) {
    if (Buffer.byteLength(`${line}\n`, 'utf8') <= maxIndexBytes) {
      return line
    }
  }
  return null
}

function isOwnedReflectionIndexLine(line: string): boolean {
  try {
    const parsed = JSON.parse(line) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return false
    }
    const record = parsed as Record<string, unknown>
    return typeof record.reflectionId === 'string'
      && record.reflectionId.length > 0
      && typeof record.file === 'string'
      && OWNED_REFLECTION_FILENAME_RE.test(record.file)
  } catch {
    return false
  }
}

async function resolveOwnedIndexPath(realTargetDir: string): Promise<{
  indexPath: string
  existingLines: string[]
} | null> {
  for (const candidateName of OWNED_INDEX_CANDIDATES) {
    const candidatePath = resolve(realTargetDir, candidateName)
    await assertSafeTargetFile(realTargetDir, candidatePath)

    let existingText = ''
    try {
      existingText = await readFile(candidatePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw error
      }
      return { indexPath: candidatePath, existingLines: [] }
    }

    const lines = existingText
      .split(/\r?\n/)
      .filter(line => line.trim().length > 0)

    if (lines.every(isOwnedReflectionIndexLine)) {
      return { indexPath: candidatePath, existingLines: lines }
    }
  }

  // Every bounded index candidate belongs to unrelated user data; preserve all of them untouched.
  return null
}

async function appendAndRotateIndexJsonl(
  ownedIndex: { indexPath: string; existingLines: string[] } | null,
  indexLine: string | null,
  maxIndexLines: number,
  maxIndexBytes: number,
): Promise<void> {
  if (ownedIndex === null) return
  const { indexPath, existingLines } = ownedIndex

  const combined = indexLine === null ? existingLines : [...existingLines, indexLine]
  const lineCapped = combined.slice(-maxIndexLines)
  const keptReversed: string[] = []
  let totalBytes = 0

  for (let i = lineCapped.length - 1; i >= 0; i -= 1) {
    const line = lineCapped[i]
    if (line === undefined) continue
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1
    if (lineBytes > maxIndexBytes) {
      continue
    }
    if (totalBytes + lineBytes > maxIndexBytes) {
      break
    }
    keptReversed.push(line)
    totalBytes += lineBytes
  }

  const finalLines = keptReversed.reverse()
  const nextContent = finalLines.length > 0 ? `${finalLines.join('\n')}\n` : ''
  await writeFile(indexPath, nextContent, 'utf8')
}

export async function persistDevReflectionToDisk(
  outputDir: string,
  reflection: AgentDevReflection,
  meta: { roleCode: string; sessionId: string },
  options?: DevReflectionDiskWriteOptions,
): Promise<string | null> {
  if (!isDevReflectionDiskWriteAllowed({
    enabledOverride: options?.enabledOverride,
    outputDir,
    nodeEnv: options?.nodeEnv,
    envFlag: options?.envFlag,
  })) {
    return null
  }

  const targetDir = resolveDevReflectionDir(outputDir)
  const effectiveNodeEnv = normalizeDevReflectionFlag(options?.nodeEnv ?? process.env.NODE_ENV)
  const realDefaultRepoDir = effectiveNodeEnv === 'test'
    ? await realpath(resolveDevReflectionDir()).catch(() => resolveDevReflectionDir())
    : null

  // Inspect targetDir and its nearest existing ancestor BEFORE creating any directory so
  // symlinked parents cannot escape or create subdirectories inside repo .dev-reflections/.
  const missingSegments: string[] = []
  let probeDir = targetDir
  while (true) {
    try {
      const stats = await lstat(probeDir)
      if (stats.isSymbolicLink()) {
        throw new Error('Dev reflection directory must not be a symbolic link.')
      }
      const realProbe = await realpath(probeDir)
      const projectedRealTarget = missingSegments.length > 0
        ? resolve(realProbe, ...missingSegments.toReversed())
        : realProbe
      if (realDefaultRepoDir !== null && isPathInsideOrEqual(projectedRealTarget, realDefaultRepoDir)) {
        return null
      }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw error
      }
      const parent = dirname(probeDir)
      if (parent === probeDir) break
      const seg = relative(parent, probeDir)
      if (seg.length > 0) missingSegments.push(seg)
      probeDir = parent
    }
  }

  await mkdir(targetDir, { recursive: true })
  const realTargetDir = await realpath(targetDir)

  if (realDefaultRepoDir !== null && isPathInsideOrEqual(realTargetDir, realDefaultRepoDir)) {
    return null
  }

  const sanitized = redactDevReflection(reflection)
  const datePrefix = sanitizeDatePrefix(sanitized.createdAt)
  const shortId = sanitizeShortId(sanitized.reflectionId)
  const fileName = `${datePrefix}-${slugifyDevReflectionCategory(sanitized.category)}-${shortId}.md`
  const fullPath = resolve(realTargetDir, fileName)

  const maxFiles = Math.max(1, Math.floor(options?.maxFiles ?? DEFAULT_MAX_REFLECTION_FILES))
  const maxFileBytes = Math.max(64, Math.floor(options?.maxFileBytes ?? DEFAULT_MAX_REFLECTION_FILE_BYTES))
  const maxIndexLines = Math.max(1, Math.floor(options?.maxIndexLines ?? DEFAULT_MAX_INDEX_LINES))
  const maxIndexBytes = Math.max(128, Math.floor(options?.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES))

  const markdown = truncateUtf8ToMaxBytes(formatDevReflectionMarkdown(sanitized, meta), maxFileBytes)
  const indexLine = buildCompactIndexLine(sanitized, fileName, maxIndexBytes)

  await withSerializedReflectionDir(realTargetDir, async () => {
    await assertSafeTargetFile(realTargetDir, fullPath)
    const ownedIndex = await resolveOwnedIndexPath(realTargetDir)
    await writeFile(fullPath, markdown, 'utf8')
    await pruneOldReflectionFiles(realTargetDir, maxFiles, fileName)
    await appendAndRotateIndexJsonl(ownedIndex, indexLine, maxIndexLines, maxIndexBytes)
  })

  const realRepoRoot = await realpath(DEFAULT_REPO_ROOT).catch(() => DEFAULT_REPO_ROOT)
  const rawRelToRepo = relative(realRepoRoot, fullPath)
  if (rawRelToRepo === '' || escapesBase(rawRelToRepo)) {
    return fileName
  }
  return rawRelToRepo.replaceAll('\\', '/')
}
