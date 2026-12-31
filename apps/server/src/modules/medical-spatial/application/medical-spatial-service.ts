import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  MEDICAL_SPATIAL_DEFAULT_RENEW_INTERVAL_MS,
  buildMedicalSpatialCoreProxyBasePath,
  containsLocalFilesystemPath,
  isAllowedMedicalSpatialCoreProxyPath,
  isMedicalSpatialCoreExportPath,
  isMedicalSpatialCoreSsePath,
  isMedicalSpatialCoreWritePath,
  isMedicalSpatialLoopbackOrigin,
  isMedicalSpatialParentOrigin,
  medicalSpatialClinicalAiAdvisoryResponseSchema,
  medicalSpatialClinicalAiAdvisorySurfaceSchema,
  medicalSpatialCreateSessionRequestSchema,
  medicalSpatialPinnedRefSchema,
  medicalSpatialProjectIdSchema,
  medicalSpatialReleaseLeaseResponseSchema,
  medicalSpatialRenewLeaseResponseSchema,
  medicalSpatialSafeIdSchema,
  medicalSpatialSessionResponseSchema,
  medicalSpatialStatusResponseSchema,
  medicalSpatialStudyResearchHandoffResponseSchema,
  sanitizeMedicalSpatialPublicMessage,
  type MedicalSpatialClinicalAiAdvisoryRequest,
  type MedicalSpatialClinicalAiAdvisoryResponse,
  type MedicalSpatialClinicalAiAdvisorySurface,
  type MedicalSpatialCreateSessionRequest,
  type MedicalSpatialReleaseLeaseResponse,
  type MedicalSpatialRenewLeaseResponse,
  type MedicalSpatialRuntimeConfig,
  type MedicalSpatialSessionResponse,
  type MedicalSpatialStatusResponse,
  type MedicalSpatialStudyResearchHandoffResponse,
} from '@clinmesh/contracts/medical-spatial'
import { z } from 'zod'
import type {
  ActorContext,
  DeploymentPolicyGuard,
  ModuleHealthStatus,
} from '../../../kernel/index.ts'
import type { DiagnosticsPort } from '../../diagnostics/ports.ts'
import {
  MedicalSpatialError,
  type MedicalSpatialClinicalAiAdvisoryRunner,
  type MedicalSpatialPort,
  type MedicalSpatialRuntimeFactory,
  type MedicalSpatialStudioRuntime,
  type MedicalSpatialStudyImporter,
} from '../ports.ts'
import {
  assertMedicalSpatialExportAllowed,
  assertMedicalSpatialWriteOutAllowed,
  isMedicalSpatialExportAllowed,
  isMedicalSpatialWriteOutAllowed,
} from './egress-policy.ts'
import {
  createDefaultMedicalSpatialRuntimeFactory,
  diagnoseMedicalSpatialRuntime,
  importCtDicomFilesToCore,
  resolveMedicalSpatialRuntimeConfig,
  runClinicalAiAdvisoryInCore,
  type MedicalSpatialRuntimeDiagnosis,
  type ResolvedMedicalSpatialConfig,
} from './runtime-adapter.ts'

const BRIDGE_META_FILENAME = 'bridge-meta.json'
const ADVISORY_META_FILENAME = 'advisory-meta.json'
const RESEARCH_HANDOFF_DIRNAME = 'handoffs'
const DEFAULT_CLINICAL_ADVISORY_MODEL_ID = 'lung_nodules'
const CLINICAL_ADVISORY_NOTICE = 'AI 辅助 3D 重建建议（仅供参考，仅存于本地隔离缓存，未写入正式病历）'
const PROXY_UPSTREAM_TIMEOUT_MS = 120_000

const persistedBridgeMetaSchema = z.object({
  studyCacheKey: z.string().min(1),
  projectId: medicalSpatialProjectIdSchema,
  volumeRef: medicalSpatialPinnedRefSchema,
  importedAt: z.iso.datetime({ offset: true }),
}).strict()

const persistedAdvisoryMetaSchema = z.object({
  advisoryCacheKey: z.string().min(1),
  projectId: medicalSpatialProjectIdSchema,
  volumeRef: medicalSpatialPinnedRefSchema,
  modelId: medicalSpatialSafeIdSchema,
  modelDisplayName: z.string().min(1).max(160),
  backend: z.string().min(1).max(64),
  deviceUsed: z.string().min(1).max(64),
  segmentationRef: medicalSpatialPinnedRefSchema,
  surfaces: z.array(medicalSpatialClinicalAiAdvisorySurfaceSchema),
  generatedAt: z.iso.datetime({ offset: true }),
}).strict()

interface CachedClinicalAdvisory {
  readonly advisoryCacheKey: string
  readonly advisoryWorkspaceDir: string
  readonly projectId: string
  readonly volumeRef: string
  readonly modelId: string
  readonly modelDisplayName: string
  readonly backend: string
  readonly deviceUsed: string
  readonly segmentationRef: string
  readonly surfaces: readonly MedicalSpatialClinicalAiAdvisorySurface[]
  readonly generatedAt: string
}

const persistedResearchHandoffMetaSchema = z.object({
  studyCacheKey: z.string().min(1),
  projectId: medicalSpatialProjectIdSchema,
  projectName: z.string().min(1).max(120),
  volumeRef: medicalSpatialPinnedRefSchema,
  title: z.string().min(1).max(120),
  importedAt: z.iso.datetime({ offset: true }),
}).strict()

interface CachedClinicalStudy {
  readonly studyCacheKey: string
  readonly studyWorkspaceDir: string
  readonly projectId: string
  readonly volumeRef: string
}

interface CachedResearchHandoff {
  readonly studyCacheKey: string
  readonly projectId: string
  readonly projectName: string
  readonly volumeRef: string
  readonly title: string
}

interface TrackedLease {
  readonly leaseId: string
  readonly runtimeKey: string
  readonly workspaceDir: string
  readonly coreOrigin: string
  readonly coreSessionToken: string
  readonly coreWorkspaceId: string
  readonly actorId: string
  readonly practitionerRoleId: string | undefined
  readonly workspaceId: string
  readonly epoch: string
  readonly parentOrigin: string
  readonly readOnly: boolean
  readonly studyId?: string | undefined
  leaseExpiresAtMs: number
}

const FORWARDED_CORE_REQUEST_HEADERS = [
  'accept',
  'content-type',
  'content-length',
  'range',
  'idempotency-key',
  'x-ms-file-name',
  'x-ms-workspace-id',
  'x-ms-project-id',
  'x-ms-duplicate-strategy',
  'x-ms-project-name',
  'last-event-id',
] as const

const FORWARDED_CORE_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'content-disposition',
  'x-ms-asset-sha256',
  'x-ms-cache',
  'x-accel-buffering',
] as const

class ProxyBodyLimitExceededError extends Error {
  constructor() {
    super('Proxied request body exceeded configured byte limit')
    this.name = 'ProxyBodyLimitExceededError'
  }
}

function createBoundedStream(
  source: ReadableStream<Uint8Array>,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  let received = 0
  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength
      if (received > maxBytes) {
        controller.error(new ProxyBodyLimitExceededError())
        return
      }
      controller.enqueue(chunk)
    },
  }))
}

export interface MedicalSpatialServiceOptions {
  readonly config?: MedicalSpatialRuntimeConfig | undefined
  readonly trustedOrigins?: readonly string[] | undefined
  readonly runtimeDataDir?: string | undefined
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
  readonly diagnostics?: DiagnosticsPort | undefined
  readonly runtimeFactory?: MedicalSpatialRuntimeFactory | undefined
  readonly studyImporter?: MedicalSpatialStudyImporter | undefined
  readonly advisoryRunner?: MedicalSpatialClinicalAiAdvisoryRunner | undefined
  readonly simulatedPythonWorkerAvailable?: boolean | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly now?: (() => Date) | undefined
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
  return cleaned.length > 0 ? cleaned : 'default'
}

function computeRenewIntervalMs(leaseTtlMs: number): number {
  return Math.max(25, Math.min(MEDICAL_SPATIAL_DEFAULT_RENEW_INTERVAL_MS, Math.floor(leaseTtlMs / 3)))
}

export class MedicalSpatialService implements MedicalSpatialPort {
  readonly #config: ResolvedMedicalSpatialConfig
  readonly #trustedOrigins: readonly string[]
  readonly #trustedOriginSet: ReadonlySet<string>
  readonly #deploymentPolicy: DeploymentPolicyGuard | undefined
  #diagnostics: DiagnosticsPort | undefined
  readonly #runtimeFactory: MedicalSpatialRuntimeFactory
  readonly #hasInjectedRuntimeFactory: boolean
  readonly #studyImporter: MedicalSpatialStudyImporter
  readonly #advisoryRunner: MedicalSpatialClinicalAiAdvisoryRunner
  readonly #simulatedPythonWorkerAvailable: boolean | undefined
  readonly #env: Readonly<Record<string, string | undefined>> | undefined
  readonly #now: () => Date

  readonly #runtimes = new Map<string, MedicalSpatialStudioRuntime>()
  readonly #runtimePromises = new Map<string, Promise<MedicalSpatialStudioRuntime>>()

  readonly #leases = new Map<string, TrackedLease>()
  readonly #clinicalStudyCache = new Map<string, CachedClinicalStudy>()
  readonly #inFlightStudyImports = new Map<string, Promise<CachedClinicalStudy>>()
  readonly #clinicalAdvisoryCache = new Map<string, CachedClinicalAdvisory>()
  readonly #inFlightAdvisoryRuns = new Map<string, {
    readonly optionsKey: string
    readonly promise: Promise<CachedClinicalAdvisory>
  }>()
  readonly #researchHandoffCache = new Map<string, CachedResearchHandoff>()
  readonly #inFlightResearchHandoffs = new Map<string, Promise<CachedResearchHandoff>>()
  #closed = false

  constructor(options: MedicalSpatialServiceOptions = {}) {
    this.#env = options.env
    this.#config = resolveMedicalSpatialRuntimeConfig({
      config: options.config,
      env: options.env,
      runtimeDataDir: options.runtimeDataDir,
    })
    const normalizedOrigins = [
      ...new Set(
        (options.trustedOrigins ?? [])
          .map(origin => origin.trim())
          .filter(isMedicalSpatialParentOrigin),
      ),
    ]
    this.#trustedOrigins = normalizedOrigins
    this.#trustedOriginSet = new Set(normalizedOrigins)
    this.#deploymentPolicy = options.deploymentPolicy
    this.#diagnostics = options.diagnostics
    this.#hasInjectedRuntimeFactory = options.runtimeFactory !== undefined
    this.#runtimeFactory = options.runtimeFactory ?? createDefaultMedicalSpatialRuntimeFactory()
    this.#studyImporter = options.studyImporter ?? importCtDicomFilesToCore
    this.#advisoryRunner = options.advisoryRunner ?? runClinicalAiAdvisoryInCore
    this.#simulatedPythonWorkerAvailable = options.simulatedPythonWorkerAvailable
    this.#now = options.now ?? (() => new Date())
  }

  attachDiagnostics(diagnostics: DiagnosticsPort | undefined): void {
    this.#diagnostics = diagnostics
  }

  getWorkspaceDir(): string {
    return this.#config.workspaceDir
  }

  getMaxProxyBodyBytes(): number {
    return this.#config.maxProxyBodyBytes
  }

  getRecentDiagnostics(): readonly string[] {
    const collected: string[] = []
    for (const runtime of this.#runtimes.values()) {
      const lines = runtime.getRecentDiagnostics?.() ?? []
      for (const line of lines) {
        collected.push(line)
      }
    }
    return collected.slice(-20)
  }

  #diagnose(): MedicalSpatialRuntimeDiagnosis {
    return diagnoseMedicalSpatialRuntime(this.#config, {
      env: this.#env,
      hasInjectedRuntimeFactory: this.#hasInjectedRuntimeFactory,
      simulatedPythonWorkerAvailable: this.#simulatedPythonWorkerAvailable,
    })
  }

  #pruneExpiredLeases(): void {
    const nowMs = this.#now().getTime()
    for (const [leaseId, tracked] of this.#leases) {
      if (tracked.leaseExpiresAtMs <= nowMs) {
        this.#leases.delete(leaseId)
      }
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_CLOSED',
        'Medical Spatial 侧车服务已关闭。',
        503,
        'SIDECAR_UNAVAILABLE',
      )
    }
  }

  #assertHumanActor(actor: ActorContext): void {
    if (actor.actorKind !== undefined && actor.actorKind !== 'human') {
      throw new MedicalSpatialError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        'Medical Spatial 三维影像会话仅限已登录人类职工使用，禁止智能体调用。',
        403,
      )
    }
  }

  #assertTrustedParentOrigin(parentOrigin: string): string {
    const trimmed = parentOrigin.trim()
    if (!isMedicalSpatialParentOrigin(trimmed) || !this.#trustedOriginSet.has(trimmed)) {
      throw new MedicalSpatialError(
        'UNTRUSTED_ORIGIN',
        '请求来源不在受信任的工作台源列表中，已拒绝签发三维影像嵌入会话。',
        403,
      )
    }
    return trimmed
  }

  async #getRuntime(
    runtimeKey: string,
    projectId: string,
    idleGraceMs = this.#config.idleGraceMs,
  ): Promise<MedicalSpatialStudioRuntime> {
    this.#assertOpen()
    const existing = this.#runtimes.get(runtimeKey)
    if (existing !== undefined) return existing
    let pending = this.#runtimePromises.get(runtimeKey)
    if (pending === undefined) {
      pending = Promise.resolve(this.#runtimeFactory({
        ...(this.#config.root === undefined ? {} : { root: this.#config.root }),
        ...(this.#config.serverEntry === undefined ? {} : { serverEntry: this.#config.serverEntry }),
        ...(this.#config.workerCommand === undefined ? {} : { workerCommand: this.#config.workerCommand }),
        ...(this.#config.workerArgs === undefined ? {} : { workerArgs: this.#config.workerArgs }),
        projectId,
        leaseTtlMs: this.#config.leaseTtlMs,
        idleGraceMs,
        maxLifetimeMs: this.#config.maxLifetimeMs,
        maxSessions: this.#config.maxSessions,
      }))
        .then((runtime) => {
          this.#runtimes.set(runtimeKey, runtime)
          return runtime
        })
        .catch((error) => {
          this.#runtimePromises.delete(runtimeKey)
          throw error
        })
      this.#runtimePromises.set(runtimeKey, pending)
    }
    return pending
  }

  async #acquireAndTrackLease(input: {
    readonly runtimeKey: string
    readonly projectId: string
    readonly workspaceDir: string
    readonly parentOrigin: string
    readonly readOnly: boolean
    readonly allowAllProjects: boolean
    readonly actor: ActorContext
    readonly studyId?: string | undefined
    readonly idleGraceMs?: number | undefined
    readonly failureFallbackMessage: string
    readonly nonLoopbackMessage: string
  }): Promise<Awaited<ReturnType<MedicalSpatialStudioRuntime['acquire']>>> {
    const runtime = await this.#getRuntime(input.runtimeKey, input.projectId, input.idleGraceMs)
    let lease: Awaited<ReturnType<MedicalSpatialStudioRuntime['acquire']>>
    try {
      lease = await runtime.acquire({
        workspaceDir: input.workspaceDir,
        parentOrigin: input.parentOrigin,
        readOnly: input.readOnly,
        headless: true,
        allowAllProjects: input.allowAllProjects,
        seedFixture: 'none',
      })
    } catch (error) {
      if (error instanceof MedicalSpatialError) throw error
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        sanitizeMedicalSpatialPublicMessage(error, input.failureFallbackMessage),
        503,
        'SIDECAR_UNAVAILABLE',
      )
    }

    if (!isMedicalSpatialLoopbackOrigin(lease.origin)) {
      runtime.release(input.workspaceDir, lease.leaseId)
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        input.nonLoopbackMessage,
        503,
        'SIDECAR_UNAVAILABLE',
      )
    }

    const expiresAtMs = Date.parse(lease.leaseExpiresAt)
    this.#leases.set(lease.leaseId, {
      leaseId: lease.leaseId,
      runtimeKey: input.runtimeKey,
      workspaceDir: input.workspaceDir,
      coreOrigin: lease.origin,
      coreSessionToken: lease.sessionToken,
      coreWorkspaceId: lease.workspaceId,
      actorId: input.actor.actorId,
      practitionerRoleId: input.actor.practitionerRoleId,
      workspaceId: input.actor.workspaceId,
      epoch: input.actor.epoch,
      parentOrigin: input.parentOrigin,
      readOnly: input.readOnly,
      ...(input.studyId === undefined ? {} : { studyId: input.studyId }),
      leaseExpiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : this.#now().getTime() + this.#config.leaseTtlMs,
    })
    return lease
  }

  async getStatus(actor: ActorContext): Promise<MedicalSpatialStatusResponse> {
    this.#assertHumanActor(actor)
    this.#pruneExpiredLeases()
    const diagnosis = this.#diagnose()
    const writeAllowed = isMedicalSpatialWriteOutAllowed(this.#deploymentPolicy, actor.roleCode)
    const exportAllowed = isMedicalSpatialExportAllowed(this.#deploymentPolicy, actor.roleCode)

    let state = diagnosis.state
    let degradedReasonCode = diagnosis.degradedReasonCode
    let degradedMessage = diagnosis.degradedMessage
    if (diagnosis.available && !writeAllowed && degradedReasonCode === null) {
      state = 'degraded'
      degradedReasonCode = 'DEPLOYMENT_POLICY_RESTRICTED'
      degradedMessage = '部署策略已关闭插件写出权限（plugin-write-business-db），科研可写会话已受限，临床只读三维 MPR 仍可按授权使用。'
    }

    return medicalSpatialStatusResponseSchema.parse({
      enabled: true,
      state,
      available: diagnosis.available,
      clinicalBridgeAvailable: diagnosis.clinicalBridgeAvailable && this.#diagnostics?.resolveVerifiedCtDicomSource !== undefined,
      pythonWorkerAvailable: diagnosis.pythonWorkerAvailable,
      pythonWorkerStatus: diagnosis.pythonWorkerStatus,
      degradedReasonCode,
      degradedMessage,
      writeAllowed,
      exportAllowed,
      assistantEnabled: false,
      activeLeaseCount: this.#leases.size,
      allowedEmbedOrigins: [...this.#trustedOrigins],
      workspaceIsolation: 'zone-2-medical-spatial',
    })
  }

  async createResearchSession(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly request?: MedicalSpatialCreateSessionRequest | undefined
  }): Promise<MedicalSpatialSessionResponse> {
    this.#assertOpen()
    this.#assertHumanActor(input.actor)
    this.#pruneExpiredLeases()

    const parentOrigin = this.#assertTrustedParentOrigin(input.parentOrigin)
    const parsedRequest = medicalSpatialCreateSessionRequestSchema.parse(input.request ?? {})
    const readOnly = parsedRequest.readOnly === true
    if (!readOnly) {
      assertMedicalSpatialWriteOutAllowed(
        { operation: 'research.session.create', roleCode: input.actor.roleCode },
        this.#deploymentPolicy,
      )
    }

    const diagnosis = this.#diagnose()
    if (!diagnosis.available) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        diagnosis.degradedMessage ?? 'Medical Spatial 外部运行时未就绪，已安全降级。',
        503,
        diagnosis.degradedReasonCode ?? 'SIDECAR_UNAVAILABLE',
      )
    }

    const projectId = parsedRequest.projectId ?? this.#config.projectId
    const runtimeKey = `research:${projectId}`
    const sessionWorkspaceDir = join(
      this.#config.workspaceDir,
      'research',
      sanitizeSegment(input.actor.workspaceId),
      sanitizeSegment(input.actor.epoch),
      ...(projectId === this.#config.projectId ? [] : [sanitizeSegment(projectId)]),
    )
    await mkdir(sessionWorkspaceDir, { recursive: true })

    if (parsedRequest.forceReconnect === true) {
      const existingRuntime = this.#runtimes.get(runtimeKey)
      for (const [existingLeaseId, tracked] of this.#leases.entries()) {
        if (tracked.workspaceDir === sessionWorkspaceDir && tracked.actorId === input.actor.actorId) {
          this.#leases.delete(existingLeaseId)
          existingRuntime?.release(sessionWorkspaceDir, existingLeaseId)
        }
      }
      const hasOtherUserActiveLease = [...this.#leases.values()].some(
        lease => lease.workspaceDir === sessionWorkspaceDir && lease.actorId !== input.actor.actorId,
      )
      if (!hasOtherUserActiveLease && existingRuntime !== undefined) {
        await existingRuntime.close(sessionWorkspaceDir).catch(() => undefined)
      }
    }

    const lease = await this.#acquireAndTrackLease({
      runtimeKey,
      projectId,
      workspaceDir: sessionWorkspaceDir,
      parentOrigin,
      readOnly,
      allowAllProjects: true,
      actor: input.actor,
      failureFallbackMessage: 'Medical Spatial Core 启动失败，请稍后重试。',
      nonLoopbackMessage: '侧车返回了非本机回环地址，已拒绝建立会话。',
    })

    return medicalSpatialSessionResponseSchema.parse({
      leaseId: lease.leaseId,
      leaseExpiresAt: lease.leaseExpiresAt,
      renewIntervalMs: computeRenewIntervalMs(this.#config.leaseTtlMs),
      coreProxyBasePath: buildMedicalSpatialCoreProxyBasePath(lease.leaseId),
      workspaceId: lease.workspaceId,
      projectId: lease.projectId,
      readOnly,
      ...(lease.volumeRef === undefined ? {} : { volumeRef: lease.volumeRef }),
      ...(lease.segmentationRef === undefined ? {} : { segmentationRef: lease.segmentationRef }),
      assistantEnabled: false,
      exportAllowed: isMedicalSpatialExportAllowed(this.#deploymentPolicy, input.actor.roleCode),
      pythonWorkerAvailable: diagnosis.pythonWorkerAvailable,
      degradedReasonCode: diagnosis.degradedReasonCode,
      degradedMessage: diagnosis.degradedMessage,
    })
  }

  async #readCachedStudyMeta(
    studyCacheKey: string,
    studyWorkspaceDir: string,
  ): Promise<CachedClinicalStudy | undefined> {
    const inMemory = this.#clinicalStudyCache.get(studyCacheKey)
    if (inMemory !== undefined) return inMemory
    try {
      const raw = await readFile(join(studyWorkspaceDir, BRIDGE_META_FILENAME), 'utf8')
      const parsed = persistedBridgeMetaSchema.safeParse(JSON.parse(raw))
      if (!parsed.success || parsed.data.studyCacheKey !== studyCacheKey) return undefined
      const cached: CachedClinicalStudy = {
        studyCacheKey,
        studyWorkspaceDir,
        projectId: parsed.data.projectId,
        volumeRef: parsed.data.volumeRef,
      }
      this.#clinicalStudyCache.set(studyCacheKey, cached)
      return cached
    } catch {
      return undefined
    }
  }

  async #withInternalLeaseHeartbeat<T>(
    runtime: MedicalSpatialStudioRuntime,
    workspaceDir: string,
    leaseId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const intervalMs = computeRenewIntervalMs(this.#config.leaseTtlMs)
    const timer = setInterval(() => {
      try {
        runtime.renewLease(workspaceDir, leaseId)
      } catch {
        // Best-effort heartbeat; any genuine Core shutdown surfaces through the active RPC.
      }
    }, intervalMs)
    timer.unref?.()
    try {
      return await fn()
    } finally {
      clearInterval(timer)
    }
  }

  async #ensureClinicalStudyImported(input: {
    readonly studyCacheKey: string
    readonly studyWorkspaceDir: string
    readonly parentOrigin: string
    readonly runtime: MedicalSpatialStudioRuntime
    readonly dicomFiles: Parameters<MedicalSpatialStudyImporter>[0]['dicomFiles']
  }): Promise<CachedClinicalStudy> {
    const inFlight = this.#inFlightStudyImports.get(input.studyCacheKey)
    if (inFlight !== undefined) return inFlight

    const existing = await this.#readCachedStudyMeta(input.studyCacheKey, input.studyWorkspaceDir)
    if (existing !== undefined) return existing

    const inFlightAfterRead = this.#inFlightStudyImports.get(input.studyCacheKey)
    if (inFlightAfterRead !== undefined) return inFlightAfterRead

    const importPromise = (async (): Promise<CachedClinicalStudy> => {
      await mkdir(input.studyWorkspaceDir, { recursive: true })
      const importLease = await input.runtime.acquire({
        workspaceDir: input.studyWorkspaceDir,
        parentOrigin: input.parentOrigin,
        readOnly: false,
        headless: true,
        seedFixture: 'none',
      })
      let importedSucceeded = false
      try {
        const imported = await this.#withInternalLeaseHeartbeat(
          input.runtime,
          input.studyWorkspaceDir,
          importLease.leaseId,
          () => this.#studyImporter({
            origin: importLease.origin,
            workspaceId: importLease.workspaceId,
            projectId: this.#config.clinicalProjectId,
            sessionToken: importLease.sessionToken,
            studyCacheKey: input.studyCacheKey,
            dicomFiles: input.dicomFiles,
          }),
        )
        const meta = persistedBridgeMetaSchema.parse({
          studyCacheKey: input.studyCacheKey,
          projectId: imported.projectId,
          volumeRef: imported.volumeRef,
          importedAt: this.#now().toISOString(),
        })
        await writeFile(
          join(input.studyWorkspaceDir, BRIDGE_META_FILENAME),
          `${JSON.stringify(meta, null, 2)}\n`,
          'utf8',
        )
        const cached: CachedClinicalStudy = {
          studyCacheKey: input.studyCacheKey,
          studyWorkspaceDir: input.studyWorkspaceDir,
          projectId: meta.projectId,
          volumeRef: meta.volumeRef,
        }
        this.#clinicalStudyCache.set(input.studyCacheKey, cached)
        importedSucceeded = true
        return cached
      } finally {
        // Always release and shut down the server-internal writable headless instance before issuing readOnly browser leases.
        input.runtime.release(input.studyWorkspaceDir, importLease.leaseId)
        await input.runtime.close(input.studyWorkspaceDir)
        if (importedSucceeded) {
          // Remove redundant temporary upload staging slices (~200 MB per chest CT) after Core has persisted the volume.
          await rm(join(input.studyWorkspaceDir, 'staging'), { recursive: true, force: true }).catch(() => undefined)
        }
      }
    })().finally(() => {
      this.#inFlightStudyImports.delete(input.studyCacheKey)
    })

    this.#inFlightStudyImports.set(input.studyCacheKey, importPromise)
    return importPromise
  }

  #assertClinicalBridgeReady(input: {
    readonly missingDiagnosticsMessage: string
    readonly unavailableFallbackMessage: string
    readonly missingPythonFallbackMessage: string
  }): NonNullable<DiagnosticsPort['resolveVerifiedCtDicomSource']> {
    const resolveSource = this.#diagnostics?.resolveVerifiedCtDicomSource
    if (resolveSource === undefined) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        input.missingDiagnosticsMessage,
        503,
        'SIDECAR_UNAVAILABLE',
      )
    }
    const diagnosis = this.#diagnose()
    if (!diagnosis.available) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        diagnosis.degradedMessage ?? input.unavailableFallbackMessage,
        503,
        diagnosis.degradedReasonCode ?? 'SIDECAR_UNAVAILABLE',
      )
    }
    if (!diagnosis.pythonWorkerAvailable) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        diagnosis.degradedMessage ?? input.missingPythonFallbackMessage,
        503,
        'PYTHON_WORKER_MISSING',
      )
    }
    return resolveSource.bind(this.#diagnostics)
  }

  async createClinicalStudySession(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
  }): Promise<MedicalSpatialSessionResponse> {
    this.#assertOpen()
    this.#assertHumanActor(input.actor)
    this.#pruneExpiredLeases()

    const parentOrigin = this.#assertTrustedParentOrigin(input.parentOrigin)

    // 1. Verify diagnostics bridge attachment + run full ClinMesh clinical authorization and DICOM SHA-256 verification first.
    if (this.#diagnostics?.resolveVerifiedCtDicomSource === undefined) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        '当前运行时未挂载诊断影像桥接服务，请改用 2D 常规阅片。',
        503,
        'SIDECAR_UNAVAILABLE',
      )
    }
    const verifiedSource = await this.#diagnostics.resolveVerifiedCtDicomSource(input.actor, input.studyId)

    // 2. Verify sidecar runtime + Python Spatial Worker availability before attempting CT bridge import.
    this.#assertClinicalBridgeReady({
      missingDiagnosticsMessage: '当前运行时未挂载诊断影像桥接服务，请改用 2D 常规阅片。',
      unavailableFallbackMessage: 'Medical Spatial 外部运行时未就绪，请使用 2D 常规阅片。',
      missingPythonFallbackMessage: 'Python 3.12 Spatial Worker 不可用，三维 CT 重建已降级，请使用 2D 常规阅片。',
    })

    // Cache strictly read-only, metadata-free clinical volume workspaces by verified content digest so
    // sandbox resets, golden-case restarts, and new studies referencing identical verified DICOM bytes
    // reuse the decoded volume immediately while preserving full per-request authorization above.
    const studyCacheKey = createHash('sha256')
      .update(`clinical-readonly-v1\0${verifiedSource.assetOutputHash}`)
      .digest('hex')
      .slice(0, 32)
    const studyWorkspaceDir = join(this.#config.workspaceDir, 'clinical-studies', studyCacheKey)

    const clinicalRuntimeKey = `clinical:${this.#config.clinicalProjectId}`
    const runtime = await this.#getRuntime(
      clinicalRuntimeKey,
      this.#config.clinicalProjectId,
      this.#config.clinicalIdleGraceMs,
    )
    const cachedStudy = await this.#ensureClinicalStudyImported({
      studyCacheKey,
      studyWorkspaceDir,
      parentOrigin,
      runtime,
      dicomFiles: verifiedSource.dicomFiles,
    })

    // 3. Acquire a strictly readOnly browser lease (Core independently enforces HTTP 403 on any write operation).
    const lease = await this.#acquireAndTrackLease({
      runtimeKey: clinicalRuntimeKey,
      projectId: this.#config.clinicalProjectId,
      workspaceDir: studyWorkspaceDir,
      parentOrigin,
      readOnly: true,
      allowAllProjects: false,
      actor: input.actor,
      studyId: input.studyId,
      idleGraceMs: this.#config.clinicalIdleGraceMs,
      failureFallbackMessage: '三维 MPR 只读阅片启动失败，请切回 2D 常规阅片。',
      nonLoopbackMessage: '侧车返回了非本机回环地址，已拒绝建立只读阅片会话。',
    })

    return medicalSpatialSessionResponseSchema.parse({
      leaseId: lease.leaseId,
      leaseExpiresAt: lease.leaseExpiresAt,
      renewIntervalMs: computeRenewIntervalMs(this.#config.leaseTtlMs),
      coreProxyBasePath: buildMedicalSpatialCoreProxyBasePath(lease.leaseId),
      workspaceId: lease.workspaceId,
      projectId: cachedStudy.projectId,
      readOnly: true,
      volumeRef: lease.volumeRef ?? cachedStudy.volumeRef,
      assistantEnabled: false,
      exportAllowed: false,
      pythonWorkerAvailable: true,
      degradedReasonCode: null,
      degradedMessage: null,
    })
  }

  async #readCachedResearchHandoff(
    studyCacheKey: string,
    researchWorkspaceDir: string,
    metaFilePath: string,
  ): Promise<CachedResearchHandoff | undefined> {
    if (!this.#hasInjectedRuntimeFactory && !existsSync(join(researchWorkspaceDir, 'core.sqlite'))) {
      this.#researchHandoffCache.delete(studyCacheKey)
      return undefined
    }
    const inMemory = this.#researchHandoffCache.get(studyCacheKey)
    if (inMemory !== undefined) return inMemory
    try {
      const raw = await readFile(metaFilePath, 'utf8')
      const parsed = persistedResearchHandoffMetaSchema.safeParse(JSON.parse(raw))
      if (!parsed.success || parsed.data.studyCacheKey !== studyCacheKey) return undefined
      const cached: CachedResearchHandoff = {
        studyCacheKey,
        projectId: parsed.data.projectId,
        projectName: parsed.data.projectName,
        volumeRef: parsed.data.volumeRef,
        title: parsed.data.title,
      }
      this.#researchHandoffCache.set(studyCacheKey, cached)
      return cached
    } catch {
      return undefined
    }
  }

  #invalidateResearchHandoffProject(workspaceDir: string, projectId: string): void {
    for (const [key, entry] of this.#researchHandoffCache) {
      if (entry.projectId === projectId) {
        this.#researchHandoffCache.delete(key)
      }
    }
    const metaPath = join(workspaceDir, RESEARCH_HANDOFF_DIRNAME, `${projectId}.json`)
    void rm(metaPath, { force: true }).catch(() => undefined)
  }

  async handoffClinicalStudyToResearch(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
    readonly title?: string | undefined
  }): Promise<MedicalSpatialStudyResearchHandoffResponse> {
    this.#assertOpen()
    this.#assertHumanActor(input.actor)
    this.#pruneExpiredLeases()

    const parentOrigin = this.#assertTrustedParentOrigin(input.parentOrigin)
    assertMedicalSpatialWriteOutAllowed(
      { operation: 'research.clinical-handoff', roleCode: input.actor.roleCode },
      this.#deploymentPolicy,
    )

    if (this.#diagnostics?.resolveVerifiedCtDicomSource === undefined) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        '当前运行时未挂载诊断影像桥接服务，无法导入三维工作台。',
        503,
        'SIDECAR_UNAVAILABLE',
      )
    }

    // 1. Always enforce full ClinMesh clinical authorization, Workspace/Epoch scope, ACCESS_JUDGMENT_PORT, CT modality, and DICOM SHA-256 verification.
    const verifiedSource = await this.#diagnostics.resolveVerifiedCtDicomSource(input.actor, input.studyId)

    // 2. Verify sidecar runtime + Python Spatial Worker availability before importing into the research workspace.
    this.#assertClinicalBridgeReady({
      missingDiagnosticsMessage: '当前运行时未挂载诊断影像桥接服务，无法导入三维工作台。',
      unavailableFallbackMessage: 'Medical Spatial 外部运行时未就绪，无法打开三维工作台。',
      missingPythonFallbackMessage: 'Python 3.12 Spatial Worker 不可用，无法在三维工作台重建 CT 体数据。',
    })

    const researchWorkspaceDir = join(
      this.#config.workspaceDir,
      'research',
      sanitizeSegment(input.actor.workspaceId),
      sanitizeSegment(input.actor.epoch),
    )
    const projectId = `ct-${createHash('sha256')
      .update(`${input.actor.workspaceId}\0${input.actor.epoch}\0${input.studyId}`)
      .digest('hex')
      .slice(0, 12)}`
    const studyCacheKey = createHash('sha256')
      .update(`research-handoff-v1\0${input.actor.workspaceId}\0${input.actor.epoch}\0${input.studyId}\0${verifiedSource.assetOutputHash}`)
      .digest('hex')
      .slice(0, 32)
    const handoffMetaDir = join(researchWorkspaceDir, RESEARCH_HANDOFF_DIRNAME)
    const handoffMetaPath = join(handoffMetaDir, `${projectId}.json`)

    const existing = await this.#readCachedResearchHandoff(studyCacheKey, researchWorkspaceDir, handoffMetaPath)
    if (existing !== undefined) {
      return medicalSpatialStudyResearchHandoffResponseSchema.parse({
        projectId: existing.projectId,
        projectName: existing.projectName,
        volumeRef: existing.volumeRef,
        title: existing.title,
        alreadyImported: true,
      })
    }

    const rawTitle = input.title?.trim() ?? ''
    const safeTitle = rawTitle.length > 0 && !containsLocalFilesystemPath(rawTitle)
      ? rawTitle.slice(0, 80)
      : '临床胸部 CT（研究副本）'

    const inFlight = this.#inFlightResearchHandoffs.get(studyCacheKey)
    if (inFlight !== undefined) {
      const resolved = await inFlight
      return medicalSpatialStudyResearchHandoffResponseSchema.parse({
        projectId: resolved.projectId,
        projectName: resolved.projectName,
        volumeRef: resolved.volumeRef,
        title: resolved.title,
        alreadyImported: true,
      })
    }

    const runtimeKey = `research:${this.#config.projectId}`

    const handoffPromise = (async (): Promise<CachedResearchHandoff> => {
      const runtime = await this.#getRuntime(runtimeKey, this.#config.projectId)
      await mkdir(researchWorkspaceDir, { recursive: true })
      const handoffLease = await runtime.acquire({
        workspaceDir: researchWorkspaceDir,
        parentOrigin,
        readOnly: false,
        headless: true,
        allowAllProjects: true,
        seedFixture: 'none',
      })
      try {
        if (!isMedicalSpatialLoopbackOrigin(handoffLease.origin)) {
          throw new MedicalSpatialError(
            'MEDICAL_SPATIAL_UNAVAILABLE',
            '侧车返回了非本机回环地址，已拒绝桥接临床影像。',
            503,
            'SIDECAR_UNAVAILABLE',
          )
        }
        const imported = await this.#withInternalLeaseHeartbeat(
          runtime,
          researchWorkspaceDir,
          handoffLease.leaseId,
          () => this.#studyImporter({
            origin: handoffLease.origin,
            workspaceId: handoffLease.workspaceId,
            projectId,
            projectName: safeTitle,
            volumeName: safeTitle,
            sessionToken: handoffLease.sessionToken,
            studyCacheKey,
            dicomFiles: verifiedSource.dicomFiles,
          }),
        )
        const meta = persistedResearchHandoffMetaSchema.parse({
          studyCacheKey,
          projectId: imported.projectId,
          projectName: safeTitle,
          volumeRef: imported.volumeRef,
          title: safeTitle,
          importedAt: this.#now().toISOString(),
        })
        await mkdir(handoffMetaDir, { recursive: true })
        await writeFile(handoffMetaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
        const cached: CachedResearchHandoff = {
          studyCacheKey,
          projectId: meta.projectId,
          projectName: meta.projectName,
          volumeRef: meta.volumeRef,
          title: meta.title,
        }
        this.#researchHandoffCache.set(studyCacheKey, cached)
        return cached
      } finally {
        // Release only the temporary server-internal handoff lease without closing the shared research Core,
        // preserving any active keep-alive `/imaging` session and keeping Core warm for immediate navigation.
        runtime.release(researchWorkspaceDir, handoffLease.leaseId)
      }
    })().finally(() => {
      this.#inFlightResearchHandoffs.delete(studyCacheKey)
    })

    this.#inFlightResearchHandoffs.set(studyCacheKey, handoffPromise)
    const created = await handoffPromise
    return medicalSpatialStudyResearchHandoffResponseSchema.parse({
      projectId: created.projectId,
      projectName: created.projectName,
      volumeRef: created.volumeRef,
      title: created.title,
      alreadyImported: false,
    })
  }

  async #readCachedClinicalAdvisory(
    advisoryCacheKey: string,
    advisoryWorkspaceDir: string,
  ): Promise<CachedClinicalAdvisory | undefined> {
    if (!this.#hasInjectedRuntimeFactory && !existsSync(join(advisoryWorkspaceDir, 'core.sqlite'))) {
      this.#clinicalAdvisoryCache.delete(advisoryCacheKey)
      return undefined
    }
    const inMemory = this.#clinicalAdvisoryCache.get(advisoryCacheKey)
    if (inMemory !== undefined) return inMemory
    try {
      const raw = await readFile(join(advisoryWorkspaceDir, ADVISORY_META_FILENAME), 'utf8')
      const parsed = persistedAdvisoryMetaSchema.safeParse(JSON.parse(raw))
      if (!parsed.success || parsed.data.advisoryCacheKey !== advisoryCacheKey) return undefined
      const cached: CachedClinicalAdvisory = {
        advisoryCacheKey,
        advisoryWorkspaceDir,
        projectId: parsed.data.projectId,
        volumeRef: parsed.data.volumeRef,
        modelId: parsed.data.modelId,
        modelDisplayName: parsed.data.modelDisplayName,
        backend: parsed.data.backend,
        deviceUsed: parsed.data.deviceUsed,
        segmentationRef: parsed.data.segmentationRef,
        surfaces: parsed.data.surfaces,
        generatedAt: parsed.data.generatedAt,
      }
      this.#clinicalAdvisoryCache.set(advisoryCacheKey, cached)
      return cached
    } catch {
      return undefined
    }
  }

  async #issueReadOnlyAdvisoryResponse(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
    readonly cached: CachedClinicalAdvisory
    readonly fromCache: boolean
  }): Promise<MedicalSpatialClinicalAiAdvisoryResponse> {
    const advisoryRuntimeKey = `clinical-advisory:${this.#config.clinicalProjectId}`
    const lease = await this.#acquireAndTrackLease({
      runtimeKey: advisoryRuntimeKey,
      projectId: this.#config.clinicalProjectId,
      workspaceDir: input.cached.advisoryWorkspaceDir,
      parentOrigin: input.parentOrigin,
      readOnly: true,
      allowAllProjects: false,
      actor: input.actor,
      studyId: input.studyId,
      idleGraceMs: this.#config.clinicalIdleGraceMs,
      failureFallbackMessage: 'AI 3D 重建建议只读会话启动失败。',
      nonLoopbackMessage: '侧车返回了非本机回环地址，已拒绝建立只读建议会话。',
    })

    const session = medicalSpatialSessionResponseSchema.parse({
      leaseId: lease.leaseId,
      leaseExpiresAt: lease.leaseExpiresAt,
      renewIntervalMs: computeRenewIntervalMs(this.#config.leaseTtlMs),
      coreProxyBasePath: buildMedicalSpatialCoreProxyBasePath(lease.leaseId),
      workspaceId: lease.workspaceId,
      projectId: input.cached.projectId,
      readOnly: true,
      volumeRef: lease.volumeRef ?? input.cached.volumeRef,
      segmentationRef: input.cached.segmentationRef,
      assistantEnabled: false,
      exportAllowed: false,
      pythonWorkerAvailable: true,
      degradedReasonCode: null,
      degradedMessage: null,
    })

    return medicalSpatialClinicalAiAdvisoryResponseSchema.parse({
      ready: true,
      cached: input.fromCache,
      advisoryNotice: CLINICAL_ADVISORY_NOTICE,
      modelId: input.cached.modelId,
      modelDisplayName: input.cached.modelDisplayName,
      backend: input.cached.backend,
      deviceUsed: input.cached.deviceUsed,
      generatedAt: input.cached.generatedAt,
      session,
      segmentationRef: input.cached.segmentationRef,
      surfaces: [...input.cached.surfaces],
    })
  }

  #buildClinicalAdvisoryCacheKey(assetOutputHash: string, modelId: string): string {
    return createHash('sha256')
      .update(`clinical-advisory-v1\0${assetOutputHash}\0${modelId}`)
      .digest('hex')
      .slice(0, 32)
  }

  #revokeLeasesForWorkspaceDir(workspaceDir: string): void {
    for (const tracked of this.#leases.values()) {
      if (tracked.workspaceDir === workspaceDir) {
        this.#releaseTrackedLease(tracked)
      }
    }
  }

  async getClinicalStudyAiAdvisory(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
    readonly modelId?: string | undefined
  }): Promise<MedicalSpatialClinicalAiAdvisoryResponse> {
    this.#assertOpen()
    this.#assertHumanActor(input.actor)
    this.#pruneExpiredLeases()

    const parentOrigin = this.#assertTrustedParentOrigin(input.parentOrigin)
    if (this.#diagnostics?.resolveVerifiedCtDicomSource === undefined) {
      return medicalSpatialClinicalAiAdvisoryResponseSchema.parse({
        ready: false,
        cached: false,
        advisoryNotice: CLINICAL_ADVISORY_NOTICE,
        surfaces: [],
      })
    }

    const verifiedSource = await this.#diagnostics.resolveVerifiedCtDicomSource(input.actor, input.studyId)
    const diagnosis = this.#diagnose()
    if (!diagnosis.available || !diagnosis.pythonWorkerAvailable) {
      return medicalSpatialClinicalAiAdvisoryResponseSchema.parse({
        ready: false,
        cached: false,
        advisoryNotice: CLINICAL_ADVISORY_NOTICE,
        surfaces: [],
      })
    }

    const requestedModelId = input.modelId?.trim() || DEFAULT_CLINICAL_ADVISORY_MODEL_ID
    const advisoryCacheKey = this.#buildClinicalAdvisoryCacheKey(verifiedSource.assetOutputHash, requestedModelId)
    // Never race a concurrent writable AI run by opening a competing readOnly Core on the same directory.
    if (this.#inFlightAdvisoryRuns.has(advisoryCacheKey)) {
      return medicalSpatialClinicalAiAdvisoryResponseSchema.parse({
        ready: false,
        cached: false,
        advisoryNotice: CLINICAL_ADVISORY_NOTICE,
        surfaces: [],
      })
    }

    const advisoryWorkspaceDir = join(this.#config.workspaceDir, 'clinical-advisory', advisoryCacheKey)
    const cached = await this.#readCachedClinicalAdvisory(advisoryCacheKey, advisoryWorkspaceDir)
    // Recheck after async disk read in case a writable run started concurrently.
    if (cached === undefined || this.#inFlightAdvisoryRuns.has(advisoryCacheKey)) {
      return medicalSpatialClinicalAiAdvisoryResponseSchema.parse({
        ready: false,
        cached: false,
        advisoryNotice: CLINICAL_ADVISORY_NOTICE,
        surfaces: [],
      })
    }

    return this.#issueReadOnlyAdvisoryResponse({
      actor: input.actor,
      parentOrigin,
      studyId: input.studyId,
      cached,
      fromCache: true,
    })
  }

  async runClinicalStudyAiAdvisory(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
    readonly request?: MedicalSpatialClinicalAiAdvisoryRequest | undefined
  }): Promise<MedicalSpatialClinicalAiAdvisoryResponse> {
    this.#assertOpen()
    this.#assertHumanActor(input.actor)
    this.#pruneExpiredLeases()

    const parentOrigin = this.#assertTrustedParentOrigin(input.parentOrigin)
    assertMedicalSpatialWriteOutAllowed(
      { operation: 'clinical.ai-advisory', roleCode: input.actor.roleCode },
      this.#deploymentPolicy,
    )

    this.#assertClinicalBridgeReady({
      missingDiagnosticsMessage: '当前运行时未挂载诊断影像桥接服务，无法生成 AI 3D 重建建议。',
      unavailableFallbackMessage: 'Medical Spatial 外部运行时未就绪，无法生成 AI 3D 重建建议。',
      missingPythonFallbackMessage: 'Python 3.12 Spatial Worker 不可用，无法执行本地 AI 3D 辅助重建。',
    })

    const verifiedSource = await this.#diagnostics!.resolveVerifiedCtDicomSource!(input.actor, input.studyId)

    const requestedModelId = input.request?.modelId?.trim() || DEFAULT_CLINICAL_ADVISORY_MODEL_ID
    const force = input.request?.force === true
    const optionsKey = `${input.request?.backend ?? 'auto'}:${input.request?.device ?? 'auto'}`
    const advisoryCacheKey = this.#buildClinicalAdvisoryCacheKey(verifiedSource.assetOutputHash, requestedModelId)
    const advisoryWorkspaceDir = join(this.#config.workspaceDir, 'clinical-advisory', advisoryCacheKey)

    // Recheck-and-claim loop guarantees strictly one writable AI advisory run owns
    // `advisoryWorkspaceDir` at any instant AND prevents cache reads from opening a competing
    // readOnly Core while a writable run (including `force: true`) is active on the same directory.
    let claimedEntry: { readonly optionsKey: string; promise: Promise<CachedClinicalAdvisory> } | undefined
    while (claimedEntry === undefined) {
      const inFlight = this.#inFlightAdvisoryRuns.get(advisoryCacheKey)
      if (inFlight !== undefined) {
        if (!force && inFlight.optionsKey === optionsKey) {
          const resolved = await inFlight.promise
          // Only issue a readOnly lease if no subsequent writable run immediately claimed the directory.
          if (this.#inFlightAdvisoryRuns.has(advisoryCacheKey)) {
            continue
          }
          return this.#issueReadOnlyAdvisoryResponse({
            actor: input.actor,
            parentOrigin,
            studyId: input.studyId,
            cached: resolved,
            fromCache: true,
          })
        }
        // Wait for the active writable run on this advisory directory to finish, then recheck
        // before reading cache or claiming ownership so concurrent forced/normal runs never collide.
        await inFlight.promise.catch(() => undefined)
        continue
      }

      if (!force) {
        const existing = await this.#readCachedClinicalAdvisory(advisoryCacheKey, advisoryWorkspaceDir)
        // Recheck after async disk read in case a writable run claimed the directory during readFile.
        if (this.#inFlightAdvisoryRuns.has(advisoryCacheKey)) {
          continue
        }
        if (existing !== undefined) {
          return this.#issueReadOnlyAdvisoryResponse({
            actor: input.actor,
            parentOrigin,
            studyId: input.studyId,
            cached: existing,
            fromCache: true,
          })
        }
      }

      const advisoryRuntimeKey = `clinical-advisory:${this.#config.clinicalProjectId}`
      const clinicalCacheKey = createHash('sha256')
        .update(`clinical-readonly-v1\0${verifiedSource.assetOutputHash}`)
        .digest('hex')
        .slice(0, 32)
      const clinicalWorkspaceDir = join(this.#config.workspaceDir, 'clinical-studies', clinicalCacheKey)
      // Use a globally unique nonce for `force: true` so re-running after a ClinMesh server restart
      // never collides with an earlier `force-*` idempotency key persisted in the advisory workspace's core.sqlite.
      const runNonce = force ? `force-${randomUUID().replaceAll('-', '').slice(0, 16)}` : 'initial'

      const runEntry: { readonly optionsKey: string; promise: Promise<CachedClinicalAdvisory> } = {
        optionsKey,
        promise: Promise.resolve(undefined as unknown as CachedClinicalAdvisory),
      }
      // Synchronously claim the per-key slot BEFORE the first await inside runPromise.
      this.#inFlightAdvisoryRuns.set(advisoryCacheKey, runEntry)

      const runPromise = (async (): Promise<CachedClinicalAdvisory> => {
        // Evict in-memory cache and revoke any live readOnly leases targeting this advisory directory
        // BEFORE shutting down the readOnly Core and starting the temporary writable Core.
        this.#clinicalAdvisoryCache.delete(advisoryCacheKey)
        this.#revokeLeasesForWorkspaceDir(advisoryWorkspaceDir)

        const runtime = await this.#getRuntime(
          advisoryRuntimeKey,
          this.#config.clinicalProjectId,
          this.#config.clinicalIdleGraceMs,
        )
        await runtime.close(advisoryWorkspaceDir)
        await mkdir(advisoryWorkspaceDir, { recursive: true })

        // Fast path: seed advisory workspace from already-decoded read-only clinical CT cache (~150 ms vs 16 s DICOM upload).
        let existingVolumeRef: string | undefined
        if (
          !this.#hasInjectedRuntimeFactory
          && !existsSync(join(advisoryWorkspaceDir, 'core.sqlite'))
          && existsSync(join(clinicalWorkspaceDir, 'core.sqlite'))
          && existsSync(join(clinicalWorkspaceDir, BRIDGE_META_FILENAME))
        ) {
          try {
            const bridgeRaw = await readFile(join(clinicalWorkspaceDir, BRIDGE_META_FILENAME), 'utf8')
            const bridgeParsed = persistedBridgeMetaSchema.safeParse(JSON.parse(bridgeRaw))
            if (bridgeParsed.success) {
              if (existsSync(join(clinicalWorkspaceDir, 'assets'))) {
                await cp(join(clinicalWorkspaceDir, 'assets'), join(advisoryWorkspaceDir, 'assets'), { recursive: true })
              }
              await cp(join(clinicalWorkspaceDir, 'core.sqlite'), join(advisoryWorkspaceDir, 'core.sqlite'))
              await writeFile(
                join(advisoryWorkspaceDir, BRIDGE_META_FILENAME),
                `${JSON.stringify({
                  ...bridgeParsed.data,
                  studyCacheKey: advisoryCacheKey,
                }, null, 2)}\n`,
                'utf8',
              )
              existingVolumeRef = bridgeParsed.data.volumeRef
            }
          } catch {
            // Roll back partial seed copy so a half-copied core.sqlite cannot poison future runs.
            await Promise.all([
              rm(join(advisoryWorkspaceDir, 'core.sqlite'), { force: true }).catch(() => undefined),
              rm(join(advisoryWorkspaceDir, 'assets'), { recursive: true, force: true }).catch(() => undefined),
              rm(join(advisoryWorkspaceDir, BRIDGE_META_FILENAME), { force: true }).catch(() => undefined),
            ])
            existingVolumeRef = undefined
          }
        } else if (existsSync(join(advisoryWorkspaceDir, BRIDGE_META_FILENAME))) {
          try {
            const bridgeRaw = await readFile(join(advisoryWorkspaceDir, BRIDGE_META_FILENAME), 'utf8')
            const bridgeParsed = persistedBridgeMetaSchema.safeParse(JSON.parse(bridgeRaw))
            if (bridgeParsed.success) {
              existingVolumeRef = bridgeParsed.data.volumeRef
            }
          } catch {
            existingVolumeRef = undefined
          }
        }

        const writeLease = await runtime.acquire({
          workspaceDir: advisoryWorkspaceDir,
          parentOrigin,
          readOnly: false,
          headless: true,
          seedFixture: 'none',
        })
        try {
          if (!isMedicalSpatialLoopbackOrigin(writeLease.origin)) {
            throw new MedicalSpatialError(
              'MEDICAL_SPATIAL_UNAVAILABLE',
              '侧车返回了非本机回环地址，已拒绝执行 AI 3D 辅助重建。',
              503,
              'SIDECAR_UNAVAILABLE',
            )
          }
          return await this.#withInternalLeaseHeartbeat(
            runtime,
            advisoryWorkspaceDir,
            writeLease.leaseId,
            async () => {
              let volumeRef = existingVolumeRef
              if (volumeRef === undefined) {
                const imported = await this.#studyImporter({
                  origin: writeLease.origin,
                  workspaceId: writeLease.workspaceId,
                  projectId: this.#config.clinicalProjectId,
                  projectName: 'Clinical CT AI Advisory (Zone 2)',
                  volumeName: 'Chest CT (AI Advisory)',
                  sessionToken: writeLease.sessionToken,
                  studyCacheKey: advisoryCacheKey,
                  dicomFiles: verifiedSource.dicomFiles,
                })
                volumeRef = imported.volumeRef
                await writeFile(
                  join(advisoryWorkspaceDir, BRIDGE_META_FILENAME),
                  `${JSON.stringify({
                    studyCacheKey: advisoryCacheKey,
                    projectId: imported.projectId,
                    volumeRef,
                    importedAt: this.#now().toISOString(),
                  }, null, 2)}\n`,
                  'utf8',
                )
              }

              const aiResult = await this.#advisoryRunner({
                origin: writeLease.origin,
                workspaceId: writeLease.workspaceId,
                projectId: this.#config.clinicalProjectId,
                volumeRef,
                sessionToken: writeLease.sessionToken,
                modelId: requestedModelId,
                backend: input.request?.backend,
                device: input.request?.device,
                advisoryCacheKey,
                runNonce,
              })

              const generatedAt = this.#now().toISOString()
              const meta = persistedAdvisoryMetaSchema.parse({
                advisoryCacheKey,
                projectId: this.#config.clinicalProjectId,
                volumeRef,
                modelId: aiResult.modelId,
                modelDisplayName: aiResult.modelDisplayName,
                backend: aiResult.backend,
                deviceUsed: aiResult.deviceUsed,
                segmentationRef: aiResult.segmentationRef,
                surfaces: [...aiResult.surfaces],
                generatedAt,
              })
              await writeFile(
                join(advisoryWorkspaceDir, ADVISORY_META_FILENAME),
                `${JSON.stringify(meta, null, 2)}\n`,
                'utf8',
              )
              const cached: CachedClinicalAdvisory = {
                advisoryCacheKey,
                advisoryWorkspaceDir,
                projectId: meta.projectId,
                volumeRef: meta.volumeRef,
                modelId: meta.modelId,
                modelDisplayName: meta.modelDisplayName,
                backend: meta.backend,
                deviceUsed: meta.deviceUsed,
                segmentationRef: meta.segmentationRef,
                surfaces: meta.surfaces,
                generatedAt: meta.generatedAt,
              }
              this.#clinicalAdvisoryCache.set(advisoryCacheKey, cached)
              return cached
            },
          )
        } finally {
          // Always shut down the temporary writable Core and remove temporary upload staging/
          // (even on failure) before any readOnly browser lease can be issued.
          runtime.release(advisoryWorkspaceDir, writeLease.leaseId)
          await runtime.close(advisoryWorkspaceDir)
          await rm(join(advisoryWorkspaceDir, 'staging'), { recursive: true, force: true }).catch(() => undefined)
        }
      })().finally(() => {
        if (this.#inFlightAdvisoryRuns.get(advisoryCacheKey) === runEntry) {
          this.#inFlightAdvisoryRuns.delete(advisoryCacheKey)
        }
      })

      runEntry.promise = runPromise
      claimedEntry = runEntry
    }

    let generated = await claimedEntry.promise
    // If a queued forced regeneration immediately claimed the directory before we acquire a readOnly lease,
    // wait for it to finish so we never race a writable Core with a competing readOnly open.
    while (this.#inFlightAdvisoryRuns.has(advisoryCacheKey)) {
      const active = this.#inFlightAdvisoryRuns.get(advisoryCacheKey)
      if (active === undefined) break
      const next = await active.promise.catch(() => undefined)
      if (next !== undefined) {
        generated = next
      }
    }
    return this.#issueReadOnlyAdvisoryResponse({
      actor: input.actor,
      parentOrigin,
      studyId: input.studyId,
      cached: generated,
      fromCache: false,
    })
  }

  renewLease(input: {
    readonly actor: ActorContext
    readonly leaseId: string
  }): MedicalSpatialRenewLeaseResponse {
    this.#assertOpen()
    this.#assertHumanActor(input.actor)
    this.#pruneExpiredLeases()

    const tracked = this.#leases.get(input.leaseId)
    if (tracked === undefined) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_LEASE_NOT_FOUND', '三维影像会话租约不存在或已过期。', 404)
    }
    if (tracked.actorId !== input.actor.actorId || tracked.workspaceId !== input.actor.workspaceId) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_LEASE_FORBIDDEN', '无权续期其他账号的三维影像租约。', 403)
    }
    if (tracked.epoch !== input.actor.epoch || tracked.practitionerRoleId !== input.actor.practitionerRoleId) {
      this.#releaseTrackedLease(tracked)
      throw new MedicalSpatialError('MEDICAL_SPATIAL_LEASE_EXPIRED', '执业岗位或工作区世代已变更，原三维影像租约已失效。', 409)
    }

    const runtime = this.#runtimes.get(tracked.runtimeKey)
    const renewed = runtime?.renewLease(tracked.workspaceDir, tracked.leaseId) ?? false
    if (!renewed) {
      this.#leases.delete(tracked.leaseId)
      throw new MedicalSpatialError('MEDICAL_SPATIAL_LEASE_NOT_FOUND', '三维影像会话租约已过期。', 404)
    }

    const nextExpiresAtMs = this.#now().getTime() + this.#config.leaseTtlMs
    tracked.leaseExpiresAtMs = nextExpiresAtMs
    return medicalSpatialRenewLeaseResponseSchema.parse({
      leaseId: tracked.leaseId,
      renewed: true,
      leaseExpiresAt: new Date(nextExpiresAtMs).toISOString(),
    })
  }

  releaseLease(input: {
    readonly actor: ActorContext
    readonly leaseId: string
  }): MedicalSpatialReleaseLeaseResponse {
    this.#assertHumanActor(input.actor)
    this.#pruneExpiredLeases()

    const tracked = this.#leases.get(input.leaseId)
    if (tracked === undefined) {
      return medicalSpatialReleaseLeaseResponseSchema.parse({
        leaseId: input.leaseId,
        released: true,
      })
    }
    if (tracked.actorId !== input.actor.actorId || tracked.workspaceId !== input.actor.workspaceId) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_LEASE_FORBIDDEN', '无权释放其他账号的三维影像租约。', 403)
    }

    this.#releaseTrackedLease(tracked)
    return medicalSpatialReleaseLeaseResponseSchema.parse({
      leaseId: tracked.leaseId,
      released: true,
    })
  }

  async proxyCoreRequest(input: {
    readonly actor: ActorContext
    readonly leaseId: string
    readonly method: 'GET' | 'POST'
    readonly corePath: string
    readonly search: string
    readonly headers: Headers
    readonly body?: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | null | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<Response> {
    this.#assertOpen()
    this.#assertHumanActor(input.actor)
    this.#pruneExpiredLeases()

    const tracked = this.#leases.get(input.leaseId)
    if (tracked === undefined) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_LEASE_NOT_FOUND', '三维影像会话租约不存在或已过期。', 404)
    }
    if (tracked.actorId !== input.actor.actorId || tracked.workspaceId !== input.actor.workspaceId) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_LEASE_FORBIDDEN', '无权访问其他账号的三维影像租约。', 403)
    }
    if (tracked.epoch !== input.actor.epoch || tracked.practitionerRoleId !== input.actor.practitionerRoleId) {
      this.#releaseTrackedLease(tracked)
      throw new MedicalSpatialError('MEDICAL_SPATIAL_LEASE_EXPIRED', '执业岗位或工作区世代已变更，原三维影像租约已失效。', 409)
    }
    if (!isAllowedMedicalSpatialCoreProxyPath(input.method, input.corePath)) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_PROXY_PATH_FORBIDDEN', '不允许访问该三维影像核心接口路径。', 403)
    }
    if (isMedicalSpatialCoreExportPath(input.corePath)) {
      if (tracked.readOnly) {
        throw new MedicalSpatialError('MEDICAL_SPATIAL_READONLY_FORBIDDEN', '只读三维影像会话不允许执行导出操作。', 403)
      }
      assertMedicalSpatialExportAllowed(
        { operation: input.corePath, roleCode: input.actor.roleCode },
        this.#deploymentPolicy,
      )
    }
    if (isMedicalSpatialCoreWritePath(input.method, input.corePath)) {
      if (tracked.readOnly) {
        throw new MedicalSpatialError('MEDICAL_SPATIAL_READONLY_FORBIDDEN', '只读三维影像会话不允许执行写入或算子修改操作。', 403)
      }
      assertMedicalSpatialWriteOutAllowed(
        { operation: 'core.proxy.write', roleCode: input.actor.roleCode },
        this.#deploymentPolicy,
      )
    }
    if (!isMedicalSpatialLoopbackOrigin(tracked.coreOrigin)) {
      throw new MedicalSpatialError('MEDICAL_SPATIAL_UNAVAILABLE', '侧车回环地址校验失败。', 503, 'SIDECAR_UNAVAILABLE')
    }

    const maxBodyBytes = this.#config.maxProxyBodyBytes
    const declaredLengthRaw = input.headers.get('content-length')
    if (input.method === 'POST' && declaredLengthRaw !== null) {
      const declaredLength = Number(declaredLengthRaw)
      if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
        throw new MedicalSpatialError('PAYLOAD_TOO_LARGE', '上传的三维影像数据超出服务端允许的体积上限。', 413)
      }
    }

    const forwardHeaders = new Headers()
    forwardHeaders.set('Origin', tracked.coreOrigin)
    forwardHeaders.set('X-MS-Session', tracked.coreSessionToken)
    for (const name of FORWARDED_CORE_REQUEST_HEADERS) {
      const val = input.headers.get(name)
      if (val !== null) {
        forwardHeaders.set(name, val)
      }
    }

    const isProjectDelete = !tracked.readOnly
      && input.method === 'POST'
      && input.corePath === '/v1/operations/project.delete'
    let requestBody: ReadableStream<Uint8Array> | Uint8Array | undefined
    let projectDeleteBodyBytes: Uint8Array | undefined
    let isStreamingBody = false
    if (input.method === 'POST' && input.body !== undefined && input.body !== null) {
      if (input.body instanceof ReadableStream) {
        if (isProjectDelete) {
          const bounded = createBoundedStream(input.body, Math.min(maxBodyBytes, 64 * 1024))
          let bytes: Uint8Array
          try {
            bytes = new Uint8Array(await new Response(bounded).arrayBuffer())
          } catch (error) {
            if (
              error instanceof ProxyBodyLimitExceededError
              || (error instanceof Error && error.cause instanceof ProxyBodyLimitExceededError)
            ) {
              throw new MedicalSpatialError('PAYLOAD_TOO_LARGE', '上传的三维影像数据超出服务端允许的体积上限。', 413)
            }
            throw error
          }
          requestBody = bytes
          projectDeleteBodyBytes = bytes
        } else {
          requestBody = createBoundedStream(input.body, maxBodyBytes)
          isStreamingBody = true
        }
      } else {
        const bytes = input.body instanceof Uint8Array ? input.body : new Uint8Array(input.body)
        if (bytes.byteLength > maxBodyBytes) {
          throw new MedicalSpatialError('PAYLOAD_TOO_LARGE', '上传的三维影像数据超出服务端允许的体积上限。', 413)
        }
        requestBody = bytes
        if (isProjectDelete) {
          projectDeleteBodyBytes = bytes
        }
      }
    }

    const isSse = isMedicalSpatialCoreSsePath(input.corePath)
    const upstreamUrl = `${tracked.coreOrigin}${input.corePath}${input.search}`
    const maxAttempts = input.method === 'GET' && !isSse ? 2 : 1
    let upstream: Response | undefined
    let lastError: unknown
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const timeoutSignal = isSse ? undefined : AbortSignal.timeout(PROXY_UPSTREAM_TIMEOUT_MS)
      const combinedSignal = input.signal && timeoutSignal
        ? AbortSignal.any([input.signal, timeoutSignal])
        : (input.signal ?? timeoutSignal)
      try {
        const fetchInit: RequestInit & { duplex?: 'half' } = {
          method: input.method,
          headers: forwardHeaders,
          ...(requestBody !== undefined ? { body: requestBody as unknown as BodyInit } : {}),
          ...(isStreamingBody ? { duplex: 'half' } : {}),
          ...(combinedSignal === undefined ? {} : { signal: combinedSignal }),
        }
        upstream = await fetch(upstreamUrl, fetchInit)
        break
      } catch (error) {
        if (
          error instanceof ProxyBodyLimitExceededError
          || (error instanceof Error && error.cause instanceof ProxyBodyLimitExceededError)
        ) {
          throw new MedicalSpatialError('PAYLOAD_TOO_LARGE', '上传的三维影像数据超出服务端允许的体积上限。', 413)
        }
        if (timeoutSignal?.aborted && !input.signal?.aborted) {
          throw new MedicalSpatialError('MEDICAL_SPATIAL_TIMEOUT', '本地三维影像核心服务响应超时，请稍后重试。', 504, 'SIDECAR_UNAVAILABLE')
        }
        lastError = error
        if (attempt + 1 < maxAttempts && !input.signal?.aborted) {
          await new Promise(resolveWait => setTimeout(resolveWait, 100))
        }
      }
    }

    if (upstream === undefined) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        sanitizeMedicalSpatialPublicMessage(lastError, '无法连接本地三维影像核心服务，请重新连接或重试。'),
        503,
        'SIDECAR_UNAVAILABLE',
      )
    }

    if (
      isProjectDelete
      && upstream.ok
      && projectDeleteBodyBytes !== undefined
    ) {
      try {
        const parsedBody = JSON.parse(Buffer.from(projectDeleteBodyBytes).toString('utf8')) as {
          readonly projectId?: unknown
          readonly input?: { readonly projectId?: unknown }
        }
        const deletedId = typeof parsedBody.projectId === 'string'
          ? parsedBody.projectId
          : typeof parsedBody.input?.projectId === 'string'
            ? parsedBody.input.projectId
            : undefined
        if (deletedId !== undefined && medicalSpatialProjectIdSchema.safeParse(deletedId).success) {
          this.#invalidateResearchHandoffProject(tracked.workspaceDir, deletedId)
        }
      } catch {
        // Ignore unparseable delete bodies; Core already executed the request.
      }
    }

    const responseHeaders = new Headers()
    responseHeaders.set('Cache-Control', 'private, no-store')
    for (const name of FORWARDED_CORE_RESPONSE_HEADERS) {
      const val = upstream.headers.get(name)
      if (val !== null) {
        responseHeaders.set(name, val)
      }
    }
    if (isSse) {
      responseHeaders.set('X-Accel-Buffering', 'no')
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    })
  }

  #releaseTrackedLease(tracked: TrackedLease): void {
    this.#leases.delete(tracked.leaseId)
    const runtime = this.#runtimes.get(tracked.runtimeKey)
    try {
      runtime?.release(tracked.workspaceDir, tracked.leaseId)
    } catch {
      // Ignore release races on already stopped runtimes.
    }
  }

  getHealthStatus(): ModuleHealthStatus {
    this.#pruneExpiredLeases()
    const diagnosis = this.#diagnose()
    const writeDisabled = !isMedicalSpatialWriteOutAllowed(this.#deploymentPolicy)
    const message = !diagnosis.available
      ? `Medical Spatial plugin degraded (${diagnosis.degradedReasonCode ?? 'UNAVAILABLE'})`
      : writeDisabled
        ? 'Medical Spatial plugin ready (read-only degraded: plugin-write-business-db disabled)'
        : !diagnosis.pythonWorkerAvailable
          ? 'Medical Spatial plugin degraded (PYTHON_WORKER_MISSING)'
          : 'Medical Spatial plugin ready'
    return {
      ok: true,
      message,
      details: {
        state: diagnosis.state,
        available: diagnosis.available,
        pythonWorkerAvailable: diagnosis.pythonWorkerAvailable,
        degradedReasonCode: diagnosis.degradedReasonCode,
        readOnlyDegraded: writeDisabled,
        activeLeaseCount: this.#leases.size,
        recentDiagnostics: this.getRecentDiagnostics().slice(-10),
      },
    }
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#leases.clear()
    this.#clinicalStudyCache.clear()
    this.#inFlightStudyImports.clear()
    this.#clinicalAdvisoryCache.clear()
    this.#inFlightAdvisoryRuns.clear()
    this.#researchHandoffCache.clear()
    this.#inFlightResearchHandoffs.clear()

    const resolvedPromises = await Promise.all(
      [...this.#runtimePromises.values()].map(promise => promise.catch(() => undefined)),
    )
    const runtimes = new Set<MedicalSpatialStudioRuntime>(this.#runtimes.values())
    for (const resolved of resolvedPromises) {
      if (resolved !== undefined) runtimes.add(resolved)
    }
    this.#runtimes.clear()
    this.#runtimePromises.clear()

    await Promise.allSettled([...runtimes].map(runtime => runtime.shutdown()))
  }
}
