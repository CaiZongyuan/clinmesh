import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  OPEN_ARTIFACT_HARNESS_NAME,
  type OpenArtifactConfig,
  type OpenArtifactDaemonState,
  type OpenArtifactHostOpenEvent,
  type OpenArtifactListResponse,
  type OpenArtifactOpenResponse,
  type OpenArtifactPendingWake,
  type OpenArtifactSseEvent,
  type OpenArtifactStatusResponse,
  type OpenArtifactSummary,
  type OpenArtifactTypeInfo,
  type UpdateOpenArtifactConfigRequest,
  type UpdateOpenArtifactMetadataRequest,
} from '@clinmesh/contracts/open-artifact'
import { defineDoc } from '@earendil-works/pi-durable'
import {
  createHarness,
  ensureDaemon,
  openArtifactHome,
  readDaemon,
  type ArtifactReport,
  type Harness,
  type HarnessOptions,
  type OpenRequest,
  type WakeAnswer,
} from '@open-artifact/harness-kit'
import {
  LIBRARY_ROUTES,
  type DaemonState,
  type SessionParams,
  type SessionStatus,
  type ToolCallResult,
  type WakeDeliverParams,
} from '@open-artifact/protocol'
import { z } from 'zod'

export type StoredOpenArtifactConfigDoc = {
  overrides: OpenArtifactConfig | null
  updatedAt: string | null
}

export const ClinMeshOpenArtifactConfigDoc = defineDoc<StoredOpenArtifactConfigDoc>({
  kind: 'clinmesh.open_artifact_config',
  version: 1,
  scope: 'session',
  initial: () => ({
    overrides: null,
    updatedAt: null,
  }),
  checkpointWhen: () => true,
})

export type StoredOpenArtifactPendingWakesDoc = {
  items: OpenArtifactPendingWake[]
}

export const ClinMeshOpenArtifactPendingWakesDoc = defineDoc<StoredOpenArtifactPendingWakesDoc>({
  kind: 'clinmesh.open_artifact_pending_wakes',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ items: [] }),
  checkpointWhen: () => true,
})

export class OpenArtifactServiceError extends Error {
  readonly code: string
  readonly status: 400 | 403 | 404 | 409 | 502 | 503

  constructor(
    code: string,
    message: string,
    status: 400 | 403 | 404 | 409 | 502 | 503 = 400,
  ) {
    super(message)
    this.name = 'OpenArtifactServiceError'
    this.code = code
    this.status = status
  }
}

export interface OpenArtifactServiceOptions {
  readonly enabled?: boolean | undefined
  readonly autoStart?: boolean | undefined
  readonly allowRemoteTypes?: boolean | undefined
  readonly allowInClinicalDrawer?: boolean | undefined
  readonly home?: string | undefined
  readonly workspaceDir?: string | undefined
  readonly trustedOrigins?: readonly string[] | undefined
  readonly daemonBin?: string | undefined
  readonly harnessOverrides?: Partial<HarnessOptions> | undefined
  readonly onWake?: ((params: WakeDeliverParams) => WakeAnswer | Promise<WakeAnswer>) | undefined
  readonly onReport?: ((kind: string, error: unknown) => void) | undefined
}

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const MAX_WORKSPACE_FILE_BYTES = 1_048_576 // 1 MiB
const MAX_THUMBNAIL_BYTES = 5 * 1_048_576 // 5 MiB
const FORBIDDEN_ROOT_SUBDIRS = new Set(['_blobs', '_agent', '.git', 'node_modules'])
const FORBIDDEN_ROOT_FILES = new Set(['.artifact.json'])

const ALLOWED_THUMBNAIL_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

const plainRecordSchema = z.record(z.string(), z.unknown())
const nonEmptyTrimmedStringSchema = z.string().trim().min(1)
const artifactUrlSchema = z.string().trim().refine(
  value => /^open-artifact:\/\/artifact\/[^/?#]+/i.test(value),
  { message: 'Expected open-artifact://artifact/<id> URL' },
)
const absoluteRootPathSchema = z.string().trim().min(1).refine(
  value => isAbsolute(value) && !value.includes('\0'),
  { message: 'Expected absolute artifact root path' },
)

const bundledOpenArtifactProtocolsSchema = z.object({
  min: z.number().int().positive(),
  max: z.number().int().positive(),
}).refine(
  value => value.min <= value.max,
  { message: 'protocols.min must be <= protocols.max' },
)

export const bundledOpenArtifactPackageSchema = z.object({
  version: z.string().trim().min(1),
  openArtifact: z.object({
    protocols: bundledOpenArtifactProtocolsSchema.optional(),
  }).optional(),
})

const embedOriginPatternSchema = z.string().trim().regex(/^https?:\/\/[^\s/]+$/i)

const embedOriginsResultSchema = z.object({
  origins: z.array(embedOriginPatternSchema),
})

const embedOriginsEventSchema = z.object({
  type: z.literal('embed/origins'),
  origins: z.array(embedOriginPatternSchema),
})

const artifactOwnerEntrySchema = z.object({
  id: z.string().trim().min(1).optional(),
  url: z.string().trim().optional(),
  owner: z.object({
    harness: z.string().optional(),
    session: z.string().nullable().optional(),
  }).nullable().optional(),
})

const libraryErrorBodySchema = z.object({
  code: z.string().min(1).optional(),
  message: z.string().min(1).optional(),
})

const libraryArtifactViewSchema = z.object({
  id: z.string().min(1),
  url: z.string().min(1),
  type: z.string().min(1),
  title: z.string().optional(),
  root: z.string().nullable().optional(),
  view_url: z.string().nullable().optional(),
  remote: z.object({
    url: z.string().nullable().optional(),
  }).nullable().optional(),
  owner: z.object({
    harness: z.string(),
    session: z.string().nullable().optional(),
    workspace: z.string().nullable().optional(),
  }).nullable().optional(),
  pinned: z.boolean().optional(),
  thumbnail: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
})

type ParsedLibraryArtifactView = z.infer<typeof libraryArtifactViewSchema>

const libraryTypeViewSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  remote: z.boolean().optional(),
})

type ParsedLibraryTypeView = z.infer<typeof libraryTypeViewSchema>

const libraryArtifactsResponseSchema = z.object({
  artifacts: z.array(libraryArtifactViewSchema),
})

const libraryTypesResponseSchema = z.object({
  types: z.array(libraryTypeViewSchema),
})

const libraryOpenResponseSchema = z.object({
  view_url: z.string().min(1).nullable().optional(),
})

const libraryDeleteResponseSchema = z.object({
  deleted: z.union([z.string().min(1), z.boolean()]).optional(),
})

export interface OpenArtifactOwnerScope {
  readonly actorId: string
  readonly sessionId: string
  readonly workspaceId?: string | undefined
}

function normalizeThumbnailMime(rawHeader: string | null): string | null {
  if (!rawHeader) return null
  const base = rawHeader.split(';')[0]?.trim().toLowerCase() ?? ''
  return ALLOWED_THUMBNAIL_MIMES.has(base) ? base : null
}

function matchesRasterMagicBytes(mime: string, bytes: Uint8Array): boolean {
  if (mime === 'image/png') {
    if (bytes.byteLength < 4) return false
    if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return false
    if (bytes.byteLength >= 8) {
      return bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    }
    return true
  }
  if (mime === 'image/jpeg') {
    return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  }
  if (mime === 'image/gif') {
    return (
      bytes.byteLength >= 6
      && bytes[0] === 0x47
      && bytes[1] === 0x49
      && bytes[2] === 0x46
      && bytes[3] === 0x38
      && (bytes[4] === 0x37 || bytes[4] === 0x39)
      && bytes[5] === 0x61
    )
  }
  if (mime === 'image/webp') {
    return (
      bytes.byteLength >= 12
      && bytes[0] === 0x52
      && bytes[1] === 0x49
      && bytes[2] === 0x46
      && bytes[3] === 0x46
      && bytes[8] === 0x57
      && bytes[9] === 0x45
      && bytes[10] === 0x42
      && bytes[11] === 0x50
    )
  }
  return false
}

async function readResponseBytesWithCap(resp: Response, maxBytes: number): Promise<Uint8Array> {
  const declaredLen = resp.headers.get('content-length')
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10)
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await resp.body?.cancel().catch(() => undefined)
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_THUMBNAIL_TOO_LARGE', '缩略图体积超过上限。', 502)
    }
  }
  if (!resp.body) {
    const buf = new Uint8Array(await resp.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_THUMBNAIL_TOO_LARGE', '缩略图体积超过上限。', 502)
    }
    return buf
  }
  const reader = resp.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new OpenArtifactServiceError('OPEN_ARTIFACT_THUMBNAIL_TOO_LARGE', '缩略图体积超过上限。', 502)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function assertNoHostFileArgs(args: Record<string, unknown>, toolLabel: string): void {
  if (args.file_path !== undefined && args.file_path !== null) {
    throw new OpenArtifactServiceError(
      'OPEN_ARTIFACT_FORBIDDEN',
      `禁止在 ${toolLabel} 中传入宿主机文件路径参数 file_path。`,
      403,
    )
  }
  if (args.out_file !== undefined && args.out_file !== null) {
    throw new OpenArtifactServiceError(
      'OPEN_ARTIFACT_FORBIDDEN',
      `禁止在 ${toolLabel} 中传入宿主机输出路径参数 out_file。`,
      403,
    )
  }
}

export function assertSafeOpenArtifactToolArgs(
  toolName: 'Artifact' | 'ArtifactData' | 'ArtifactComments',
  args: Record<string, unknown>,
): void {
  if (toolName === 'Artifact') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : 'publish'
    if (args.folder !== undefined && args.folder !== null) {
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_FORBIDDEN',
        '禁止在协作画布工具中指定宿主机目录路径参数 folder。',
        403,
      )
    }
    assertNoHostFileArgs(args, '协作画布工具')
    if (action === 'adopt') {
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_FORBIDDEN',
        '禁止调用 Artifact adopt（不允许接管宿主机目录或其他会话的协作画布产物）。',
        403,
      )
    }
    if (action === 'list') {
      const scope = typeof args.scope === 'string' ? args.scope.trim().toLowerCase() : 'mine'
      if (scope === 'all') {
        throw new OpenArtifactServiceError(
          'OPEN_ARTIFACT_FORBIDDEN',
          '禁止调用 Artifact list(scope="all") 枚举其他账号或全局协作画布产物。',
          403,
        )
      }
    }
    if (action === 'call') {
      const callName = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
      const parsedCallArgs = plainRecordSchema.safeParse(args.args)
      if (parsedCallArgs.success) {
        const callArgs = parsedCallArgs.data
        const forbiddenCallKeys = callName === 'upload'
          ? ['file', 'files', 'file_path', 'filePath', 'path', 'out_file', 'outFile']
          : ['file', 'file_path', 'filePath', 'out_file', 'outFile']
        for (const key of forbiddenCallKeys) {
          if (callArgs[key] !== undefined && callArgs[key] !== null) {
            throw new OpenArtifactServiceError(
              'OPEN_ARTIFACT_FORBIDDEN',
              `禁止在 Artifact call(${callName || 'action'}) 中传入宿主机文件路径参数 ${key}。`,
              403,
            )
          }
        }
      }
    }
    if (action === 'publish') {
      const parsedFiles = plainRecordSchema.safeParse(args.files)
      if (parsedFiles.success) {
        for (const fileKey of Object.keys(parsedFiles.data)) {
          const normalized = fileKey.replaceAll('\\', '/').trim()
          const segments = normalized.split('/').filter(Boolean)
          if (
            normalized.length === 0
            || normalized.includes('\0')
            || isAbsolute(normalized)
            || normalized.startsWith('/')
            || segments.some(seg => seg === '..')
            || (segments[0] !== undefined && (FORBIDDEN_ROOT_SUBDIRS.has(segments[0]) || FORBIDDEN_ROOT_FILES.has(segments[0])))
          ) {
            throw new OpenArtifactServiceError(
              'OPEN_ARTIFACT_PATH_FORBIDDEN',
              `Artifact publish 包含非法或保留文件路径：${fileKey}`,
              403,
            )
          }
        }
      }
    }
    return
  }

  if (toolName === 'ArtifactData') {
    assertNoHostFileArgs(args, 'ArtifactData')
    if (Array.isArray(args.writes)) {
      for (const item of args.writes) {
        const parsedItem = plainRecordSchema.safeParse(item)
        if (parsedItem.success) {
          const rec = parsedItem.data
          if (
            (rec.file_path !== undefined && rec.file_path !== null)
            || (rec.out_file !== undefined && rec.out_file !== null)
          ) {
            throw new OpenArtifactServiceError(
              'OPEN_ARTIFACT_FORBIDDEN',
              '禁止在 ArtifactData batch writes 中传入宿主机文件路径参数 file_path / out_file。',
              403,
            )
          }
        }
      }
    }
  }
}

const BUILTIN_TYPE_STARTERS: Record<string, { zhTitle: string; promptZh: string }> = {
  slides: { zhTitle: '演示文稿 (Slides)', promptZh: '请使用协作画布制作一份 16:9 演示文稿：' },
  sheets: { zhTitle: '电子表格 (Sheets)', promptZh: '请使用协作画布创建一份含公式汇总的电子表格：' },
  docs: { zhTitle: '协同文档 (Docs)', promptZh: '请使用协作画布编写一份结构化协同长文档：' },
  data: { zhTitle: '数据看板 (Data)', promptZh: '请使用协作画布搭建一份实时数据看板报告：' },
  whiteboard: { zhTitle: '无限白板 (Whiteboard)', promptZh: '请使用协作画布绘制一块可视化流程图/思维导图白板：' },
  design: { zhTitle: '界面画板 (Design)', promptZh: '请使用协作画布设计一组可交互界面画板：' },
  'design-system': { zhTitle: '设计系统 (Design System)', promptZh: '请使用协作画布整理一套设计令牌与组件规范手册：' },
  motion: { zhTitle: '动态短片 (Motion)', promptZh: '请使用协作画布制作一段动态演示短片：' },
  page: { zhTitle: '自由应用页 (Page)', promptZh: '请使用协作画布构建一个独立交互式应用页面：' },
}

export interface BundledOpenArtifactRuntime {
  readonly dir: string
  readonly version: string
  readonly protocols?: { min: number; max: number } | undefined
}

export function discoverBundledOpenArtifactRuntime(): BundledOpenArtifactRuntime | null {
  try {
    const req = createRequire(import.meta.url)
    const pkgPath = req.resolve('@open-artifact/cli/package.json')
    const dir = dirname(pkgPath)
    const parsedPkg = bundledOpenArtifactPackageSchema.safeParse(req(pkgPath))
    if (!parsedPkg.success) return null
    if (!existsSync(join(dir, 'scripts', 'open-artifact.mjs'))) return null
    return {
      dir,
      version: parsedPkg.data.version,
      ...(parsedPkg.data.openArtifact?.protocols !== undefined
        ? { protocols: parsedPkg.data.openArtifact.protocols }
        : {}),
    }
  } catch {
    return null
  }
}

function normalizePathForCompare(p: string): string {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function canonicalizeExistingOrAncestor(targetPath: string): string {
  const resolved = resolve(targetPath)
  if (existsSync(resolved)) {
    return realpathSync(resolved)
  }
  const missingSegments: string[] = []
  let cursor = resolved
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    missingSegments.unshift(cursor.slice(parent.length).replace(/^[/\\]+/, ''))
    cursor = parent
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor
  return missingSegments.length > 0 ? join(realBase, ...missingSegments) : realBase
}

function isPathInsideDir(candidatePath: string, allowedDir: string): boolean {
  const canonCandidate = normalizePathForCompare(canonicalizeExistingOrAncestor(candidatePath))
  const canonAllowed = normalizePathForCompare(canonicalizeExistingOrAncestor(allowedDir))
  if (canonCandidate === canonAllowed) return true
  const prefix = canonAllowed.endsWith(sep) ? canonAllowed : `${canonAllowed}${sep}`
  return canonCandidate.startsWith(prefix)
}

function extractArtifactIdFromUrl(url: string): string {
  const match = /^open-artifact:\/\/artifact\/([^/?#]+)/i.exec(url.trim())
  if (match?.[1]) return match[1]
  const httpMatch = /\/a\/([^/?#]+)/i.exec(url.trim())
  if (httpMatch?.[1]) return httpMatch[1]
  return url.trim()
}

function extractHttpOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin
    }
  } catch {
    // Ignore malformed URL
  }
  return null
}

function isValidUrlInEmbedOrigins(url: string, origins: readonly string[]): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const targetOrigin = parsed.origin.toLowerCase()
  for (const pattern of origins) {
    const lower = pattern.toLowerCase()
    if (lower === targetOrigin) return true
    // Wildcard frame origin pattern like http://*.frame.localhost:4890
    if (lower.includes('*')) {
      const regexBody = lower
        .split('*')
        .map(seg => seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('[a-z0-9-]+')
      if (new RegExp(`^${regexBody}$`, 'i').test(targetOrigin)) return true
    }
  }
  return false
}

export function buildDefaultOpenArtifactConfig(options: OpenArtifactServiceOptions = {}): OpenArtifactConfig {
  const envEnabled = process.env.CLINMESH_OPEN_ARTIFACT?.trim()
  const enabled = options.enabled !== undefined
    ? options.enabled
    : envEnabled === '1' || envEnabled === 'true'
  return {
    enabled,
    autoStart: options.autoStart ?? true,
    allowRemoteTypes: options.allowRemoteTypes ?? false,
    allowInClinicalDrawer: options.allowInClinicalDrawer ?? false,
  }
}

export class OpenArtifactService {
  readonly #defaults: OpenArtifactConfig
  #config: OpenArtifactConfig
  readonly #home: string
  readonly #workspaceDir: string
  readonly #trustedOrigins: string[]
  readonly #daemonBin: string | undefined
  readonly #bundledRuntime: BundledOpenArtifactRuntime | null
  readonly #harnessOverrides: Partial<HarnessOptions> | undefined
  readonly #onReport: ((kind: string, error: unknown) => void) | undefined
  #wakeHandler: ((params: WakeDeliverParams) => WakeAnswer | Promise<WakeAnswer>) | undefined

  #harness: Harness | null = null
  #connecting: Promise<Harness> | null = null
  #daemonState: OpenArtifactDaemonState = 'disabled'
  #daemonUrl: string | null = null
  #daemonError: string | null = null
  #embedOrigins = new Set<string>()
  #trackedRootsBySession = new Map<string, { actorId: string | null; workspaceId: string | null; roots: Set<string> }>()
  #artifactOwnerById = new Map<string, { actorId: string | null; sessionId: string; workspaceId: string | null; root: string | null }>()
  #attachedSessions = new Map<string, string>() // sessionId -> workspaceDir
  #listeners = new Set<(event: OpenArtifactSseEvent) => void>()
  #closed = false

  constructor(options: OpenArtifactServiceOptions = {}) {
    this.#defaults = buildDefaultOpenArtifactConfig(options)
    this.#config = { ...this.#defaults }
    this.#daemonState = this.#config.enabled ? 'stopped' : 'disabled'
    this.#home = options.home ?? openArtifactHome()
    this.#workspaceDir = resolve(
      options.workspaceDir ?? join(DEFAULT_REPO_ROOT, '.data', 'open-artifact-workspace'),
    )
    const defaultOrigins = [
      'http://127.0.0.1:51868',
      'http://localhost:51868',
      'http://127.0.0.1:51888',
      'http://localhost:51888',
      ...(options.trustedOrigins ?? []),
    ]
    this.#trustedOrigins = [...new Set(defaultOrigins.filter(o => /^https?:\/\//i.test(o)))]
    this.#daemonBin = options.daemonBin ?? process.env.OPEN_ARTIFACT_DAEMON_BIN?.trim() ?? undefined
    this.#bundledRuntime = discoverBundledOpenArtifactRuntime()
    this.#harnessOverrides = options.harnessOverrides
    this.#wakeHandler = options.onWake
    this.#onReport = options.onReport
  }

  setWakeHandler(handler: (params: WakeDeliverParams) => WakeAnswer | Promise<WakeAnswer>): void {
    this.#wakeHandler = handler
  }

  getConfig(): OpenArtifactConfig {
    return { ...this.#config }
  }

  getDefaultConfig(): OpenArtifactConfig {
    return { ...this.#defaults }
  }

  getWorkspaceDir(): string {
    return this.#workspaceDir
  }

  isEnabled(): boolean {
    return this.#config.enabled
  }

  isEnabledForSession(options: {
    presentationEnabled: boolean
    isClinicalDrawer?: boolean
  }): boolean {
    if (!this.#config.enabled) return false
    if (!options.presentationEnabled) return false
    if (options.isClinicalDrawer && !this.#config.allowInClinicalDrawer) return false
    return true
  }

  getEmbedOrigins(): string[] {
    return [...this.#embedOrigins]
  }

  subscribe(listener: (event: OpenArtifactSseEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  #emit(event: OpenArtifactSseEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event)
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  #emitState(): void {
    this.#emit({
      type: 'state',
      daemonState: this.#daemonState,
      daemonUrl: this.#daemonUrl,
      daemonError: this.#daemonError,
      embedOrigins: this.getEmbedOrigins(),
    })
  }

  applyConfig(patch: UpdateOpenArtifactConfigRequest): OpenArtifactConfig {
    const prevEnabled = this.#config.enabled
    const prevRemote = this.#config.allowRemoteTypes
    this.#config = {
      enabled: patch.enabled ?? this.#config.enabled,
      autoStart: patch.autoStart ?? this.#config.autoStart,
      allowRemoteTypes: patch.allowRemoteTypes ?? this.#config.allowRemoteTypes,
      allowInClinicalDrawer: patch.allowInClinicalDrawer ?? this.#config.allowInClinicalDrawer,
    }
    if (!this.#config.enabled) {
      this.#disconnectHarness()
      this.#daemonState = 'disabled'
      this.#daemonUrl = null
      this.#daemonError = null
      this.#emitState()
    } else if (!prevEnabled || prevRemote !== this.#config.allowRemoteTypes) {
      if (this.#harness !== null) {
        this.#disconnectHarness()
      }
      this.#daemonState = 'stopped'
      this.#daemonError = null
      this.#emitState()
    }
    return this.getConfig()
  }

  resetConfig(): OpenArtifactConfig {
    return this.applyConfig(this.#defaults)
  }

  #disconnectHarness(): void {
    const existing = this.#harness
    this.#harness = null
    this.#connecting = null
    if (existing) {
      try {
        existing.close()
      } catch {
        // Ignore close errors
      }
    }
  }

  #ensureWorkspaceDirSync(): void {
    if (!existsSync(this.#workspaceDir)) {
      mkdirSync(this.#workspaceDir, { recursive: true })
    }
  }

  async #fallbackEmbedOriginsFromDaemon(): Promise<void> {
    try {
      const daemon = await readDaemon(this.#home)
      if (daemon?.url) {
        const origin = extractHttpOrigin(daemon.url)
        if (origin !== null) {
          this.#embedOrigins = new Set([origin])
          return
        }
      }
    } catch {
      // Fall through to fail-closed empty set
    }
    this.#embedOrigins = new Set()
  }

  async #refreshEmbedOrigins(harness: Harness): Promise<void> {
    try {
      if (harness.features.includes('embed.origins')) {
        const res: unknown = await harness.embedOrigins()
        const parsed = embedOriginsResultSchema.safeParse(res)
        if (parsed.success) {
          this.#embedOrigins = new Set(parsed.data.origins)
          return
        }
      }
    } catch {
      // Fall through to daemon-origin fallback (or fail-closed empty set)
    }
    await this.#fallbackEmbedOriginsFromDaemon()
  }

  async #ensureConnected(startIfStopped = true): Promise<Harness> {
    if (this.#closed) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_CLOSED', '协作画布服务已关闭。', 503)
    }
    if (!this.#config.enabled) {
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_DISABLED',
        '协作画布尚未启用，请先在「设置 → 开发者 → 协作画布」或个人智能体空间中开启。',
        409,
      )
    }
    if (this.#harness && this.#harness.connected) {
      return this.#harness
    }
    if (this.#connecting) {
      return this.#connecting
    }

    this.#ensureWorkspaceDirSync()
    this.#daemonState = 'connecting'
    this.#daemonError = null
    this.#emitState()

    const connectPromise = (async () => {
      try {
        const runtime = this.#bundledRuntime
          ? {
              dir: this.#bundledRuntime.dir,
              version: this.#bundledRuntime.version,
              ...(this.#bundledRuntime.protocols ? { protocols: this.#bundledRuntime.protocols } : {}),
            }
          : undefined

        const harness = await createHarness({
          harness: OPEN_ARTIFACT_HARNESS_NAME,
          agentName: 'ClinMesh Assistant',
          commands: ['open-artifact'],
          caps: {
            wake: { resume: true },
            tools: 'native',
            library: 'own',
          },
          profile: {
            title: 'ClinMesh',
            level: 'L3',
            entry: 'harness-api',
            wake: ['live', 'inbox'],
          },
          embed: {
            origins: this.#trustedOrigins,
            mode: 'frame',
            remote: this.#config.allowRemoteTypes ? 'allow' : 'deny',
          },
          home: this.#home,
          autoStart: startIfStopped && this.#config.autoStart,
          ...(runtime ? { runtime } : {}),
          ...(this.#daemonBin ? { daemon: { bin: this.#daemonBin } } : {}),
          log: (line) => {
            this.#onReport?.('open-artifact:log', line)
          },
          wake: async (params) => {
            if (!this.#wakeHandler) return 'failed'
            return this.#wakeHandler(params)
          },
          open: (request: OpenRequest) => {
            const artifactId = extractArtifactIdFromUrl(request.url)
            const event: OpenArtifactHostOpenEvent = {
              type: 'host-open',
              sessionId: request.session,
              artifactId,
              url: request.url,
              viewUrl: request.viewUrl,
              title: request.title ?? artifactId,
              artifactType: null,
              embedOrigins: this.getEmbedOrigins(),
              openedAt: new Date().toISOString(),
            }
            this.#emit(event)
            return true
          },
          ...this.#harnessOverrides,
        })

        harness.on('state', (state) => {
          if (state === 'connected') {
            this.#daemonState = 'connected'
            this.#daemonError = null
            void readDaemon(this.#home)
              .then((daemon) => {
                this.#daemonUrl = daemon?.url ?? this.#daemonUrl
              })
              .catch(() => undefined)
              .finally(() => {
                void this.#refreshEmbedOrigins(harness).finally(() => this.#emitState())
              })
          } else if (state === 'stopped') {
            this.#daemonState = 'stopped'
            this.#daemonUrl = null
            this.#emitState()
          } else {
            this.#daemonState = 'connecting'
            this.#emitState()
          }
        })

        harness.on('artifact', (report: ArtifactReport) => {
          this.#emit({
            type: 'artifact-changed',
            change: report.change,
            sessionId: report.session,
            artifactId: report.artifact.id,
            url: report.artifact.url,
            title: report.artifact.title,
            artifactType: report.artifact.type,
            updatedAt: report.artifact.updatedAt,
          })
        })

        harness.on('event', (event: unknown) => {
          const parsed = embedOriginsEventSchema.safeParse(event)
          if (parsed.success) {
            this.#embedOrigins = new Set(parsed.data.origins)
            this.#emitState()
          }
        })

        await harness.ready()
        this.#harness = harness
        this.#daemonState = 'connected'
        const daemon = await readDaemon(this.#home)
        this.#daemonUrl = daemon?.url ?? null
        await this.#refreshEmbedOrigins(harness)

        // Re-attach any active ClinMesh sessions
        for (const [sessionId, workspace] of this.#attachedSessions.entries()) {
          await harness.attach({ session: sessionId, workspace, status: 'idle' }).catch(() => undefined)
        }

        this.#emitState()
        return harness
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.#daemonState = 'error'
        this.#daemonError = message
        this.#emitState()
        throw new OpenArtifactServiceError(
          'OPEN_ARTIFACT_UNAVAILABLE',
          `无法连接或启动协作画布本地编辑服务：${message}`,
          503,
        )
      } finally {
        this.#connecting = null
      }
    })()

    this.#connecting = connectPromise
    return connectPromise
  }

  async startDaemon(): Promise<OpenArtifactStatusResponse> {
    if (!this.#config.enabled) {
      this.applyConfig({ enabled: true })
    }
    const harness = await this.#ensureConnected(true)
    if (harness.daemon.stopped) {
      await harness.daemon.start()
    }
    await this.#refreshEmbedOrigins(harness)
    return this.getStatus()
  }

  async stopDaemon(): Promise<OpenArtifactStatusResponse> {
    if (this.#harness) {
      try {
        await this.#harness.daemon.stop()
      } catch {
        // Ignore stop errors if already stopped
      }
      this.#disconnectHarness()
    }
    this.#daemonState = this.#config.enabled ? 'stopped' : 'disabled'
    this.#daemonUrl = null
    this.#daemonError = null
    this.#emitState()
    return this.getStatus()
  }

  async restartDaemon(): Promise<OpenArtifactStatusResponse> {
    if (!this.#config.enabled) {
      this.applyConfig({ enabled: true })
    }
    const harness = await this.#ensureConnected(true)
    await harness.daemon.restart()
    await this.#refreshEmbedOrigins(harness)
    const daemon = await readDaemon(this.#home)
    this.#daemonUrl = daemon?.url ?? null
    this.#daemonState = 'connected'
    this.#daemonError = null
    this.#emitState()
    return this.getStatus()
  }

  async attachSession(sessionId: string, title?: string, status: SessionStatus = 'idle'): Promise<void> {
    if (!this.#config.enabled) return
    this.#ensureWorkspaceDirSync()
    this.#attachedSessions.set(sessionId, this.#workspaceDir)
    if (this.#harness?.connected) {
      await this.#harness.attach({
        session: sessionId,
        workspace: this.#workspaceDir,
        ...(title ? { title } : {}),
        status,
      }).catch(() => undefined)
    }
  }

  async setSessionStatus(sessionId: string, status: SessionStatus): Promise<void> {
    if (!this.#config.enabled || !this.#harness?.connected) return
    const workspace = this.#attachedSessions.get(sessionId) ?? this.#workspaceDir
    await this.#harness.status({ session: sessionId, workspace }, status).catch(() => undefined)
  }

  async detachSession(sessionId: string): Promise<void> {
    const workspace = this.#attachedSessions.get(sessionId)
    this.#attachedSessions.delete(sessionId)
    if (this.#harness?.connected && workspace) {
      await this.#harness.detach({ session: sessionId, workspace }).catch(() => undefined)
    }
  }

  #recordRootForOwner(
    rootDir: string,
    owner: { actorId: string | null; sessionId: string; workspaceId: string | null },
    artifactId?: string,
  ): void {
    const resolvedRoot = resolve(rootDir)
    const existing = this.#trackedRootsBySession.get(owner.sessionId)
    if (existing === undefined) {
      this.#trackedRootsBySession.set(owner.sessionId, {
        actorId: owner.actorId,
        workspaceId: owner.workspaceId,
        roots: new Set([resolvedRoot]),
      })
    } else {
      if (owner.actorId !== null && existing.actorId === null) {
        existing.actorId = owner.actorId
      }
      if (owner.workspaceId !== null && existing.workspaceId === null) {
        existing.workspaceId = owner.workspaceId
      }
      if (existing.actorId === null || owner.actorId === null || existing.actorId === owner.actorId) {
        existing.roots.add(resolvedRoot)
      }
    }
    if (artifactId !== undefined && artifactId.length > 0) {
      this.#artifactOwnerById.set(artifactId, {
        actorId: owner.actorId,
        sessionId: owner.sessionId,
        workspaceId: owner.workspaceId,
        root: resolvedRoot,
      })
    }
  }

  #recordRootsFromResult(result: unknown, owner: OpenArtifactOwnerScope): void {
    const visit = (value: unknown, depth: number) => {
      if (depth > 4) return
      if (Array.isArray(value)) {
        for (const item of value) visit(item, depth + 1)
        return
      }
      const parsedRecord = plainRecordSchema.safeParse(value)
      if (!parsedRecord.success) return
      const rec = parsedRecord.data
      const parsedId = nonEmptyTrimmedStringSchema.safeParse(rec.id)
      const parsedUrl = artifactUrlSchema.safeParse(rec.url)
      const parsedRoot = absoluteRootPathSchema.safeParse(rec.root)
      const recId = parsedId.success
        ? parsedId.data
        : parsedUrl.success
          ? extractArtifactIdFromUrl(parsedUrl.data)
          : undefined
      if (parsedRoot.success) {
        this.#recordRootForOwner(
          parsedRoot.data,
          { actorId: owner.actorId, sessionId: owner.sessionId, workspaceId: owner.workspaceId ?? null },
          recId,
        )
      } else if (recId !== undefined) {
        const existing = this.#artifactOwnerById.get(recId)
        if (existing === undefined) {
          this.#artifactOwnerById.set(recId, {
            actorId: owner.actorId,
            sessionId: owner.sessionId,
            workspaceId: owner.workspaceId ?? null,
            root: null,
          })
        }
      }
      for (const child of Object.values(rec)) {
        if (typeof child === 'object' && child !== null) {
          visit(child, depth + 1)
        }
      }
    }
    visit(result, 0)
  }

  async assertArtifactOwnedBySession(artifactId: string, owner: OpenArtifactOwnerScope): Promise<void> {
    const cached = this.#artifactOwnerById.get(artifactId)
    if (cached !== undefined) {
      const actorMatches = cached.actorId === null || cached.actorId === owner.actorId
      const workspaceMatches = owner.workspaceId === undefined || cached.workspaceId === null || cached.workspaceId === owner.workspaceId
      if (cached.sessionId === owner.sessionId && actorMatches && workspaceMatches) {
        return
      }
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_FORBIDDEN',
        '无权访问其他账号或未归属当前会话的协作画布产物。',
        403,
      )
    }

    const summary = await this.getArtifactSummary(artifactId, { startIfStopped: false })
    if (summary === null || !summary.ownedByClinMesh || summary.sessionId !== owner.sessionId) {
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_FORBIDDEN',
        '无权访问其他账号或未归属当前会话的协作画布产物。',
        403,
      )
    }
    const existing = this.#artifactOwnerById.get(artifactId)
    this.#artifactOwnerById.set(artifactId, {
      actorId: owner.actorId,
      sessionId: owner.sessionId,
      workspaceId: owner.workspaceId ?? existing?.workspaceId ?? null,
      root: existing?.root ?? null,
    })
  }

  #filterToolResultToOwner(
    toolName: 'Artifact' | 'ArtifactData' | 'ArtifactComments',
    args: Record<string, unknown>,
    result: ToolCallResult,
    owner: OpenArtifactOwnerScope,
  ): ToolCallResult {
    if (toolName !== 'Artifact') {
      return result
    }
    const parsedRecord = plainRecordSchema.safeParse(result)
    if (!parsedRecord.success) {
      return result
    }
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : 'publish'
    if (action !== 'list' && action !== 'quickstart') {
      return result
    }
    const rec = parsedRecord.data
    const filterList = (items: readonly unknown[]): unknown[] => items.filter((entry) => {
      const parsedEntry = artifactOwnerEntrySchema.safeParse(entry)
      if (!parsedEntry.success) return false
      const item = parsedEntry.data
      if (item.owner?.harness === OPEN_ARTIFACT_HARNESS_NAME && item.owner.session === owner.sessionId) {
        return true
      }
      const id = item.id !== undefined
        ? item.id
        : item.url !== undefined && item.url.startsWith('open-artifact://artifact/')
          ? extractArtifactIdFromUrl(item.url)
          : null
      if (id !== null) {
        const cached = this.#artifactOwnerById.get(id)
        if (cached !== undefined && cached.sessionId === owner.sessionId && (cached.actorId === null || cached.actorId === owner.actorId)) {
          return true
        }
      }
      return false
    })

    return {
      ...result,
      ...(Array.isArray(rec.artifacts) ? { artifacts: filterList(rec.artifacts) } : {}),
      ...(Array.isArray(rec.similar) ? { similar: filterList(rec.similar) } : {}),
      ...(Array.isArray(rec.existing) ? { existing: filterList(rec.existing) } : {}),
    }
  }

  async callTool(
    toolName: 'Artifact' | 'ArtifactData' | 'ArtifactComments',
    args: Record<string, unknown>,
    owner: OpenArtifactOwnerScope,
  ): Promise<ToolCallResult> {
    assertSafeOpenArtifactToolArgs(toolName, args)

    const targetUrl = typeof args.url === 'string' && args.url.trim().length > 0
      ? args.url.trim()
      : null
    if (targetUrl !== null) {
      const targetArtifactId = extractArtifactIdFromUrl(targetUrl)
      if (targetArtifactId.length === 0) {
        throw new OpenArtifactServiceError('OPEN_ARTIFACT_FORBIDDEN', '无效的协作画布产物地址。', 403)
      }
      await this.assertArtifactOwnedBySession(targetArtifactId, owner)
    } else if (toolName === 'ArtifactData') {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_FORBIDDEN', 'ArtifactData 必须指定当前会话拥有的产物 url。', 403)
    }

    const harness = await this.#ensureConnected(true)
    this.#ensureWorkspaceDirSync()
    const caller: SessionParams = {
      session: owner.sessionId,
      workspace: this.#workspaceDir,
    }
    if (!this.#attachedSessions.has(owner.sessionId)) {
      this.#attachedSessions.set(owner.sessionId, this.#workspaceDir)
      await harness.attach({ session: owner.sessionId, workspace: this.#workspaceDir, status: 'running' }).catch(() => undefined)
    }
    const rawResult = await harness.call(toolName, args, caller)
    const filtered = this.#filterToolResultToOwner(toolName, args, rawResult, owner)
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : 'publish'
    if (toolName === 'Artifact' && (action === 'publish' || action === 'read' || action === 'open')) {
      this.#recordRootsFromResult(filtered, owner)
    }
    return filtered
  }

  async #readDaemonStateOrStart(startIfStopped: boolean): Promise<Pick<DaemonState, 'url' | 'token'> | null> {
    const existing = await readDaemon(this.#home)
    if (existing?.url && existing.token) {
      return existing
    }
    if (!startIfStopped || !this.#config.enabled) {
      return null
    }
    const runtime = this.#bundledRuntime
      ? {
          dir: this.#bundledRuntime.dir,
          version: this.#bundledRuntime.version,
          ...(this.#bundledRuntime.protocols ? { protocols: this.#bundledRuntime.protocols } : {}),
        }
      : undefined
    return ensureDaemon({
      home: this.#home,
      ...(runtime ? { runtime } : {}),
      ...(this.#daemonBin ? { bin: this.#daemonBin } : {}),
    })
  }

  async #libraryRequest(
    routeName: string,
    options: {
      method?: 'GET' | 'POST'
      query?: Record<string, string | undefined>
      body?: unknown
      startIfStopped?: boolean
    } = {},
  ): Promise<Response> {
    const state = await this.#readDaemonStateOrStart(options.startIfStopped ?? false)
    if (!state) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_STOPPED', '协作画布本地编辑服务当前未运行。', 503)
    }
    const url = new URL(`/api/open-artifact.${routeName}`, state.url)
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined && v.length > 0) url.searchParams.set(k, v)
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${state.token}`,
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }
    return fetch(url, {
      method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    })
  }

  async #libraryJson<T>(
    routeName: string,
    schema: z.ZodType<T>,
    options: {
      method?: 'GET' | 'POST'
      query?: Record<string, string | undefined>
      body?: unknown
      startIfStopped?: boolean
    } = {},
  ): Promise<T> {
    const resp = await this.#libraryRequest(routeName, options)
    let rawPayload: unknown
    let jsonValid = true
    try {
      rawPayload = await resp.json()
    } catch {
      jsonValid = false
      rawPayload = undefined
    }
    if (!resp.ok) {
      const status = resp.status === 404 ? 404 : resp.status === 403 ? 403 : resp.status === 400 ? 400 : 502
      const errBody = jsonValid ? libraryErrorBodySchema.safeParse(rawPayload) : null
      throw new OpenArtifactServiceError(
        errBody?.success && errBody.data.code ? errBody.data.code : 'OPEN_ARTIFACT_DAEMON_ERROR',
        errBody?.success && errBody.data.message ? errBody.data.message : `协作画布本地编辑服务返回 HTTP ${resp.status}`,
        status,
      )
    }
    if (!jsonValid) {
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_INVALID_RESPONSE',
        `协作画布本地编辑服务响应不是有效的 JSON（${routeName}）。`,
        502,
      )
    }
    const parsed = schema.safeParse(rawPayload)
    if (!parsed.success) {
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_INVALID_RESPONSE',
        `协作画布本地编辑服务返回了不符合协议格式的响应（${routeName}）。`,
        502,
      )
    }
    return parsed.data
  }

  #mapArtifactView(view: ParsedLibraryArtifactView): OpenArtifactSummary {
    const ownedByClinMesh = view.owner?.harness === OPEN_ARTIFACT_HARNESS_NAME
    const ownerSessionId = ownedByClinMesh ? (view.owner?.session ?? null) : null
    if (ownedByClinMesh && ownerSessionId !== null && ownerSessionId.length > 0) {
      const existing = this.#artifactOwnerById.get(view.id)
      const rootDir = view.root && isAbsolute(view.root) ? resolve(view.root) : (existing?.root ?? null)
      if (rootDir !== null) {
        this.#recordRootForOwner(
          rootDir,
          {
            actorId: existing?.actorId ?? null,
            sessionId: ownerSessionId,
            workspaceId: existing?.workspaceId ?? null,
          },
          view.id,
        )
      } else if (existing === undefined) {
        this.#artifactOwnerById.set(view.id, {
          actorId: null,
          sessionId: ownerSessionId,
          workspaceId: null,
          root: null,
        })
      }
    }
    return {
      id: view.id,
      url: view.url,
      viewUrl: view.view_url ?? null,
      publicUrl: view.remote?.url ?? null,
      title: view.title || view.id,
      type: view.type,
      sessionId: ownerSessionId,
      ownedByClinMesh,
      pinned: Boolean(view.pinned),
      hasThumbnail: Boolean(view.thumbnail),
      thumbnailStamp: view.thumbnail ?? null,
      updatedAt: view.updatedAt ?? null,
    }
  }

  #mapTypeView(view: ParsedLibraryTypeView): OpenArtifactTypeInfo {
    const starter = BUILTIN_TYPE_STARTERS[view.id]
    return {
      id: view.id,
      title: starter?.zhTitle ?? view.title ?? view.id,
      description: view.description ?? '',
      remote: Boolean(view.remote),
      commandText: `/canvas ${view.id} `,
      starterPrompt: starter?.promptZh ?? `请使用协作画布 (${view.id}) 创建：`,
    }
  }

  async listArtifactsAndTypes(): Promise<OpenArtifactListResponse> {
    if (!this.#config.enabled) {
      return { types: [], artifacts: [], embedOrigins: [] }
    }
    const daemon = await readDaemon(this.#home)
    if (!daemon) {
      return { types: [], artifacts: [], embedOrigins: this.getEmbedOrigins() }
    }
    try {
      const [listRes, typesRes] = await Promise.all([
        this.#libraryJson(LIBRARY_ROUTES.artifacts, libraryArtifactsResponseSchema),
        this.#libraryJson(LIBRARY_ROUTES.types, libraryTypesResponseSchema),
      ])
      const artifacts = listRes.artifacts.map(a => this.#mapArtifactView(a))
      const types = typesRes.types
        .filter(t => t.enabled !== false && (!t.remote || this.#config.allowRemoteTypes))
        .map(t => this.#mapTypeView(t))
      return {
        types,
        artifacts,
        embedOrigins: this.getEmbedOrigins(),
      }
    } catch {
      return { types: [], artifacts: [], embedOrigins: this.getEmbedOrigins() }
    }
  }

  async getStatus(): Promise<OpenArtifactStatusResponse> {
    const existing = await readDaemon(this.#home)
    const validExistingOrigin = existing?.url ? extractHttpOrigin(existing.url) : null
    const safeExistingUrl = validExistingOrigin !== null && existing?.url ? existing.url : null
    if (this.#config.enabled && this.#harness === null) {
      // Opportunistically detect an already-running daemon without forcing auto-start during passive status check.
      if (safeExistingUrl !== null && validExistingOrigin !== null) {
        this.#daemonUrl = safeExistingUrl
        this.#embedOrigins.add(validExistingOrigin)
        if (this.#daemonState === 'stopped') {
          void this.#ensureConnected(false).catch(() => undefined)
        }
      }
    }
    const listed = await this.listArtifactsAndTypes()
    return {
      config: this.getConfig(),
      defaults: this.getDefaultConfig(),
      runtimeAvailable: this.#bundledRuntime !== null || this.#daemonBin !== undefined || existing !== null,
      runtimeVersion: this.#bundledRuntime?.version ?? existing?.version ?? null,
      daemonState: this.#daemonState,
      daemonUrl: this.#daemonUrl ?? safeExistingUrl,
      daemonError: this.#daemonError,
      workspaceDir: this.#workspaceDir,
      embedOrigins: listed.embedOrigins,
      types: listed.types,
      artifacts: listed.artifacts,
    }
  }

  async getArtifactSummary(
    id: string,
    options: { startIfStopped?: boolean } = {},
  ): Promise<OpenArtifactSummary | null> {
    if (!this.#config.enabled) {
      return null
    }
    const startIfStopped = options.startIfStopped ?? false
    if (!startIfStopped) {
      const daemon = await readDaemon(this.#home)
      if (!daemon) return null
    }
    try {
      const detail = await this.#libraryJson(LIBRARY_ROUTES.artifact, libraryArtifactViewSchema, {
        query: { id },
        startIfStopped,
      })
      return this.#mapArtifactView(detail)
    } catch (error) {
      if (error instanceof OpenArtifactServiceError && error.status === 404) {
        return null
      }
      throw error
    }
  }

  async openArtifact(id: string): Promise<OpenArtifactOpenResponse> {
    const harness = await this.#ensureConnected(true)
    await this.#refreshEmbedOrigins(harness)
    const opened = await this.#libraryJson(LIBRARY_ROUTES.open, libraryOpenResponseSchema, {
      body: { id, host: false },
      startIfStopped: true,
    })
    const detail = await this.#libraryJson(LIBRARY_ROUTES.artifact, libraryArtifactViewSchema, {
      query: { id },
      startIfStopped: true,
    })
    const artifact = this.#mapArtifactView(detail)
    const viewUrl = opened.view_url ?? artifact.viewUrl
    if (!viewUrl) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_NO_VIEW_URL', '未能获取该产物的可嵌入视图地址。', 502)
    }
    const origins = this.getEmbedOrigins()
    if (origins.length === 0 || !isValidUrlInEmbedOrigins(viewUrl, origins)) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_UNTRUSTED_ORIGIN', '目标视图地址不在守护进程授权的嵌入源白名单中。', 403)
    }
    return {
      artifact,
      viewUrl,
      embedOrigins: origins,
    }
  }

  async updateArtifactMetadata(
    id: string,
    patch: UpdateOpenArtifactMetadataRequest,
  ): Promise<OpenArtifactSummary> {
    await this.#ensureConnected(true)
    const updated = await this.#libraryJson(LIBRARY_ROUTES.update, libraryArtifactViewSchema, {
      body: {
        id,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      },
      startIfStopped: true,
    })
    return this.#mapArtifactView(updated)
  }

  async deleteArtifact(id: string): Promise<{ deleted: true; id: string }> {
    await this.#ensureConnected(true)
    await this.#libraryJson(LIBRARY_ROUTES.delete, libraryDeleteResponseSchema, {
      body: { id },
      startIfStopped: true,
    })
    return { deleted: true, id }
  }

  async fetchArtifactThumbnail(id: string, version?: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    if (!this.#config.enabled) return null
    let resp: Response
    try {
      resp = await this.#libraryRequest(LIBRARY_ROUTES.thumbnail, {
        query: { id, v: version },
        startIfStopped: false,
      })
    } catch {
      return null
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined)
      return null
    }
    const contentType = normalizeThumbnailMime(resp.headers.get('content-type'))
    if (contentType === null) {
      await resp.body?.cancel().catch(() => undefined)
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_UNSAFE_THUMBNAIL',
        '缩略图 MIME 类型不受支持（仅允许 PNG/JPEG/WebP/GIF 光栅图片）。',
        502,
      )
    }
    const bytes = await readResponseBytesWithCap(resp, MAX_THUMBNAIL_BYTES)
    if (!matchesRasterMagicBytes(contentType, bytes)) {
      throw new OpenArtifactServiceError(
        'OPEN_ARTIFACT_UNSAFE_THUMBNAIL',
        '缩略图文件魔数与声明的图片格式不匹配，已拒绝返回。',
        502,
      )
    }
    return { bytes, contentType }
  }

  // ── Strictly Path-Jailed Workspace File Access (ONLY owner-scoped daemon artifact roots & read-only Open Artifact skills) ──

  #getReadOnlyGuideDirs(): string[] {
    const dirs: string[] = []
    if (this.#bundledRuntime) {
      const typesDir = join(this.#bundledRuntime.dir, 'vendor', 'artifact-types')
      if (existsSync(typesDir)) dirs.push(typesDir)
      const refDir = join(this.#bundledRuntime.dir, 'reference')
      if (existsSync(refDir)) dirs.push(refDir)
      dirs.push(this.#bundledRuntime.dir)
    }
    const sharedRuntimeDir = join(this.#home, 'runtime')
    if (existsSync(sharedRuntimeDir)) dirs.push(sharedRuntimeDir)
    const installedTypesDir = join(this.#home, 'types')
    if (existsSync(installedTypesDir)) dirs.push(installedTypesDir)
    return dirs
  }

  async #syncTrackedRootsForOwner(owner: OpenArtifactOwnerScope | string | undefined): Promise<void> {
    if (owner === undefined) return
    const sessionId = typeof owner === 'string' ? owner : owner.sessionId
    const entry = this.#trackedRootsBySession.get(sessionId)
    if (entry !== undefined && entry.roots.size > 0) return
    await this.listArtifactsAndTypes().catch(() => undefined)
  }

  #getOwnedRoots(owner: OpenArtifactOwnerScope | string | undefined): readonly string[] {
    if (owner === undefined) return []
    const sessionId = typeof owner === 'string' ? owner : owner.sessionId
    const entry = this.#trackedRootsBySession.get(sessionId)
    if (entry === undefined) return []
    if (typeof owner !== 'string') {
      if (entry.actorId !== null && entry.actorId !== owner.actorId) {
        return []
      }
      if (owner.workspaceId !== undefined && entry.workspaceId !== null && entry.workspaceId !== owner.workspaceId) {
        return []
      }
    }
    return [...entry.roots]
  }

  #assertAllowedArtifactPath(
    rawPath: string,
    mode: 'read' | 'write',
    owner?: OpenArtifactOwnerScope | string,
  ): {
    resolvedPath: string
    matchedArtifactRoot: string | null
  } {
    const trimmed = rawPath.trim()
    if (trimmed.length === 0 || trimmed.includes('\0')) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_PATH_FORBIDDEN', '文件路径为空或包含非法字符。', 400)
    }
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(this.#workspaceDir, trimmed)

    // Check against owner-scoped daemon-tracked artifact roots (read + write)
    for (const root of this.#getOwnedRoots(owner)) {
      if (!isPathInsideDir(candidate, root)) continue
      const rel = relative(canonicalizeExistingOrAncestor(root), canonicalizeExistingOrAncestor(candidate))
      const segments = rel.split(/[/\\]+/).filter(Boolean)
      if (segments.some(seg => seg === '..')) {
        throw new OpenArtifactServiceError('OPEN_ARTIFACT_PATH_FORBIDDEN', '禁止路径穿越访问。', 403)
      }
      if (mode === 'write') {
        if (segments.length === 0) {
          throw new OpenArtifactServiceError('OPEN_ARTIFACT_PATH_FORBIDDEN', '目标路径必须是产物目录内的具体文件。', 400)
        }
        if (FORBIDDEN_ROOT_SUBDIRS.has(segments[0]!) || FORBIDDEN_ROOT_FILES.has(segments[0]!)) {
          throw new OpenArtifactServiceError(
            'OPEN_ARTIFACT_PATH_FORBIDDEN',
            `禁止直接写入 Open Artifact 内部保留目录或标记文件（${segments[0]}）。`,
            403,
          )
        }
      }
      return { resolvedPath: canonicalizeExistingOrAncestor(candidate), matchedArtifactRoot: root }
    }

    // For READ ONLY: also allow Open Artifact's own bundled SKILL.md & reference/*.md guides
    if (mode === 'read') {
      const guideDirs = this.#getReadOnlyGuideDirs()
      for (const dir of guideDirs) {
        if (isPathInsideDir(candidate, dir)) {
          const canon = canonicalizeExistingOrAncestor(candidate)
          // For top-level bundledRuntime.dir, only allow SKILL.md / README.md / reference/** / vendor/artifact-types/**
          if (this.#bundledRuntime && normalizePathForCompare(dir) === normalizePathForCompare(this.#bundledRuntime.dir)) {
            const rel = relative(canonicalizeExistingOrAncestor(dir), canon).replaceAll('\\', '/')
            if (
              rel !== 'SKILL.md'
              && rel !== 'README.md'
              && !rel.startsWith('reference/')
              && !rel.startsWith('vendor/artifact-types/')
            ) {
              continue
            }
          }
          return { resolvedPath: canon, matchedArtifactRoot: null }
        }
      }
    }

    throw new OpenArtifactServiceError(
      'OPEN_ARTIFACT_PATH_FORBIDDEN',
      mode === 'write'
        ? '仅允许写入当前会话在 Open Artifact 守护进程中已创建产物的 <root> 目录内文件（请先调用 Artifact publish 获取 root）。'
        : '仅允许读取当前会话已登记 Open Artifact 产物目录或 Open Artifact 类型规范（SKILL.md / reference/）内的文件。',
      403,
    )
  }

  async listArtifactFiles(
    dirPath: string,
    owner?: OpenArtifactOwnerScope,
  ): Promise<Array<{ path: string; kind: 'file' | 'dir'; bytes: number }>> {
    await this.#syncTrackedRootsForOwner(owner)
    const { resolvedPath } = this.#assertAllowedArtifactPath(dirPath, 'read', owner)
    const results: Array<{ path: string; kind: 'file' | 'dir'; bytes: number }> = []
    const walk = async (current: string, depth: number) => {
      if (depth > 4 || results.length >= 200) return
      const entries = await readdir(current, { withFileTypes: true })
      for (const entry of entries) {
        if (results.length >= 200) break
        if (FORBIDDEN_ROOT_SUBDIRS.has(entry.name)) continue
        const full = join(current, entry.name)
        const rel = relative(resolvedPath, full).replaceAll('\\', '/')
        if (entry.isDirectory()) {
          results.push({ path: rel, kind: 'dir', bytes: 0 })
          await walk(full, depth + 1)
        } else if (entry.isFile()) {
          const st = await stat(full).catch(() => null)
          results.push({ path: rel, kind: 'file', bytes: st?.size ?? 0 })
        }
      }
    }
    await walk(resolvedPath, 0)
    return results
  }

  async readArtifactFile(
    filePath: string,
    owner?: OpenArtifactOwnerScope,
  ): Promise<{ path: string; content: string; bytes: number }> {
    await this.#syncTrackedRootsForOwner(owner)
    const { resolvedPath } = this.#assertAllowedArtifactPath(filePath, 'read', owner)
    const st = await stat(resolvedPath).catch(() => null)
    if (!st || !st.isFile()) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_FILE_NOT_FOUND', '指定的产物文件不存在。', 404)
    }
    if (st.size > MAX_WORKSPACE_FILE_BYTES) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_FILE_TOO_LARGE', '文件体积超过 1 MiB 读取上限。', 400)
    }
    const content = await readFile(resolvedPath, 'utf8')
    return { path: resolvedPath, content, bytes: st.size }
  }

  async writeArtifactFile(
    filePath: string,
    content: string,
    owner: OpenArtifactOwnerScope | string,
  ): Promise<{ path: string; bytes: number; notifiedDaemon: boolean }> {
    const sessionId = typeof owner === 'string' ? owner : owner.sessionId
    await this.#syncTrackedRootsForOwner(owner)
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > MAX_WORKSPACE_FILE_BYTES) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_FILE_TOO_LARGE', '单次写入文件超过 1 MiB 上限。', 400)
    }
    const { resolvedPath } = this.#assertAllowedArtifactPath(filePath, 'write', owner)
    await mkdir(dirname(resolvedPath), { recursive: true })
    await writeFile(resolvedPath, content, 'utf8')

    let notifiedDaemon = false
    if (this.#harness?.connected) {
      try {
        await this.#harness.wrote([resolvedPath], {
          session: sessionId,
          workspace: this.#workspaceDir,
        })
        notifiedDaemon = true
      } catch {
        // Non-fatal if daemon watch picks up filesystem change directly
      }
    }
    return { path: resolvedPath, bytes, notifiedDaemon }
  }

  registerTrustedRootForTest(rootDir: string, owner: OpenArtifactOwnerScope): void {
    this.#recordRootForOwner(rootDir, {
      actorId: owner.actorId,
      sessionId: owner.sessionId,
      workspaceId: owner.workspaceId ?? null,
    })
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#listeners.clear()
    this.#disconnectHarness()
  }
}
