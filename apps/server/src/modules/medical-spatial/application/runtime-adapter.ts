import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  MEDICAL_SPATIAL_DEFAULT_CLINICAL_IDLE_GRACE_MS,
  MEDICAL_SPATIAL_DEFAULT_CLINICAL_PROJECT_ID,
  MEDICAL_SPATIAL_DEFAULT_IDLE_GRACE_MS,
  MEDICAL_SPATIAL_DEFAULT_LEASE_TTL_MS,
  MEDICAL_SPATIAL_DEFAULT_MAX_LIFETIME_MS,
  MEDICAL_SPATIAL_DEFAULT_MAX_SESSIONS,
  MEDICAL_SPATIAL_DEFAULT_PROXY_MAX_BODY_BYTES,
  MEDICAL_SPATIAL_DEFAULT_RESEARCH_PROJECT_ID,
  isMedicalSpatialLoopbackOrigin,
  isMedicalSpatialParentOrigin,
  medicalSpatialClinicalAiAdvisorySurfaceSchema,
  medicalSpatialPinnedRefSchema,
  medicalSpatialRuntimeConfigSchema,
  parseMedicalSpatialWorkerArgsEnv,
  sanitizeMedicalSpatialPublicMessage,
  type MedicalSpatialClinicalAiAdvisorySurface,
  type MedicalSpatialDegradationCode,
  type MedicalSpatialPythonWorkerStatus,
  type MedicalSpatialRuntimeConfig,
  type MedicalSpatialRuntimeState,
} from '@clinmesh/contracts/medical-spatial'
import { z } from 'zod'
import {
  MedicalSpatialError,
  type MedicalSpatialClinicalAiAdvisoryRunInput,
  type MedicalSpatialClinicalAiAdvisoryRunResult,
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
const MAX_DIAGNOSTIC_LOG_LINES = 100
const ALLOWED_WORKER_ENV_RE = /^(path|systemroot|comspec|pathext|userprofile|home|temp|tmp|localappdata|appdata|lang|ms_worker_command|totalseg_weights_path|totalseg_home_dir|cuda_visible_devices|torch_home|hf_home|hf_endpoint|huggingface_hub_cache|http_proxy|https_proxy|no_proxy)$/i

/**
 * Bounded ring buffer that stores sanitized sidecar stderr lines without leaking
 * filesystem paths, bearer/session tokens, or imaging pixel content.
 */
export class SanitizedDiagnosticRingBuffer {
  readonly #limit: number
  readonly #lines: string[] = []
  #pendingFragment = ''

  constructor(limit = MAX_DIAGNOSTIC_LOG_LINES) {
    this.#limit = Math.max(1, limit)
  }

  pushChunk(chunk: string | Buffer): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    const combined = this.#pendingFragment + text
    const parts = combined.split(/\r?\n/)
    this.#pendingFragment = parts.pop() ?? ''
    if (this.#pendingFragment.length > 512) {
      this.#pushLine(this.#pendingFragment)
      this.#pendingFragment = ''
    }
    for (const part of parts) {
      this.#pushLine(part)
    }
  }

  flush(): void {
    if (this.#pendingFragment.length > 0) {
      this.#pushLine(this.#pendingFragment)
      this.#pendingFragment = ''
    }
  }

  #pushLine(raw: string): void {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return
    const safe = sanitizeMedicalSpatialPublicMessage(trimmed, '[redacted sidecar stderr line]')
    this.#lines.push(safe)
    if (this.#lines.length > this.#limit) {
      this.#lines.splice(0, this.#lines.length - this.#limit)
    }
  }

  snapshot(): readonly string[] {
    return [...this.#lines]
  }
}

/**
 * Builds the narrow allowlisted environment for the headless Medical Spatial Core child process.
 * Passes through OS runtime vars plus safe local AI weight/GPU/proxy settings while blocking
 * ClinMesh secrets, auth tokens, and database credentials.
 */
export function buildMedicalSpatialWorkerEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  options: { readonly hasExplicitWorkerCommand?: boolean | undefined } = {},
): Record<string, string> {
  const filtered: Record<string, string> = {}
  for (const [name, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    if (!ALLOWED_WORKER_ENV_RE.test(name)) continue
    if (options.hasExplicitWorkerCommand && /^ms_worker_command$/i.test(name)) continue
    filtered[name] = value
  }
  filtered.PYTHONUTF8 = '1'
  filtered.PYTHONIOENCODING = 'utf-8'
  return filtered
}

export interface ResolvedMedicalSpatialConfig {
  readonly root?: string | undefined
  readonly serverEntry?: string | undefined
  readonly workerCommand?: string | undefined
  readonly workerArgs?: readonly string[] | undefined
  readonly workspaceDir: string
  readonly projectId: string
  readonly clinicalProjectId: string
  readonly leaseTtlMs: number
  readonly idleGraceMs: number
  readonly clinicalIdleGraceMs: number
  readonly maxLifetimeMs: number
  readonly maxSessions: number
  readonly maxProxyBodyBytes: number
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
    ...(workerCommand === undefined ? {} : { workerCommand }),
    ...(workerArgs === undefined ? {} : { workerArgs }),
    workspaceDir,
    projectId: explicit.projectId ?? MEDICAL_SPATIAL_DEFAULT_RESEARCH_PROJECT_ID,
    clinicalProjectId: explicit.clinicalProjectId ?? MEDICAL_SPATIAL_DEFAULT_CLINICAL_PROJECT_ID,
    leaseTtlMs: explicit.leaseTtlMs ?? MEDICAL_SPATIAL_DEFAULT_LEASE_TTL_MS,
    idleGraceMs: explicit.idleGraceMs ?? MEDICAL_SPATIAL_DEFAULT_IDLE_GRACE_MS,
    clinicalIdleGraceMs: explicit.idleGraceMs ?? MEDICAL_SPATIAL_DEFAULT_CLINICAL_IDLE_GRACE_MS,
    maxLifetimeMs: explicit.maxLifetimeMs ?? MEDICAL_SPATIAL_DEFAULT_MAX_LIFETIME_MS,
    maxSessions: explicit.maxSessions ?? MEDICAL_SPATIAL_DEFAULT_MAX_SESSIONS,
    maxProxyBodyBytes: explicit.maxProxyBodyBytes ?? MEDICAL_SPATIAL_DEFAULT_PROXY_MAX_BODY_BYTES,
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
      degradedMessage: '未检测到 Medical Spatial Core 服务端入口产物，请先构建外部 Core 运行时或检查服务端配置。',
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
  readonly allowAllProjects: boolean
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

const HEADLESS_CORE_WORKER_SCRIPT = `
import { subscribe } from "node:diagnostics_channel";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const READ_ONLY_PERMISSIONS = [
  "workspace.read",
  "project.read",
  "artifact.read",
  "asset.read",
  "events.read",
  "comment.read",
];
const RESEARCH_WRITE_PERMISSIONS = [
  ...READ_ONLY_PERMISSIONS,
  "workspace.write",
  "workspace.admin",
  "project.write",
  "artifact.write",
  "artifact.export",
  "review.approve",
  "review.reject",
  "comment.write",
];

function sendIpc(payload) {
  if (typeof process.send === "function" && process.connected) {
    process.send(payload);
  }
}

function sendIpcAsync(payload) {
  return new Promise((done) => {
    if (typeof process.send !== "function" || !process.connected) { done(); return; }
    try { process.send(payload, () => done()); } catch { done(); }
  });
}

async function inspectExistingStudy(origin, workspaceId, projectId, sessionToken) {
  const headers = {
    Origin: origin,
    "X-MS-Session": sessionToken,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const listResp = await fetch(origin + "/v1/operations/project.list", {
    method: "POST",
    headers,
    body: JSON.stringify({ workspaceId, input: { limit: 100 } }),
  });
  const listJson = await listResp.json().catch(() => null);
  const items = listJson?.data?.items ?? [];
  if (!items.some((p) => p && p.projectId === projectId)) return {};
  const inspectResp = await fetch(origin + "/v1/operations/project.inspect", {
    method: "POST",
    headers,
    body: JSON.stringify({ workspaceId, projectId, input: {} }),
  });
  const inspectJson = await inspectResp.json().catch(() => null);
  const artifacts = inspectJson?.data?.artifacts ?? [];
  const volume = artifacts.find((e) => e?.artifact?.kind === "volume")?.pinnedRef;
  const segmentation = artifacts.find((e) => e?.artifact?.kind === "segmentation")?.pinnedRef;
  return {
    ...(volume ? { volumeRef: volume.id + "@" + volume.revision } : {}),
    ...(segmentation ? { segmentationRef: segmentation.id + "@" + segmentation.revision } : {}),
  };
}

async function launch(config) {
  let timer;
  let service;
  let httpServer;
  let sessionToken;
  try {
    const resolvedWorkspaceDir = resolve(String(config.workspaceDir || "").trim());
    if (config.readOnly && !config.allowAllProjects && !existsSync(join(resolvedWorkspaceDir, "core.sqlite"))) {
      throw new Error("Read-only clinical workspace has no existing study");
    }
    const resolvedServerEntry = resolve(String(config.serverEntry || "").trim());
    if (!statSync(resolvedServerEntry).isFile()) {
      throw new Error("Configured Core server entry file was not found");
    }
    const lifetimeMs = typeof config.maxLifetimeMs === "number" && Number.isSafeInteger(config.maxLifetimeMs) && config.maxLifetimeMs >= 100
      ? config.maxLifetimeMs
      : 3600000;
    let shuttingDown = false;
    let resolveShutdown;
    const shutdownPromise = new Promise((r) => { resolveShutdown = r; });
    const triggerShutdown = () => { if (!shuttingDown) { shuttingDown = true; resolveShutdown(); } };
    const armLifetime = (ms) => { clearTimeout(timer); timer = setTimeout(triggerShutdown, ms); };

    process.once("disconnect", triggerShutdown);
    process.once("SIGINT", triggerShutdown);
    process.once("SIGTERM", triggerShutdown);
    process.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "stop") triggerShutdown();
      else if (msg.type === "renew" && !shuttingDown) {
        const nextMs = typeof msg.extendMs === "number" && msg.extendMs >= 100 ? msg.extendMs : lifetimeMs;
        armLifetime(nextMs);
      }
    });

    subscribe("http.server.request.start", (rawEvent) => {
      if (service && rawEvent?.socket?.localPort === service.port && rawEvent?.server) {
        httpServer = rawEvent.server;
      }
    });

    process.env.MS_RESEARCH_EXECUTOR_MODE = "unavailable";
    const serverMod = await import(pathToFileURL(resolvedServerEntry).href);
    if (typeof serverMod.ensureWorkspaceService !== "function") {
      throw new Error("Core server entry does not export ensureWorkspaceService");
    }
    const workerCmd = typeof config.workerCommand === "string" ? config.workerCommand.trim() : "";
    const enablePersistentWorker = !config.readOnly;
    const workerOptions = enablePersistentWorker && workerCmd
      ? { commandSpec: { command: workerCmd, args: Array.isArray(config.workerArgs) ? [...config.workerArgs] : [] } }
      : undefined;

    service = await serverMod.ensureWorkspaceService({
      workspaceDir: resolvedWorkspaceDir,
      hostName: "clinmesh-medical-spatial-core",
      host: "127.0.0.1",
      port: 0,
      mode: "host-managed",
      persistentWorker: enablePersistentWorker,
      ...(workerOptions ? { workerOptions } : {}),
      allowedEmbedOrigins: [],
      allowedImportRoots: [],
      allowedRestoreRoots: [],
    });
    if (!service.isOwner) {
      throw new Error("Workspace busy");
    }

    const origin = service.baseUrl;
    const { workspaceId } = service.discovery;
    armLifetime(lifetimeMs);
    const tokenLifetimeMs = Math.max(lifetimeMs * 24, 24 * 60 * 60 * 1000);
    const issued = service.authManager.issueCredential({
      principal: {
        actorId: config.readOnly ? "clinmesh-readonly-operator" : "clinmesh-research-operator",
        actorType: "human",
        principalKind: "browser",
        origin,
        allowedWorkspaces: [workspaceId],
        allowedProjects: config.allowAllProjects ? ["*"] : [config.projectId],
        expiresAt: new Date(Date.now() + tokenLifetimeMs).toISOString(),
        permissions: config.readOnly ? READ_ONLY_PERMISSIONS : RESEARCH_WRITE_PERMISSIONS,
      },
    });
    sessionToken = issued.token;

    const study = await inspectExistingStudy(origin, workspaceId, config.projectId, sessionToken).catch(() => ({}));
    if (config.readOnly && !config.allowAllProjects && !study.volumeRef) {
      throw new Error("Read-only clinical study has no volume reference");
    }
    if (!shuttingDown) {
      sendIpc({
        type: "ready",
        session: {
          origin,
          workspaceId,
          projectId: config.projectId,
          sessionToken,
          ...study,
        },
      });
      await shutdownPromise;
    }
  } catch (err) {
    await sendIpcAsync({ type: "error", message: err instanceof Error ? err.message : String(err) });
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    if (sessionToken) service?.authManager?.revokeToken(sessionToken);
    const stopped = service?.stop?.();
    httpServer?.closeAllConnections?.();
    await stopped;
    if (process.connected) process.disconnect();
  }
}

const startupConfig = await new Promise((resolveMsg) => {
  const t = setTimeout(() => resolveMsg(null), 15000);
  const onDisconnect = () => { clearTimeout(t); resolveMsg(null); };
  const onMessage = (msg) => {
    if (msg && typeof msg === "object" && msg.type === "start" && msg.config) {
      clearTimeout(t);
      process.off("disconnect", onDisconnect);
      process.off("message", onMessage);
      resolveMsg(msg.config);
    }
  };
  process.once("disconnect", onDisconnect);
  process.on("message", onMessage);
});

if (startupConfig) {
  await launch(startupConfig);
} else {
  process.exitCode = 1;
}
`

/**
 * Self-contained headless Core process manager.
 * Directly boots Medical Spatial Core (`ensureWorkspaceService`) + Python 3.12 Worker
 * in an isolated Node IPC child process with zero dependency on `@medical-spatial/host` or `apps/studio`.
 */
function createHeadlessCoreRuntime(
  options: MedicalSpatialStudioRuntimeFactoryOptions,
): MedicalSpatialStudioRuntime {
  const resolvedRoot = options.root ? resolve(options.root) : undefined
  const resolvedServerEntry = options.serverEntry
    ? resolve(options.serverEntry)
    : resolvedRoot
      ? resolveDefaultServerEntryFromRoot(resolvedRoot)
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
  const diagnosticBuffer = new SanitizedDiagnosticRingBuffer(MAX_DIAGNOSTIC_LOG_LINES)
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
    const headless = true
    const allowAllProjects = openOpts.allowAllProjects ?? false
    if (disposed || !isMedicalSpatialParentOrigin(openOpts.parentOrigin)) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_UNAVAILABLE', '无效的 Medical Spatial 启动参数。', 503, 'SIDECAR_UNAVAILABLE')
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
        || existing.allowAllProjects !== allowAllProjects
      ) {
        throw new MedicalSpatialError('MEDICAL_SPATIAL_WORKSPACE_BUSY', '目标影像工作空间正以其他模式运行，请稍后重试。', 409)
      }
      clearTimeout(existing.idle)
      return { instance: existing, session: await existing.ready }
    }
    if (instances.size >= options.maxSessions) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_BUSY', '三维影像服务并发会话已达上限，请关闭闲置窗口后重试。', 503, 'SIDECAR_UNAVAILABLE')
    }

    const childEnv = buildMedicalSpatialWorkerEnv(process.env, {
      hasExplicitWorkerCommand: Boolean(options.workerCommand),
    })

    const child = spawn(process.execPath, ['--input-type=module', '-e', HEADLESS_CORE_WORKER_SCRIPT], {
      cwd: workerCwd,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: childEnv,
    })

    if (child.stderr !== null) {
      child.stderr.on('data', (chunk: Buffer | string) => {
        diagnosticBuffer.pushChunk(chunk)
      })
      child.stderr.on('end', () => {
        diagnosticBuffer.flush()
      })
    }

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
      allowAllProjects,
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
            failStartupAfterStop(new Error('Invalid Core worker message'))
            return
          }
          const msg = value as { type?: unknown; session?: unknown; message?: unknown }
          if (msg.type === 'error') {
            clearTimeout(timeout)
            failStartupAfterStop(
              new Error(sanitizeMedicalSpatialPublicMessage(msg.message, 'Medical Spatial Core unavailable')),
            )
            return
          }
          if (msg.type === 'ready') {
            clearTimeout(timeout)
            try {
              const session = rawStudioSessionSchema.parse(msg.session)
              if (session.projectId !== options.projectId) {
                throw new Error('Unexpected Core project')
              }
              if (!startupSettled) {
                startupSettled = true
                res(session)
              }
            } catch (err) {
              failStartupAfterStop(
                new Error(sanitizeMedicalSpatialPublicMessage(err, 'Invalid Core session')),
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

    const formatDiagnosticSuffix = (): string => {
      diagnosticBuffer.flush()
      const recent = diagnosticBuffer.snapshot()
      const tail = recent[recent.length - 1]
      return tail ? ` (${tail})` : ''
    }

    const timeout = setTimeout(() => {
      diagnosticBuffer.pushChunk('Medical Spatial Core startup timed out')
      failStartupAfterStop(new Error(`Medical Spatial Core startup timed out${formatDiagnosticSuffix()}`))
    }, STARTUP_TIMEOUT_MS)
    instances.set(key, instance)

    const cleanup = (code?: number | null, signalName?: NodeJS.Signals | null) => {
      clearTimeout(timeout)
      clearTimeout(termTimer)
      clearTimeout(killTimer)
      clearTimeout(instance.idle)
      for (const timer of instance.leases.values()) clearTimeout(timer)
      instance.leases.clear()
      instances.delete(key)
      diagnosticBuffer.flush()
      if (!instance.stopping && (code !== 0 || signalName)) {
        diagnosticBuffer.pushChunk(`Sidecar exited abnormally (code=${code ?? 'null'}, signal=${signalName ?? 'none'})`)
      }
      settleStartupError(
        pendingStartupError ?? new Error(`Medical Spatial Core sidecar closed${formatDiagnosticSuffix()}`),
      )
      finish()
    }
    child.once('error', (err) => {
      diagnosticBuffer.pushChunk(`Sidecar process error: ${err.message}`)
      if (child.pid) {
        void instance.stop()
      } else {
        cleanup()
      }
    })
    child.once('exit', (code, signalName) => cleanup(code, signalName))

    if (child.connected) {
      child.send({
        type: 'start',
        config: {
          workspaceDir: key,
          projectId: options.projectId,
          readOnly,
          allowAllProjects,
          serverEntry: resolvedServerEntry,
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
      const allowAllProjects = openOpts.allowAllProjects ?? false
      const { instance, session } = await openInstance(openOpts)
      const key = resolve(openOpts.workspaceDir.trim())
      if (
        instances.get(key) !== instance
        || instance.stopping
        || instance.parentOrigin !== openOpts.parentOrigin
        || instance.readOnly !== readOnly
        || instance.allowAllProjects !== allowAllProjects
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
    getRecentDiagnostics(): readonly string[] {
      return diagnosticBuffer.snapshot()
    },
  }
}

export function createDefaultMedicalSpatialRuntimeFactory(): MedicalSpatialRuntimeFactory {
  return async (options: MedicalSpatialStudioRuntimeFactoryOptions): Promise<MedicalSpatialStudioRuntime> => {
    return createHeadlessCoreRuntime(options)
  }
}

const coreJsonEnvelopeSchema = z.object({
  ok: z.boolean().optional(),
  jobId: z.string().min(1).nullable().optional(),
  data: z.unknown().optional(),
  error: z.object({
    code: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
    retryable: z.boolean().nullable().optional(),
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

const coreGenericJobSchema = z.object({
  status: z.string().min(1),
  result: z.unknown().optional(),
  error: z.object({
    message: z.string().nullable().optional(),
  }).passthrough().nullable().optional(),
}).passthrough()

interface CoreLoopbackRetryOptions {
  readonly maxAttempts?: number
  readonly retryOnServerError?: boolean
  readonly baseDelayMs?: number
}

function createCoreLoopbackClient(input: {
  readonly origin: string
  readonly workspaceId: string
  readonly sessionToken: string
  readonly connectErrorFallback: string
  readonly requestErrorFallback: string
}) {
  if (!isMedicalSpatialLoopbackOrigin(input.origin)) {
    throw new MedicalSpatialError(
      'MEDICAL_SPATIAL_UNAVAILABLE',
      '侧车回环地址校验失败。',
      503,
      'SIDECAR_UNAVAILABLE',
    )
  }

  async function requestJson(
    path: string,
    init: RequestInit,
    retryOptions: CoreLoopbackRetryOptions = {},
  ): Promise<z.infer<typeof coreJsonEnvelopeSchema>> {
    const maxAttempts = retryOptions.maxAttempts ?? 3
    const retryOnServerError = retryOptions.retryOnServerError ?? false
    const baseDelayMs = retryOptions.baseDelayMs ?? 120
    const headers = new Headers(init.headers)
    headers.set('Origin', input.origin)
    headers.set('X-MS-Session', input.sessionToken)
    headers.set('Accept', 'application/json')

    let lastError: unknown
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let response: Response
      try {
        response = await fetch(`${input.origin}${path}`, {
          ...init,
          headers,
        })
      } catch (error) {
        lastError = error
        if (attempt + 1 < maxAttempts) {
          await new Promise(resolveWait => setTimeout(resolveWait, Math.min(1_000, baseDelayMs * (2 ** attempt))))
          continue
        }
        throw new MedicalSpatialError(
          'MEDICAL_SPATIAL_BRIDGE_FAILED',
          sanitizeMedicalSpatialPublicMessage(lastError, input.connectErrorFallback),
          503,
          'SIDECAR_UNAVAILABLE',
        )
      }

      const raw = await response.json().catch(() => null)
      const parsed = coreJsonEnvelopeSchema.safeParse(raw)
      if (response.ok && parsed.success) {
        return parsed.data
      }

      const envelopeRetryable = parsed.success && parsed.data.error?.retryable === true
      const retryableStatus =
        response.status === 408
        || response.status === 429
        || response.status === 502
        || response.status === 503
        || response.status === 504
        || (retryOnServerError && response.status >= 500)

      if ((envelopeRetryable || retryableStatus) && attempt + 1 < maxAttempts) {
        await new Promise(resolveWait => setTimeout(resolveWait, Math.min(1_000, baseDelayMs * (2 ** attempt))))
        continue
      }

      const errMsg = parsed.success ? parsed.data.error?.message : undefined
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_BRIDGE_FAILED',
        sanitizeMedicalSpatialPublicMessage(errMsg, input.requestErrorFallback),
        503,
        'SIDECAR_UNAVAILABLE',
      )
    }

    throw new MedicalSpatialError(
      'MEDICAL_SPATIAL_BRIDGE_FAILED',
      sanitizeMedicalSpatialPublicMessage(lastError, input.requestErrorFallback),
      503,
      'SIDECAR_UNAVAILABLE',
    )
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

  async function execOpAndWait(
    operationId: string,
    payload: {
      readonly projectId?: string
      readonly idempotencyKey?: string
      readonly input: Record<string, unknown>
    },
    waitOptions: {
      readonly timeoutMs: number
      readonly pollIntervalMs: number
      readonly invalidStatusMessage: string
      readonly failedFallbackMessage: string
      readonly timeoutMessage: string
    },
  ): Promise<unknown> {
    const envelope = await execOp(operationId, payload)
    if (typeof envelope.jobId !== 'string' || envelope.jobId.length === 0) {
      return envelope.data
    }
    const deadline = Date.now() + waitOptions.timeoutMs
    while (Date.now() < deadline) {
      const jobEnv = await requestJson(
        `/v1/jobs/${encodeURIComponent(envelope.jobId)}?workspaceId=${encodeURIComponent(input.workspaceId)}`,
        { method: 'GET' },
        { maxAttempts: 4, retryOnServerError: true, baseDelayMs: 80 },
      )
      const jobParsed = coreGenericJobSchema.safeParse(jobEnv.data ?? jobEnv)
      if (!jobParsed.success) {
        throw new MedicalSpatialError('MEDICAL_SPATIAL_BRIDGE_FAILED', waitOptions.invalidStatusMessage, 503, 'SIDECAR_UNAVAILABLE')
      }
      if (jobParsed.data.status === 'succeeded') {
        return jobParsed.data.result
      }
      if (jobParsed.data.status === 'failed' || jobParsed.data.status === 'cancelled') {
        throw new MedicalSpatialError(
          'MEDICAL_SPATIAL_BRIDGE_FAILED',
          sanitizeMedicalSpatialPublicMessage(jobParsed.data.error?.message, waitOptions.failedFallbackMessage),
          503,
          'SIDECAR_UNAVAILABLE',
        )
      }
      await new Promise(resolveWait => setTimeout(resolveWait, waitOptions.pollIntervalMs))
    }
    throw new MedicalSpatialError('MEDICAL_SPATIAL_BRIDGE_FAILED', waitOptions.timeoutMessage, 503, 'SIDECAR_UNAVAILABLE')
  }

  return { requestJson, execOp, execOpAndWait }
}

/**
 * 服务端受控内部桥接：通过回环 HTTP Upload Session 将已核验的原始 `.dcm` 字节流
 * 导入只读临床 Medical Spatial 项目，严禁向 Core 暴露宿主机本地目录路径。
 */
export async function importCtDicomFilesToCore(
  input: MedicalSpatialStudyImportInput,
): Promise<MedicalSpatialStudyImportResult> {
  const core = createCoreLoopbackClient({
    origin: input.origin,
    workspaceId: input.workspaceId,
    sessionToken: input.sessionToken,
    connectErrorFallback: '无法连接本地 Medical Spatial 侧车，请改用 2D 常规阅片。',
    requestErrorFallback: '临床 CT 三维导入失败，请改用 2D 常规阅片。',
  })

  // 1. Ensure clinical study project exists
  const listed = await core.execOp('project.list', { input: { limit: 100 } })
  const listData = coreProjectListSchema.safeParse(listed.data)
  const exists = listData.success && (listData.data.items ?? []).some(item => item.projectId === input.projectId)
  if (!exists) {
    await core.execOp('project.create', {
      idempotencyKey: `clinmesh-proj-${input.studyCacheKey}`,
      input: {
        projectId: input.projectId,
        name: input.projectName ?? 'Clinical CT Study (Read-Only)',
      },
    })
  }

  // 2. Create upload session and stage verified DICOM bytes
  const uploadCreated = await core.requestJson('/v1/uploads', {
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
  // atomically without concurrent rename contention; retry transient 5xx / retryable staging errors
  // (e.g. Windows NTFS/Defender transient EPERM/EBUSY on rapid `renameSync` over `session.json`).
  // Core deduplicates by fileName & SHA-256 (`isDuplicateIdentical`), so slice retries are idempotent.
  for (const file of input.dicomFiles) {
    const bytes = await readFile(file.filePath)
    const query = new URLSearchParams({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      fileName: file.fileName,
    })
    await core.requestJson(
      `/v1/uploads/${encodeURIComponent(uploadSessionId)}/files?${query.toString()}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-MS-File-Name': file.fileName,
          'X-MS-Workspace-Id': input.workspaceId,
          'X-MS-Project-Id': input.projectId,
        },
        body: new Uint8Array(bytes),
      },
      { maxAttempts: 6, retryOnServerError: true, baseDelayMs: 60 },
    )
  }

  // 3. Execute study.import and await async worker job
  const importResultRaw = await core.execOpAndWait(
    'study.import',
    {
      projectId: input.projectId,
      idempotencyKey: `clinmesh-study-import-${input.studyCacheKey}`,
      input: {
        source: {
          kind: 'uploadSession',
          uploadSessionId,
        },
        name: input.volumeName ?? 'Chest CT (Read-Only)',
      },
    },
    {
      timeoutMs: 120_000,
      pollIntervalMs: 50,
      invalidStatusMessage: '三维影像导入任务状态异常。',
      failedFallbackMessage: '三维 CT 解码任务失败，请使用 2D 常规阅片。',
      timeoutMessage: '三维 CT 导入执行超时，请使用 2D 常规阅片。',
    },
  )

  const parsedImport = z.object({ volume: coreVolumeRefSchema }).passthrough().safeParse(importResultRaw)
  const volume = parsedImport.success ? parsedImport.data.volume : undefined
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

const coreAiListModelsSchema = z.object({
  config: z.object({
    defaultModelId: z.string().min(1).optional(),
    backend: z.string().min(1).optional(),
  }).passthrough().optional(),
  runtime: z.object({
    totalsegmentatorInstalled: z.boolean().optional(),
  }).passthrough().optional(),
  models: z.array(z.object({
    id: z.string().min(1),
    displayName: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
    weightsReady: z.boolean().optional(),
  }).passthrough()).optional(),
}).passthrough()

const coreAiRunResultSchema = z.object({
  modelId: z.string().min(1).optional(),
  displayName: z.string().min(1).optional(),
  backend: z.string().min(1).optional(),
  deviceUsed: z.string().min(1).optional(),
  segmentation: coreVolumeRefSchema.nullable().optional(),
  segments: z.array(z.object({
    segmentId: z.string().min(1),
    label: z.string().min(1).optional(),
    empty: z.boolean().optional(),
    voxelCount: z.number().nonnegative().optional(),
  }).passthrough()).optional(),
}).passthrough()

const coreReconstructResultSchema = z.object({
  mesh: coreVolumeRefSchema.nullable().optional(),
  segmentId: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  isEmpty: z.boolean().optional(),
  triangleCount: z.number().int().nonnegative().optional(),
  surfaceAreaMm2: z.number().finite().nonnegative().optional(),
  sourceMaskVolumeMl: z.number().finite().nonnegative().optional(),
  boundsLPS: z.tuple([
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
  ]).nullable().optional(),
  binaryGeometryAssetRef: z.object({ assetId: z.string().min(1) }).passthrough().nullable().optional(),
}).passthrough()

const MSBG_DIAMETER_DIRECTIONS: ReadonlyArray<readonly [number, number, number]> = (() => {
  const dirs: Array<readonly [number, number, number]> = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  const samples = 64
  const goldenAngle = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < samples; i += 1) {
    // Upper hemisphere Fibonacci lattice; tracking both min & max projections covers the full sphere.
    const z = (i + 0.5) / samples
    const r = Math.sqrt(Math.max(0, 1 - z * z))
    const theta = goldenAngle * i
    dirs.push([r * Math.cos(theta), r * Math.sin(theta), z])
  }
  return dirs
})()

/**
 * Computes the actual 3D Feret maximum diameter (mm) directly from MSBG v1 patient-LPS surface vertices
 * using directional extremal support points (never overestimating with an axis-aligned bounding-box diagonal).
 */
export function computeMsbgMaxDiameterMm(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 24) return null
  if (bytes[0] !== 0x4d || bytes[1] !== 0x53 || bytes[2] !== 0x42 || bytes[3] !== 0x47) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(4, true) !== 1) return null
  const vertexCount = view.getUint32(8, true)
  if (vertexCount < 2) return null
  const vertexByteLength = vertexCount * 12
  if (bytes.byteLength < 24 + vertexByteLength) return null

  const getCoord = (vertexIndex: number): readonly [number, number, number] => {
    const off = 24 + vertexIndex * 12
    return [
      view.getFloat32(off, true),
      view.getFloat32(off + 4, true),
      view.getFloat32(off + 8, true),
    ]
  }

  let candidateIndices: number[]
  if (vertexCount <= 256) {
    candidateIndices = Array.from({ length: vertexCount }, (_, idx) => idx)
  } else {
    const dirCount = MSBG_DIAMETER_DIRECTIONS.length
    const minVal = new Float64Array(dirCount).fill(Number.POSITIVE_INFINITY)
    const maxVal = new Float64Array(dirCount).fill(Number.NEGATIVE_INFINITY)
    const minIdx = new Int32Array(dirCount).fill(-1)
    const maxIdx = new Int32Array(dirCount).fill(-1)

    for (let i = 0; i < vertexCount; i += 1) {
      const off = 24 + i * 12
      const x = view.getFloat32(off, true)
      const y = view.getFloat32(off + 4, true)
      const z = view.getFloat32(off + 8, true)
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
      for (let d = 0; d < dirCount; d += 1) {
        const [dx, dy, dz] = MSBG_DIAMETER_DIRECTIONS[d]!
        const proj = x * dx + y * dy + z * dz
        if (proj < minVal[d]!) {
          minVal[d] = proj
          minIdx[d] = i
        }
        if (proj > maxVal[d]!) {
          maxVal[d] = proj
          maxIdx[d] = i
        }
      }
    }

    const unique = new Set<number>()
    for (let d = 0; d < dirCount; d += 1) {
      if (minIdx[d]! >= 0) unique.add(minIdx[d]!)
      if (maxIdx[d]! >= 0) unique.add(maxIdx[d]!)
    }
    candidateIndices = [...unique]
  }

  if (candidateIndices.length < 2) return null
  const coords = candidateIndices
    .map(idx => getCoord(idx))
    .filter(([x, y, z]) => Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))
  if (coords.length < 2) return null

  let maxSq = 0
  for (let i = 0; i < coords.length; i += 1) {
    const [ax, ay, az] = coords[i]!
    for (let j = i + 1; j < coords.length; j += 1) {
      const [bx, by, bz] = coords[j]!
      const dx = ax - bx
      const dy = ay - by
      const dz = az - bz
      const sq = dx * dx + dy * dy + dz * dz
      if (sq > maxSq) maxSq = sq
    }
  }
  const diameter = Math.sqrt(maxSq)
  return Number.isFinite(diameter) && diameter > 0 ? diameter : null
}

function parsePinnedVolumeRef(ref: string): { readonly id: string; readonly revision: number } {
  const at = ref.lastIndexOf('@')
  if (at <= 0) {
    throw new MedicalSpatialError('MEDICAL_SPATIAL_BRIDGE_FAILED', '无效的三维体数据引用。', 503, 'SIDECAR_UNAVAILABLE')
  }
  const id = ref.slice(0, at)
  const revision = Number(ref.slice(at + 1))
  if (!Number.isInteger(revision) || revision <= 0) {
    throw new MedicalSpatialError('MEDICAL_SPATIAL_BRIDGE_FAILED', '无效的三维体数据版本号。', 503, 'SIDECAR_UNAVAILABLE')
  }
  return { id, revision }
}

/**
 * 服务端受控内部桥接：在隔离的 Zone 2 临床建议工作区中经本机回环执行本地 AI 自动分割
 * 与平滑 VTK 3D 表面重建（含 MSBG 二进制表面资产），不写入 ClinMesh 临床病历库。
 */
export async function runClinicalAiAdvisoryInCore(
  input: MedicalSpatialClinicalAiAdvisoryRunInput,
): Promise<MedicalSpatialClinicalAiAdvisoryRunResult> {
  const core = createCoreLoopbackClient({
    origin: input.origin,
    workspaceId: input.workspaceId,
    sessionToken: input.sessionToken,
    connectErrorFallback: '无法连接本地 Medical Spatial 侧车执行 AI 3D 重建。',
    requestErrorFallback: 'AI 3D 辅助重建执行失败，请稍后重试或改用三维工作台。',
  })

  // 1. Inspect available AI models & runtime backend so we pick real TotalSegmentator when weights exist,
  //    or transparently fall back to heuristic-smoke when local weights are not installed yet.
  const listedRaw = await core.execOpAndWait(
    'ai.listModels',
    { input: { includeDisabled: false } },
    {
      timeoutMs: 30_000,
      pollIntervalMs: 80,
      invalidStatusMessage: 'AI 模型列表查询异常。',
      failedFallbackMessage: 'AI 模型列表查询失败。',
      timeoutMessage: 'AI 模型列表查询超时。',
    },
  ).catch(() => ({}))
  const listed = coreAiListModelsSchema.safeParse(listedRaw)
  const models = listed.success ? (listed.data.models ?? []) : []
  const selectedModel = models.find(m => m.id === input.modelId && m.enabled !== false)
    ?? models.find(m => m.id === 'lung_nodules' && m.enabled !== false)
    ?? models.find(m => m.enabled !== false)
  const resolvedModelId = selectedModel?.id ?? input.modelId
  const totalsegReady = listed.success
    && listed.data.runtime?.totalsegmentatorInstalled === true
    && selectedModel?.weightsReady === true
  const resolvedBackend = input.backend ?? (totalsegReady ? 'totalsegmentator' : 'heuristic-smoke')

  // 2. Run local AI segmentation inside the isolated Zone 2 advisory workspace
  const volume = parsePinnedVolumeRef(input.volumeRef)
  const runNonce = input.runNonce ?? 'initial'
  const segRaw = await core.execOpAndWait(
    'ai.runSegmentation',
    {
      projectId: input.projectId,
      idempotencyKey: `clinmesh-ai-adv-seg-${input.advisoryCacheKey}-${resolvedModelId}-${resolvedBackend}-${runNonce}`,
      input: {
        volume,
        modelId: resolvedModelId,
        backend: resolvedBackend,
        device: input.device ?? 'auto',
        fallbackToCpu: true,
        resultMode: 'derived-segmentation-set',
        autoReconstruct3d: false,
        name: 'AI 3D 辅助重建建议',
      },
    },
    {
      timeoutMs: 600_000,
      pollIntervalMs: 120,
      invalidStatusMessage: 'AI 3D 分割任务状态异常。',
      failedFallbackMessage: 'AI 3D 辅助分割任务失败。',
      timeoutMessage: 'AI 3D 辅助分割执行超时。',
    },
  )
  const segParsed = coreAiRunResultSchema.safeParse(segRaw)
  if (!segParsed.success || !segParsed.data.segmentation) {
    throw new MedicalSpatialError('MEDICAL_SPATIAL_BRIDGE_FAILED', 'AI 3D 辅助分割未返回有效的掩膜结果。', 503, 'SIDECAR_UNAVAILABLE')
  }

  const segmentation = segParsed.data.segmentation
  const segmentationRef = medicalSpatialPinnedRefSchema.parse(`${segmentation.id}@${segmentation.revision}`)
  const nonEmptySegments = (segParsed.data.segments ?? []).filter(seg => !seg.empty && (seg.voxelCount ?? 0) > 0)

  // 3. Reconstruct lightweight smoothed preview VTK 3D surfaces with browser-ready MSBG v1 binary assets
  //    (preserves exact full-resolution sourceMaskVolumeMl while keeping thin-slice CT reconstruction fast).
  const surfaces: MedicalSpatialClinicalAiAdvisorySurface[] = []
  let lastReconstructError: unknown = null
  for (const seg of nonEmptySegments) {
    try {
      const reconRaw = await core.execOpAndWait(
        'spatial.reconstruct',
        {
          projectId: input.projectId,
          idempotencyKey: `clinmesh-ai-adv-recon-${input.advisoryCacheKey}-${segmentation.id}-${segmentation.revision}-${seg.segmentId}`,
          input: {
            segmentation,
            segmentId: seg.segmentId,
            meshRole: 'preview',
            smoothingIterations: 8,
            decimationTargetReduction: 0.5,
            includeVtp: false,
            includeBrowserBinary: true,
          },
        },
        {
          timeoutMs: 180_000,
          pollIntervalMs: 120,
          invalidStatusMessage: 'AI 3D 表面重建任务状态异常。',
          failedFallbackMessage: 'AI 3D 表面重建任务失败。',
          timeoutMessage: 'AI 3D 表面重建执行超时。',
        },
      )
      const recon = coreReconstructResultSchema.safeParse(reconRaw)
      if (!recon.success || recon.data.isEmpty || !recon.data.mesh || !recon.data.binaryGeometryAssetRef?.assetId) {
        continue
      }
      const bounds = recon.data.boundsLPS ?? null
      let maxDiameterMm: number | null = null
      try {
        const assetQuery = new URLSearchParams({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
        })
        const assetResp = await fetch(
          `${input.origin}/v1/assets/${encodeURIComponent(recon.data.binaryGeometryAssetRef.assetId)}?${assetQuery.toString()}`,
          {
            method: 'GET',
            headers: {
              Origin: input.origin,
              'X-MS-Session': input.sessionToken,
            },
          },
        )
        if (assetResp.ok) {
          maxDiameterMm = computeMsbgMaxDiameterMm(new Uint8Array(await assetResp.arrayBuffer()))
        }
      } catch {
        maxDiameterMm = null
      }
      surfaces.push(medicalSpatialClinicalAiAdvisorySurfaceSchema.parse({
        segmentId: recon.data.segmentId ?? seg.segmentId,
        label: recon.data.label ?? seg.label ?? seg.segmentId,
        meshRef: `${recon.data.mesh.id}@${recon.data.mesh.revision}`,
        binaryGeometryAssetId: recon.data.binaryGeometryAssetRef.assetId,
        triangleCount: recon.data.triangleCount ?? 0,
        surfaceAreaMm2: recon.data.surfaceAreaMm2 ?? 0,
        volumeMl: recon.data.sourceMaskVolumeMl ?? 0,
        maxDiameterMm,
        boundsLPS: bounds,
      }))
    } catch (error) {
      lastReconstructError = error
    }
  }

  if (nonEmptySegments.length > 0 && surfaces.length === 0 && lastReconstructError !== null) {
    throw lastReconstructError instanceof MedicalSpatialError
      ? lastReconstructError
      : new MedicalSpatialError(
          'MEDICAL_SPATIAL_BRIDGE_FAILED',
          sanitizeMedicalSpatialPublicMessage(lastReconstructError, 'AI 3D 表面重建失败，请稍后重试或改用三维工作台。'),
          503,
          'SIDECAR_UNAVAILABLE',
        )
  }

  return {
    modelId: segParsed.data.modelId ?? resolvedModelId,
    modelDisplayName: segParsed.data.displayName ?? selectedModel?.displayName ?? resolvedModelId,
    backend: segParsed.data.backend ?? resolvedBackend,
    deviceUsed: segParsed.data.deviceUsed ?? 'cpu',
    segmentationRef,
    surfaces,
  }
}
