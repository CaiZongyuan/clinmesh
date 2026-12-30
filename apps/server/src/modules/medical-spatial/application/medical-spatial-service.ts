import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  MEDICAL_SPATIAL_DEFAULT_RENEW_INTERVAL_MS,
  buildMedicalSpatialCoreProxyBasePath,
  isAllowedMedicalSpatialCoreProxyPath,
  isMedicalSpatialCoreExportPath,
  isMedicalSpatialCoreSsePath,
  isMedicalSpatialCoreWritePath,
  isMedicalSpatialLoopbackOrigin,
  isMedicalSpatialParentOrigin,
  medicalSpatialCreateSessionRequestSchema,
  medicalSpatialPinnedRefSchema,
  medicalSpatialProjectIdSchema,
  medicalSpatialReleaseLeaseResponseSchema,
  medicalSpatialRenewLeaseResponseSchema,
  medicalSpatialSessionResponseSchema,
  medicalSpatialStatusResponseSchema,
  sanitizeMedicalSpatialPublicMessage,
  type MedicalSpatialCreateSessionRequest,
  type MedicalSpatialReleaseLeaseResponse,
  type MedicalSpatialRenewLeaseResponse,
  type MedicalSpatialRuntimeConfig,
  type MedicalSpatialSessionResponse,
  type MedicalSpatialStatusResponse,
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
  type MedicalSpatialRuntimeDiagnosis,
  type ResolvedMedicalSpatialConfig,
} from './runtime-adapter.ts'

const BRIDGE_META_FILENAME = 'bridge-meta.json'
const PROXY_UPSTREAM_TIMEOUT_MS = 120_000

const persistedBridgeMetaSchema = z.object({
  studyCacheKey: z.string().min(1),
  projectId: medicalSpatialProjectIdSchema,
  volumeRef: medicalSpatialPinnedRefSchema,
  importedAt: z.iso.datetime({ offset: true }),
}).strict()

interface CachedClinicalStudy {
  readonly studyCacheKey: string
  readonly studyWorkspaceDir: string
  readonly projectId: string
  readonly volumeRef: string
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
  readonly #simulatedPythonWorkerAvailable: boolean | undefined
  readonly #env: Readonly<Record<string, string | undefined>> | undefined
  readonly #now: () => Date

  readonly #runtimes = new Map<string, MedicalSpatialStudioRuntime>()
  readonly #runtimePromises = new Map<string, Promise<MedicalSpatialStudioRuntime>>()

  readonly #leases = new Map<string, TrackedLease>()
  readonly #clinicalStudyCache = new Map<string, CachedClinicalStudy>()
  readonly #inFlightStudyImports = new Map<string, Promise<CachedClinicalStudy>>()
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

  async #getRuntime(runtimeKey: string, projectId: string): Promise<MedicalSpatialStudioRuntime> {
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
        idleGraceMs: this.#config.idleGraceMs,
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
    readonly failureFallbackMessage: string
    readonly nonLoopbackMessage: string
  }): Promise<Awaited<ReturnType<MedicalSpatialStudioRuntime['acquire']>>> {
    const runtime = await this.#getRuntime(input.runtimeKey, input.projectId)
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

  async #ensureClinicalStudyImported(input: {
    readonly studyCacheKey: string
    readonly studyWorkspaceDir: string
    readonly parentOrigin: string
    readonly runtime: MedicalSpatialStudioRuntime
    readonly dicomFiles: Parameters<MedicalSpatialStudyImporter>[0]['dicomFiles']
  }): Promise<CachedClinicalStudy> {
    const existing = await this.#readCachedStudyMeta(input.studyCacheKey, input.studyWorkspaceDir)
    if (existing !== undefined) return existing

    const inFlight = this.#inFlightStudyImports.get(input.studyCacheKey)
    if (inFlight !== undefined) return inFlight

    const importPromise = (async (): Promise<CachedClinicalStudy> => {
      await mkdir(input.studyWorkspaceDir, { recursive: true })
      const importLease = await input.runtime.acquire({
        workspaceDir: input.studyWorkspaceDir,
        parentOrigin: input.parentOrigin,
        readOnly: false,
        headless: true,
        seedFixture: 'none',
      })
      try {
        const imported = await this.#studyImporter({
          origin: importLease.origin,
          workspaceId: importLease.workspaceId,
          projectId: this.#config.clinicalProjectId,
          sessionToken: importLease.sessionToken,
          studyCacheKey: input.studyCacheKey,
          dicomFiles: input.dicomFiles,
        })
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
        return cached
      } finally {
        // Always release and shut down the server-internal writable headless instance before issuing readOnly browser leases.
        input.runtime.release(input.studyWorkspaceDir, importLease.leaseId)
        await input.runtime.close(input.studyWorkspaceDir)
      }
    })().finally(() => {
      this.#inFlightStudyImports.delete(input.studyCacheKey)
    })

    this.#inFlightStudyImports.set(input.studyCacheKey, importPromise)
    return importPromise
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

    if (this.#diagnostics?.resolveVerifiedCtDicomSource === undefined) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        '当前运行时未挂载诊断影像桥接服务，请改用 2D 常规阅片。',
        503,
        'SIDECAR_UNAVAILABLE',
      )
    }

    // 1. Always run full ClinMesh clinical authorization (role, Workspace/Epoch, ACCESS_JUDGMENT_PORT, CT modality, DICOM SHA-256 verification) first.
    const verifiedSource = await this.#diagnostics.resolveVerifiedCtDicomSource(input.actor, input.studyId)

    // 2. Verify sidecar runtime + Python Spatial Worker availability before attempting CT bridge import.
    const diagnosis = this.#diagnose()
    if (!diagnosis.available) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        diagnosis.degradedMessage ?? 'Medical Spatial 外部运行时未就绪，请使用 2D 常规阅片。',
        503,
        diagnosis.degradedReasonCode ?? 'SIDECAR_UNAVAILABLE',
      )
    }
    if (!diagnosis.pythonWorkerAvailable) {
      throw new MedicalSpatialError(
        'MEDICAL_SPATIAL_UNAVAILABLE',
        diagnosis.degradedMessage ?? 'Python 3.12 Spatial Worker 不可用，三维 CT 重建已降级，请使用 2D 常规阅片。',
        503,
        'PYTHON_WORKER_MISSING',
      )
    }

    const studyCacheKey = createHash('sha256')
      .update(`${input.actor.workspaceId}\0${input.actor.epoch}\0${input.studyId}\0${verifiedSource.assetOutputHash}`)
      .digest('hex')
      .slice(0, 32)
    const studyWorkspaceDir = join(this.#config.workspaceDir, 'clinical-studies', studyCacheKey)

    const clinicalRuntimeKey = `clinical:${this.#config.clinicalProjectId}`
    const runtime = await this.#getRuntime(clinicalRuntimeKey, this.#config.clinicalProjectId)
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

    let requestBody: ReadableStream<Uint8Array> | Uint8Array | undefined
    let isStreamingBody = false
    if (input.method === 'POST' && input.body !== undefined && input.body !== null) {
      if (input.body instanceof ReadableStream) {
        requestBody = createBoundedStream(input.body, maxBodyBytes)
        isStreamingBody = true
      } else {
        const bytes = input.body instanceof Uint8Array ? input.body : new Uint8Array(input.body)
        if (bytes.byteLength > maxBodyBytes) {
          throw new MedicalSpatialError('PAYLOAD_TOO_LARGE', '上传的三维影像数据超出服务端允许的体积上限。', 413)
        }
        requestBody = bytes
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
