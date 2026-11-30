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
  type ArtifactView,
  type DaemonState,
  type SessionParams,
  type SessionStatus,
  type ToolCallResult,
  type TypeView,
  type WakeDeliverParams,
} from '@open-artifact/protocol'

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
const FORBIDDEN_ROOT_SUBDIRS = new Set(['_blobs', '_agent', '.git', 'node_modules'])
const FORBIDDEN_ROOT_FILES = new Set(['.artifact.json'])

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
    const pkg = req(pkgPath) as {
      version?: string
      openArtifact?: { protocols?: { min: number; max: number } }
    }
    if (typeof pkg.version !== 'string' || pkg.version.length === 0) return null
    if (!existsSync(join(dir, 'scripts', 'open-artifact.mjs'))) return null
    return {
      dir,
      version: pkg.version,
      protocols: pkg.openArtifact?.protocols,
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
  #trackedRoots = new Set<string>()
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

  async #refreshEmbedOrigins(harness: Harness): Promise<void> {
    try {
      if (harness.features.includes('embed.origins')) {
        const res = await harness.embedOrigins()
        this.#embedOrigins = new Set(res.origins)
      } else {
        const daemon = await readDaemon(this.#home)
        if (daemon?.url) {
          this.#embedOrigins = new Set([new URL(daemon.url).origin])
        }
      }
    } catch {
      const daemon = await readDaemon(this.#home)
      if (daemon?.url) {
        this.#embedOrigins = new Set([new URL(daemon.url).origin])
      }
    }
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
            if (request.viewUrl) {
              try {
                this.#embedOrigins.add(new URL(request.viewUrl).origin)
              } catch {
                // Ignore malformed url
              }
            }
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
          if (report.artifact.viewUrl) {
            try {
              this.#embedOrigins.add(new URL(report.artifact.viewUrl).origin)
            } catch {
              // Ignore
            }
          }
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

        harness.on('event', (event) => {
          if (event.type === 'embed/origins' && Array.isArray((event as { origins?: unknown }).origins)) {
            this.#embedOrigins = new Set((event as { origins: string[] }).origins)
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

  #recordRootsFromResult(result: unknown): void {
    if (typeof result !== 'object' || result === null) return
    const visit = (value: unknown, depth: number) => {
      if (depth > 4 || typeof value !== 'object' || value === null) return
      if (Array.isArray(value)) {
        for (const item of value) visit(item, depth + 1)
        return
      }
      const rec = value as Record<string, unknown>
      if (typeof rec.root === 'string' && rec.root.trim().length > 0 && isAbsolute(rec.root)) {
        this.#trackedRoots.add(resolve(rec.root))
      }
      if (typeof rec.view_url === 'string') {
        try {
          this.#embedOrigins.add(new URL(rec.view_url).origin)
        } catch {
          // Ignore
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

  async callTool(
    toolName: 'Artifact' | 'ArtifactData' | 'ArtifactComments',
    args: Record<string, unknown>,
    sessionId: string,
  ): Promise<ToolCallResult> {
    const harness = await this.#ensureConnected(true)
    this.#ensureWorkspaceDirSync()
    const caller: SessionParams = {
      session: sessionId,
      workspace: this.#workspaceDir,
    }
    if (!this.#attachedSessions.has(sessionId)) {
      this.#attachedSessions.set(sessionId, this.#workspaceDir)
      await harness.attach({ session: sessionId, workspace: this.#workspaceDir, status: 'running' }).catch(() => undefined)
    }
    const result = await harness.call(toolName, args, caller)
    this.#recordRootsFromResult(result)
    return result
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
    options: {
      method?: 'GET' | 'POST'
      query?: Record<string, string | undefined>
      body?: unknown
      startIfStopped?: boolean
    } = {},
  ): Promise<T> {
    const resp = await this.#libraryRequest(routeName, options)
    const payload = (await resp.json().catch(() => ({}))) as T & { code?: string; message?: string }
    if (!resp.ok) {
      const status = resp.status === 404 ? 404 : resp.status === 403 ? 403 : resp.status === 400 ? 400 : 502
      throw new OpenArtifactServiceError(
        payload.code ?? 'OPEN_ARTIFACT_DAEMON_ERROR',
        payload.message ?? `协作画布本地编辑服务返回 HTTP ${resp.status}`,
        status,
      )
    }
    return payload
  }

  #mapArtifactView(view: ArtifactView): OpenArtifactSummary {
    if (view.root && isAbsolute(view.root)) {
      this.#trackedRoots.add(resolve(view.root))
    }
    if (view.view_url) {
      try {
        this.#embedOrigins.add(new URL(view.view_url).origin)
      } catch {
        // Ignore
      }
    }
    return {
      id: view.id,
      url: view.url,
      viewUrl: view.view_url ?? null,
      publicUrl: view.remote?.url ?? null,
      title: view.title || view.id,
      type: view.type,
      sessionId: view.owner?.harness === OPEN_ARTIFACT_HARNESS_NAME ? (view.owner.session ?? null) : null,
      ownedByClinMesh: view.owner?.harness === OPEN_ARTIFACT_HARNESS_NAME,
      pinned: Boolean(view.pinned),
      hasThumbnail: Boolean(view.thumbnail),
      thumbnailStamp: view.thumbnail ?? null,
      updatedAt: view.updatedAt ?? null,
    }
  }

  #mapTypeView(view: TypeView): OpenArtifactTypeInfo {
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
        this.#libraryJson<{ artifacts?: ArtifactView[] }>(LIBRARY_ROUTES.artifacts),
        this.#libraryJson<{ types?: TypeView[] }>(LIBRARY_ROUTES.types),
      ])
      const artifacts = (listRes.artifacts ?? []).map(a => this.#mapArtifactView(a))
      const types = (typesRes.types ?? [])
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
    if (this.#config.enabled && this.#harness === null) {
      // Opportunistically detect an already-running daemon without forcing auto-start during passive status check.
      if (existing?.url) {
        this.#daemonUrl = existing.url
        try {
          this.#embedOrigins.add(new URL(existing.url).origin)
        } catch {
          // Ignore
        }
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
      daemonUrl: this.#daemonUrl ?? existing?.url ?? null,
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
      const detail = await this.#libraryJson<ArtifactView>(LIBRARY_ROUTES.artifact, {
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
    const opened = await this.#libraryJson<{ view_url?: string }>(LIBRARY_ROUTES.open, {
      body: { id, host: false },
      startIfStopped: true,
    })
    const detail = await this.#libraryJson<ArtifactView>(LIBRARY_ROUTES.artifact, {
      query: { id },
      startIfStopped: true,
    })
    const artifact = this.#mapArtifactView(detail)
    const viewUrl = opened.view_url ?? artifact.viewUrl
    if (!viewUrl) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_NO_VIEW_URL', '未能获取该产物的可嵌入视图地址。', 502)
    }
    const origins = this.getEmbedOrigins()
    if (origins.length > 0 && !isValidUrlInEmbedOrigins(viewUrl, origins)) {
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
    const updated = await this.#libraryJson<ArtifactView>(LIBRARY_ROUTES.update, {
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
    await this.#libraryJson<{ deleted?: string }>(LIBRARY_ROUTES.delete, {
      body: { id },
      startIfStopped: true,
    })
    return { deleted: true, id }
  }

  async fetchArtifactThumbnail(id: string, version?: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    if (!this.#config.enabled) return null
    try {
      const resp = await this.#libraryRequest(LIBRARY_ROUTES.thumbnail, {
        query: { id, v: version },
        startIfStopped: false,
      })
      if (!resp.ok) return null
      return {
        bytes: new Uint8Array(await resp.arrayBuffer()),
        contentType: resp.headers.get('content-type') ?? 'image/jpeg',
      }
    } catch {
      return null
    }
  }

  // ── Strictly Path-Jailed Workspace File Access (ONLY daemon artifact roots & read-only Open Artifact skills) ──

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

  async #syncTrackedRootsIfEmpty(): Promise<void> {
    if (this.#trackedRoots.size > 0) return
    await this.listArtifactsAndTypes().catch(() => undefined)
  }

  #assertAllowedArtifactPath(rawPath: string, mode: 'read' | 'write'): {
    resolvedPath: string
    matchedArtifactRoot: string | null
  } {
    const trimmed = rawPath.trim()
    if (trimmed.length === 0 || trimmed.includes('\0')) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_PATH_FORBIDDEN', '文件路径为空或包含非法字符。', 400)
    }
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(this.#workspaceDir, trimmed)

    // Check against daemon-tracked artifact roots (read + write)
    for (const root of this.#trackedRoots) {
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
        ? '仅允许写入当前 Open Artifact 守护进程已创建产物的 <root> 目录内文件（请先调用 Artifact publish 获取 root）。'
        : '仅允许读取已登记 Open Artifact 产物目录或 Open Artifact 类型规范（SKILL.md / reference/）内的文件。',
      403,
    )
  }

  async listArtifactFiles(dirPath: string): Promise<Array<{ path: string; kind: 'file' | 'dir'; bytes: number }>> {
    await this.#syncTrackedRootsIfEmpty()
    const { resolvedPath } = this.#assertAllowedArtifactPath(dirPath, 'read')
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

  async readArtifactFile(filePath: string): Promise<{ path: string; content: string; bytes: number }> {
    await this.#syncTrackedRootsIfEmpty()
    const { resolvedPath } = this.#assertAllowedArtifactPath(filePath, 'read')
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
    sessionId: string,
  ): Promise<{ path: string; bytes: number; notifiedDaemon: boolean }> {
    await this.#syncTrackedRootsIfEmpty()
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > MAX_WORKSPACE_FILE_BYTES) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_FILE_TOO_LARGE', '单次写入文件超过 1 MiB 上限。', 400)
    }
    const { resolvedPath } = this.#assertAllowedArtifactPath(filePath, 'write')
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

  registerTrustedRootForTest(rootDir: string): void {
    this.#trackedRoots.add(resolve(rootDir))
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#listeners.clear()
    this.#disconnectHarness()
  }
}
