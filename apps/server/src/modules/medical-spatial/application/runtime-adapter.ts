import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  MEDICAL_SPATIAL_DEFAULT_CLINICAL_PROJECT_ID,
  MEDICAL_SPATIAL_DEFAULT_IDLE_GRACE_MS,
  MEDICAL_SPATIAL_DEFAULT_LEASE_TTL_MS,
  MEDICAL_SPATIAL_DEFAULT_MAX_LIFETIME_MS,
  MEDICAL_SPATIAL_DEFAULT_MAX_SESSIONS,
  MEDICAL_SPATIAL_DEFAULT_RESEARCH_PROJECT_ID,
  isMedicalSpatialLoopbackOrigin,
  isMedicalSpatialParentOrigin,
  medicalSpatialPinnedRefSchema,
  medicalSpatialRuntimeConfigSchema,
  parseMedicalSpatialWorkerArgsEnv,
  sanitizeMedicalSpatialPublicMessage,
  type MedicalSpatialDegradationCode,
  type MedicalSpatialPythonWorkerStatus,
  type MedicalSpatialRuntimeConfig,
  type MedicalSpatialRuntimeState,
} from '@clinmesh/contracts/medical-spatial'
import { z } from 'zod'
import {
  MedicalSpatialError,
  type MedicalSpatialRuntimeFactory,
  type MedicalSpatialStudioLease,
  type MedicalSpatialStudioOpenOptions,
  type MedicalSpatialStudioRuntime,
  type MedicalSpatialStudioRuntimeFactoryOptions,
  type MedicalSpatialStudioSession,
  type MedicalSpatialStudyImportInput,
  type MedicalSpatialStudyImportResult,
} from '../ports.ts'

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../../../../../..')
const DEFAULT_WORKER_ARGS = ['-m', 'medical_spatial_engine.worker'] as const
const STARTUP_TIMEOUT_MS = 60_000
const MAX_LEASES_PER_WORKSPACE = 32
const ALLOWED_WORKER_ENV_RE = /^(path|systemroot|comspec|pathext|userprofile|home|temp|tmp|localappdata|appdata|lang|ms_worker_command)$/i

export interface ResolvedMedicalSpatialConfig {
  readonly root?: string | undefined
  readonly serverEntry?: string | undefined
  readonly webDir?: string | undefined
  readonly workerCommand?: string | undefined
  readonly workerArgs?: readonly string[] | undefined
  readonly workspaceDir: string
  readonly projectId: string
  readonly clinicalProjectId: string
  readonly leaseTtlMs: number
  readonly idleGraceMs: number
  readonly maxLifetimeMs: number
  readonly maxSessions: number
}

export interface MedicalSpatialRuntimeDiagnosis {
  readonly state: MedicalSpatialRuntimeState
  readonly available: boolean
  readonly clinicalBridgeAvailable: boolean
  readonly pythonWorkerAvailable: boolean
  readonly pythonWorkerStatus: MedicalSpatialPythonWorkerStatus
  readonly degradedReasonCode: MedicalSpatialDegradationCode | null
  readonly degradedMessage: string | null
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function resolveDefaultServerEntryFromRoot(rootDir: string): string {
  const monorepoEntry = join(rootDir, 'apps', 'server', 'dist', 'service-manager.js')
  if (isRegularFile(monorepoEntry)) return monorepoEntry
  const installedEntry = join(rootDir, 'node_modules', '@medical-spatial', 'server', 'dist', 'service-manager.js')
  if (isRegularFile(installedEntry)) return installedEntry
  return monorepoEntry
}

function resolveDefaultWebDirFromRoot(rootDir: string): string {
  return join(rootDir, 'apps', 'studio', 'dist')
}

function resolveAutoWorkerFromRoot(rootDir: string): { command: string; args: readonly string[] } | undefined {
  const candidates = process.platform === 'win32'
    ? [
        join(rootDir, 'engine', 'spatial', '.venv', 'Scripts', 'python.exe'),
        join(rootDir, 'engine', '.venv', 'Scripts', 'python.exe'),
        join(rootDir, '.venv', 'Scripts', 'python.exe'),
      ]
    : [
        join(rootDir, 'engine', 'spatial', '.venv', 'bin', 'python'),
        join(rootDir, 'engine', 'spatial', '.venv', 'bin', 'python3'),
        join(rootDir, 'engine', '.venv', 'bin', 'python'),
        join(rootDir, 'engine', '.venv', 'bin', 'python3'),
        join(rootDir, '.venv', 'bin', 'python'),
      ]
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) {
      return { command: candidate, args: DEFAULT_WORKER_ARGS }
    }
  }
  return undefined
}

function resolveHostWorkerFromRoot(rootDir: string | undefined): string | undefined {
  if (rootDir === undefined) return undefined
  const candidates = [
    join(rootDir, 'packages', 'host', 'dist', 'runtime-worker.js'),
    join(rootDir, 'node_modules', '@medical-spatial', 'host', 'dist', 'runtime-worker.js'),
  ]
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate
  }
  return undefined
}

function isHostPackageResolvable(): boolean {
  try {
    const req = createRequire(import.meta.url)
    req.resolve('@medical-spatial/host/runtime')
    return true
  } catch {
    return false
  }
}

function isExecutableResolvable(command: string, env: Readonly<Record<string, string | undefined>>): boolean {
  const trimmed = command.trim()
  if (trimmed.length === 0) return false
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return isRegularFile(trimmed)
  }
  const rawPath = env.PATH ?? env.Path ?? ''
  const pathEntries = rawPath.split(delimiter).filter(Boolean)
  const extensions = process.platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  for (const dir of pathEntries) {
    for (const ext of extensions) {
      const candidate = join(dir, trimmed.endsWith(ext) ? trimmed : `${trimmed}${ext}`)
      if (isRegularFile(candidate)) return true
    }
  }
  return false
}

export function resolveMedicalSpatialRuntimeConfig(input: {
  readonly config?: MedicalSpatialRuntimeConfig | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly runtimeDataDir?: string | undefined
} = {}): ResolvedMedicalSpatialConfig {
  const env = input.env ?? process.env
  const explicit = input.config === undefined ? {} : medicalSpatialRuntimeConfigSchema.parse(input.config)

  const envRoot = env.CLINMESH_MEDICAL_SPATIAL_ROOT?.trim() || undefined
  const envServerEntry = env.CLINMESH_MEDICAL_SPATIAL_SERVER_ENTRY?.trim() || undefined
  const envWebDir = env.CLINMESH_MEDICAL_SPATIAL_WEB_DIR?.trim() || undefined
  const envWorkerCommand = env.CLINMESH_MEDICAL_SPATIAL_WORKER_COMMAND?.trim() || undefined
  const envWorkerArgs = parseMedicalSpatialWorkerArgsEnv(env.CLINMESH_MEDICAL_SPATIAL_WORKER_ARGS)
  const envWorkspaceDir = env.CLINMESH_MEDICAL_SPATIAL_WORKSPACE_DIR?.trim() || undefined

  const root = explicit.root ?? envRoot
  const resolvedRoot = root === undefined ? undefined : resolve(root)
  const rawServerEntry = explicit.serverEntry ?? envServerEntry
  const serverEntry = rawServerEntry !== undefined
    ? resolve(rawServerEntry)
    : resolvedRoot !== undefined
      ? resolveDefaultServerEntryFromRoot(resolvedRoot)
      : undefined
  const rawWebDir = explicit.webDir ?? envWebDir
  const webDir = rawWebDir !== undefined
    ? resolve(rawWebDir)
    : resolvedRoot !== undefined
      ? resolveDefaultWebDirFromRoot(resolvedRoot)
      : undefined

  let workerCommand = explicit.workerCommand ?? envWorkerCommand
  let workerArgs: readonly string[] | undefined = explicit.workerArgs ?? envWorkerArgs
  if (workerCommand === undefined && resolvedRoot !== undefined) {
    const detected = resolveAutoWorkerFromRoot(resolvedRoot)
    if (detected !== undefined) {
      workerCommand = detected.command
      workerArgs = detected.args
    }
  } else if (workerCommand !== undefined && workerArgs === undefined) {
    workerArgs = [...DEFAULT_WORKER_ARGS]
  }

  const defaultWorkspaceDir = input.runtimeDataDir !== undefined
    ? join(resolve(input.runtimeDataDir), 'medical-spatial')
    : join(DEFAULT_REPO_ROOT, '.data', 'medical-spatial')
  const workspaceDir = resolve(explicit.workspaceDir ?? envWorkspaceDir ?? defaultWorkspaceDir)

  return {
    ...(resolvedRoot === undefined ? {} : { root: resolvedRoot }),
    ...(serverEntry === undefined ? {} : { serverEntry }),
    ...(webDir === undefined ? {} : { webDir }),
    ...(workerCommand === undefined ? {} : { workerCommand }),
    ...(workerArgs === undefined ? {} : { workerArgs }),
    workspaceDir,
    projectId: explicit.projectId ?? MEDICAL_SPATIAL_DEFAULT_RESEARCH_PROJECT_ID,
    clinicalProjectId: explicit.clinicalProjectId ?? MEDICAL_SPATIAL_DEFAULT_CLINICAL_PROJECT_ID,
    leaseTtlMs: explicit.leaseTtlMs ?? MEDICAL_SPATIAL_DEFAULT_LEASE_TTL_MS,
    idleGraceMs: explicit.idleGraceMs ?? MEDICAL_SPATIAL_DEFAULT_IDLE_GRACE_MS,
    maxLifetimeMs: explicit.maxLifetimeMs ?? MEDICAL_SPATIAL_DEFAULT_MAX_LIFETIME_MS,
    maxSessions: explicit.maxSessions ?? MEDICAL_SPATIAL_DEFAULT_MAX_SESSIONS,
  }
}

export function diagnoseMedicalSpatialRuntime(
  config: ResolvedMedicalSpatialConfig,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>> | undefined
    readonly hasInjectedRuntimeFactory?: boolean | undefined
    readonly simulatedPythonWorkerAvailable?: boolean | undefined
  } = {},
): MedicalSpatialRuntimeDiagnosis {
  const env = options.env ?? process.env

  if (options.hasInjectedRuntimeFactory === true) {
    const workerAvailable = options.simulatedPythonWorkerAvailable ?? (
      config.workerCommand === undefined
        ? true
        : isExecutableResolvable(config.workerCommand, env)
    )
    if (!workerAvailable) {
      return {
        state: 'degraded',
        available: true,
        clinicalBridgeAvailable: false,
        pythonWorkerAvailable: false,
        pythonWorkerStatus: 'missing',
        degradedReasonCode: 'PYTHON_WORKER_MISSING',
        degradedMessage: 'Python 3.12 Spatial Worker（SimpleITK / VTK）不可用：基础三维界面可降级打开，但 DICOM CT 解码与三维重建计算暂停。',
      }
    }
    return {
      state: 'ready',
      available: true,
      clinicalBridgeAvailable: true,
      pythonWorkerAvailable: true,
      pythonWorkerStatus: 'ready',
      degradedReasonCode: null,
      degradedMessage: null,
    }
  }

  if (config.root === undefined && config.serverEntry === undefined) {
    return {
      state: 'unavailable',
      available: false,
      clinicalBridgeAvailable: false,
      pythonWorkerAvailable: false,
      pythonWorkerStatus: 'unconfigured',
      degradedReasonCode: 'RUNTIME_NOT_CONFIGURED',
      degradedMessage: '尚未配置外部 Medical Spatial 运行时路径（CLINMESH_MEDICAL_SPATIAL_ROOT 或 CLINMESH_MEDICAL_SPATIAL_SERVER_ENTRY），核心临床与 2D 阅片不受影响。',
    }
  }

  if (config.serverEntry === undefined || !isRegularFile(config.serverEntry)) {
    return {
      state: 'unavailable',
      available: false,
      clinicalBridgeAvailable: false,
      pythonWorkerAvailable: false,
      pythonWorkerStatus: config.workerCommand === undefined ? 'unconfigured' : 'missing',
      degradedReasonCode: 'SERVER_ENTRY_MISSING',
      degradedMessage: '未检测到 Medical Spatial Core 服务端入口产物，请先构建外部运行时或检查服务端配置。',
    }
  }

  if (config.webDir === undefined || !isRegularFile(join(config.webDir, 'index.html'))) {
    return {
      state: 'unavailable',
      available: false,
      clinicalBridgeAvailable: false,
      pythonWorkerAvailable: false,
      pythonWorkerStatus: config.workerCommand === undefined ? 'unconfigured' : 'missing',
      degradedReasonCode: 'WEB_BUNDLE_MISSING',
      degradedMessage: '未检测到 Medical Spatial Studio 静态资源包（index.html），请检查前端静态构建目录配置。',
    }
  }

  if (!isHostPackageResolvable() && resolveHostWorkerFromRoot(config.root) === undefined) {
    return {
      state: 'unavailable',
      available: false,
      clinicalBridgeAvailable: false,
      pythonWorkerAvailable: false,
      pythonWorkerStatus: config.workerCommand === undefined ? 'unconfigured' : 'missing',
      degradedReasonCode: 'HOST_PACKAGE_MISSING',
      degradedMessage: '未安装可选宿主适配器 @medical-spatial/host 且未检测到外部宿主 worker 产物，已安全降级。',
    }
  }

  const workerStatus: MedicalSpatialPythonWorkerStatus = config.workerCommand === undefined
    ? 'unconfigured'
    : isExecutableResolvable(config.workerCommand, env)
      ? 'ready'
      : 'missing'

  if (workerStatus !== 'ready') {
    return {
      state: 'degraded',
      available: true,
      clinicalBridgeAvailable: false,
      pythonWorkerAvailable: false,
      pythonWorkerStatus: workerStatus,
      degradedReasonCode: 'PYTHON_WORKER_MISSING',
      degradedMessage: '未检测到可用的 Python 3.12 Spatial Worker（SimpleITK / VTK）：三维 DICOM 解码与表面重建功能已降级，不影响核心 HIS 与 2D 阅片。',
    }
  }

  return {
    state: 'ready',
    available: true,
    clinicalBridgeAvailable: true,
    pythonWorkerAvailable: true,
    pythonWorkerStatus: 'ready',
    degradedReasonCode: null,
    degradedMessage: null,
  }
}

interface ManagedWorkerInstance {
  readonly parentOrigin: string
  readonly readOnly: boolean
  readonly headless: boolean
  readonly ready: Promise<MedicalSpatialStudioSession>
  readonly closed: Promise<void>
  readonly leases: Map<string, NodeJS.Timeout>
  idle?: NodeJS.Timeout | undefined
  stopping: boolean
  renewWorkerLifetime(): void
  stop(): Promise<void>
}

const rawStudioSessionSchema = z.object({
  origin: z.string().refine(isMedicalSpatialLoopbackOrigin, 'Invalid loopback origin'),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  sessionToken: z.string().min(1),
  volumeRef: z.string().min(1).optional(),
  segmentationRef: z.string().min(1).optional(),
})

/**
 * Fallback managed worker launcher compatible with `@medical-spatial/host`'s
 * `runtime-worker.js` IPC protocol when running against a local built checkout
 * without installing `@medical-spatial/host` into `node_modules`.
 */
function createWorkerIpcStudioRuntime(
  workerModulePath: string,
  options: MedicalSpatialStudioRuntimeFactoryOptions,
): MedicalSpatialStudioRuntime {
  const resolvedRoot = options.root ? resolve(options.root) : undefined
  const resolvedServerEntry = options.serverEntry
    ? resolve(options.serverEntry)
    : resolvedRoot
      ? resolveDefaultServerEntryFromRoot(resolvedRoot)
      : undefined
  const resolvedWebDir = options.webDir
    ? resolve(options.webDir)
    : resolvedRoot
      ? resolveDefaultWebDirFromRoot(resolvedRoot)
      : undefined
  if (resolvedServerEntry === undefined) {
    throw new MedicalSpatialError(
      'MEDICAL_SPATIAL_UNAVAILABLE',
      'Medical Spatial Core 服务端入口未配置。',
      503,
      'SERVER_ENTRY_MISSING',
    )
  }

  const workerCwd = resolvedRoot ?? dirname(resolvedServerEntry)
  const instances = new Map<string, ManagedWorkerInstance>()
  let disposed = false

  function scheduleIdleIfUnleased(instance: ManagedWorkerInstance): void {
    if (instance.leases.size > 0 || instance.stopping) return
    clearTimeout(instance.idle)
    instance.idle = setTimeout(() => {
      if (instance.leases.size === 0 && !instance.stopping) {
        void instance.stop()
      }
    }, options.idleGraceMs)
  }

  function armLeaseTimer(instance: ManagedWorkerInstance, leaseId: string): void {
    const existing = instance.leases.get(leaseId)
    if (existing !== undefined) clearTimeout(existing)
    const expiry = setTimeout(() => {
      if (!instance.leases.delete(leaseId)) return
      scheduleIdleIfUnleased(instance)
    }, options.leaseTtlMs)
    instance.leases.set(leaseId, expiry)
  }

  async function openInstance(openOpts: MedicalSpatialStudioOpenOptions): Promise<{
    readonly instance: ManagedWorkerInstance
    readonly session: MedicalSpatialStudioSession
  }> {
    const readOnly = openOpts.readOnly ?? false
    const headless = openOpts.headless ?? false
    const seedFixture = openOpts.seedFixture ?? 'none'
    if (disposed || !isMedicalSpatialParentOrigin(openOpts.parentOrigin)) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_UNAVAILABLE', '无效的 Medical Spatial 启动参数。', 503, 'SIDECAR_UNAVAILABLE')
    }
    if (readOnly && seedFixture !== 'none') {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_INVALID_STATE', '只读模式禁止写入示例体模。', 400)
    }
    if (!headless && resolvedWebDir === undefined) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_UNAVAILABLE', '缺少 Studio 静态目录配置。', 503, 'WEB_BUNDLE_MISSING')
    }

    const key = resolve(openOpts.workspaceDir.trim())
    const existing = instances.get(key)
    if (existing?.stopping) {
      await existing.closed
      return openInstance(openOpts)
    }
    if (existing !== undefined) {
      if (
        existing.parentOrigin !== openOpts.parentOrigin
        || existing.readOnly !== readOnly
        || existing.headless !== headless
      ) {
        throw new MedicalSpatialError('MEDICAL_SPATIAL_WORKSPACE_BUSY', '目标影像工作空间正以其他模式运行，请稍后重试。', 409)
      }
      clearTimeout(existing.idle)
      return { instance: existing, session: await existing.ready }
    }
    if (instances.size >= options.maxSessions) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_BUSY', '三维影像服务并发会话已达上限，请关闭闲置窗口后重试。', 503, 'SIDECAR_UNAVAILABLE')
    }

    const childEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => ALLOWED_WORKER_ENV_RE.test(name) && (!options.workerCommand || !/^ms_worker_command$/i.test(name)),
      ),
    )

    const child = fork(workerModulePath, [], {
      cwd: workerCwd,
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: childEnv,
    })

    let finish!: () => void
    const closed = new Promise<void>((res) => {
      finish = res
    })
    let rejectStartup!: (reason: Error) => void
    let startupSettled = false
    let pendingStartupError: Error | null = null
    let termTimer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined

    const settleStartupError = (err: Error) => {
      if (startupSettled) return
      startupSettled = true
      rejectStartup(err)
    }

    const failStartupAfterStop = (err: Error) => {
      if (pendingStartupError === null) pendingStartupError = err
      void instance.stop().then(() => settleStartupError(pendingStartupError!))
    }

    const instance: ManagedWorkerInstance = {
      parentOrigin: openOpts.parentOrigin,
      readOnly,
      headless,
      closed,
      stopping: false,
      leases: new Map(),
      renewWorkerLifetime() {
        if (!instance.stopping && child.connected) {
          try {
            child.send({ type: 'renew', extendMs: options.maxLifetimeMs })
          } catch {
            // Ignore IPC race
          }
        }
      },
      ready: new Promise((res, rej) => {
        rejectStartup = rej
        child.on('message', (value: unknown) => {
          if (value === null || typeof value !== 'object') {
            failStartupAfterStop(new Error('Invalid Studio worker message'))
            return
          }
          const msg = value as { type?: unknown; session?: unknown; message?: unknown }
          if (msg.type === 'error') {
            clearTimeout(timeout)
            failStartupAfterStop(
              new Error(sanitizeMedicalSpatialPublicMessage(msg.message, 'Studio sidecar unavailable')),
            )
            return
          }
          if (msg.type === 'ready') {
            clearTimeout(timeout)
            try {
              const session = rawStudioSessionSchema.parse(msg.session)
              if (session.projectId !== options.projectId) {
                throw new Error('Unexpected Studio project')
              }
              if (!startupSettled) {
                startupSettled = true
                res(session)
              }
            } catch (err) {
              failStartupAfterStop(
                new Error(sanitizeMedicalSpatialPublicMessage(err, 'Invalid Studio session')),
              )
            }
          }
        })
      }),
      stop() {
        if (!instance.stopping) {
          instance.stopping = true
          for (const timer of instance.leases.values()) clearTimeout(timer)
          instance.leases.clear()
          clearTimeout(instance.idle)
          if (child.connected) {
            try {
              child.send({ type: 'stop' })
            } catch {
              // Ignore IPC send race
            }
            child.disconnect()
          }
          termTimer = setTimeout(() => {
            try {
              child.kill('SIGTERM')
            } catch {
              // Ignore exited child
            }
            killTimer = setTimeout(() => {
              try {
                if (child.exitCode === null) child.kill('SIGKILL')
              } catch {
                // Ignore exited child
              }
            }, 2_000)
          }, 5_000)
        }
        return closed
      },
    }

    const timeout = setTimeout(() => {
      failStartupAfterStop(new Error('Studio startup timed out'))
    }, STARTUP_TIMEOUT_MS)
    instances.set(key, instance)

    const cleanup = () => {
      clearTimeout(timeout)
      clearTimeout(termTimer)
      clearTimeout(killTimer)
      clearTimeout(instance.idle)
      for (const timer of instance.leases.values()) clearTimeout(timer)
      instance.leases.clear()
      instances.delete(key)
      settleStartupError(pendingStartupError ?? new Error('Studio sidecar closed'))
      finish()
    }
    child.once('error', () => (child.pid ? void instance.stop() : cleanup()))
    child.once('exit', cleanup)

    if (child.connected) {
      child.send({
        type: 'start',
        config: {
          workspaceDir: key,
          parentOrigin: openOpts.parentOrigin,
          projectId: options.projectId,
          readOnly,
          headless,
          seedFixture,
          serverEntry: resolvedServerEntry,
          ...(resolvedWebDir === undefined ? {} : { webDir: resolvedWebDir }),
          ...(options.workerCommand === undefined ? {} : { workerCommand: options.workerCommand }),
          ...(options.workerArgs === undefined ? {} : { workerArgs: [...options.workerArgs] }),
          maxLifetimeMs: options.maxLifetimeMs,
        },
      })
    }

    return { instance, session: await instance.ready }
  }

  return {
    async acquire(openOpts: MedicalSpatialStudioOpenOptions): Promise<MedicalSpatialStudioLease> {
      const readOnly = openOpts.readOnly ?? false
      const headless = openOpts.headless ?? false
      const { instance, session } = await openInstance(openOpts)
      const key = resolve(openOpts.workspaceDir.trim())
      if (
        instances.get(key) !== instance
        || instance.stopping
        || instance.parentOrigin !== openOpts.parentOrigin
        || instance.readOnly !== readOnly
        || instance.headless !== headless
        || instance.leases.size >= MAX_LEASES_PER_WORKSPACE
      ) {
        throw new MedicalSpatialError('MEDICAL_SPATIAL_UNAVAILABLE', '三维影像工作空间暂时不可用。', 503, 'SIDECAR_UNAVAILABLE')
      }
      clearTimeout(instance.idle)
      const leaseId = randomUUID()
      armLeaseTimer(instance, leaseId)
      return {
        ...session,
        leaseId,
        leaseExpiresAt: new Date(Date.now() + options.leaseTtlMs).toISOString(),
      }
    },
    renewLease(workspaceDir: string, leaseId: string): boolean {
      if (!workspaceDir.trim() || !leaseId.trim()) return false
      const instance = instances.get(resolve(workspaceDir.trim()))
      if (!instance || instance.stopping || !instance.leases.has(leaseId)) return false
      clearTimeout(instance.idle)
      armLeaseTimer(instance, leaseId)
      instance.renewWorkerLifetime()
      return true
    },
    release(workspaceDir: string, leaseId: string): void {
      if (!workspaceDir.trim() || !leaseId.trim()) return
      const instance = instances.get(resolve(workspaceDir.trim()))
      const timer = instance?.leases.get(leaseId)
      if (!instance || timer === undefined) return
      clearTimeout(timer)
      instance.leases.delete(leaseId)
      scheduleIdleIfUnleased(instance)
    },
    async close(workspaceDir: string): Promise<void> {
      if (!workspaceDir.trim()) return
      await instances.get(resolve(workspaceDir.trim()))?.stop()
    },
    async shutdown(): Promise<void> {
      disposed = true
      await Promise.all(Array.from(instances.values(), instance => instance.stop()))
    },
  }
}

export function createDefaultMedicalSpatialRuntimeFactory(): MedicalSpatialRuntimeFactory {
  return async (options: MedicalSpatialStudioRuntimeFactoryOptions): Promise<MedicalSpatialStudioRuntime> => {
    try {
      const hostMod = await import('@medical-spatial/host/runtime')
      if (typeof hostMod.createStudioRuntime === 'function') {
        return hostMod.createStudioRuntime({
          ...(options.root === undefined ? {} : { root: options.root }),
          ...(options.serverEntry === undefined ? {} : { serverEntry: options.serverEntry }),
          ...(options.webDir === undefined ? {} : { webDir: options.webDir }),
          ...(options.workerCommand === undefined ? {} : { workerCommand: options.workerCommand }),
          ...(options.workerArgs === undefined ? {} : { workerArgs: options.workerArgs }),
          projectId: options.projectId,
          leaseTtlMs: options.leaseTtlMs,
          idleGraceMs: options.idleGraceMs,
          maxLifetimeMs: options.maxLifetimeMs,
          maxSessions: options.maxSessions,
        })
      }
    } catch {
      // Optional package not installed in node_modules; fall back to local built runtime-worker.js if present.
    }

    const fallbackWorker = resolveHostWorkerFromRoot(options.root)
    if (fallbackWorker !== undefined) {
      return createWorkerIpcStudioRuntime(fallbackWorker, options)
    }

    throw new MedicalSpatialError(
      'MEDICAL_SPATIAL_UNAVAILABLE',
      '未安装 @medical-spatial/host 宿主运行时包，三维影像服务已降级。',
      503,
      'HOST_PACKAGE_MISSING',
    )
  }
}

const coreJsonEnvelopeSchema = z.object({
  ok: z.boolean().optional(),
  jobId: z.string().min(1).nullable().optional(),
  data: z.unknown().optional(),
  error: z.object({
    code: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
  }).passthrough().nullable().optional(),
}).passthrough()

const coreProjectListSchema = z.object({
  items: z.array(z.object({ projectId: z.string().min(1) }).passthrough()).optional(),
}).passthrough()

const coreUploadSessionSchema = z.object({
  uploadSessionId: z.string().min(1),
}).passthrough()

const coreVolumeRefSchema = z.object({
  id: z.string().min(1),
  revision: z.number().int().positive(),
}).passthrough()

const coreJobSchema = z.object({
  status: z.string().min(1),
  result: z.object({
    volume: coreVolumeRefSchema.nullable().optional(),
  }).passthrough().nullable().optional(),
  error: z.object({
    message: z.string().nullable().optional(),
  }).passthrough().nullable().optional(),
}).passthrough()

/**
 * 服务端受控内部桥接：通过回环 HTTP Upload Session 将已核验的原始 `.dcm` 字节流
 * 导入只读临床 Medical Spatial 项目，严禁向 Core 暴露宿主机本地目录路径。
 */
export async function importCtDicomFilesToCore(
  input: MedicalSpatialStudyImportInput,
): Promise<MedicalSpatialStudyImportResult> {
  if (!isMedicalSpatialLoopbackOrigin(input.origin)) {
    throw new MedicalSpatialError(
      'MEDICAL_SPATIAL_UNAVAILABLE',
      '侧车回环地址校验失败。',
      503,
      'SIDECAR_UNAVAILABLE',
    )
  }

  async function requestJson(path: string, init: RequestInit): Promise<z.infer<typeof coreJsonEnvelopeSchema>> {
    const headers = new Headers(init.headers)
    headers.set('Origin', input.origin)
    headers.set('X-MS-Session', input.sessionToken)
    headers.set('Accept', 'application/json')
    let response: Response | undefined
    let lastError: unknown
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        response = await fetch(`${input.origin}${path}`, {
          ...init,
          headers,
        })
        break
      } catch (error) {
        lastError = error
        if (attempt < 2) {
          await new Promise(resolveWait => setTimeout(resolveWait, 120 * (attempt + 1)))
        }
      }
    }
    if (response === undefined) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_BRIDGE_FAILED',
        sanitizeMedicalSpatialPublicMessage(lastError, '无法连接本地 Medical Spatial 侧车，请改用 2D 常规阅片。'),
        503,
        'SIDECAR_UNAVAILABLE',
      )
    }
    const raw = await response.json().catch(() => null)
    const parsed = coreJsonEnvelopeSchema.safeParse(raw)
    if (!response.ok || !parsed.success) {
      const errMsg = parsed.success ? parsed.data.error?.message : undefined
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_BRIDGE_FAILED',
        sanitizeMedicalSpatialPublicMessage(errMsg, '临床 CT 三维导入失败，请改用 2D 常规阅片。'),
        503,
        'SIDECAR_UNAVAILABLE',
      )
    }
    return parsed.data
  }

  async function execOp(
    operationId: string,
    payload: {
      readonly projectId?: string
      readonly idempotencyKey?: string
      readonly input: Record<string, unknown>
    },
  ) {
    return requestJson(`/v1/operations/${encodeURIComponent(operationId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: input.workspaceId,
        ...(payload.projectId === undefined ? {} : { projectId: payload.projectId }),
        ...(payload.idempotencyKey === undefined ? {} : { idempotencyKey: payload.idempotencyKey }),
        input: payload.input,
      }),
    })
  }

  // 1. Ensure clinical study project exists
  const listed = await execOp('project.list', { input: { limit: 100 } })
  const listData = coreProjectListSchema.safeParse(listed.data)
  const exists = listData.success && (listData.data.items ?? []).some(item => item.projectId === input.projectId)
  if (!exists) {
    await execOp('project.create', {
      idempotencyKey: `clinmesh-proj-${input.studyCacheKey}`,
      input: {
        projectId: input.projectId,
        name: 'Clinical CT Study (Read-Only)',
      },
    })
  }

  // 2. Create upload session and stage verified DICOM bytes
  const uploadCreated = await requestJson('/v1/uploads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
    }),
  })
  const uploadParsed = coreUploadSessionSchema.safeParse(uploadCreated.data)
  if (!uploadParsed.success) {
    throw new MedicalSpatialError(
      'MEDICAL_SPATIAL_BRIDGE_FAILED',
      '无法创建三维影像临时上传会话。',
      503,
      'SIDECAR_UNAVAILABLE',
    )
  }
  const { uploadSessionId } = uploadParsed.data

  // Stage slices sequentially so Core's per-session metadata file (`session.json`) is updated
  // atomically without concurrent rename contention (especially on Windows).
  for (const file of input.dicomFiles) {
    const bytes = await readFile(file.filePath)
    const query = new URLSearchParams({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      fileName: file.fileName,
    })
    await requestJson(`/v1/uploads/${encodeURIComponent(uploadSessionId)}/files?${query.toString()}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-MS-File-Name': file.fileName,
        'X-MS-Workspace-Id': input.workspaceId,
        'X-MS-Project-Id': input.projectId,
      },
      body: new Uint8Array(bytes),
    })
  }

  // 3. Execute study.import and await async worker job
  const imported = await execOp('study.import', {
    projectId: input.projectId,
    idempotencyKey: `clinmesh-study-import-${input.studyCacheKey}`,
    input: {
      source: {
        kind: 'uploadSession',
        uploadSessionId,
      },
      name: 'Chest CT (Read-Only)',
    },
  })

  let volume: z.infer<typeof coreVolumeRefSchema> | undefined
  if (typeof imported.jobId === 'string' && imported.jobId.length > 0) {
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      const jobEnvelope = await requestJson(
        `/v1/jobs/${encodeURIComponent(imported.jobId)}?workspaceId=${encodeURIComponent(input.workspaceId)}`,
        { method: 'GET' },
      )
      const jobParsed = coreJobSchema.safeParse(jobEnvelope.data ?? jobEnvelope)
      if (!jobParsed.success) {
        throw new MedicalSpatialError('MEDICAL_SPATIAL_BRIDGE_FAILED', '三维影像导入任务状态异常。', 503, 'SIDECAR_UNAVAILABLE')
      }
      if (jobParsed.data.status === 'succeeded') {
        volume = jobParsed.data.result?.volume ?? undefined
        break
      }
      if (jobParsed.data.status === 'failed' || jobParsed.data.status === 'cancelled') {
        throw new MedicalSpatialError(
          'MEDICAL_SPATIAL_BRIDGE_FAILED',
          sanitizeMedicalSpatialPublicMessage(jobParsed.data.error?.message, '三维 CT 解码任务失败，请使用 2D 常规阅片。'),
          503,
          'SIDECAR_UNAVAILABLE',
        )
      }
      await new Promise(resolveWait => setTimeout(resolveWait, 50))
    }
  } else {
    const syncResult = z.object({ volume: coreVolumeRefSchema }).passthrough().safeParse(imported.data)
    if (syncResult.success) {
      volume = syncResult.data.volume
    }
  }

  if (volume === undefined) {
    throw new MedicalSpatialError(
      'MEDICAL_SPATIAL_BRIDGE_FAILED',
      '三维 CT 导入未返回有效的体数据引用。',
      503,
      'SIDECAR_UNAVAILABLE',
    )
  }

  const volumeRef = medicalSpatialPinnedRefSchema.parse(`${volume.id}@${volume.revision}`)
  return {
    projectId: input.projectId,
    volumeRef,
  }
}
