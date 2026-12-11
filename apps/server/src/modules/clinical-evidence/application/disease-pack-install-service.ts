import { isDeepStrictEqual } from 'node:util'
import semver from 'semver'
import {
  adminDiseasePackInstallInputSchema, adminDiseasePackInstallResponseSchema, adminDiseasePackVersionsQuerySchema,
  adminDiseasePackVersionsResponseSchema, DISEASE_PACK_ARCHIVE_LIMITS, diseasePackCompatibilitySchema,
  installedDiseasePackVersionSchema, type DiseasePackCompatibility,
} from '@clinmesh/contracts/disease-pack'
import { DiseasePackValidationError } from '@clinmesh/core/disease-pack'
import { resolveActorKind, WorkspaceRepository, type ActorContext, type ClinMeshDatabase, type CommandExecutor } from '../../../kernel/index.ts'
import type { ReferenceDataService } from '../../hospital-catalog/index.ts'
import serverPackage from '../../../../package.json' with { type: 'json' }
import { DiseasePackArtifactStore } from '../infra/disease-pack-artifact-store.ts'
import { readDiseasePackArchiveBytes, type LoadedDiseasePackArtifact } from '../infra/disease-pack-artifact-reader.ts'
import { DiseasePackTrustStore, verifyDiseasePackSignature } from '../infra/disease-pack-trust.ts'
import { DiseasePackVersionRepository } from '../infra/disease-pack-version-repository.ts'
import { DiseasePackRuntimeError } from '../domain/errors.ts'
import type { DiseasePackExamService } from './disease-pack-exam-service.ts'
import type { DiseasePackRegistry } from './disease-pack-runtime-service.ts'

function locksFor(artifact: LoadedDiseasePackArtifact) {
  return artifact.manifest.operators.map(op => ({ id: op.id, version: op.version, implementationSha256: op.sha256 }))
}

export class DiseasePackInstallService {
  readonly #versions: DiseasePackVersionRepository
  readonly #store: DiseasePackArtifactStore
  readonly #workspaces: WorkspaceRepository
  constructor(readonly options: {
    database: ClinMeshDatabase
    commands: CommandExecutor
    registry: DiseasePackRegistry
    exam: DiseasePackExamService
    artifactRoot: string
    referenceData?: ReferenceDataService | undefined
    trustStore?: DiseasePackTrustStore | undefined
    now?: (() => Date) | undefined
  }) {
    this.#versions = new DiseasePackVersionRepository(options.database)
    this.#store = new DiseasePackArtifactStore(options.artifactRoot)
    this.#workspaces = new WorkspaceRepository(options.database)
  }

  list(context: ActorContext, rawQuery: unknown) {
    if (context.roleCode !== 'administrator') throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '仅管理员可查询版本', 403)
    const query = adminDiseasePackVersionsQuerySchema.parse(rawQuery)
    const result = adminDiseasePackVersionsResponseSchema.parse({ items: this.#versions.list(context.workspaceId, query.packId).map(row => row.version) })
    this.options.commands.auditRead(context, 'admin.disease-packs.versions.list', { packId: query.packId ?? null }, 'success')
    return result
  }

  async install(context: ActorContext, rawInput: unknown, idempotencyKey: string) {
    this.#assertAdministrator(context)
    const parsed = adminDiseasePackInstallInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      if (parsed.error.issues.some(issue => issue.path[0] === 'archiveBase64')) throw new DiseasePackValidationError('PACK_ARCHIVE_REJECTED', '归档编码无效或超过 16 MiB 编码上限', 422)
      throw parsed.error
    }
    const input = parsed.data
    const invocation = {
      context, input, idempotencyKey, operation: 'admin.disease-packs.install', expectedVersions: {},
      idempotencyScope: 'workspace' as const, dataSchema: adminDiseasePackInstallResponseSchema,
    }
    const replayed = this.options.commands.replayIfExists(invocation)
    if (replayed !== null) return replayed.data
    try {
      const bytes = Buffer.from(input.archiveBase64, 'base64')
      if (bytes.length > DISEASE_PACK_ARCHIVE_LIMITS.maxArchiveBytes || bytes.toString('base64') !== input.archiveBase64) {
        throw new DiseasePackValidationError('PACK_ARCHIVE_REJECTED', '归档 Base64 编码不规范或解码后超过 16 MiB', 422)
      }
      const artifact = readDiseasePackArchiveBytes(bytes)
      const verification = verifyDiseasePackSignature(artifact, this.options.trustStore ?? new DiseasePackTrustStore())
      if (verification.status === 'dev-unsigned' && (this.#workspaces.getWorkspaceState(context.workspaceId)?.worldMode === 'live' || artifact.manifest.signingKeyId !== null)) {
        throw new DiseasePackValidationError('PACK_PUBLISHER_UNTRUSTED', 'live 仅接受受信签名，未签名开发包须明确声明 signingKeyId=null', 422)
      }
      const compatibility = this.#compatibility(context, artifact)
      this.#versions.assertIdentityAndLocks({ packId: artifact.manifest.id, packVersion: artifact.manifest.version, contentHash: artifact.contentHash, operatorLocks: locksFor(artifact) })
      const existingCurrent = this.options.registry.hasPack(artifact.manifest.id, artifact.manifest.version)
        ? this.options.registry.getEffective(artifact.manifest.id, artifact.manifest.version) : undefined
      if (existingCurrent !== undefined && existingCurrent.contentHash !== artifact.contentHash) {
        throw new DiseasePackValidationError('PACK_VERSION_CONTENT_CONFLICT', '同版本与服务已加载制品内容冲突', 409)
      }
      const examResult = await this.options.exam.runArtifactExam(artifact)
      if (!examResult.passed) throw new DiseasePackRuntimeError('PACK_EXAM_FAILED', '制品考卷未通过，版本未登记', 422)
      const version = installedDiseasePackVersionSchema.parse({
        packId: artifact.manifest.id, packVersion: artifact.manifest.version, contentHash: artifact.contentHash,
        publisher: artifact.manifest.publisher, signingKeyId: artifact.manifest.signingKeyId, trustLevel: verification.status,
        manifest: artifact.manifest, signature: artifact.signature ?? null, compatibility, examResult, operatorLocks: locksFor(artifact),
        artifactKey: `disease-packs/${artifact.contentHash}.tar.gz`, installedByActorId: context.actorId,
        installedAt: (this.options.now?.() ?? new Date()).toISOString(),
      })
      this.#store.publish(bytes, artifact)
      const result = this.options.commands.execute({ ...invocation, authorize: () => this.#assertAdministrator(context) }, () => {
        const installed = this.#versions.register(context.workspaceId, version, Buffer.from(artifact.files.get('manifest.json')!).toString('utf8'))
        return { data: { installed: true as const, version: installed }, effects: [{ kind: 'created' as const, reference: `DiseasePack/${version.packId}/_history/${version.packVersion}`, versionId: version.packVersion }] }
      }).data
      this.options.registry.registerInstalledArtifact({ ...artifact, trustLevel: result.version.trustLevel })
      return result
    } catch (error) {
      this.options.commands.auditRead(context, 'admin.disease-packs.install', { failed: true }, 'failed')
      throw error
    }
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
      throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '仅管理员人类可安装与查询版本', 403)
    }
  }

  #compatibility(context: ActorContext, artifact: LoadedDiseasePackArtifact): DiseasePackCompatibility {
    const manifest = artifact.manifest
    const missing: string[] = []
    const platformVersion = serverPackage.version
    if (!semver.validRange(manifest.platformVersionRange) || !semver.satisfies(platformVersion, manifest.platformVersionRange)) missing.push(`平台 ${platformVersion} 不满足 ${manifest.platformVersionRange}`)
    const packDependencies: DiseasePackCompatibility['packDependencies'] = []
    for (const dependency of manifest.dependencies) {
      const available = this.#versions.list(context.workspaceId, dependency.packId).map(row => row.version)
        .find(version => version.packVersion === dependency.minVersion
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
