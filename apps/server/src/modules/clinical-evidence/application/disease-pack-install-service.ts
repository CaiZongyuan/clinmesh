import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import semver from 'semver'
import {
  adminDiseasePackEnableInputSchema, adminDiseasePackDisableInputSchema, adminDiseasePackEnablementResponseSchema,
  adminDiseasePackDevReloadInputSchema, adminDiseasePackInstallInputSchema, adminDiseasePackInstallResponseSchema, adminDiseasePackVersionsQuerySchema,
  adminDiseasePackVersionsResponseSchema, DISEASE_PACK_ARCHIVE_LIMITS, diseasePackCompatibilitySchema,
  installedDiseasePackVersionSchema, type InstalledDiseasePackVersion, type DiseasePackCompatibility, type DiseasePackTrustLevel,
} from '@clinmesh/contracts/disease-pack'
import { DiseasePackValidationError, resolveEffectivePackStatus } from '@clinmesh/core/disease-pack'
import { computeLegacyV1DiseasePackFingerprint } from './disease-pack-runtime-service.ts'
import { resolveActorKind, WorkspaceRepository, type ActorContext, type ClinMeshDatabase, type CommandExecutor } from '../../../kernel/index.ts'
import type { GuidelineCorpus } from '../../../infrastructure/sqlite/guideline-corpus.ts'
import type { ReferenceDataService } from '../../hospital-catalog/index.ts'
import serverPackage from '../../../../package.json' with { type: 'json' }
import { DiseasePackArtifactStore, encodeDiseasePackArchive } from '../infra/disease-pack-artifact-store.ts'
import { readDiseasePackArchiveBytes, readDiseasePackDirectory, type LoadedDiseasePackArtifact } from '../infra/disease-pack-artifact-reader.ts'
import { DiseasePackTrustStore, resolveDiseasePackTrust } from '../infra/disease-pack-trust.ts'
import { hasHistoricalWorkspaceActor } from '../../identity/index.ts'
import { legacyActivationSchema, LegacyPackActivationRepository } from '../infra/legacy-pack-activation-repository.ts'
import { DiseasePackEnablementRepository } from '../infra/disease-pack-enablement-repository.ts'
import { DiseasePackVersionRepository } from '../infra/disease-pack-version-repository.ts'
import { DiseasePackRuntimeError } from '../domain/errors.ts'
import type { DiseasePackExamService } from './disease-pack-exam-service.ts'
import { isServerDevelopmentMode } from '../../../kernel/deployment-policy.ts'
import { pinDiseasePackDevDirectories, readDiseasePackDevSnapshot, type DiseasePackDevDirectories } from '../infra/disease-pack-dev-directory.ts'
import type { DiseasePackRegistry } from './disease-pack-runtime-service.ts'

type LegacyActivation = z.infer<typeof legacyActivationSchema>
type PackDependencyCandidate = Pick<InstalledDiseasePackVersion, 'packId' | 'packVersion' | 'contentHash'> & { workspaceId: string }

function legacyConversionError(row: LegacyActivation, error: unknown): DiseasePackRuntimeError {
  const conflict = error instanceof DiseasePackRuntimeError && error.code === 'PACK_LEGACY_CONVERSION_CONFLICT'
  return new DiseasePackRuntimeError(conflict ? 'PACK_LEGACY_CONVERSION_CONFLICT' : 'PACK_LEGACY_CONVERSION_FAILED',
    `旧激活转换失败 ${row.workspace_id}/${row.epoch}/${row.pack_id}@${row.pack_version}（批准指纹 ${row.source_fingerprint}，来源 ${row.pack_dir ?? '已登记制品'}）：${error instanceof Error ? error.message : String(error)}`, conflict ? 409 : 422)
}

function locksFor(artifact: LoadedDiseasePackArtifact) {
  return artifact.manifest.operators.map(op => ({ id: op.id, version: op.version, implementationSha256: op.sha256 }))
}

export class DiseasePackInstallService {
  readonly #enablements: DiseasePackEnablementRepository
  readonly #versions: DiseasePackVersionRepository
  readonly #store: DiseasePackArtifactStore
  readonly #workspaces: WorkspaceRepository
  readonly #legacy: LegacyPackActivationRepository
  readonly #devDirectories: ReturnType<typeof pinDiseasePackDevDirectories> | undefined
  constructor(readonly options: {
    database: ClinMeshDatabase
    commands: CommandExecutor
    registry: DiseasePackRegistry
    exam: Pick<DiseasePackExamService, 'runArtifactExam'>
    artifactRoot: string
    devReload?: { directories?: DiseasePackDevDirectories | undefined; worldMode: 'sandbox' | 'live'; isDevelopmentMode: boolean } | undefined
    referenceData?: ReferenceDataService | undefined
    guidelines?: Pick<GuidelineCorpus, 'availableReleaseIds'> | undefined
    trustStore?: DiseasePackTrustStore | undefined
    onEnablementChanged?: (() => void) | undefined
    validateDepartment?: ((context: ActorContext, departmentCode: string) => boolean) | undefined
    now?: (() => Date) | undefined
  }) {
    this.#enablements = new DiseasePackEnablementRepository(options.database)
    this.#versions = new DiseasePackVersionRepository(options.database)
    this.#store = new DiseasePackArtifactStore(options.artifactRoot)
    this.#workspaces = new WorkspaceRepository(options.database)
    this.#legacy = new LegacyPackActivationRepository(options.database)
    if (options.devReload?.directories !== undefined && this.#isDevelopmentSandbox()) {
      this.#devDirectories = pinDiseasePackDevDirectories(options.devReload.directories)
    }
  }

  list(context: ActorContext, rawQuery: unknown) {
    if (context.roleCode !== 'administrator') throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '仅管理员可查询版本', 403)
    const query = adminDiseasePackVersionsQuerySchema.parse(rawQuery)
    const result = adminDiseasePackVersionsResponseSchema.parse({ items: this.#versions.list(context.workspaceId, query.packId).map(row => ({
      ...row.version, enablements: this.#enablements.list(context.workspaceId).filter(item => item.packId === row.version.packId && item.packVersion === row.version.packVersion),
    })) })
    this.options.commands.auditRead(context, 'admin.disease-packs.versions.list', { packId: query.packId ?? null }, 'success')
    return result
  }

  changeEnablement(context: ActorContext, rawInput: unknown, action: 'enable' | 'disable', idempotencyKey: string) {
    this.#assertAdministrator(context)
    const input = action === 'enable' ? adminDiseasePackEnableInputSchema.parse(rawInput) : adminDiseasePackDisableInputSchema.parse(rawInput)
    const invocation = { context, input, idempotencyKey, operation: `admin.disease-packs.${action}`,
      expectedVersions: {}, idempotencyScope: 'workspace' as const, dataSchema: adminDiseasePackEnablementResponseSchema }
    return this.options.commands.execute({ ...invocation, authorize: () => this.#assertAdministrator(context) }, (transaction) => {
      if (input.scope.kind === 'department' && !this.options.validateDepartment?.(context, input.scope.departmentCode)) {
        throw new DiseasePackRuntimeError('PACK_DEPARTMENT_NOT_FOUND', '科室代码不在当前医院目录中', 404)
      }
      const current = this.#enablements.find(context.workspaceId, input.scope, input.packId)
      if ((current?.revision ?? 0) !== input.expectedRevision) throw new DiseasePackRuntimeError('PACK_ENABLEMENT_REV_CONFLICT', '范围启停已变更，请重新读取修订号', 409)
      const inherited = input.scope.kind === 'department' ? this.#enablements.find(context.workspaceId, { kind: 'hospital' }, input.packId) : undefined
      const packVersion = 'packVersion' in input ? input.packVersion : (current ?? inherited)?.packVersion
      const installed = this.#versions.list(context.workspaceId, input.packId).find(row => row.version.packVersion === packVersion)?.version
      if (installed === undefined) throw new DiseasePackRuntimeError('PACK_VERSION_NOT_INSTALLED', '只能启停已安装且通过门禁的版本；停用须已有范围记录', 409)
      if (action === 'enable') this.options.registry.getEffective(input.packId, installed.packVersion)
      const now = (this.options.now?.() ?? new Date()).toISOString()
      const enablement = {
        scope: input.scope, packId: input.packId, packVersion: installed.packVersion, status: action === 'enable' ? 'enabled' as const : 'disabled' as const,
        revision: input.expectedRevision + 1, enabledByActorId: action === 'enable' ? context.actorId : (current ?? inherited)!.enabledByActorId,
        enabledAt: action === 'enable' ? now : (current ?? inherited)!.enabledAt,
        disabledByActorId: action === 'disable' ? context.actorId : null, disabledAt: action === 'disable' ? now : null,
        note: input.note ?? null,
      }
      this.#enablements.save(context.workspaceId, enablement, input.expectedRevision)
      transaction.onCommit(() => this.options.onEnablementChanged?.())
      return { data: { enablement }, effects: [{ kind: 'updated' as const, reference: `DiseasePack/${input.packId}`, versionId: String(enablement.revision) }] }
    }).data
  }

  async install(context: ActorContext, rawInput: unknown, idempotencyKey: string) {
    this.#assertAdministrator(context)
    const parsed = adminDiseasePackInstallInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      if (parsed.error.issues.some(issue => issue.path[0] === 'archiveBase64')) throw new DiseasePackValidationError('PACK_ARCHIVE_REJECTED', '归档编码无效或超过 16 MiB 编码上限', 422)
      throw parsed.error
    }
    return this.#installArchive(context, parsed.data, idempotencyKey, 'admin.disease-packs.install', () => {
      const bytes = Buffer.from(parsed.data.archiveBase64, 'base64')
      if (bytes.length > DISEASE_PACK_ARCHIVE_LIMITS.maxArchiveBytes || bytes.toString('base64') !== parsed.data.archiveBase64) {
        throw new DiseasePackValidationError('PACK_ARCHIVE_REJECTED', '归档 Base64 编码不规范或解码后超过 16 MiB', 422)
      }
      return bytes
    })
  }

  #isDevelopmentSandbox(): boolean {
    return isServerDevelopmentMode() && this.options.devReload?.isDevelopmentMode === true
      && this.options.devReload.worldMode === 'sandbox'
      && this.#workspaces.listWorkspaceWorldModes().every(workspace => workspace.worldMode === 'sandbox')
  }

  isDevReloadAllowed(workspaceId: string): boolean {
    return this.#devDirectories !== undefined && this.#isDevelopmentSandbox()
      && this.#workspaces.getWorkspaceState(workspaceId)?.worldMode === 'sandbox'
  }

  async devReload(context: ActorContext, rawInput: unknown, idempotencyKey: string) {
    this.#assertAdministrator(context)
    this.#assertDevReloadAllowed(context)
    const input = adminDiseasePackDevReloadInputSchema.parse(rawInput)
    return this.#installArchive(context, input, idempotencyKey, 'admin.disease-packs.dev-reload', async () => {
      const snapshot = readDiseasePackDevSnapshot(this.#devDirectories!, input.directoryKey)
      return encodeDiseasePackArchive(snapshot)
    })
  }

  #assertDevReloadAllowed(context: ActorContext): void {
    if (!this.isDevReloadAllowed(context.workspaceId)) throw new DiseasePackRuntimeError('PACK_DEV_RELOAD_NOT_ALLOWED', '仅允许库内 sandbox、开发运行装配且已登记本地目录能力的进程显式重载', 403)
  }

  async #installArchive(context: ActorContext, input: unknown, idempotencyKey: string, operation: 'admin.disease-packs.install' | 'admin.disease-packs.dev-reload', loadBytes: () => Uint8Array | Promise<Uint8Array>) {
    const authorize = () => {
      this.#assertAdministrator(context)
      if (operation === 'admin.disease-packs.dev-reload') this.#assertDevReloadAllowed(context)
    }
    const invocation = {
      context, input, idempotencyKey, operation, expectedVersions: {},
      idempotencyScope: 'workspace' as const, dataSchema: adminDiseasePackInstallResponseSchema,
    }
    const replayed = this.options.commands.replayIfExists(invocation)
    if (replayed !== null) return replayed.data
    try {
      const bytes = await loadBytes()
      authorize()
      const artifact = readDiseasePackArchiveBytes(bytes)
      const trustLevel = resolveDiseasePackTrust(artifact, {
        store: this.options.trustStore ?? new DiseasePackTrustStore(),
        worldMode: this.#workspaces.getWorkspaceState(context.workspaceId)?.worldMode ?? 'sandbox',
      })
      const version = await this.#prepareVersion({ workspaceId: context.workspaceId, actorId: context.actorId }, artifact, trustLevel)
      authorize()
      // 同键重载可读到不同快照，先由 execute 重放胜出回执，只有新登记才复检注册表。
      if (operation === 'admin.disease-packs.install') this.options.registry.assertLoadedIdentityAndLocks(version)
      this.#store.publish(bytes, artifact)
      return this.options.commands.execute({ ...invocation, authorize }, transaction => {
        this.options.registry.assertLoadedIdentityAndLocks(version)
        const installed = this.#versions.register(context.workspaceId, version, Buffer.from(artifact.files.get('manifest.json')!).toString('utf8'))
        transaction.onCommit(() => this.options.registry.registerInstalledArtifact({ ...artifact, trustLevel: installed.trustLevel }))
        return { data: { installed: true as const, version: installed }, effects: [{ kind: 'created' as const, reference: `DiseasePack/${version.packId}/_history/${version.packVersion}`, versionId: version.packVersion }] }
      }).data
    } catch (error) {
      this.options.commands.auditRead(context, operation, { failed: true }, 'failed')
      throw error
    }
  }

  async preinstallBuiltins(): Promise<void> {
    for (const artifact of this.options.registry.listBuiltinArtifacts()) {
      for (const { workspaceId } of this.#workspaces.listWorkspaceWorldModes()) {
        const alreadyInstalled = this.#versions.list(workspaceId, artifact.manifest.id).some(row => row.version.packVersion === artifact.manifest.version)
        if (!alreadyInstalled) {
          const version = await this.#prepareVersion({ workspaceId, actorId: null }, artifact, 'builtin')
          this.#store.publish(await encodeDiseasePackArchive(artifact), artifact)
          this.options.database.driver.transaction(() => {
            this.#versions.register(workspaceId, version, Buffer.from(artifact.files.get('manifest.json')!).toString('utf8'))
          }).immediate()
        }
      }
    }
  }

  async convertLegacyActivations(): Promise<void> {
    const markerKey = 'clinical-evidence.pack-activation-conversion.v1'
    const completed = this.#workspaces.readRuntimeMetadata(markerKey)
    if (completed !== undefined) {
      z.strictObject({ version: z.literal(1), completedAt: z.iso.datetime(), sources: z.array(legacyActivationSchema) }).parse(JSON.parse(completed))
      if (this.#legacy.exists()) throw new DiseasePackRuntimeError('PACK_LEGACY_CONVERSION_CONFLICT', '旧激活表与转换完成标记同时存在，拒绝启动', 409)
      return
    }
    if (!this.#legacy.exists()) throw new DiseasePackRuntimeError('PACK_LEGACY_CONVERSION_CONFLICT', '缺少旧激活表和转换完成证据，拒绝猜测启用状态', 409)
    const rows = this.#legacy.list()
    const snapshots: Array<{ row: LegacyActivation; artifact: LoadedDiseasePackArtifact; installed: InstalledDiseasePackVersion | undefined; trustLevel: DiseasePackTrustLevel; isCurrent: boolean; activatedAt: string }> = []
    const activeEpochs = this.#workspaces.listActiveWorkspaceEpochs()
    for (const row of rows) {
      try {
        if (!hasHistoricalWorkspaceActor(this.options.database, row.workspace_id, row.activated_by_actor_id)) throw new Error('无法核验原批准署名')
        const installed = this.#versions.list(row.workspace_id, row.pack_id).find(item => item.version.packVersion === row.pack_version)?.version
        const artifact = installed !== undefined ? this.#store.read(installed.contentHash)
          : this.options.registry.hasPack(row.pack_id, row.pack_version) ? this.options.registry.getArtifact(row.pack_id, row.pack_version)
            : row.pack_dir !== null ? readDiseasePackDirectory(row.pack_dir) : undefined
        if (artifact === undefined || artifact.manifest.id !== row.pack_id || artifact.manifest.version !== row.pack_version
          || (artifact.contentHash !== row.source_fingerprint && computeLegacyV1DiseasePackFingerprint(artifact.pack) !== row.source_fingerprint)) {
          throw new Error('原制品与批准指纹或版本不符')
        }
        const trustLevel = resolveDiseasePackTrust(artifact, {
          store: this.options.trustStore ?? new DiseasePackTrustStore(),
          worldMode: this.#workspaces.getWorkspaceState(row.workspace_id)?.worldMode ?? 'sandbox',
          builtin: this.options.registry.listBuiltinArtifacts().some(builtin => builtin.contentHash === artifact.contentHash) || this.#versions.isBuiltinArtifact(artifact),
        })
        const activatedAt = new Date(row.activated_at).toISOString()
        const isCurrent = activeEpochs.some(scope => scope.workspaceId === row.workspace_id && scope.epoch === row.epoch)
        if (isCurrent && artifact.manifest.status === 'retired') throw new Error('当前批准项为 retired，需核对原来源')
        const current = this.#enablements.find(row.workspace_id, { kind: 'hospital' }, row.pack_id)
        if (isCurrent && current !== undefined && (current.packVersion !== row.pack_version || current.status !== 'enabled')) {
          throw new DiseasePackRuntimeError('PACK_LEGACY_CONVERSION_CONFLICT', '现有范围记录与当前 Epoch 原批准项冲突', 409)
        }
        snapshots.push({ row, artifact, installed, trustLevel, isCurrent, activatedAt })
      } catch (error) {
        throw legacyConversionError(row, error)
      }
    }
    const dependencies = snapshots.map(({ row, artifact }) => ({ workspaceId: row.workspace_id, packId: artifact.manifest.id, packVersion: artifact.manifest.version, contentHash: artifact.contentHash }))
    const prepared: Array<(typeof snapshots)[number] & { version: InstalledDiseasePackVersion }> = []
    const verifiedRegistry = this.options.registry.cloneForEvaluation()
    for (const snapshot of snapshots) {
      try {
        const version = snapshot.installed ?? await this.#prepareVersion({ workspaceId: snapshot.row.workspace_id, actorId: snapshot.row.activated_by_actor_id }, snapshot.artifact, snapshot.trustLevel, dependencies)
        verifiedRegistry.registerInstalledArtifact(snapshot.artifact)
        prepared.push({ ...snapshot, version })
      } catch (error) {
        throw legacyConversionError(snapshot.row, error)
      }
    }
    try {
      for (const item of prepared) this.#store.publish(await encodeDiseasePackArchive(item.artifact), item.artifact)
      this.options.database.driver.transaction(() => {
        if (!isDeepStrictEqual(this.#legacy.list(), rows) || !isDeepStrictEqual(this.#workspaces.listActiveWorkspaceEpochs(), activeEpochs)) {
          throw new DiseasePackRuntimeError('PACK_LEGACY_CONVERSION_CONFLICT', '转换期间旧来源或当前 Epoch 已变化，拒绝发布', 409)
        }
        for (const { row, artifact, version, isCurrent, activatedAt } of prepared) {
          this.#versions.register(row.workspace_id, version, Buffer.from(artifact.files.get('manifest.json')!).toString('utf8'))
          const current = this.#enablements.find(row.workspace_id, { kind: 'hospital' }, row.pack_id)
          if (isCurrent && current !== undefined && (current.packVersion !== row.pack_version || current.status !== 'enabled')) {
            throw new DiseasePackRuntimeError('PACK_LEGACY_CONVERSION_CONFLICT', '转换期间当前范围已变化，拒绝发布', 409)
          }
          if (isCurrent && current === undefined) {
            this.#enablements.save(row.workspace_id, {
              scope: { kind: 'hospital' }, packId: row.pack_id, packVersion: row.pack_version, status: 'enabled', revision: 1,
              enabledByActorId: row.activated_by_actor_id, enabledAt: activatedAt, disabledByActorId: null, disabledAt: null, note: row.note,
            }, 0)
          }
        }
        for (const artifact of this.options.registry.listBuiltinArtifacts()) {
          for (const { workspaceId } of this.#workspaces.listWorkspaceWorldModes()) {
            if (this.#versions.list(workspaceId, artifact.manifest.id).some(item => item.version.packVersion === artifact.manifest.version)) this.#rememberBuiltinCurrent(workspaceId, artifact)
          }
        }
        this.#legacy.retire()
        this.#workspaces.writeRuntimeMetadata(markerKey, JSON.stringify({ version: 1, completedAt: (this.options.now?.() ?? new Date()).toISOString(), sources: rows }))
      }).immediate()
    } catch (error) {
      if (error instanceof DiseasePackRuntimeError && error.code === 'PACK_LEGACY_CONVERSION_CONFLICT') throw error
      throw new DiseasePackRuntimeError('PACK_LEGACY_CONVERSION_FAILED', `旧激活转换发布失败，原来源保留，可核验重试：${error instanceof Error ? error.message : String(error)}`, 422)
    }
    for (const item of prepared) this.options.registry.registerInstalledArtifact({ ...item.artifact, trustLevel: item.version.trustLevel })
  }

  #rememberBuiltinCurrent(workspaceId: string, artifact: LoadedDiseasePackArtifact): void {
    const current = this.options.registry.getEffective(artifact.manifest.id, artifact.manifest.version)
    if (current.contentHash !== artifact.contentHash || resolveEffectivePackStatus(current) !== 'active') return
    if (this.#enablements.find(workspaceId, { kind: 'hospital' }, artifact.manifest.id) !== undefined) return
    this.#enablements.save(workspaceId, {
      scope: { kind: 'hospital' }, packId: artifact.manifest.id, packVersion: artifact.manifest.version, status: 'enabled', revision: 1,
      enabledByActorId: null, enabledAt: (this.options.now?.() ?? new Date()).toISOString(), disabledByActorId: null, disabledAt: null,
      note: '保留内置包既有当前版本',
    }, 0)
  }

  async #prepareVersion(context: { workspaceId: string; actorId: string | null }, artifact: LoadedDiseasePackArtifact, trustLevel: DiseasePackTrustLevel, dependencies: readonly PackDependencyCandidate[] = []) {
    const compatibility = this.#compatibility(context, artifact, dependencies)
    this.#versions.assertIdentityAndLocks({ packId: artifact.manifest.id, packVersion: artifact.manifest.version, contentHash: artifact.contentHash, operatorLocks: locksFor(artifact) })
    this.options.registry.assertLoadedIdentityAndLocks({ packId: artifact.manifest.id, packVersion: artifact.manifest.version, contentHash: artifact.contentHash, operatorLocks: locksFor(artifact) })
    const examResult = await this.options.exam.runArtifactExam(artifact)
    if (!examResult.passed) {
      const failures = [...examResult.report.packRuns.flatMap(run => run.caseResults), ...examResult.report.publicTrapRun.caseResults]
        .filter(result => !result.passed).map(result => `${result.caseId}: ${result.failureReasonZh ?? result.titleZh}`)
      throw new DiseasePackRuntimeError('PACK_EXAM_FAILED', `制品 ${artifact.manifest.id}@${artifact.manifest.version} 考卷未通过，版本未登记：${failures.join('；')}`, 422)
    }
    return installedDiseasePackVersionSchema.parse({
      packId: artifact.manifest.id, packVersion: artifact.manifest.version, contentHash: artifact.contentHash,
      publisher: artifact.manifest.publisher, signingKeyId: artifact.manifest.signingKeyId, trustLevel,
      manifest: artifact.manifest, signature: artifact.signature ?? null, compatibility, examResult, operatorLocks: locksFor(artifact),
      artifactKey: `disease-packs/${artifact.contentHash}.tar.gz`, installedByActorId: context.actorId,
      installedAt: (this.options.now?.() ?? new Date()).toISOString(),
    })
  }

  restore(): void {
    for (const { version } of this.#versions.list()) {
      const artifact = this.#store.read(version.contentHash)
      if (artifact.contentHash !== version.contentHash || artifact.manifest.id !== version.packId || artifact.manifest.version !== version.packVersion
        || !isDeepStrictEqual(artifact.manifest, version.manifest)
        || !isDeepStrictEqual(artifact.signature ?? null, version.signature)) {
        throw new DiseasePackRuntimeError('PACK_SIGNATURE_INVALID', '持久版本与实际制品不符，拒绝恢复版本集合', 422)
      }
      this.#versions.assertIdentityAndLocks(version)
      this.options.registry.registerInstalledArtifact({ ...artifact, trustLevel: version.trustLevel })
    }
  }

  #assertAdministrator(context: ActorContext): void {
    if (context.roleCode !== 'administrator' || resolveActorKind(context) !== 'human') {
      throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '仅管理员人类可安装专病包或变更范围启停', 403)
    }
  }

  #compatibility(context: Pick<ActorContext, 'workspaceId'>, artifact: LoadedDiseasePackArtifact, candidates: readonly PackDependencyCandidate[]): DiseasePackCompatibility {
    const manifest = artifact.manifest
    const missing: string[] = []
    const platformVersion = serverPackage.version
    if (!semver.validRange(manifest.platformVersionRange) || !semver.satisfies(platformVersion, manifest.platformVersionRange)) missing.push(`平台 ${platformVersion} 不满足 ${manifest.platformVersionRange}`)
    const packDependencies: DiseasePackCompatibility['packDependencies'] = []
    for (const dependency of manifest.dependencies) {
      const available = [
        ...this.#versions.list(context.workspaceId, dependency.packId).map(row => row.version),
        ...candidates.filter(candidate => candidate.workspaceId === context.workspaceId && candidate.packId === dependency.packId),
      ].find(version => version.packVersion === dependency.minVersion
          || (semver.valid(version.packVersion) !== null && semver.valid(dependency.minVersion) !== null && semver.gte(version.packVersion, dependency.minVersion)))
      if (available === undefined) missing.push(`包 ${dependency.packId} >=${dependency.minVersion}`)
      else packDependencies.push({ packId: available.packId, version: available.packVersion, contentHash: available.contentHash })
    }
    const release = this.options.referenceData?.current()
    const missingOptionalDependencies: NonNullable<DiseasePackCompatibility['missingOptionalDependencies']> = []
    const resolveReferences = (kind: 'terminology' | 'reference-data', dependencies: typeof manifest.terminologyDependencies) => dependencies.flatMap(dependency => {
      const candidates = release === undefined ? [] : [
        { id: release.releaseId, version: release.releaseId, releaseId: release.releaseId },
        ...release.sources.map(source => ({ id: source.sourceId, version: source.upstreamVersion, releaseId: release.releaseId })),
      ]
      if (kind === 'reference-data') {
        for (const releaseId of this.options.guidelines?.availableReleaseIds() ?? []) {
          candidates.push({ id: releaseId, version: releaseId, releaseId })
        }
      }
      const available = candidates.find(item => item.id === dependency.id && (dependency.versionRange === '*' || item.version === dependency.versionRange
        || (semver.valid(item.version) !== null && semver.validRange(dependency.versionRange) !== null && semver.satisfies(item.version, dependency.versionRange))))
      if (available === undefined) {
        if (dependency.optional === true) missingOptionalDependencies.push({ kind, id: dependency.id, versionRange: dependency.versionRange })
        else missing.push(`资料 ${dependency.id}@${dependency.versionRange}`)
        return []
      }
      return [available]
    })
    const terminologyDependencies = resolveReferences('terminology', manifest.terminologyDependencies)
    const referenceDataDependencies = resolveReferences('reference-data', manifest.referenceDataDependencies)
    if (missing.length > 0) throw new DiseasePackValidationError('PACK_INCOMPATIBLE', `缺少兼容条件：${missing.join('；')}`, 422)
    return diseasePackCompatibilitySchema.parse({ compatible: true, platformVersion, packDependencies, terminologyDependencies, referenceDataDependencies, missingOptionalDependencies })
  }
}
