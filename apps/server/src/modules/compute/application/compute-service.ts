import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import {
  cancelComputeJobResponseSchema,
  computeJobSpecSchema,
  computeProvidersResponseSchema,
  getComputeJobResponseSchema,
  listComputeJobsResponseSchema,
  publishComputeJobResponseSchema,
  submitComputeJobResponseSchema,
  updateComputeConfigRequestSchema,
  type CancelComputeJobResponse,
  type ComputeJobLogBatch,
  type ComputeJobProgram,
  type ComputeJobRecord,
  type ComputeJobSpec,
  type ComputeJobSpecInput,
  type ComputeProviderKind,
  type ComputeProvidersResponse,
  type ComputeTrustProfileConfig,
  type GetComputeJobResponse,
  type ListComputeJobsQuery,
  type ListComputeJobsResponse,
  type PublishComputeJobResponse,
  type SubmitComputeJobResponse,
  type UpdateComputeConfigRequest,
} from '@clinmesh/contracts/compute-job'
import {
  clinMeshAssetManifestSchema,
  type AssetVersionRef,
  type ClinMeshAssetManifest,
} from '@clinmesh/contracts/data-foundation'
import type { PolicyEvaluationResult, PolicyOperationKind } from '@clinmesh/contracts/data-policy'
import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import {
  assetManifestToPolicyDescriptor,
  evaluateDataPolicy,
} from '@clinmesh/data-foundation/policy-evaluator'
import {
  computeSha256Hex,
  contentAddressedBlobKey,
  type BlobStorePort,
} from '@clinmesh/data-foundation/storage'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import type { DataGovernancePort } from '../../data-governance/ports.ts'
import {
  AUTHORIZED_COMPUTE_ROLE_CODES,
  ComputeError,
  validateUvBinary,
  type AuthorizedInputFile,
  type ComputeExecutionHandle,
  type ComputeExecutionStatus,
  type ComputeProvider,
} from '../domain/compute-provider.ts'
import { ComputeRepository } from '../infra/compute-repository.ts'
import { ContainerIsolatedProvider } from '../infra/container-isolated-provider.ts'
import { LocalUvProcessProvider } from '../infra/local-uv-provider.ts'
import { readComputeJobLogs } from '../infra/log-reader.ts'
import {
  resolveContainedPath,
  verifyJobOutputs,
  type JobOutputVerificationOutcome,
} from '../infra/output-verifier.ts'
import { TrustedSqlProvider } from '../infra/trusted-sql-provider.ts'
import type {
  ComputeActorContext,
  ComputeLogReadOptions,
  ComputePort,
  OrphanRecoveryReport,
  PublishComputeJobOptions,
  SubmitComputeJobOptions,
} from '../ports.ts'

const DEFAULT_LEASE_DURATION_MS = 30_000
const DEFAULT_LEASE_HEARTBEAT_MS = 10_000
const AUTHORIZED_ROLE_SET = new Set<string>(AUTHORIZED_COMPUTE_ROLE_CODES)

const SQLITE_FILE_SUFFIXES = [
  '.sqlite',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite-journal',
  '.sqlite3',
  '.sqlite3-wal',
  '.sqlite3-shm',
  '.sqlite3-journal',
  '.db',
  '.db-wal',
  '.db-shm',
  '.db-journal',
] as const

export interface ComputeServiceOptions {
  readonly database: ClinMeshDatabase
  readonly runtimeDataDir: string
  readonly dataDir?: string
  readonly dataGovernance?: DataGovernancePort
  readonly catalog?: DataCatalogStore
  readonly blobStore?: BlobStorePort
  readonly providers?: ReadonlyPartialProviderMap
  readonly leaseOwner?: string
  readonly leaseDurationMs?: number
  readonly leaseHeartbeatMs?: number
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>
  readonly now?: () => Date
}

type ReadonlyPartialProviderMap = Readonly<Partial<Record<ComputeProviderKind, ComputeProvider>>>

interface RunningJobTracker {
  readonly handle: ComputeExecutionHandle
  readonly provider: ComputeProvider
  readonly heartbeatTimer: ReturnType<typeof setInterval>
  readonly completionPromise: Promise<void>
  finalizePromise: Promise<void>
}

function normalizePathForComparison(filePath: string): string {
  const resolved = resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isOperationalOrSqlitePath(filePath: string, databasePath: string): boolean {
  const lower = filePath.toLowerCase()
  if (SQLITE_FILE_SUFFIXES.some(suffix => lower.endsWith(suffix))) {
    return true
  }
  if (databasePath === ':memory:') return false

  const targetNorm = normalizePathForComparison(filePath)
  const dbVariants = new Set<string>()
  const addVariants = (basePath: string): void => {
    const norm = normalizePathForComparison(basePath)
    dbVariants.add(norm)
    dbVariants.add(`${norm}-wal`)
    dbVariants.add(`${norm}-shm`)
    dbVariants.add(`${norm}-journal`)
  }
  addVariants(databasePath)
  if (existsSync(databasePath)) {
    try {
      addVariants(realpathSync(databasePath))
    } catch {
      // Fall back to logical path match
    }
  }
  return dbVariants.has(targetNorm)
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return isErrnoCode(error, 'EPERM')
  }
}

function resolveEffectivePolicyOperation(spec: ComputeJobSpec): PolicyOperationKind {
  if (spec.policyOperation !== undefined) return spec.policyOperation
  if (spec.parameters.observedOnly === true || spec.kind === 'evaluation') {
    return 'observed-research'
  }
  return 'analysis'
}

/**
 * Unified persistent `Compute Job` runtime service (`L4` optional module `compute`).
 *
 * Enforces:
 * - Explicit RBAC (administrator-only config/local-uv/publish/allowPublishOnVerify; clinical/research
 *   roles for trusted-sql/container-isolated/list/get/logs/cancel; owner-or-admin per-job access).
 * - Idempotent job submission via `UNIQUE(workspace_id, idempotency_key)` with concurrent `waitForCompletion`.
 * - Workspace `trustProfile` + mandatory `container-isolated` for untrusted scripts on `controlled-deidentified`.
 * - Policy Gateway authorization BEFORE launching any provider.
 * - Symlink-free input staging containment rejecting Operational SQLite and its WAL/SHM companions.
 * - Cancel-resurrection prevention, atomic publish guards, catalog overwrite protection, and orphan recovery.
 */
export class ComputeService implements ComputePort {
  readonly #repo: ComputeRepository
  readonly #databasePath: string
  readonly #runtimeDataDir: string
  readonly #jobsRootDir: string
  readonly #dataDir: string | undefined
  readonly #dataGovernance: DataGovernancePort | undefined
  readonly #catalog: DataCatalogStore
  readonly #blobStore: BlobStorePort
  readonly #providers: ReadonlyMap<ComputeProviderKind, ComputeProvider>
  readonly #leaseOwner: string
  readonly #leaseDurationMs: number
  readonly #leaseHeartbeatMs: number
  readonly #sourceEnv: Readonly<Record<string, string | undefined>> | undefined
  readonly #now: () => Date
  readonly #running = new Map<string, RunningJobTracker>()
  readonly #jobSettlement = new Map<string, Promise<void>>()
  readonly #cancelledJobs = new Set<string>()
  readonly #publishingJobs = new Set<string>()
  #closed = false

  constructor(options: ComputeServiceOptions) {
    const catalog = options.catalog ?? options.dataGovernance?.catalog
    const blobStore = options.blobStore ?? options.dataGovernance?.blobStore
    if (catalog === undefined || blobStore === undefined) {
      throw new Error('ComputeService requires either dataGovernance or both catalog and blobStore')
    }

    this.#repo = new ComputeRepository(options.database)
    this.#databasePath = options.database.databasePath
    this.#runtimeDataDir = resolve(options.runtimeDataDir)
    this.#jobsRootDir = join(this.#runtimeDataDir, 'compute-jobs')
    this.#dataDir = options.dataDir !== undefined
      ? resolve(options.dataDir)
      : (options.dataGovernance?.dataDir !== undefined ? resolve(options.dataGovernance.dataDir) : undefined)
    this.#dataGovernance = options.dataGovernance
    this.#catalog = catalog
    this.#blobStore = blobStore
    this.#leaseOwner = options.leaseOwner ?? `clinmesh-server-${process.pid}-${randomUUID().slice(0, 8)}`
    this.#leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS
    this.#leaseHeartbeatMs = options.leaseHeartbeatMs ?? DEFAULT_LEASE_HEARTBEAT_MS
    this.#sourceEnv = options.sourceEnv
    this.#now = options.now ?? (() => new Date())

    const allowedRoots = this.getAllowedDataRoots()
    const providers = new Map<ComputeProviderKind, ComputeProvider>([
      ['trusted-sql', options.providers?.['trusted-sql'] ?? new TrustedSqlProvider()],
      [
        'local-uv',
        options.providers?.['local-uv'] ?? new LocalUvProcessProvider({
          ...(options.sourceEnv !== undefined ? { sourceEnv: options.sourceEnv } : {}),
          allowedRoots,
        }),
      ],
      ['container-isolated', options.providers?.['container-isolated'] ?? new ContainerIsolatedProvider()],
    ])
    this.#providers = providers
  }

  getAllowedDataRoots(): readonly string[] {
    return this.#dataDir !== undefined
      ? [this.#runtimeDataDir, this.#dataDir]
      : [this.#runtimeDataDir]
  }

  #assertAuthorizedComputeRole(actor: ComputeActorContext, action: string): void {
    if (!AUTHORIZED_ROLE_SET.has(actor.roleCode)) {
      throw new ComputeError(
        'COMPUTE_FORBIDDEN',
        `Role "${actor.roleCode}" is not authorized to ${action}`,
        403,
      )
    }
  }

  #assertAdministrator(actor: ComputeActorContext, action: string): void {
    if (actor.roleCode !== 'administrator') {
      throw new ComputeError(
        'COMPUTE_FORBIDDEN',
        `Administrator role is required to ${action}`,
        403,
      )
    }
  }

  #assertJobAccess(actor: ComputeActorContext, job: ComputeJobRecord, action: string): void {
    this.#assertAuthorizedComputeRole(actor, action)
    if (actor.roleCode !== 'administrator' && job.createdBy !== actor.actorId) {
      throw new ComputeError(
        'COMPUTE_FORBIDDEN',
        `Actor "${actor.actorId}" is not permitted to ${action} compute job "${job.id}" owned by another user`,
        403,
      )
    }
  }

  #isJobCancelled(jobId: string): boolean {
    if (this.#cancelledJobs.has(jobId)) return true
    return this.#repo.getJobById(jobId)?.status === 'cancelled'
  }

  #isRegisteredRecipeProgram(program: ComputeJobProgram): boolean {
    if (program.inlineScript !== undefined) return false
    if (this.#dataDir === undefined) return false
    const recipesRoot = resolve(this.#dataDir, 'recipes')
    if (!existsSync(recipesRoot)) return false

    try {
      if (program.lockedEnvDir !== undefined) {
        if (program.codeRef === undefined) return false
        const realEnvDir = resolveContainedPath([recipesRoot], program.lockedEnvDir.trim(), {
          expectedKind: 'directory',
          label: 'Registered recipe directory',
        })
        if (!existsSync(resolve(realEnvDir, 'recipe.json'))) return false
        resolveContainedPath([realEnvDir], program.codeRef.trim(), {
          expectedKind: 'file',
          label: 'Registered recipe script',
        })
        return true
      }

      if (program.codeRef !== undefined) {
        const realCodeRef = resolveContainedPath([recipesRoot], program.codeRef.trim(), {
          expectedKind: 'file',
          label: 'Registered recipe script',
        })
        return existsSync(resolve(dirname(realCodeRef), 'recipe.json'))
      }
    } catch {
      return false
    }
    return false
  }

  getConfig(workspaceId: string): ComputeTrustProfileConfig {
    return this.#repo.getProviderConfig(workspaceId, this.#now().toISOString())
  }

  updateConfig(
    actor: ComputeActorContext,
    input: UpdateComputeConfigRequest,
  ): ComputeTrustProfileConfig {
    this.#assertAdministrator(actor, 'update workspace compute trust profile configuration')
    const parsed = updateComputeConfigRequestSchema.parse(input)
    const validatedUvBinary = typeof parsed.uvBinary === 'string'
      ? validateUvBinary(parsed.uvBinary)
      : parsed.uvBinary
    return this.#repo.upsertProviderConfig(
      actor.workspaceId,
      {
        ...parsed,
        ...(validatedUvBinary !== undefined ? { uvBinary: validatedUvBinary } : {}),
      },
      actor.actorId,
      this.#now().toISOString(),
    )
  }

  async listProviders(actor: ComputeActorContext): Promise<ComputeProvidersResponse> {
    this.#assertAuthorizedComputeRole(actor, 'list compute providers')
    const config = this.getConfig(actor.workspaceId)
    const capabilities = await Promise.all(
      (['trusted-sql', 'local-uv', 'container-isolated'] as const).map(async (kind) => {
        const provider = this.#providers.get(kind)!
        return provider.capabilities(config)
      }),
    )
    return computeProvidersResponseSchema.parse({
      trustProfile: config.trustProfile,
      config,
      providers: capabilities,
    })
  }

  #assertTrustProfileAllowsProvider(
    config: ComputeTrustProfileConfig,
    spec: ComputeJobSpec,
    resolvedAssets?: readonly {
      readonly assetId: string
      readonly version: string
      readonly manifest: ClinMeshAssetManifest
    }[],
  ): void {
    if (config.trustProfile === 'container-isolated' && spec.providerKind === 'local-uv') {
      throw new ComputeError(
        'COMPUTE_PROVIDER_BLOCKED_BY_TRUST_PROFILE',
        'Workspace trustProfile is "container-isolated": local-uv execution is blocked. Use "container-isolated" or "trusted-sql".',
        403,
        { trustProfile: config.trustProfile, providerKind: spec.providerKind },
      )
    }

    if (resolvedAssets !== undefined && spec.providerKind === 'local-uv') {
      const hasControlledDeidentified = resolvedAssets.some(
        asset => asset.manifest.classification === 'controlled-deidentified',
      )
      if (hasControlledDeidentified && !this.#isRegisteredRecipeProgram(spec.program)) {
        throw new ComputeError(
          'COMPUTE_TRUST_PROFILE_VIOLATION',
          'Compute jobs running untrusted inlineScript or non-recipe scripts over controlled-deidentified inputs require "container-isolated" execution even under "local-trusted" trustProfile.',
          403,
          { trustProfile: config.trustProfile, providerKind: spec.providerKind },
        )
      }
    }
  }

  #evaluateInputPolicy(
    actor: ComputeActorContext,
    assetId: string,
    assetVersion: string,
    operation: PolicyOperationKind,
    providerKind: ComputeProviderKind,
    flags: { readonly containsCaseTruth?: boolean; readonly containsRawPhi?: boolean },
  ): PolicyEvaluationResult {
    if (this.#dataGovernance !== undefined) {
      return this.#dataGovernance.evaluatePolicy(
        { workspaceId: actor.workspaceId, actorId: actor.actorId },
        {
          assetId,
          assetVersion,
          operation,
          targetEgressZone: 'self-hosted',
          providerId: `compute:${providerKind}`,
          ...(flags.containsCaseTruth === true ? { containsCaseTruth: true } : {}),
          ...(flags.containsRawPhi === true ? { containsRawPhi: true } : {}),
        },
      )
    }

    const assetRecord = this.#catalog.getAsset(assetId, assetVersion)
    if (assetRecord === undefined) {
      throw new ComputeError(
        'INPUT_ASSET_NOT_FOUND',
        `Input asset "${assetId}@${assetVersion}" does not exist in Data Catalog`,
        404,
      )
    }

    const contracts = this.#catalog.listContracts({ assetId: assetRecord.assetId }).map(c => c.contract)
    const descriptor = assetManifestToPolicyDescriptor(assetRecord.manifest, contracts)
    const workspacePolicy = this.#catalog.getWorkspacePolicyConfig(actor.workspaceId)
    const result = evaluateDataPolicy({
      asset: descriptor,
      operation,
      enforcementMode: workspacePolicy.enforcementMode,
      targetEgressZone: 'self-hosted',
      ...(flags.containsCaseTruth === true ? { containsCaseTruth: true } : {}),
      ...(flags.containsRawPhi === true ? { containsRawPhi: true } : {}),
      evaluatedAt: this.#now().toISOString(),
    })

    const audit = this.#catalog.recordPolicyAuditEvent({
      workspaceId: actor.workspaceId,
      assetId: assetRecord.assetId,
      assetVersion: assetRecord.version,
      operation,
      enforcementMode: result.enforcementMode,
      decision: result.decision,
      reasonCode: result.reasonCode,
      permanentGuardTriggered: result.permanentGuardTriggered,
      targetEgressZone: 'self-hosted',
      providerId: `compute:${providerKind}`,
      actorId: actor.actorId,
      message: result.message,
      advisoryWarnings: result.advisoryWarnings,
      recordedAt: result.evaluatedAt,
    })

    return { ...result, auditEventId: audit.eventId }
  }

  #authorizeInputsByPolicy(
    actor: ComputeActorContext,
    spec: ComputeJobSpec,
  ): {
    readonly resolvedAssets: readonly {
      readonly assetId: string
      readonly version: string
      readonly manifest: ClinMeshAssetManifest
    }[]
  } {
    const operation = resolveEffectivePolicyOperation(spec)
    const containsCaseTruth = spec.parameters.containsCaseTruth === true
    const containsRawPhi = spec.parameters.containsRawPhi === true

    // Even when a job declares 0 catalog inputs, enforce permanent Case Truth & raw PHI guards
    if (containsCaseTruth || containsRawPhi) {
      const guardResult = evaluateDataPolicy({
        asset: { classification: 'synthetic', containsCaseTruth, containsRawPhi },
        operation,
        targetEgressZone: 'self-hosted',
        containsCaseTruth,
        containsRawPhi,
        evaluatedAt: this.#now().toISOString(),
      })
      if (!guardResult.allowed) {
        throw new ComputeError(guardResult.reasonCode, guardResult.message, 403, { policyResult: guardResult })
      }
    }

    const resolvedAssets: {
      readonly assetId: string
      readonly version: string
      readonly manifest: ClinMeshAssetManifest
    }[] = []

    for (const ref of spec.inputs) {
      const record = this.#catalog.getAsset(ref.id, ref.version)
      if (record === undefined) {
        throw new ComputeError(
          'INPUT_ASSET_NOT_FOUND',
          `Input asset "${ref.id}@${ref.version}" is not registered in Data Catalog`,
          404,
        )
      }

      const policyResult = this.#evaluateInputPolicy(
        actor,
        record.assetId,
        record.version,
        operation,
        spec.providerKind,
        { containsCaseTruth, containsRawPhi },
      )
      if (!policyResult.allowed) {
        throw new ComputeError(
          policyResult.reasonCode,
          `Policy Gateway denied compute input "${record.assetId}@${record.version}": ${policyResult.message}`,
          403,
          { assetId: record.assetId, assetVersion: record.version, policyResult },
        )
      }

      resolvedAssets.push({
        assetId: record.assetId,
        version: record.version,
        manifest: record.manifest,
      })
    }

    return { resolvedAssets }
  }

  async #stageAuthorizedInputs(
    inputDir: string,
    resolvedAssets: readonly {
      readonly assetId: string
      readonly version: string
      readonly manifest: ClinMeshAssetManifest
    }[],
  ): Promise<AuthorizedInputFile[]> {
    await mkdir(inputDir, { recursive: true })
    const staged: AuthorizedInputFile[] = []
    const allowedRoots = this.getAllowedDataRoots()

    for (let idx = 0; idx < resolvedAssets.length; idx += 1) {
      const { assetId, version, manifest } = resolvedAssets[idx]!
      const uri = manifest.storage.uri
      const format = manifest.storage.format
      const safeStem = `${idx}_${assetId.replace(/[^a-zA-Z0-9._-]/g, '_')}-${version.replace(/[^a-zA-Z0-9._-]/g, '_')}`
      const defaultExt = format.toLowerCase() === 'parquet'
        ? '.parquet'
        : format.toLowerCase() === 'csv'
          ? '.csv'
          : format.toLowerCase() === 'json'
            ? '.json'
            : format.toLowerCase() === 'ndjson' || format.toLowerCase() === 'jsonl'
              ? '.ndjson'
              : `.${format.toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin'}`

      if (uri.startsWith('blob://')) {
        const blobKey = uri.slice('blob://'.length)
        const bytes = await this.#blobStore.get(blobKey)
        const actualSha = computeSha256Hex(bytes)
        if (manifest.storage.sha256 !== undefined && manifest.storage.sha256.toLowerCase() !== actualSha) {
          throw new ComputeError(
            'INPUT_ASSET_TAMPERED',
            `Input asset "${assetId}@${version}" failed SHA-256 verification before staging`,
            422,
          )
        }
        const destPath = resolve(inputDir, `${safeStem}${defaultExt}`)
        await writeFile(destPath, bytes)
        staged.push({
          assetId,
          version,
          absPath: destPath,
          sha256: actualSha,
          format,
          classification: manifest.classification,
          ...(manifest.nature !== undefined ? { nature: manifest.nature } : {}),
        })
        continue
      }

      if (uri.includes('://')) {
        throw new ComputeError(
          'INPUT_URI_UNSUPPORTED',
          `Compute input "${assetId}@${version}" uses unsupported remote URI "${uri}"; ingest into BlobStore first`,
          400,
        )
      }

      const logicalCandidate = isAbsolute(uri) ? resolve(uri) : resolve(this.#runtimeDataDir, uri)
      if (isOperationalOrSqlitePath(logicalCandidate, this.#databasePath)) {
        throw new ComputeError(
          'OPERATIONAL_DB_ACCESS_FORBIDDEN',
          `Compute input "${assetId}@${version}" cannot reference an Operational SQLite database or WAL/SHM file`,
          403,
        )
      }

      const realInputPath = resolveContainedPath(allowedRoots, uri, {
        expectedKind: 'file',
        label: `Compute input "${assetId}@${version}"`,
        escapeErrorCode: 'INPUT_PATH_OUTSIDE_SANDBOX',
        missingErrorCode: 'INPUT_FILE_MISSING',
        escapeStatus: 403,
        missingStatus: 404,
      })

      if (isOperationalOrSqlitePath(realInputPath, this.#databasePath)) {
        throw new ComputeError(
          'OPERATIONAL_DB_ACCESS_FORBIDDEN',
          `Compute input "${assetId}@${version}" resolves to a forbidden Operational SQLite database or WAL/SHM file`,
          403,
        )
      }

      // Single read + in-memory SHA-256 verification prevents TOCTOU between verify and stage copy
      const buf = await readFile(realInputPath)
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      const actualSha = computeSha256Hex(bytes)
      if (manifest.storage.sha256 !== undefined && manifest.storage.sha256.toLowerCase() !== actualSha) {
        throw new ComputeError(
          'INPUT_ASSET_TAMPERED',
          `Input asset "${assetId}@${version}" failed SHA-256 verification before staging`,
          422,
        )
      }

      const fileExt = extname(basename(realInputPath)) || defaultExt
      const destPath = resolve(inputDir, `${safeStem}${fileExt}`)
      await writeFile(destPath, bytes)
      staged.push({
        assetId,
        version,
        absPath: destPath,
        sha256: actualSha,
        format,
        classification: manifest.classification,
        ...(manifest.nature !== undefined ? { nature: manifest.nature } : {}),
      })
    }

    return staged
  }

  async #awaitJobCompletionIfRequested(
    workspaceId: string,
    jobId: string,
    waitForCompletion: boolean | undefined,
  ): Promise<ComputeJobRecord | undefined> {
    if (waitForCompletion === true) {
      const settlement = this.#jobSettlement.get(jobId)
      if (settlement !== undefined) {
        await settlement
      }
      const active = this.#running.get(jobId)
      if (active !== undefined) {
        await active.completionPromise
        await active.finalizePromise
      }
    }
    return this.#repo.getJob(workspaceId, jobId)
  }

  async submitJob(
    actor: ComputeActorContext,
    rawSpec: ComputeJobSpecInput,
    options?: SubmitComputeJobOptions,
  ): Promise<SubmitComputeJobResponse> {
    if (this.#closed) {
      throw new ComputeError('COMPUTE_SERVICE_CLOSED', 'ComputeService has been shut down', 503)
    }

    // 1. Explicit RBAC BEFORE any idempotency lookup, policy check, or execution
    this.#assertAuthorizedComputeRole(actor, 'submit compute jobs')
    const spec = computeJobSpecSchema.parse(rawSpec)
    if (spec.providerKind === 'local-uv') {
      this.#assertAdministrator(actor, 'submit local-uv compute jobs')
    }
    if (spec.allowPublishOnVerify) {
      this.#assertAdministrator(actor, 'enable allowPublishOnVerify on compute jobs')
    }

    // 2. Idempotency fast-path (enforcing job ownership before returning)
    const existing = this.#repo.findJobByIdempotencyKey(actor.workspaceId, spec.idempotencyKey)
    if (existing !== undefined) {
      this.#assertJobAccess(actor, existing, 'access')
      const refreshed = await this.#awaitJobCompletionIfRequested(
        actor.workspaceId,
        existing.id,
        options?.waitForCompletion,
      ) ?? existing
      return submitComputeJobResponseSchema.parse({
        job: refreshed,
        deduplicated: true,
      })
    }

    // 3. Enforce workspace trustProfile BEFORE authorizing/creating the job
    const config = this.getConfig(actor.workspaceId)
    this.#assertTrustProfileAllowsProvider(config, spec)

    const provider = this.#providers.get(spec.providerKind)
    if (provider === undefined) {
      throw new ComputeError(
        'COMPUTE_PROVIDER_UNKNOWN',
        `Unknown compute provider "${spec.providerKind}"`,
        400,
      )
    }

    // 4. Policy Gateway check + controlled-deidentified trust profile check BEFORE persisting
    const { resolvedAssets } = this.#authorizeInputsByPolicy(actor, spec)
    this.#assertTrustProfileAllowsProvider(config, spec, resolvedAssets)

    // 5. Persist job atomically (`authorized` -> `queued`)
    const nowIso = this.#now().toISOString()
    const jobId = randomUUID()
    const createdResult = this.#repo.createJobIdempotent({
      id: jobId,
      workspaceId: actor.workspaceId,
      spec,
      status: 'authorized',
      createdBy: actor.actorId,
      nowIso,
    })

    if (!createdResult.created) {
      this.#assertJobAccess(actor, createdResult.job, 'access')
      const refreshed = await this.#awaitJobCompletionIfRequested(
        actor.workspaceId,
        createdResult.job.id,
        options?.waitForCompletion,
      ) ?? createdResult.job
      return submitComputeJobResponseSchema.parse({
        job: refreshed,
        deduplicated: true,
      })
    }

    let resolveSettlement!: () => void
    const settlementPromise = new Promise<void>((r) => {
      resolveSettlement = r
    })
    this.#jobSettlement.set(jobId, settlementPromise)
    let settlementResolved = false
    const finishSettlement = (): void => {
      if (settlementResolved) return
      settlementResolved = true
      this.#jobSettlement.delete(jobId)
      this.#cancelledJobs.delete(jobId)
      resolveSettlement()
    }

    // 6. Prepare isolated work/input/output directories & stage authorized inputs
    const attemptId = randomUUID()
    const attemptNumber = 1
    const workDir = resolve(this.#jobsRootDir, jobId, `attempt-${attemptNumber}`)
    const inputDir = resolve(workDir, 'inputs')
    const outputDir = resolve(workDir, 'outputs')
    const stdoutPath = resolve(workDir, 'stdout.log')
    const stderrPath = resolve(workDir, 'stderr.log')

    let authorizedInputs: AuthorizedInputFile[]
    try {
      await Promise.all([
        mkdir(inputDir, { recursive: true }),
        mkdir(outputDir, { recursive: true }),
      ])
      authorizedInputs = await this.#stageAuthorizedInputs(inputDir, resolvedAssets)
    } catch (error: unknown) {
      if (!this.#isJobCancelled(jobId)) {
        const failNow = this.#now().toISOString()
        const errCode = error instanceof ComputeError ? error.code : 'INPUT_STAGING_FAILED'
        const errMsg = error instanceof Error ? error.message : String(error)
        this.#repo.updateJobStateIfActive(jobId, {
          status: 'failed',
          errorCode: errCode,
          errorMessage: errMsg,
          completedAt: failNow,
          updatedAt: failNow,
        })
      }
      finishSettlement()
      throw error
    }

    // Abort cleanly if cancelled during staging (zero cancel-resurrection)
    if (this.#isJobCancelled(jobId)) {
      finishSettlement()
      const cancelledJob = this.#repo.getJob(actor.workspaceId, jobId)!
      return submitComputeJobResponseSchema.parse({
        job: cancelledJob,
        deduplicated: false,
      })
    }

    const queuedIso = this.#now().toISOString()
    const queuedRes = this.#repo.updateJobStateIfActive(jobId, { status: 'queued', updatedAt: queuedIso })
    if (!queuedRes.updated || this.#isJobCancelled(jobId)) {
      finishSettlement()
      const currentJob = this.#repo.getJob(actor.workspaceId, jobId)!
      return submitComputeJobResponseSchema.parse({
        job: currentJob,
        deduplicated: false,
      })
    }

    this.#repo.createAttempt({
      id: attemptId,
      jobId,
      attemptNumber,
      providerKind: spec.providerKind,
      status: 'starting',
      workDir,
      stdoutPath,
      stderrPath,
      startedAt: queuedIso,
    })

    const renewLease = (): void => {
      const now = this.#now()
      const leasedUntil = new Date(now.getTime() + this.#leaseDurationMs).toISOString()
      this.#repo.acquireOrRenewLease({
        jobId,
        leaseOwner: this.#leaseOwner,
        leasedUntil,
        nowIso: now.toISOString(),
      })
    }
    renewLease()

    const startingRes = this.#repo.updateJobStateIfActive(jobId, {
      status: 'starting',
      updatedAt: this.#now().toISOString(),
    })
    if (!startingRes.updated || this.#isJobCancelled(jobId)) {
      const cancelIso = this.#now().toISOString()
      this.#repo.updateAttemptIfActive(attemptId, {
        status: 'cancelled',
        finishedAt: cancelIso,
        errorMessage: 'Cancelled before provider launch',
      })
      this.#repo.releaseLease(jobId)
      finishSettlement()
      const currentJob = this.#repo.getJob(actor.workspaceId, jobId)!
      return submitComputeJobResponseSchema.parse({
        job: currentJob,
        deduplicated: false,
      })
    }

    let resolveCompleted!: () => void
    const completionPromise = new Promise<void>((r) => {
      resolveCompleted = r
    })

    const heartbeatTimer = setInterval(() => {
      try {
        renewLease()
      } catch {
        // Ignore lease renewal errors if DB closed during shutdown
      }
    }, this.#leaseHeartbeatMs)
    heartbeatTimer.unref()

    let finalized = false
    let completedAndCleaned = false
    let finalizePromise: Promise<void> = Promise.resolve()
    const handleTerminalStatus = async (status: ComputeExecutionStatus): Promise<void> => {
      if (finalized) return
      finalized = true
      clearInterval(heartbeatTimer)
      const finishedAt = status.finishedAt ?? this.#now().toISOString()

      try {
        const wasCancelled = this.#isJobCancelled(jobId) || status.state === 'cancelled'
        if (wasCancelled) {
          this.#repo.updateAttempt(attemptId, {
            status: 'cancelled',
            ...(status.pid !== undefined ? { pid: status.pid } : {}),
            ...(status.exitCode !== undefined ? { exitCode: status.exitCode } : {}),
            finishedAt,
            errorMessage: status.errorMessage ?? 'Compute job cancelled by request',
          })
          this.#repo.updateJobState(jobId, {
            status: 'cancelled',
            errorCode: 'COMPUTE_CANCELLED',
            errorMessage: status.errorMessage ?? 'Compute job cancelled',
            completedAt: finishedAt,
            updatedAt: this.#now().toISOString(),
          })
          return
        }

        this.#repo.updateAttempt(attemptId, {
          status: status.state,
          ...(status.pid !== undefined ? { pid: status.pid } : {}),
          ...(status.exitCode !== undefined ? { exitCode: status.exitCode } : {}),
          finishedAt,
          ...(status.errorMessage !== undefined ? { errorMessage: status.errorMessage } : {}),
        })

        if (status.state === 'completed') {
          const verification = await verifyJobOutputs({
            spec,
            outputDir,
            catalog: this.#catalog,
            now: this.#now,
          })

          if (this.#isJobCancelled(jobId)) {
            this.#repo.updateJobState(jobId, {
              status: 'cancelled',
              errorCode: 'COMPUTE_CANCELLED',
              errorMessage: 'Compute job cancelled during output verification',
              completedAt: finishedAt,
              updatedAt: this.#now().toISOString(),
            })
            return
          }

          if (!verification.verified) {
            this.#repo.updateJobState(jobId, {
              status: 'completed',
              publishStatus: 'rejected',
              verificationReport: verification.report,
              completedAt: finishedAt,
              updatedAt: this.#now().toISOString(),
            })
          } else {
            this.#repo.updateJobState(jobId, {
              status: 'completed',
              publishStatus: 'verified',
              verificationReport: verification.report,
              completedAt: finishedAt,
              updatedAt: this.#now().toISOString(),
            })
            if (spec.allowPublishOnVerify && !this.#publishingJobs.has(jobId)) {
              this.#publishingJobs.add(jobId)
              try {
                const latestJob = this.#repo.getJobById(jobId)
                if (latestJob !== undefined && latestJob.publishStatus === 'verified') {
                  await this.#commitVerifiedOutputsToCatalog(actor, latestJob, verification, {
                    overwriteExisting: false,
                  })
                }
              } catch (publishError: unknown) {
                const errCode = publishError instanceof ComputeError
                  ? publishError.code
                  : 'COMPUTE_AUTO_PUBLISH_FAILED'
                const errMsg = publishError instanceof Error ? publishError.message : String(publishError)
                this.#repo.updateJobState(jobId, {
                  errorCode: errCode,
                  errorMessage: errMsg,
                  updatedAt: this.#now().toISOString(),
                })
              } finally {
                this.#publishingJobs.delete(jobId)
              }
            }
          }
        } else {
          this.#repo.updateJobState(jobId, {
            status: 'failed',
            errorCode: status.errorCode ?? 'COMPUTE_EXECUTION_FAILED',
            errorMessage: status.errorMessage ?? 'Compute job failed',
            completedAt: finishedAt,
            updatedAt: this.#now().toISOString(),
          })
        }
      } finally {
        try {
          this.#repo.releaseLease(jobId)
        } catch {
          // Best-effort lease cleanup
        }
        completedAndCleaned = true
        this.#running.delete(jobId)
        resolveCompleted()
        finishSettlement()
      }
    }

    let tracker: RunningJobTracker | undefined
    const triggerTerminal = (status: ComputeExecutionStatus): void => {
      finalizePromise = handleTerminalStatus(status)
      if (tracker !== undefined) {
        tracker.finalizePromise = finalizePromise
      }
    }

    let handle: ComputeExecutionHandle
    try {
      handle = await provider.submit({
        jobId,
        attemptId,
        attemptNumber,
        workspaceId: actor.workspaceId,
        spec,
        workDir,
        inputDir,
        outputDir,
        stdoutPath,
        stderrPath,
        authorizedInputs,
        timeoutMs: spec.timeoutMs,
        envAllowlist: spec.envAllowlist,
        config,
        allowedDataRoots: this.getAllowedDataRoots(),
        ...(this.#sourceEnv !== undefined ? { sourceEnv: this.#sourceEnv } : {}),
        onProcessStarted: (pid) => {
          if (this.#isJobCancelled(jobId)) return
          this.#repo.updateAttemptIfActive(attemptId, { pid, status: 'running' })
          this.#repo.updateJobStateIfActive(jobId, { status: 'running', updatedAt: this.#now().toISOString() })
        },
        onStatusChange: (status) => {
          if (status.state === 'running') {
            if (this.#isJobCancelled(jobId)) return
            this.#repo.updateAttemptIfActive(attemptId, {
              status: 'running',
              ...(status.pid !== undefined ? { pid: status.pid } : {}),
            })
            this.#repo.updateJobStateIfActive(jobId, { status: 'running', updatedAt: this.#now().toISOString() })
            return
          }
          if (status.state === 'completed' || status.state === 'failed' || status.state === 'cancelled') {
            triggerTerminal(status)
          }
        },
      })
    } catch (error: unknown) {
      clearInterval(heartbeatTimer)
      if (!this.#isJobCancelled(jobId)) {
        const failIso = this.#now().toISOString()
        const errCode = error instanceof ComputeError ? error.code : 'COMPUTE_SUBMIT_FAILED'
        const errMsg = error instanceof Error ? error.message : String(error)
        this.#repo.updateAttemptIfActive(attemptId, {
          status: 'failed',
          finishedAt: failIso,
          errorMessage: errMsg,
        })
        this.#repo.updateJobStateIfActive(jobId, {
          status: 'failed',
          errorCode: errCode,
          errorMessage: errMsg,
          completedAt: failIso,
          updatedAt: failIso,
        })
      }
      this.#repo.releaseLease(jobId)
      completedAndCleaned = true
      resolveCompleted()
      finishSettlement()
      throw error
    }

    tracker = {
      handle,
      provider,
      heartbeatTimer,
      completionPromise,
      finalizePromise,
    }
    if (!completedAndCleaned) {
      this.#running.set(jobId, tracker)
    }

    // If cancelled concurrently while provider.submit() was running, kill the launched attempt immediately
    if (this.#isJobCancelled(jobId) && !completedAndCleaned) {
      try {
        await provider.cancel(handle)
      } catch {
        // Best-effort cancellation of just-launched handle
      }
      await completionPromise
      await tracker.finalizePromise
      const cancelledJob = this.#repo.getJob(actor.workspaceId, jobId)!
      return submitComputeJobResponseSchema.parse({
        job: cancelledJob,
        deduplicated: false,
      })
    }

    if (options?.waitForCompletion === true) {
      await completionPromise
      await tracker.finalizePromise
    }

    const currentJob = this.#repo.getJob(actor.workspaceId, jobId)!
    return submitComputeJobResponseSchema.parse({
      job: currentJob,
      deduplicated: false,
    })
  }

  listJobs(actor: ComputeActorContext, query?: ListComputeJobsQuery): ListComputeJobsResponse {
    this.#assertAuthorizedComputeRole(actor, 'list compute jobs')
    const items = this.#repo.listJobs(
      actor.workspaceId,
      query,
      actor.roleCode === 'administrator' ? undefined : { createdBy: actor.actorId },
    )
    return listComputeJobsResponseSchema.parse({
      items,
      total: items.length,
    })
  }

  getJob(actor: ComputeActorContext, jobId: string): GetComputeJobResponse {
    this.#assertAuthorizedComputeRole(actor, 'read compute jobs')
    const job = this.#repo.getJob(actor.workspaceId, jobId)
    if (job === undefined) {
      throw new ComputeError('COMPUTE_JOB_NOT_FOUND', `Compute job "${jobId}" not found`, 404)
    }
    this.#assertJobAccess(actor, job, 'read')
    const attempts = this.#repo.listAttempts(job.id)
    return getComputeJobResponseSchema.parse({ job, attempts })
  }

  async getJobLogs(
    actor: ComputeActorContext,
    jobId: string,
    options?: ComputeLogReadOptions,
  ): Promise<ComputeJobLogBatch> {
    this.#assertAuthorizedComputeRole(actor, 'read compute job logs')
    const job = this.#repo.getJob(actor.workspaceId, jobId)
    if (job === undefined) {
      throw new ComputeError('COMPUTE_JOB_NOT_FOUND', `Compute job "${jobId}" not found`, 404)
    }
    this.#assertJobAccess(actor, job, 'read logs for')

    const active = this.#running.get(job.id)
    if (active !== undefined) {
      return active.provider.logs(active.handle, options?.cursor ?? 0, {
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.stream !== undefined ? { stream: options.stream } : {}),
      })
    }

    const latestAttempt = this.#repo.getLatestAttempt(job.id)
    if (latestAttempt === undefined) {
      return {
        jobId: job.id,
        stream: options?.stream ?? 'combined',
        cursor: options?.cursor ?? 0,
        nextCursor: options?.cursor ?? 0,
        hasMore: false,
        lines: [],
      }
    }

    return readComputeJobLogs({
      jobId: job.id,
      attemptNumber: latestAttempt.attemptNumber,
      workDir: latestAttempt.workDir,
      ...(latestAttempt.stdoutPath !== undefined ? { stdoutPath: latestAttempt.stdoutPath } : {}),
      ...(latestAttempt.stderrPath !== undefined ? { stderrPath: latestAttempt.stderrPath } : {}),
      ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.stream !== undefined ? { stream: options.stream } : {}),
    })
  }

  async cancelJob(actor: ComputeActorContext, jobId: string): Promise<CancelComputeJobResponse> {
    this.#assertAuthorizedComputeRole(actor, 'cancel compute jobs')
    const job = this.#repo.getJob(actor.workspaceId, jobId)
    if (job === undefined) {
      throw new ComputeError('COMPUTE_JOB_NOT_FOUND', `Compute job "${jobId}" not found`, 404)
    }
    this.#assertJobAccess(actor, job, 'cancel')

    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      return cancelComputeJobResponseSchema.parse({
        job,
        cancelled: false,
      })
    }

    this.#cancelledJobs.add(job.id)

    const active = this.#running.get(job.id)
    if (active !== undefined) {
      await active.provider.cancel(active.handle)
      await active.completionPromise
      await active.finalizePromise
      const updated = this.#repo.getJob(actor.workspaceId, job.id)!
      return cancelComputeJobResponseSchema.parse({
        job: updated,
        cancelled: updated.status === 'cancelled',
      })
    }

    // No live in-memory tracker yet (e.g., staging, queued, starting, or orphaned): cancel cleanly in persistence
    const nowIso = this.#now().toISOString()
    const latestAttempt = this.#repo.getLatestAttempt(job.id)
    if (latestAttempt !== undefined && latestAttempt.finishedAt === undefined) {
      this.#repo.updateAttemptIfActive(latestAttempt.id, {
        status: 'cancelled',
        finishedAt: nowIso,
        errorMessage: 'Cancelled before execution resumed',
      })
    }
    this.#repo.releaseLease(job.id)
    const updatedRes = this.#repo.updateJobStateIfActive(job.id, {
      status: 'cancelled',
      errorCode: 'COMPUTE_CANCELLED',
      errorMessage: 'Compute job cancelled by request',
      completedAt: nowIso,
      updatedAt: nowIso,
    })

    // Keep #cancelledJobs set while an in-flight submit is still settling; otherwise clear it
    if (!this.#jobSettlement.has(job.id)) {
      this.#cancelledJobs.delete(job.id)
    }

    const updated = updatedRes.job ?? this.#repo.getJob(actor.workspaceId, job.id)!
    return cancelComputeJobResponseSchema.parse({
      job: updated,
      cancelled: updated.status === 'cancelled',
    })
  }

  async #commitVerifiedOutputsToCatalog(
    actor: ComputeActorContext,
    job: ComputeJobRecord,
    verification: JobOutputVerificationOutcome,
    options?: PublishComputeJobOptions,
  ): Promise<{
    readonly job: ComputeJobRecord
    readonly publishedAssets: readonly AssetVersionRef[]
    readonly recordedLineageCount: number
  }> {
    const overwriteExisting = options?.overwriteExisting === true

    // 0. Guard against accidental or unauthorized catalog overwrites BEFORE mutating BlobStore or Catalog
    for (const { asset, file } of verification.verifiedAssetBindings) {
      const existing = this.#catalog.getAsset(asset.id, asset.version)
      if (existing === undefined) continue

      const existingSha = existing.manifest.storage.sha256?.toLowerCase()
      const nextSha = file.sha256.toLowerCase()
      const existingSnapshotId = existing.manifest.lineage?.snapshotId
      const existingProducerJobId = existingSnapshotId?.startsWith('producerJobId:')
        ? existingSnapshotId.slice('producerJobId:'.length)
        : undefined
      const existingProducerJob = existingProducerJobId !== undefined
        ? this.#repo.getJobById(existingProducerJobId)
        : undefined

      const differentSha = existingSha !== nextSha
      const differentWorkspaceOwner = existingProducerJob === undefined
        || existingProducerJob.workspaceId !== job.workspaceId

      if (differentSha || differentWorkspaceOwner) {
        const allowOverwrite = actor.roleCode === 'administrator' && overwriteExisting
        if (!allowOverwrite) {
          throw new ComputeError(
            'COMPUTE_ASSET_CONFLICT',
            `Catalog asset "${asset.id}@${asset.version}" already exists with ${
              differentSha ? 'different content (sha256 mismatch)' : 'a different workspace owner'
            }; administrator must explicitly set overwriteExisting: true to replace it`,
            409,
            {
              assetId: asset.id,
              version: asset.version,
              existingSha256: existingSha,
              nextSha256: nextSha,
              differentWorkspaceOwner,
            },
          )
        }
      }
    }

    // 1. Store all verified output files in content-addressed BlobStorePort
    for (const item of verification.verifiedFiles) {
      const blobKey = contentAddressedBlobKey(item.file.sha256)
      const existing = await this.#blobStore.head(blobKey)
      if (existing === undefined) {
        await this.#blobStore.put(blobKey, item.bytes, {
          ...(item.file.mediaType !== undefined ? { contentType: item.file.mediaType } : {}),
          expectedSha256: item.file.sha256,
        })
      }
    }

    // 2. Register every verified asset in DataCatalogStore with producerJobId lineage
    const publishedAssets: AssetVersionRef[] = []
    const producerSnapshotId = `producerJobId:${job.id}`
    const inputIds = job.spec.inputs.map(input => input.id)

    for (const { asset, file } of verification.verifiedAssetBindings) {
      const mergedParents = [
        ...new Set([...(asset.lineage?.parentAssetIds ?? []), ...inputIds]),
      ]
      const normalizedAsset = clinMeshAssetManifestSchema.parse({
        ...asset,
        storage: {
          ...asset.storage,
          uri: `blob://${contentAddressedBlobKey(file.sha256)}`,
          sha256: file.sha256,
          byteLength: file.byteLength,
        },
        lineage: {
          ...asset.lineage,
          recipeId: asset.lineage?.recipeId ?? job.spec.program.codeRef ?? `compute:${job.kind}`,
          recipeVersion: asset.lineage?.recipeVersion ?? job.spec.schemaVersion,
          ...(mergedParents.length > 0 ? { parentAssetIds: mergedParents } : {}),
          snapshotId: asset.lineage?.snapshotId ?? producerSnapshotId,
        },
      })
      this.#catalog.registerAsset(normalizedAsset)
      publishedAssets.push({ id: normalizedAsset.id, version: normalizedAsset.version })
    }

    // 3. Record Data Lineage edges linking upstream inputs + explicit manifest edges with producerJobId
    let recordedLineageCount = 0
    const recordedKeys = new Set<string>()
    const recordEdge = (edge: {
      readonly parentAssetId: string
      readonly parentVersion?: string
      readonly childAssetId: string
      readonly childVersion: string
      readonly snapshotId?: string
    }): void => {
      const dedupKey = `${edge.parentAssetId}|${edge.childAssetId}|${edge.childVersion}`
      if (recordedKeys.has(dedupKey)) return
      recordedKeys.add(dedupKey)
      this.#catalog.recordLineageEdge({
        parentAssetId: edge.parentAssetId,
        ...(edge.parentVersion !== undefined ? { parentVersion: edge.parentVersion } : {}),
        childAssetId: edge.childAssetId,
        childVersion: edge.childVersion,
        recipeId: job.spec.program.codeRef ?? `compute:${job.kind}`,
        recipeVersion: job.spec.schemaVersion,
        snapshotId: edge.snapshotId ?? producerSnapshotId,
      })
      recordedLineageCount += 1
    }

    for (const edge of verification.lineageEdges) {
      recordEdge({
        parentAssetId: edge.parentAssetId,
        ...(edge.parentVersion !== undefined ? { parentVersion: edge.parentVersion } : {}),
        childAssetId: edge.childAssetId,
        childVersion: edge.childVersion,
        snapshotId: edge.snapshotId ?? producerSnapshotId,
      })
    }

    for (const inp of job.spec.inputs) {
      for (const child of publishedAssets) {
        recordEdge({
          parentAssetId: inp.id,
          parentVersion: inp.version,
          childAssetId: child.id,
          childVersion: child.version,
          snapshotId: producerSnapshotId,
        })
      }
    }

    // 4. Atomic DB conditional transition (`publish_status = 'verified' -> 'published'`)
    const transition = this.#repo.markJobPublishedAtomically(job.id, {
      publishedAssetRefs: publishedAssets,
      verificationReport: verification.report,
      updatedAt: this.#now().toISOString(),
    })

    if (!transition.transitioned) {
      const current = transition.job ?? this.#repo.getJobById(job.id)
      if (current?.publishStatus === 'published') {
        return { job: current, publishedAssets: current.publishedAssetRefs, recordedLineageCount: 0 }
      }
      throw new ComputeError(
        'COMPUTE_PUBLISH_CONFLICT',
        `Compute job "${job.id}" could not transition atomically from verified to published`,
        409,
      )
    }

    return { job: transition.job!, publishedAssets, recordedLineageCount }
  }

  async publishJob(
    actor: ComputeActorContext,
    jobId: string,
    options?: PublishComputeJobOptions,
  ): Promise<PublishComputeJobResponse> {
    this.#assertAdministrator(actor, 'publish compute job outputs to Data Catalog')

    const initialJob = this.#repo.getJob(actor.workspaceId, jobId)
    if (initialJob === undefined) {
      throw new ComputeError('COMPUTE_JOB_NOT_FOUND', `Compute job "${jobId}" not found`, 404)
    }

    if (initialJob.publishStatus === 'published') {
      return publishComputeJobResponseSchema.parse({
        job: initialJob,
        publishedAssets: initialJob.publishedAssetRefs,
        recordedLineageCount: 0,
      })
    }

    if (this.#publishingJobs.has(initialJob.id)) {
      throw new ComputeError(
        'COMPUTE_PUBLISH_IN_PROGRESS',
        `Compute job "${initialJob.id}" publication is already in progress`,
        409,
      )
    }

    this.#publishingJobs.add(initialJob.id)
    try {
      const job = this.#repo.getJob(actor.workspaceId, jobId)
      if (job === undefined) {
        throw new ComputeError('COMPUTE_JOB_NOT_FOUND', `Compute job "${jobId}" not found`, 404)
      }

      if (job.publishStatus === 'published') {
        return publishComputeJobResponseSchema.parse({
          job,
          publishedAssets: job.publishedAssetRefs,
          recordedLineageCount: 0,
        })
      }

      if (job.status !== 'completed') {
        throw new ComputeError(
          'COMPUTE_JOB_NOT_COMPLETED',
          `Cannot publish compute job "${job.id}" while status is "${job.status}"`,
          409,
        )
      }

      if (job.publishStatus === 'rejected') {
        throw new ComputeError(
          'COMPUTE_OUTPUT_REJECTED',
          `Compute job "${job.id}" failed output verification and cannot be published into Data Catalog`,
          409,
          { verificationReport: job.verificationReport },
        )
      }

      const latestAttempt = this.#repo.getLatestAttempt(job.id)
      if (latestAttempt === undefined) {
        throw new ComputeError(
          'COMPUTE_ATTEMPT_MISSING',
          `Compute job "${job.id}" has no execution attempt to publish`,
          409,
        )
      }

      // Re-verify fail-closed on disk before publishing (guards against post-run tampering)
      const outputDir = resolve(latestAttempt.workDir, 'outputs')
      const verification = await verifyJobOutputs({
        spec: job.spec,
        outputDir,
        catalog: this.#catalog,
        now: this.#now,
      })

      if (!verification.verified) {
        this.#repo.updateJobState(job.id, {
          publishStatus: 'rejected',
          verificationReport: verification.report,
          updatedAt: this.#now().toISOString(),
        })
        throw new ComputeError(
          'COMPUTE_VERIFICATION_FAILED',
          `Compute job "${job.id}" output re-verification failed before publish`,
          422,
          { verificationReport: verification.report },
        )
      }

      const committed = await this.#commitVerifiedOutputsToCatalog(actor, job, verification, options)
      return publishComputeJobResponseSchema.parse({
        job: committed.job,
        publishedAssets: committed.publishedAssets,
        recordedLineageCount: committed.recordedLineageCount,
      })
    } finally {
      this.#publishingJobs.delete(initialJob.id)
    }
  }

  /**
   * Lease-based startup recovery: scans active (`queued`/`starting`/`running`) jobs whose
   * leases have expired or are missing, reconciles any completed outputs on disk, terminates
   * live orphaned processes via SIGTERM, and marks interrupted jobs failed cleanly.
   */
  async recoverOrphanedJobs(): Promise<OrphanRecoveryReport> {
    const nowIso = this.#now().toISOString()
    const orphaned = this.#repo.findOrphanedActiveJobs(nowIso)
    const recoveredCompletedJobIds: string[] = []
    const markedFailedJobIds: string[] = []

    for (const job of orphaned) {
      if (this.#running.has(job.id)) continue

      const latestAttempt = this.#repo.getLatestAttempt(job.id)
      const outputDir = latestAttempt !== undefined ? resolve(latestAttempt.workDir, 'outputs') : undefined

      let reconciledCompleted = false
      if (outputDir !== undefined && existsSync(outputDir)) {
        const verification = await verifyJobOutputs({
          spec: job.spec,
          outputDir,
          catalog: this.#catalog,
          now: this.#now,
        })
        if (verification.verified) {
          if (latestAttempt !== undefined) {
            this.#repo.updateAttempt(latestAttempt.id, {
              status: 'completed',
              exitCode: 0,
              finishedAt: nowIso,
            })
          }
          this.#repo.updateJobState(job.id, {
            status: 'completed',
            publishStatus: 'verified',
            verificationReport: verification.report,
            completedAt: nowIso,
            updatedAt: nowIso,
          })
          this.#repo.releaseLease(job.id)
          recoveredCompletedJobIds.push(job.id)
          reconciledCompleted = true
        }
      }

      if (!reconciledCompleted) {
        let pidAliveNote = ''
        if (latestAttempt?.pid !== undefined && latestAttempt.pid > 0 && isProcessAlive(latestAttempt.pid)) {
          if (latestAttempt.pid !== process.pid) {
            try {
              process.kill(latestAttempt.pid, 'SIGTERM')
            } catch {
              // Best-effort termination; process may have exited or lack permission
            }
          }
          pidAliveNote = ` (sent SIGTERM to orphaned pid ${latestAttempt.pid} with expired lease)`
        }
        const message = `Recovered orphaned compute job after server restart with expired lease${pidAliveNote}`
        if (latestAttempt !== undefined) {
          this.#repo.updateAttempt(latestAttempt.id, {
            status: 'failed',
            finishedAt: nowIso,
            errorMessage: message,
          })
        }
        this.#repo.updateJobState(job.id, {
          status: 'failed',
          errorCode: 'COMPUTE_ORPHANED_AFTER_RESTART',
          errorMessage: message,
          completedAt: nowIso,
          updatedAt: nowIso,
        })
        this.#repo.releaseLease(job.id)
        markedFailedJobIds.push(job.id)
      }
    }

    return {
      scannedCount: orphaned.length,
      recoveredCompletedJobIds,
      markedFailedJobIds,
    }
  }

  async close(): Promise<void> {
    this.#closed = true
    const trackers = [...this.#running.values()]
    for (const tracker of trackers) {
      clearInterval(tracker.heartbeatTimer)
    }
    await Promise.all(
      trackers.map(async (tracker) => {
        try {
          await tracker.provider.cancel(tracker.handle)
        } catch {
          // Best-effort cancel during shutdown
        }
        await tracker.completionPromise.catch(() => undefined)
        await tracker.finalizePromise.catch(() => undefined)
      }),
    )
    const uvProvider = this.#providers.get('local-uv')
    if (uvProvider instanceof LocalUvProcessProvider) {
      await uvProvider.close()
    }
  }
}
